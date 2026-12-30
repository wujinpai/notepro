import express from "express";
import type { Request, Response, NextFunction } from "express";
import multer from "multer";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getStore } from "@edgeone/pages-blob";
import { getDb, must, getSetting, getSettings, setSetting, deleteExpiredNotes, exportAllTables, importAllTables } from "./db.js";
import type { UserRow, NoteRow, CommentRow, DmThreadRow } from "./db.js";
import { env, envInt } from "./env.js";
import { hashPassword, verifyPassword, sha256, encryptSecret, decryptSecret, verifyPayload, signPayload, maskEmail, randomToken, parseAmapAddressComponent } from "./util.js";
import { sendEmailCode, verifyEmailCode, createWordChallenge, verifyWord, createSliderChallenge, verifySlider, consumeTicket, getSmtpConfig, sendMail } from "./mail.js";
import {
  getUserById, getUserByUsername, getUserByEmail, publicUser, createSession, setSessionCookie, clearSessionCookie,
  getSessionUser, destroySession, destroyOtherSessions, destroyAllSessions, requireAuth, requireAdmin, authedUser, rateLimit, parseCookies,
} from "./auth.js";
import { PROVIDERS, getProviderConfig, saveProviderConfig, authorizeUrl, exchangeProfile, providerConfigFrom, providerEnabledFrom } from "./oauth.js";
import type { Provider } from "./oauth.js";
import { assertProxyTarget, fetchProxyImage, ProxyImageError, PROXY_TIMEOUT_MS } from "./proxy-image.js";
import { getSsoConfig, saveSsoConfig, isRedirectAllowed, issueSsoCode, verifySsoCode } from "./sso.js";
import { signUploadToken, saveImageRecord, deleteImageRecord, deleteImgbedFiles, imgbedUrlsOf, imgbedFileKey, IMGBED_UPLOAD_URL, IMGBED_F_PREFIX, UPLOAD_TOKEN_TTL_SEC } from "./imgbed.js";

export const app = express();

app.set("trust proxy", true);
app.use(express.json({ limit: "2mb" }));

// 安全响应头（所有响应统一带上）
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});

// 密码强度校验：至少 8 位，且不能是纯数字/纯字母/常见弱口令；返回错误文案，合格返回空串
const WEAK_PASSWORDS = new Set(["12345678", "123456789", "1234567890", "password", "password1", "qwerty123", "abc12345", "11111111", "88888888", "iloveyou", "admin123", "a1234567"]);
function passwordIssue(pw: string): string {
  if (pw.length < 8) return "密码至少 8 位";
  if (pw.length > 128) return "密码最多 128 位";
  if (WEAK_PASSWORDS.has(pw.toLowerCase())) return "密码过于简单，请换一个";
  const hasLetter = /[a-zA-Z]/.test(pw);
  const hasDigit = /\d/.test(pw);
  const hasOther = /[^a-zA-Z0-9]/.test(pw);
  if (!hasLetter || (!hasDigit && !hasOther)) return "密码需同时包含字母和数字（或符号）";
  if (/^(.)\1+$/.test(pw)) return "密码过于简单，请换一个";
  return "";
}

// 站内通知：写入 notifications 表（失败只记日志，不影响主流程）
async function notify(userId: number, type: string, opts: { actorId?: number; noteId?: number; commentId?: number; content?: string } = {}) {
  try {
    await must(getDb().from("notifications").insert({
      user_id: userId, type,
      actor_id: opts.actorId ?? null, note_id: opts.noteId ?? null, comment_id: opts.commentId ?? null,
      content: (opts.content || "").slice(0, 200), created_at: Date.now(),
    }));
  } catch (e) { console.warn("[notify] failed:", (e as Error).message); }
}

// 后台操作日志
async function logAdmin(adminId: number, action: string, targetType: string, targetId: number | null, detail = "") {
  try {
    await must(getDb().from("admin_logs").insert({
      admin_id: adminId, action, target_type: targetType, target_id: targetId, detail: detail.slice(0, 200), created_at: Date.now(),
    }));
  } catch (e) { console.warn("[admin-log] failed:", (e as Error).message); }
}

// 异步路由统一包装：Express 4 不接 async handler 的 rejected promise，
// 每个 async handler 都包一层 ah()，异常进统一错误中间件（文件末尾）。
const ah = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => { fn(req, res, next).catch(next); };

// LIKE 模式转义：% _ \ 前加反斜杠（与 SQL 里的 ESCAPE '\' 配套）
const escapeLike = (s: string) => s.replace(/[%_\\]/g, (c) => `\\${c}`);
// 服务器本地时区（与原来 SQLite date(…,'localtime') 同一口径），供 SQL 函数的日期换算用
const localTz = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
};

// 访客记录（对标参考程序的访客统计，仅记前台数据请求）
app.use((req, _res, next) => {
  if (req.method === "GET" && (req.path === "/api/notes" || req.path === "/api/site")) {
    try {
      void must(getDb().from("visits").insert({
        ip: req.ip || "",
        ua: String(req.headers["user-agent"] || "").slice(0, 160),
        path: req.path,
        created_at: Date.now(),
      })).catch(() => { /* ignore */ });
    } catch { /* ignore */ }
  }
  next();
});

const ok = (res: Response, data: unknown = {}) => res.json({ ok: true, ...(data as object) });
// code 可选：给前端区分同类失败（如 login_required：笔记仅登录可见，引导去登录）
const fail = (res: Response, status: number, error: string, code?: string) =>
  res.status(status).json(code ? { ok: false, error, code } : { ok: false, error });

// ---------- 站点公开信息 ----------
// 上传开关/上限的纯函数版（从一次取回的 settings Map 里读，供 sitePayload 用，
// 避免每个 key 一次 HTTP 往返；异步包装版在上传区，供管理后台用）
// 注意：真实上限是图床强制执行的 10MB 图片 / 50MB 视频；这里的 videoMaxMb
// 只是展示性设置（1–50 夹取后存着），不再用于任何服务端校验；文件附件已取消。
function videoEnabledFrom(s: Map<string, string>): boolean { return (s.get("upload_video_enabled") ?? "1") === "1"; }
function videoMaxMbFrom(s: Map<string, string>): number { return Math.max(1, Math.min(50, Number(s.get("upload_video_max_mb") ?? "50") || 50)); }

async function siteOrigin(req: Request): Promise<string> {
  const configured = await getSetting("site_url");
  if (configured) return configured.replace(/\/$/, "");
  const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "http";
  return `${proto}://${req.headers.host}`;
}
// 导航链接：settings.nav_links 存 JSON 数组 [{name, url}]，抽屉里每行 3 个；非法项直接丢弃
type NavLink = { name: string; url: string };
function sanitizeNavLinks(input: unknown): NavLink[] {
  if (!Array.isArray(input)) return [];
  const out: NavLink[] = [];
  for (const it of input) {
    if (out.length >= 30) break;
    if (!it || typeof it !== "object") continue;
    const name = String((it as Record<string, unknown>).name ?? "").trim().slice(0, 20);
    const url = String((it as Record<string, unknown>).url ?? "").trim().slice(0, 500);
    if (!name || !url) continue;
    if (!url.startsWith("/") && !/^https?:\/\//i.test(url)) continue;
    out.push({ name, url });
  }
  return out;
}
function parseNavLinks(raw: string | undefined): NavLink[] {
  if (!raw) return [];
  try { return sanitizeNavLinks(JSON.parse(raw)); } catch { return []; }
}
async function sitePayload() {
  // 一次取回全部用到的设置（一次 HTTP 往返），而不是每个 key 查一次
  const s = await getSettings([
    "site_name", "site_subtitle", "site_description", "site_keywords", "site_footer",
    "site_icp", "site_logo", "site_accent", "site_register_open", "site_invite_only",
    "oauth_show_login", "upload_video_enabled", "upload_video_max_mb", "nav_links",
    "oauth_github_enabled", "oauth_github_id", "oauth_github_secret_enc",
    "oauth_qq_enabled", "oauth_qq_id", "oauth_qq_secret_enc",
  ]);
  const oauth: string[] = [];
  for (const p of PROVIDERS) if (providerEnabledFrom(s, p) && (s.get("oauth_show_login") ?? "1") === "1") oauth.push(p);
  return {
    name: s.get("site_name") ?? "己素",
    subtitle: s.get("site_subtitle") ?? "Jisu",
    description: s.get("site_description") ?? "己素 Jisu：多用户笔记广场，记录、分享与发现。",
    keywords: s.get("site_keywords") ?? "笔记,博客,己素,Jisu",
    footer: s.get("site_footer") ?? "",
    icp: s.get("site_icp") ?? "黔ICP备2026016351号-1",
    logo: s.get("site_logo") ?? "",
    accent: s.get("site_accent") ?? "",
    registerOpen: (s.get("site_register_open") ?? "1") === "1",
    inviteOnly: (s.get("site_invite_only") ?? "0") === "1",
    videoUpload: { enabled: videoEnabledFrom(s), maxMb: videoMaxMbFrom(s) },
    oauthProviders: oauth,
    navLinks: parseNavLinks(s.get("nav_links")),
  };
}
app.get("/api/site", ah(async (_req, res) => ok(res, await sitePayload())));

// 标签页图标：独立的包内文件，不跟站点 Logo 走（Logo 由站长在后台自己传，
// 只改顶栏品牌图；图标换文件后改 ?v= 后缀 bust 旧缓存）。
const DEFAULT_ICON = "/favicon-32.png?v=3";

// ---------- 滑块 ----------
app.get("/api/auth/slider", rateLimit(60, 60_000, "slider"), ah(async (_req, res) => {
  ok(res, await createSliderChallenge());
}));
app.post("/api/auth/slider/verify", ah(async (req, res) => {
  const { challengeId, x } = req.body || {};
  const r = await verifySlider(String(challengeId || ""), Number(x));
  if (!r.ok) return fail(res, 400, r.error || "验证失败");
  ok(res, { ticket: r.ticket });
}));
app.get("/api/auth/word", rateLimit(60, 60_000, "word"), ah(async (_req, res) => {
  ok(res, await createWordChallenge());
}));
app.post("/api/auth/word/verify", ah(async (req, res) => {
  const { challengeId, points } = req.body || {};
  const r = await verifyWord(String(challengeId || ""), Array.isArray(points) ? points : []);
  if (!r.ok) return fail(res, 400, r.error || "验证失败");
  ok(res, { ticket: r.ticket });
}));
async function needTicket(req: Request, res: Response): Promise<boolean> {
  if (!(await consumeTicket(String(req.body?.ticket || "")))) { fail(res, 400, "验证无效或已过期，请重新验证"); return false; }
  return true;
}

// ---------- 邮箱验证码发送（注册 / 找回，未登录）----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
app.post("/api/auth/send-code", rateLimit(20, 60_000, "sendcode"), ah(async (req, res) => {
  if (!(await needTicket(req, res))) return;
  const email = String(req.body?.email || "").trim().toLowerCase();
  const purpose = String(req.body?.purpose || "");
  if (!EMAIL_RE.test(email)) return fail(res, 400, "邮箱格式不正确");
  if (purpose === "register") {
    // 站点有关闭注册时，已有用户才拦（首个用户永远可注册成为管理员）
    const usersExist = ((await must(getDb().from("users").select("id").limit(1))) as { id: number }[]).length > 0;
    if ((await getSetting("site_register_open", "1")) !== "1" && usersExist)
      return fail(res, 403, "站点已关闭注册");
    if (await getUserByEmail(email)) return fail(res, 409, "该邮箱已被注册");
    const r = await sendEmailCode(email, "register");
    return r.ok ? ok(res) : fail(res, 429, r.error || "发送失败");
  }
  if (purpose === "reset") {
    // 不泄漏账号是否存在：不存在也返回统一成功
    if (await getUserByEmail(email)) {
      const r = await sendEmailCode(email, "reset");
      if (!r.ok && !r.error?.includes("过于频繁")) return fail(res, 500, r.error || "发送失败");
    }
    return ok(res);
  }
  return fail(res, 400, "验证码用途不正确");
}));

// ---------- 注册 / 登录 / 找回 ----------
const USERNAME_RE = /^[A-Za-z0-9_一-龥]{2,24}$/;
app.post("/api/auth/register", rateLimit(20, 60_000, "register"), ah(async (req, res) => {
  if (!(await needTicket(req, res))) return;
  const username = String(req.body?.username || "").trim();
  const email = String(req.body?.email || "").trim().toLowerCase();
  const code = String(req.body?.code || "").trim();
  const password = String(req.body?.password || "");
  if (!USERNAME_RE.test(username)) return fail(res, 400, "用户名需为 2-24 位（字母、数字、下划线或中文）");
  if (!EMAIL_RE.test(email)) return fail(res, 400, "邮箱格式不正确");
  const pwIssue = passwordIssue(password);
  if (pwIssue) return fail(res, 400, pwIssue);
  if (await getUserByUsername(username)) return fail(res, 409, "用户名已被占用");
  if (await getUserByEmail(email)) return fail(res, 409, "该邮箱已被注册");
  if (!(await verifyEmailCode(email, "register", code))) return fail(res, 400, "邮箱验证码错误或已过期");
  const usersExist = ((await must(getDb().from("users").select("id").limit(1))) as { id: number }[]).length > 0;
  const role = usersExist ? "user" : "admin";
  // 邀请码注册：开启后（且已有用户）必须提供未使用的邀请码，一个码对应一个用户
  const inviteOnly = (await getSetting("site_invite_only", "0")) === "1" && usersExist;
  const inviteCode = String(req.body?.inviteCode || "").toUpperCase().trim();
  if (inviteOnly && !inviteCode) return fail(res, 400, "请填写邀请码");
  let uid: number;
  try {
    // 插用户 + 消费邀请码由 SQL 函数 np_register_user 在一个事务里完成；
    // 邀请码无效/已被使用时函数抛 invite_used，整体回滚。rpc 返回恒为数组。
    const data = (await must(getDb().rpc("np_register_user", {
      p_username: username, p_email: email, p_password_hash: hashPassword(password),
      p_nickname: username, p_role: role,
      p_invite_code: inviteOnly ? inviteCode : "", p_now: Date.now(),
    }))) as number[];
    uid = Number(data[0]);
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.includes("invite_used")) return fail(res, 400, "邀请码无效或已被使用");
    throw e;
  }
  const user = (await getUserById(uid))!;
  setSessionCookie(req, res, await createSession(req, user.id));
  ok(res, { user: publicUser(user, true) });
}));

app.post("/api/auth/login", rateLimit(30, 60_000, "login"), ah(async (req, res) => {
  if (!(await needTicket(req, res))) return;
  const account = String(req.body?.account || "").trim();
  const password = String(req.body?.password || "");
  if (!account || !password) return fail(res, 400, "请输入账号或密码");
  const user = account.includes("@") ? await getUserByEmail(account.toLowerCase()) : await getUserByUsername(account);
  if (!user || !verifyPassword(password, user.password_hash)) return fail(res, 401, "账号或密码不正确");
  if (user.status !== "active") return fail(res, 403, "账号已被禁用，请联系管理员");
  setSessionCookie(req, res, await createSession(req, user.id));
  ok(res, { user: publicUser(user, true) });
}));

app.post("/api/auth/logout", ah(async (req, res) => { await destroySession(req); clearSessionCookie(req, res); ok(res); }));

app.post("/api/auth/reset-password", rateLimit(20, 60_000, "reset"), ah(async (req, res) => {
  if (!(await needTicket(req, res))) return;
  const email = String(req.body?.email || "").trim().toLowerCase();
  const code = String(req.body?.code || "").trim();
  const password = String(req.body?.password || "");
  if (!EMAIL_RE.test(email)) return fail(res, 400, "邮箱格式不正确");
  if (!code) return fail(res, 400, "请输入邮箱验证码");
  const pwIssue = passwordIssue(password);
  if (pwIssue) return fail(res, 400, pwIssue);
  const user = await getUserByEmail(email);
  // 与发码口径一致：统一报错，不泄漏账号存在性
  if (!user || !(await verifyEmailCode(email, "reset", code))) return fail(res, 400, "邮箱验证码错误或已过期");
  await must(getDb().from("users").update({ password_hash: hashPassword(password) }).eq("id", user.id));
  await destroyAllSessions(user.id);
  ok(res);
}));

app.get("/api/auth/me", ah(async (req, res) => {
  const u = await getSessionUser(req);
  if (!u) return fail(res, 401, "未登录");
  ok(res, { user: publicUser(u, true) });
}));

// ---------- OAuth ----------
async function callbackUri(req: Request, p: Provider): Promise<string> {
  return `${await siteOrigin(req)}/api/auth/oauth/${p}/callback`;
}

// OAuth 错误页：给可操作的中文指引（替代原来含糊的 alert 跳回首页）。
// 真实环境最常见的失败是 GitHub 回来的 error=redirect_uri_mismatch —— 把「我们实际发出去的
// redirect_uri」原样展示出来，管理员才能逐字核对平台侧的配置。
const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
async function oauthErrorPage(res: Response, title: string, lines: string[]) {
  const name = escAttr(await getSetting("site_name", "己素"));
  const body = lines.map((l) => `<p>${l}</p>`).join("");
  res.status(400).type("html").send(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${title} - ${name}</title>` +
    `<style>body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f6f3ec;color:#36332c;margin:0;padding:32px 16px}` +
    `.card{max-width:640px;margin:0 auto;background:#fffdf8;border:1px solid #e6e0cf;border-radius:12px;padding:28px 24px}` +
    `h1{font-size:19px;margin:0 0 12px}.card p{font-size:14px;line-height:1.8;margin:8px 0}` +
    `code{background:#f1ecdf;padding:2px 8px;border-radius:6px;font-size:13px;word-break:break-all}` +
    `ol{font-size:14px;line-height:2;padding-left:22px;margin:8px 0}` +
    `.home{display:inline-block;margin-top:16px;background:#1a73e8;color:#fff;text-decoration:none;padding:10px 28px;border-radius:7px;font-size:15px}` +
    `.muted{color:#8a8375;font-size:12px}</style></head><body><div class="card"><h1>${title}</h1>${body}` +
    `<a class="home" href="/">返回首页</a></div></body></html>`
  );
}
app.get("/api/auth/oauth/:provider/start", ah(async (req, res) => {
  const p = req.params.provider as Provider;
  if (!PROVIDERS.includes(p)) return fail(res, 404, "不支持的第三方登录");
  const cfg = await getProviderConfig(p);
  if (!cfg.enabled) return fail(res, 400, "该第三方登录未配置或未启用");
  const me = await getSessionUser(req);
  const bind = req.query.bind === "1" && me ? me.id : 0;
  const state = signPayload({ p, bind, t: Date.now() });
  const uri = await callbackUri(req, p);
  console.log(`[oauth] start provider=${p} bind=${bind} redirect_uri=${uri}`);
  res.redirect(authorizeUrl(p, cfg, uri, state));
}));
app.get("/api/auth/oauth/:provider/callback", ah(async (req, res) => {
  const p = req.params.provider as Provider;
  if (!PROVIDERS.includes(p)) return oauthErrorPage(res, "第三方登录失败", ["不支持的第三方登录。"]);
  const uri = await callbackUri(req, p);
  // 平台侧直接返回的错误（如 GitHub 的 redirect_uri_mismatch）：优先处理，别再报「授权被取消」
  const perr = String(req.query.error || "");
  if (perr) {
    const desc = String(req.query.error_description || "");
    console.log(`[oauth] provider error provider=${p} error=${perr} desc=${desc.slice(0, 200)} redirect_uri=${uri}`);
    if (perr === "redirect_uri_mismatch") {
      const plat = p === "github" ? "GitHub" : "QQ 互联";
      const step1 = plat === "GitHub"
        ? "GitHub 应用 → Settings → 左侧「Authorization callback URL」，必须与上面地址<b>逐字一致</b>（注意 http/https、域名、末尾斜杠、多余空格）。"
        : "QQ 互联 → 应用管理 → 你的网站应用：①「<b>网站回调域</b>」只填域名（如 jisu.cn），必须与上面回调地址的域名一致；② 回调地址本身<b>逐字一致</b>（注意 http/https、末尾斜杠、多余空格）。";
      return oauthErrorPage(res, "第三方登录失败", [
        `${plat} 拒绝了本次登录：<b>回调地址不匹配</b>（redirect_uri_mismatch）。`,
        `我们发给 ${plat} 的回调地址是：<br><code>${escAttr(uri)}</code>`,
        `请逐字核对以下两处：<ol><li>${step1}</li>` +
        `<li>本站 管理后台 → 站点设置 →「站点地址」：留空则按访问域名推导；若反向代理未透传协议可能推导错误，可直接填写 <code>https://你的域名</code>。</li></ol>`,
        `<span class="muted">详细原因已记入服务端日志（docker logs 搜 [oauth]）。核对无误后回到登录页重新发起。</span>`,
      ]);
    }
    if (perr === "access_denied") {
      return oauthErrorPage(res, "已取消授权", ["你在平台授权页点了取消，没有完成授权。", "如需使用第三方登录，请回到登录页重新发起。"]);
    }
    const qqHint = p === "qq" && /invalid_client|100008|illegal/i.test(perr + desc)
      ? "QQ 侧认为 App ID 非法：请检查后台填的是 connect.qq.com 网站应用的<b>纯数字 App ID</b>（别带空格、别和 App Key 搞混），且应用处于可用状态。"
      : "";
    return oauthErrorPage(res, "第三方登录失败", [`平台返回错误：<code>${escAttr(perr)}</code>${desc ? `（${escAttr(desc).slice(0, 200)}）` : ""}。`, qqHint, "请回到登录页重试；多次失败请联系管理员（日志搜 [oauth]）。"].filter(Boolean));
  }
  const state = verifyPayload<{ p: string; bind: number; t: number }>(String(req.query.state || ""));
  if (!state || state.p !== p || Date.now() - state.t > 10 * 60_000) {
    console.log(`[oauth] bad state provider=${p} hasState=${!!req.query.state}`);
    return oauthErrorPage(res, "授权链接无效", ["授权链接已过期或无效（超过 10 分钟，或被重复使用）。", "请回到登录页重新发起第三方登录。"]);
  }
  const code = String(req.query.code || "");
  if (!code) return oauthErrorPage(res, "未取得授权码", ["平台没有返回授权码，可能在授权页点了取消。", "请回到登录页重试。"]);
  const cfg = await getProviderConfig(p);
  if (!cfg.enabled) return oauthErrorPage(res, "第三方登录失败", ["该第三方登录未配置或未启用。"]);
  try {
    const profile = await exchangeProfile(p, cfg, code, await callbackUri(req, p));
    const existing = (await must(
      getDb().from("oauth_accounts").select("user_id").eq("provider", p).eq("openid", profile.openid).maybeSingle(),
    )) as { user_id: number } | null;
    let user: UserRow | undefined;
    if (state.bind) {
      user = await getUserById(state.bind);
      if (!user) return oauthErrorPage(res, "绑定失败", ["发起绑定时的登录状态已失效。", "请重新登录后再到用户中心绑定第三方账号。"]);
      if (existing && existing.user_id !== user.id) return oauthErrorPage(res, "绑定失败", ["这个第三方账号已经绑定了其他用户。", "如需换绑，请先解绑原账号。"]);
      if (!existing) {
        await must(getDb().from("oauth_accounts").insert({
          user_id: user.id, provider: p, openid: profile.openid, unionid: profile.unionid,
          provider_nickname: profile.nickname, provider_avatar: profile.avatar, created_at: Date.now(),
        }));
      }
      return res.redirect("/#me/accounts");
    }
    if (existing) {
      user = await getUserById(existing.user_id);
      if (!user) return oauthErrorPage(res, "第三方登录失败", ["关联的用户账号不存在。"]);
    } else {
      // 自动建号：生成唯一用户名，不卡首次进入
      const base = (p === "github" ? "gh_" : "qq_") + (profile.nickname || profile.openid).replace(/[^A-Za-z0-9_一-龥]/g, "").slice(0, 16);
      let username = base || (p === "github" ? "gh_user" : "qq_user");
      let n = 1;
      while (await getUserByUsername(username)) username = `${base}${n++}`;
      const usersExist = ((await must(getDb().from("users").select("id").limit(1))) as { id: number }[]).length > 0;
      const emailLower = profile.email ? profile.email.toLowerCase() : "";
      const email = emailLower && !(await getUserByEmail(emailLower)) ? emailLower : null;
      user = (await must(
        getDb().from("users").insert({
          username, email, password_hash: null, nickname: profile.nickname || username,
          avatar: profile.avatar || "", signature: "", role: usersExist ? "user" : "admin", created_at: Date.now(),
        }).select("*").single(),
      )) as UserRow;
      await must(getDb().from("oauth_accounts").insert({
        user_id: user.id, provider: p, openid: profile.openid, unionid: profile.unionid,
        provider_nickname: profile.nickname, provider_avatar: profile.avatar, created_at: Date.now(),
      }));
    }
    if (user.status !== "active") return oauthErrorPage(res, "账号已被禁用", ["该账号已被管理员禁用，请联系管理员。"]);
    setSessionCookie(req, res, await createSession(req, user.id));
    console.log(`[oauth] ok provider=${p} user=${user.id} bind=${state.bind ? 1 : 0}`);
    return res.redirect("/?oauth=ok");
  } catch (e) {
    const emsg = (e as Error).message || "第三方登录失败";
    console.log(`[oauth] callback failed provider=${p} msg=${emsg.slice(0, 300)}`);
    const net = /fetch failed|timeout|ECONN|ENOTFOUND|network/i.test(emsg);
    const netHint = () => net ? "疑似服务器无法访问平台接口，请确认服务器网络可达 " + (p === "github" ? "github.com / api.github.com。" : "graph.qq.com。") : "";
    return oauthErrorPage(res, "第三方登录失败", [`${escAttr(emsg).slice(0, 400)}。`, netHint(), "请回到登录页重试；多次失败请联系管理员（日志搜 [oauth]）。"].filter(Boolean));
  }
}));

// ---------- 上传：笔记内图片/视频直传图床 ----------
// 旧的 POST /api/upload（multer 磁盘落盘 + /uploads 静态挂载）已删：
// 云函数无持久磁盘，落盘不可用。笔记媒体走浏览器直传图床三步：
// 1) POST /api/upload/token 换一次性 token；2) 浏览器直传图床；
// 3) POST /api/upload/complete 回本站登记（写 media 行 + 图床画廊记录）。
// 头像与 Logo 改走 EdgeOne Blob（见本节后半部分）。
app.post("/api/upload/token", requireAuth, ah(async (req, res) => {
  const token = signUploadToken(authedUser(req).id);
  if (!token) return fail(res, 503, "图床服务端 token 未配置（IMGBED_SERVICE_TOKEN），无法签发上传 token");
  ok(res, { token, uploadUrl: IMGBED_UPLOAD_URL, expiresIn: UPLOAD_TOKEN_TTL_SEC });
}));
app.post("/api/upload/complete", requireAuth, ah(async (req, res) => {
  const b = req.body || {};
  const url = String(b.url || "");
  const path = String(b.path || "");
  if (!url.startsWith(IMGBED_F_PREFIX)) return fail(res, 400, "url 不是有效的图床直链");
  if (!path) return fail(res, 400, "缺少 path");
  const u = authedUser(req);
  const recordId = randomBytes(8).toString("hex");
  const name = String(b.name || path.split("/").pop() || "file").slice(0, 120);
  const size = Number.isFinite(Number(b.size)) ? Math.floor(Number(b.size)) : 0;
  await must(getDb().from("media").insert({
    user_id: u.id, filename: name, path, mime: String(b.type || ""),
    size, created_at: Date.now(), imgbed_record_id: recordId,
  }));
  // 画廊记录失败只记日志，不阻断返回（media 行已落库，孤儿清理仍可按 recordId 删记录）
  const thumb = String(b.thumbnailUrl || "");
  await saveImageRecord({
    id: recordId, name, url, ...(thumb ? { thumbnailUrl: thumb } : {}),
    size, type: String(b.type || ""), isVideo: b.isVideo === true, createdAt: Date.now(),
  });
  ok(res, { url });
}));

// ---------- 头像与 Logo：EdgeOne Blob ----------
// 只收图片，大小沿用原头像限制（5MB）；multipart 字段名与原来一致（"file"）。
// getStore 只在请求处理里懒创建：普通 Node 下无 Pages 凭据会直接抛错，
// 抓到就返回 503 并写明原因；应用启动与 import 绝不能调它。
const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
const BLOB_STORE_NAME = "notepro-media";
const BLOB_CACHE_CONTROL = "public, max-age=31536000, immutable";
const ALLOWED_IMG: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AVATAR_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMG[file.mimetype]) cb(null, true);
    else cb(new Error("仅支持 PNG/JPG/GIF/WebP 图片"));
  },
});
// Blob 不可用时抛出的错统一转 503（本地 node / 未配 Blob 凭据时可预期）
class BlobUnavailableError extends Error {}
function blobStore() {
  try {
    return getStore(BLOB_STORE_NAME);
  } catch (e) {
    throw new BlobUnavailableError(`Blob 存储不可用：${(e as Error).message}`);
  }
}
const uploadErr = (err: unknown, _req: Request, res: Response, next: (e?: unknown) => void) => {
  if (!err) return next();
  if (err instanceof BlobUnavailableError) return fail(res, 503, err.message);
  return fail(res, 400, (err as Error).message || "上传失败");
};
const AVATAR_PREFIX = "/api/blob/avatars/";
const LOGO_PREFIX = "/api/blob/site/";
const blobKeyOf = (value: string, prefix: string): string | null =>
  value.startsWith(prefix) ? value.slice(prefix.length) : null;
// Buffer（可能来自池化内存）转精确的 ArrayBuffer：Blob 的 set 不接受 Buffer 类型
const toArrayBuffer = (buf: Buffer): ArrayBuffer =>
  buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
async function deleteBlobQuietly(key: string): Promise<void> {
  try { await blobStore().delete(key); } catch (e) { console.warn(`[blob] 删除旧文件失败 ${key}：${(e as Error).message}`); }
}
app.post("/api/me/avatar", requireAuth, imageUpload.single("file"), uploadErr, ah(async (req, res) => {
  if (!req.file) return fail(res, 400, "未收到文件");
  const u = authedUser(req);
  const ext = ALLOWED_IMG[req.file.mimetype] || "png";
  const file = `${u.id}-${Date.now()}.${ext}`;
  const me = await getUserById(u.id);
  const oldKey = me?.avatar ? blobKeyOf(me.avatar, AVATAR_PREFIX) : null;
  await blobStore().set(`avatars/${file}`, toArrayBuffer(req.file.buffer), { cacheControl: BLOB_CACHE_CONTROL });
  await must(getDb().from("users").update({ avatar: `${AVATAR_PREFIX}${file}` }).eq("id", u.id));
  if (oldKey && oldKey !== file) await deleteBlobQuietly(`avatars/${oldKey}`);
  ok(res, { path: `${AVATAR_PREFIX}${file}`, url: `${AVATAR_PREFIX}${file}`, size: req.file.size });
}));
app.post("/api/admin/logo", requireAdmin, imageUpload.single("file"), uploadErr, ah(async (req, res) => {
  if (!req.file) return fail(res, 400, "未收到文件");
  const ext = ALLOWED_IMG[req.file.mimetype] || "png";
  const file = `logo.${ext}`;
  const oldLogo = await getSetting("site_logo", "");
  const oldKey = blobKeyOf(oldLogo, LOGO_PREFIX);
  await blobStore().set(`site/${file}`, toArrayBuffer(req.file.buffer), { cacheControl: BLOB_CACHE_CONTROL });
  await setSetting("site_logo", `${LOGO_PREFIX}${file}`);
  if (oldKey && oldKey !== file) await deleteBlobQuietly(`site/${oldKey}`);
  ok(res, { path: `${LOGO_PREFIX}${file}`, url: `${LOGO_PREFIX}${file}`, size: req.file.size });
}));

// Blob 回读：按扩展名设 Content-Type（不依赖 set 时的 contentType，类型里没有）；
// Cache-Control 按存入时的值回（getMetadata 拿不到时回退到存入时的常量）；key 不存在返回 404。
const BLOB_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
async function serveBlob(req: Request, res: Response, dir: "avatars" | "site"): Promise<void> {
  const file = String(req.params.file || "");
  if (!file || file.includes("/") || file.includes("\\") || file.includes("..")) { fail(res, 400, "文件路径无效"); return; }
  let store;
  try {
    store = blobStore();
  } catch (e) {
    if (e instanceof BlobUnavailableError) { fail(res, 503, e.message); return; }
    throw e;
  }
  let buf: ArrayBuffer | null;
  try {
    buf = await store.get(`${dir}/${file}`, { type: "arrayBuffer" });
  } catch (e) {
    fail(res, 503, `Blob 存储不可用：${(e as Error).message}`);
    return;
  }
  if (!buf) { fail(res, 404, "文件不存在"); return; }
  let cacheControl = BLOB_CACHE_CONTROL;
  try {
    const meta = await store.getMetadata(`${dir}/${file}`);
    if (meta?.cacheControl) cacheControl = meta.cacheControl;
  } catch { /* 元数据拿不到就用存入时的常量 */ }
  const ext = file.split(".").pop()?.toLowerCase() || "";
  res.status(200)
    .set("Content-Type", BLOB_MIME[ext] || "application/octet-stream")
    .set("Cache-Control", cacheControl)
    .end(Buffer.from(buf));
}
app.get("/api/blob/avatars/:file", ah(async (req, res) => { await serveBlob(req, res, "avatars"); }));
app.get("/api/blob/site/:file", ah(async (req, res) => { await serveBlob(req, res, "site"); }));


// ---------- 用户中心 ----------
app.patch("/api/me/profile", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const nickname = String(req.body?.nickname ?? u.nickname).trim().slice(0, 32);
  const signature = String(req.body?.signature ?? u.signature).trim().slice(0, 120);
  if (!nickname) return fail(res, 400, "昵称不能为空");
  await must(getDb().from("users").update({ nickname, signature }).eq("id", u.id));
  ok(res, { user: publicUser((await getUserById(u.id))!, true) });
}));

app.post("/api/me/send-bind-code", requireAuth, rateLimit(20, 60_000, "bindcode"), ah(async (req, res) => {
  if (!(await needTicket(req, res))) return;
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return fail(res, 400, "邮箱格式不正确");
  const other = await getUserByEmail(email);
  if (other && other.id !== authedUser(req).id) return fail(res, 409, "该邮箱已被其他账号绑定");
  const r = await sendEmailCode(email, "bind");
  return r.ok ? ok(res) : fail(res, 429, r.error || "发送失败");
}));
app.post("/api/me/bind-email", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const email = String(req.body?.email || "").trim().toLowerCase();
  const code = String(req.body?.code || "").trim();
  const currentPassword = String(req.body?.currentPassword || "");
  if (!EMAIL_RE.test(email)) return fail(res, 400, "邮箱格式不正确");
  // 已有密码的账号换绑邮箱必须验证当前密码（防会话被盗后改绑邮箱再重置密码）
  if (u.password_hash && !verifyPassword(currentPassword, u.password_hash)) {
    return fail(res, 400, "当前密码不正确");
  }
  const other = await getUserByEmail(email);
  if (other && other.id !== u.id) return fail(res, 409, "该邮箱已被其他账号绑定");
  if (!(await verifyEmailCode(email, "bind", code))) return fail(res, 400, "邮箱验证码错误或已过期");
  const oldEmail = u.email;
  await must(getDb().from("users").update({ email }).eq("id", u.id));
  // 换绑成功后：向旧邮箱发一封安全通知（失败不影响主流程）
  if (oldEmail && oldEmail !== email) {
    const site = (await getSetting("site_name", "己素")) || "己素";
    const t = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
    void sendMail(oldEmail, `${site} · 邮箱换绑通知`,
      `你的 ${site} 账号（@${u.username}）的绑定邮箱已于 ${t} 更换为 ${maskEmail(email)}。如非本人操作，请立即登录并修改密码。`,
    ).catch(() => undefined);
  }
  // 换绑后让其他会话失效，降低会话被盗后的持续风险
  await destroyOtherSessions(u.id, req);
  ok(res, { user: publicUser((await getUserById(u.id))!, true) });
}));

app.post("/api/me/send-changepw-code", requireAuth, rateLimit(20, 60_000, "changepw"), ah(async (req, res) => {
  if (!(await needTicket(req, res))) return;
  const u = authedUser(req);
  if (!u.email) return fail(res, 400, "尚未绑定邮箱，请先绑定邮箱");
  const r = await sendEmailCode(u.email, "changepw");
  return r.ok ? ok(res, { emailMasked: maskEmail(u.email) }) : fail(res, 429, r.error || "发送失败");
}));
app.post("/api/me/change-password", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const code = String(req.body?.code || "").trim();
  const password = String(req.body?.newPassword || "");
  const currentPassword = String(req.body?.currentPassword || "");
  if (!u.email) return fail(res, 400, "尚未绑定邮箱，请先绑定邮箱");
  const pwIssue = passwordIssue(password);
  if (pwIssue) return fail(res, 400, pwIssue);
  // 已有密码：必须验证当前密码；OAuth 无密码账号走「已登录 + 邮箱验证码」分支
  if (u.password_hash) {
    if (!verifyPassword(currentPassword, u.password_hash)) return fail(res, 400, "当前密码不正确");
  }
  if (!(await verifyEmailCode(u.email, "changepw", code))) return fail(res, 400, "邮箱验证码错误或已过期");
  await must(getDb().from("users").update({ password_hash: hashPassword(password) }).eq("id", u.id));
  await destroyOtherSessions(u.id, req);
  ok(res);
}));

// 数据导出：本人笔记、评论、私信、通知等（JSON 下载）
app.get("/api/me/export", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const [notes, comments, notifs] = await Promise.all([
    must(getDb().from("notes").select("*").eq("user_id", u.id)),
    must(getDb().from("comments").select("*").eq("user_id", u.id)),
    must(getDb().from("notifications").select("*").eq("user_id", u.id)),
  ]);
  const threads = (await must(getDb().from("dm_threads").select("*"))) as { id: number; user_a: number; user_b: number }[];
  const myThreadIds = threads.filter((t) => t.user_a === u.id || t.user_b === u.id).map((t) => t.id);
  const dms = myThreadIds.length
    ? await must(getDb().from("dm_messages").select("*").in("thread_id", myThreadIds))
    : [];
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="notepro-export-${u.username}.json"`);
  res.send(JSON.stringify({
    exportedAt: Date.now(),
    user: publicUser(u, true),
    notes, comments, notifications: notifs, dmMessages: dms,
  }, null, 2));
}));

// 账号注销：验证当前密码（无密码账号需提供邮箱验证码），级联清理本人数据
app.post("/api/me/delete", requireAuth, rateLimit(10, 60_000, "self-delete"), ah(async (req, res) => {
  const u = authedUser(req);
  const currentPassword = String(req.body?.currentPassword || "");
  const code = String(req.body?.code || "").trim();
  if (u.role === "admin") {
    const admins = (await must(getDb().from("users").select("id").eq("role", "admin").limit(2))) as { id: number }[];
    if (admins.length <= 1) return fail(res, 400, "你是唯一的管理员，请先设置其他管理员再注销");
  }
  if (u.password_hash) {
    if (!verifyPassword(currentPassword, u.password_hash)) return fail(res, 400, "当前密码不正确");
  } else {
    if (!u.email || !(await verifyEmailCode(u.email, "reset", code))) return fail(res, 400, "邮箱验证码错误或已过期");
  }
  const userNotes = (await must(getDb().from("notes").select("id,content").eq("user_id", u.id))) as { id: number; content: string }[];
  const noteIds = userNotes.map((n) => n.id);
  const noteImgUrls = userNotes.flatMap((n) => imgbedUrlsOf(n.content));
  if (noteIds.length) await must(getDb().from("comments").delete().in("note_id", noteIds));
  await must(getDb().from("comments").delete().eq("user_id", u.id));
  await must(getDb().from("notifications").delete().eq("user_id", u.id));
  await must(getDb().from("notifications").delete().eq("actor_id", u.id));
  await must(getDb().from("notes").delete().eq("user_id", u.id));
  const threads = (await must(getDb().from("dm_threads").select("id,user_a,user_b"))) as { id: number; user_a: number; user_b: number }[];
  const threadIds = threads.filter((t) => t.user_a === u.id || t.user_b === u.id).map((t) => t.id);
  if (threadIds.length) {
    await must(getDb().from("dm_messages").delete().in("thread_id", threadIds));
    await must(getDb().from("dm_threads").delete().in("id", threadIds));
  }
  await must(getDb().from("dm_messages").delete().eq("sender_id", u.id));
  await must(getDb().from("oauth_accounts").delete().eq("user_id", u.id));
  await must(getDb().from("sessions").delete().eq("user_id", u.id));
  await must(getDb().from("sso_codes").delete().eq("user_id", u.id));
  if (u.email) await must(getDb().from("email_codes").delete().eq("email", u.email));
  await must(getDb().from("invite_codes").update({ used_by: null }).eq("used_by", u.id));
  const files = (await must(getDb().from("media").select("path").eq("user_id", u.id))) as { path: string }[];
  await must(getDb().from("users").delete().eq("id", u.id));
  const imgbedUrls = files.map((f) => f.path).filter((p) => p && !p.startsWith("/") && !p.startsWith("http")).map((p) => `${IMGBED_F_PREFIX}${p}`);
  if (imgbedUrls.length) await deleteImgbedFiles(imgbedUrls);
  const avatarKey = u.avatar ? blobKeyOf(u.avatar, AVATAR_PREFIX) : null;
  if (avatarKey) await deleteBlobQuietly(`avatars/${avatarKey}`);
  await must(getDb().from("media").delete().eq("user_id", u.id));
  if (noteImgUrls.length) await cleanupOrphanedImages(noteImgUrls);
  clearSessionCookie(req, res);
  ok(res);
}));

app.get("/api/me/oauth", requireAuth, ah(async (req, res) => {
  const rows = (await must(
    getDb().from("oauth_accounts").select("provider,provider_nickname,provider_avatar,created_at").eq("user_id", authedUser(req).id),
  )) as { provider: string; provider_nickname: string; provider_avatar: string; created_at: number }[];
  ok(res, { bound: rows });
}));
app.delete("/api/me/oauth/:provider", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const p = req.params.provider as Provider;
  if (!PROVIDERS.includes(p)) return fail(res, 404, "不支持的第三方");
  const binds = (await must(getDb().from("oauth_accounts").select("id").eq("user_id", u.id))) as { id: number }[];
  if (!u.password_hash && binds.length <= 1) return fail(res, 400, "这是你唯一的登录方式，请先设置邮箱与密码再解绑");
  await must(getDb().from("oauth_accounts").delete().eq("user_id", u.id).eq("provider", p));
  ok(res);
}));

app.get("/api/me/sessions", requireAuth, ah(async (req, res) => {
  const token = parseCookies(req)["np_session"] || "";
  const rows = (await must(
    getDb().from("sessions").select("id,ua,ip,created_at")
      .eq("user_id", authedUser(req).id).gt("expires_at", Date.now())
      .order("id", { ascending: false }),
  )) as { id: number; ua: string; ip: string; created_at: number }[];
  const mine = token
    ? (await must(getDb().from("sessions").select("id").eq("token_hash", sha256(token)).maybeSingle())) as { id: number } | null
    : null;
  ok(res, { sessions: rows.map((r) => ({ ...r, current: mine?.id === r.id })) });
}));
app.delete("/api/me/sessions/:id", requireAuth, ah(async (req, res) => {
  await must(getDb().from("sessions").delete().eq("id", Number(req.params.id)).eq("user_id", authedUser(req).id));
  ok(res);
}));
app.post("/api/me/sessions/others", requireAuth, ah(async (req, res) => { await destroyOtherSessions(authedUser(req).id, req); ok(res); }));

// ---------- 笔记 ----------
async function commentCounts(ids: number[]): Promise<Map<number, number>> {
  if (!ids.length) return new Map();
  const rows = (await must(getDb().rpc("np_comment_counts", { p_note_ids: ids }))) as { note_id: number; cnt: number }[];
  return new Map(rows.map((r) => [Number(r.note_id), Number(r.cnt)]));
}
function noteJson(n: NoteRow, author?: UserRow, commentCount = 0) {
  return {
    id: n.id, userId: n.user_id, title: n.title, content: n.content,
    tags: JSON.parse(n.tags || "[]") as string[],
    weather: n.weather, location: n.location, visibility: n.visibility,
    pinned: !!n.pinned, archived: !!n.archived, createdAt: n.created_at, updatedAt: n.updated_at,
    viewCount: n.view_count || 0,
    allowComments: n.allow_comments !== 0,
    expiresAt: n.expires_at || null,
    commentCount,
    author: author ? { id: author.id, username: author.username, nickname: author.nickname || author.username, avatar: author.avatar } : null,
  };
}
// 批量取作者 + 评论数，避免列表页逐篇查库（作者一次 in 查询，评论数一次 rpc；两者并行）
async function notesJson(rows: NoteRow[], withAuthor = true) {
  const [users, counts] = await Promise.all([
    (async (): Promise<UserRow[]> => {
      if (!withAuthor || !rows.length) return [];
      return (await must(getDb().from("users").select("*").in("id", [...new Set(rows.map((n) => n.user_id))]))) as UserRow[];
    })(),
    commentCounts(rows.map((n) => n.id)),
  ]);
  const authors = new Map(users.map((u) => [u.id, u]));
  return rows.map((n) => noteJson(n, withAuthor ? authors.get(n.user_id) : undefined, counts.get(n.id) ?? 0));
}
// 到期即失效：读路径一律过滤已过期笔记，不等清理任务删行（清理仍负责删行+图片）
const isExpiredNote = (n: { expires_at: number | null }) => !!n.expires_at && n.expires_at <= Date.now();

// 访问判定：ok 可读；login_required 仅因未登录被挡（登录可见笔记，给前端引导登录）；denied 一律按不存在处理
async function noteAccess(req: Request, n: NoteRow): Promise<"ok" | "login_required" | "denied"> {
  if (isExpiredNote(n)) return "denied";
  const author = await getUserById(n.user_id);
  if (!author || author.status !== "active") return "denied";
  if (n.visibility === "public" && !n.archived) return "ok";
  const me = await getSessionUser(req);
  if (!me) return n.visibility === "login" && !n.archived ? "login_required" : "denied";
  if (n.visibility === "login" && !n.archived) return "ok";
  return me.id === n.user_id || me.role === "admin" ? "ok" : "denied";
}
async function visibleNote(req: Request, n: NoteRow): Promise<boolean> {
  return (await noteAccess(req, n)) === "ok";
}

app.get("/api/notes", ah(async (req, res) => {
  // 到期清理顺带跑一次（fire-and-forget；无 PG 凭据时静默失败，不阻塞列表）
  void runExpiryCleanup().catch((e) => console.error("[expiry] failed:", (e as Error).message));
  const me = await getSessionUser(req);
  const mine = req.query.mine === "1";
  const tag = String(req.query.tag || "");
  const q = String(req.query.q || "").trim();
  const date = String(req.query.date || "");
  const page = Math.max(1, Number(req.query.page || 1));
  const size = Math.min(50, Math.max(1, Number(req.query.size || 20)));
  if (mine && !me) return fail(res, 401, "请先登录");
  // 过滤 + 分页 + 总数一次 rpc 解决（builder 没有 or/join/count，见 np_list_notes）
  const rows = (await must(getDb().rpc("np_list_notes", {
    p_user_id: mine ? me!.id : null,
    p_viewer_id: me ? me.id : null,
    p_tag_like: tag ? `%"${escapeLike(tag)}"%` : "",
    p_q_like: q ? `%${escapeLike(q)}%` : "",
    p_date: date,
    p_tz: localTz(),
    p_limit: size,
    p_offset: (page - 1) * size,
  }))) as (NoteRow & { total: number })[];
  const total = rows.length ? Number(rows[0].total) : 0;
  // 未登录：登录可见的笔记只露个卡片（作者/时间），标题/正文/标签/天气位置一律抹掉，点卡片上的提示再登录
  const notes = (await notesJson(rows)).map((n) =>
    !me && n.visibility === "login"
      ? { ...n, title: "", content: "", tags: [] as string[], weather: "", location: "", gated: true }
      : n,
  );
  ok(res, { notes, total, page, size });
}));
app.get("/api/notes/:id", ah(async (req, res) => {
  // 到期清理顺带跑一次（fire-and-forget；无 PG 凭据时静默失败，不阻塞详情）
  void runExpiryCleanup().catch((e) => console.error("[expiry] failed:", (e as Error).message));
  const n = (await must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle())) as NoteRow | null;
  const acc = n ? await noteAccess(req, n) : "denied";
  if (!n || acc === "denied") return fail(res, 404, "笔记不存在或不可见");
  if (acc === "login_required") return fail(res, 403, "这篇笔记仅登录用户可见", "login_required");
  // 真实渲染才计数：详情页请求带 ?view=1（编辑器等内部读取不带，不计入）
  if (req.query.view === "1") bumpViews(req, n.id);
  ok(res, { note: (await notesJson([n]))[0] });
}));

// ---------- 浏览计数（只计数不追踪身份：不存 IP/UA/访客列表） ----------
// 口径：详情真实渲染一次 +1；不去重刷新与爬虫，数据仅作趋势参考
function bumpViews(req: Request, noteId: number) {
  try {
    const t = new Date();
    const day = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    // 同一 (笔记, IP 哈希, 天) 只计一次；只存哈希，不存原始 IP
    const ipHash = sha256(`view|${req.ip || ""}|${day}`).slice(0, 32);
    void must(getDb().rpc("np_bump_views", { p_note_id: noteId, p_day: day, p_ip_hash: ipHash })).catch(() => { /* ignore */ });
  } catch { /* ignore */ }
}

// ---------- 公开笔记只读（供真实路径 /n/<id> 与 sitemap；私密/归档/删除一律 404） ----------
app.get("/api/public/notes/:id", ah(async (req, res) => {
  const n = (await must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle())) as NoteRow | null;
  const author = n ? await getUserById(n.user_id) : undefined;
  if (!n || isExpiredNote(n) || n.visibility !== "public" || n.archived || !author || author.status !== "active") {
    return fail(res, 404, "笔记不存在或不可见");
  }
  if (req.query.view === "1") bumpViews(req, n.id);
  ok(res, { note: (await notesJson([n]))[0] });
}));

// ---------- RSS 订阅（公开笔记最新 50 篇） ----------
app.get(["/rss.xml", "/api/rss.xml"], ah(async (req, res) => {
  // 三个查询互不依赖，并行发起
  const [origin, s, rows] = await Promise.all([
    siteOrigin(req),
    sitePayload(),
    must(
      getDb().from("notes").select("id,user_id,title,content,tags,created_at,updated_at,expires_at,visibility,archived")
        .eq("visibility", "public").eq("archived", 0).order("created_at", { ascending: false }).limit(60),
    ) as Promise<{ id: number; user_id: number; title: string; content: string; tags: string; created_at: number; updated_at: number; expires_at: number | null }[]>,
  ]);
  const live = rows.filter((r) => !isExpiredNote(r)).slice(0, 50);
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const items = live.map((n) => {
    const link = `${origin}/n/${n.id}`;
    const title = esc(n.title || n.content.slice(0, 30).replace(/\s+/g, " "));
    return `    <item>\n      <title>${title}</title>\n      <link>${esc(link)}</link>\n      <guid isPermaLink="true">${esc(link)}</guid>\n      <pubDate>${new Date(n.created_at).toUTCString()}</pubDate>\n      <description>${esc(n.content.slice(0, 500))}</description>\n    </item>`;
  }).join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel>\n    <title>${esc(s.name)}</title>\n    <link>${esc(origin)}</link>\n    <description>${esc(s.description)}</description>\n    <language>zh-CN</language>\n${items}\n</channel></rss>`;
  res.type("text/xml; charset=utf-8").set("Content-Disposition", "inline").set("Cache-Control", "public, max-age=600, s-maxage=600").send(xml);
}));

// ---------- sitemap / robots ----------
app.get(["/sitemap.xml", "/api/sitemap.xml"], ah(async (req, res) => {
  const origin = await siteOrigin(req);
  const rows = (await must(
    getDb().from("notes").select("id,user_id,updated_at,expires_at")
      .eq("visibility", "public").eq("archived", 0)
      .order("updated_at", { ascending: false }),
  )) as { id: number; user_id: number; updated_at: number; expires_at: number | null }[];
  // builder 没有 join：作者状态在 JS 里拼（只取涉及到的用户）；已过期的一并滤掉
  const live = rows.filter((r) => !isExpiredNote(r));
  const uids = [...new Set(live.map((r) => r.user_id))];
  const active = uids.length
    ? new Set(((await must(getDb().from("users").select("id").in("id", uids).eq("status", "active"))) as { id: number }[]).map((u) => u.id))
    : new Set<number>();
  const home = `  <url><loc>${escAttr(`${origin}/`)}</loc></url>`;
  const noteUrls = live.filter((r) => active.has(r.user_id)).map((r) => {
    const d = new Date(r.updated_at);
    const lastmod = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return `  <url><loc>${escAttr(`${origin}/n/${r.id}`)}</loc><lastmod>${lastmod}</lastmod></url>`;
  }).join("\n");
  const urls = noteUrls ? `${home}\n${noteUrls}` : home;
  res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`);
}));
app.get(["/robots.txt", "/api/robots.txt"], ah(async (req, res) => {
  res.type("text/plain").send(
    `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /s/\nDisallow: /me\nDisallow: /dm\nDisallow: /edit\nDisallow: /admin\nSitemap: ${await siteOrigin(req)}/sitemap.xml\n`,
  );
}));

// ---------- 公开笔记 SSR 页 /n/<id>（爬虫与无 JS 访问拿得到标题/正文；口径与 /api/public/notes 一致） ----------
// 公开笔记渲染正文；登录可见笔记未登录时展示登录引导（与 /note/:id 前端同口径），不泄漏正文；
// 私密/归档/过期/作者异常一律 404，不泄漏是否存在。
const plainText = (md: string) =>
  md.replace(/!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*`~_-]{1,}/g, " ").replace(/\s+/g, " ").trim();
// SSR 页基础样式：与站点一致的无下划线链接、居中窄栏排版
const SSR_STYLE = `body{margin:0;padding:28px 20px 60px;font-family:-apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;line-height:1.8;color:#202124;background:#fff}
main{max-width:720px;margin:0 auto}
h1{font-size:22px;line-height:1.4;margin:0 0 6px}
.meta{font-size:13px;color:#80868b;margin:0 0 22px}
p,li{font-size:15px;color:#3c4043}
a{color:#1a73e8;text-decoration:none}
a:hover{text-decoration:underline}
.nav{margin-top:32px;font-size:13px;color:#80868b}
.center{max-width:420px;margin:15vh auto;text-align:center}
.center .lock{font-size:44px}
.center h1{font-size:20px}
.center p{color:#666}
.center a{display:inline-block;margin:0 8px;padding:8px 18px;border-radius:8px;background:#1a73e8;color:#fff}
.center a.ghost{background:#f1f3f4;color:#3c4043}
.center a:hover{text-decoration:none;opacity:.9}`;

app.get(["/n/:id", "/api/n/:id"], ah(async (req, res) => {
  // 站点地址、站名与笔记查询互不依赖，并行发起
  const [origin, siteNameRaw, n] = await Promise.all([
    siteOrigin(req),
    getSetting("site_name", "己素"),
    /^\d+$/.test(req.params.id)
      ? (must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle()) as Promise<NoteRow | null>)
      : Promise.resolve(null),
  ]);
  const siteName = escAttr(siteNameRaw);
  const rssLink = `<link rel="alternate" type="application/rss+xml" title="${siteName}" href="${escAttr(origin)}/rss.xml">`;
  const head = (title: string, extra = "") => `<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${title}</title>${extra}${rssLink}<style>${SSR_STYLE}</style></head>`;
  const notFound = () => res.status(404).type("text/html").set("Cache-Control", "no-store").send(
    `<!doctype html><html lang="zh-CN">${head(`笔记不存在 · ${siteName}`, `<meta name="robots" content="noindex">`)}<body><main><h1>笔记不存在或不可见</h1><p><a href="${escAttr(origin)}/">回到${siteName}首页</a></p></main></body></html>`,
  );
  const loginGate = () => res.status(200).type("text/html").set("Cache-Control", "no-store").send(
    `<!doctype html><html lang="zh-CN">${head(`这篇笔记仅登录用户可见 · ${siteName}`, `<meta name="robots" content="noindex">`)}<body><main class="center"><div class="lock" aria-hidden="true">🔒</div><h1>这篇笔记仅登录用户可见</h1><p>登录后即可查看完整内容。</p><p><a href="${escAttr(origin)}/note/${escAttr(req.params.id)}">登录查看</a><a class="ghost" href="${escAttr(origin)}/">返回列表</a></p></main></body></html>`,
  );
  if (!n) return notFound();
  const author = await getUserById(n.user_id);
  if (!n || isExpiredNote(n) || n.archived || !author || author.status !== "active") {
    return notFound();
  }
  if (n.visibility !== "public") {
    const acc = await noteAccess(req, n);
    if (acc === "login_required") return loginGate();
    if (acc !== "ok") return notFound();
  }
  const text = plainText(n.content || "");
  const title = (n.title || text.slice(0, 40) || "无标题笔记").trim();
  const desc = text.slice(0, 150);
  const canonical = `${origin}/n/${n.id}`;
  const authorName = escAttr(author.nickname || author.username);
  const date = new Date(n.created_at);
  const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const paragraphs = (n.content || "").split(/\n{2,}/).map((para) => para.trim()).filter(Boolean)
    .map((para) => `    <p>${escAttr(para).replace(/\n/g, "<br>")}</p>`).join("\n");
  // 公开笔记页可被 CDN 短缓存；登录可见笔记的正文不缓存
  res.type("text/html").set("Cache-Control", n.visibility === "public" ? "public, max-age=60, s-maxage=300" : "no-store").send(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escAttr(title)} · ${siteName}</title>
<meta name="description" content="${escAttr(desc)}">
<link rel="canonical" href="${escAttr(canonical)}">
${rssLink}
<meta property="og:type" content="article">
<meta property="og:site_name" content="${siteName}">
<meta property="og:title" content="${escAttr(title)}">
<meta property="og:description" content="${escAttr(desc)}">
<meta property="og:url" content="${escAttr(canonical)}">
<style>${SSR_STYLE}</style>
</head>
<body>
<main>
  <article>
    <h1>${escAttr(title)}</h1>
    <p class="meta">${authorName} · ${dateStr}</p>
${paragraphs}
  </article>
  <p><a href="${escAttr(origin)}/note/${n.id}">在${siteName}打开这篇笔记</a> · <a href="${escAttr(origin)}/">${siteName}首页</a></p>
  <nav class="nav">
    <a href="https://shijian.jisu.cn">诗笺</a> · <a href="https://share.jisu.cn">己素图床</a> · <a href="https://bing.jisu.cn">必应壁纸</a>
  </nav>
</main>
</body>
</html>`);
}));

// ---------- 分享链接（token 即凭证：私密笔记也可凭链接查看，但不进广场/搜索） ----------
async function ensureShareToken(n: NoteRow): Promise<string> {
  if (n.share_token) return n.share_token;
  const t = randomToken(24);
  await must(getDb().from("notes").update({ share_token: t }).eq("id", n.id));
  return t;
}
app.get("/api/notes/:id/share", ah(async (req, res) => {
  const n = (await must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle())) as NoteRow | null;
  if (!n) return fail(res, 404, "笔记不存在");
  const me = await getSessionUser(req);
  const isAuthor = !!me && me.id === n.user_id;
  if (n.visibility === "public" && !n.archived) {
    const author = await getUserById(n.user_id);
    if (!author || author.status !== "active") return fail(res, 404, "笔记不存在或不可见");
  } else if (!isAuthor) {
    // 私密/归档笔记的分享信息仅作者可取
    return fail(res, 404, "笔记不存在或不可见");
  }
  const token = await ensureShareToken(n);
  ok(res, { token, url: `${await siteOrigin(req)}/s/${token}`, isAuthor });
}));
app.post("/api/notes/:id/share/reset", requireAuth, ah(async (req, res) => {
  const n = (await must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle())) as NoteRow | null;
  if (!n || n.user_id !== authedUser(req).id) return fail(res, 404, "笔记不存在");
  const token = randomToken(24);
  await must(getDb().from("notes").update({ share_token: token }).eq("id", n.id));
  ok(res, { token, url: `${await siteOrigin(req)}/s/${token}`, isAuthor: true });
}));
app.get("/api/share/:token", ah(async (req, res) => {
  const token = String(req.params.token || "");
  if (!token) return fail(res, 404, "链接不存在或已失效");
  const n = (await must(getDb().from("notes").select("*").eq("share_token", token).maybeSingle())) as NoteRow | null;
  if (!n || isExpiredNote(n)) return fail(res, 404, "链接不存在或已失效");
  const author = await getUserById(n.user_id);
  if (!author || author.status !== "active") return fail(res, 404, "链接不存在或已失效");
  // 登录可见的笔记：分享链接也须登录后才能看，token 本身不是凭证；
  // 未登录时返回门禁卡片（只露作者/时间、内容抹掉），和首页门禁卡片同口径，点卡片上的提示再登录
  if (n.visibility === "login") {
    const me = await getSessionUser(req);
    if (!me) {
      const gated = { ...(await notesJson([n]))[0], title: "", content: "", tags: [] as string[], weather: "", location: "", gated: true };
      return ok(res, { note: gated });
    }
  }
  if (req.query.view === "1") bumpViews(req, n.id);
  ok(res, { note: (await notesJson([n]))[0] });
}));

// ---------- 评论（正文以纯文本存储与渲染，不做 HTML 拼接） ----------
async function commentJson(c: CommentRow) {
  const a = await getUserById(c.user_id);
  return {
    id: c.id, noteId: c.note_id, userId: c.user_id, content: c.content, createdAt: c.created_at,
    author: a ? { id: a.id, username: a.username, nickname: a.nickname || a.username, avatar: a.avatar } : null,
  };
}
app.get("/api/notes/:id/comments", ah(async (req, res) => {
  const n = (await must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle())) as NoteRow | null;
  const acc = n ? await noteAccess(req, n) : "denied";
  if (!n || acc === "denied") return fail(res, 404, "笔记不存在或不可见");
  if (acc === "login_required") return fail(res, 403, "这篇笔记仅登录用户可见", "login_required");
  if (!n.allow_comments) return ok(res, { comments: [], total: 0, allowComments: false });
  const rows = (await must(
    getDb().from("comments").select("*").eq("note_id", n.id)
      .order("created_at", { ascending: true }).order("id", { ascending: true }).limit(500),
  )) as CommentRow[];
  ok(res, { comments: await Promise.all(rows.map(commentJson)), total: rows.length, allowComments: true });
}));
app.post("/api/notes/:id/comments", requireAuth, rateLimit(30, 60_000, "comment"), ah(async (req, res) => {
  const n = (await must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle())) as NoteRow | null;
  if (!n || !(await visibleNote(req, n))) return fail(res, 404, "笔记不存在或不可见");
  if (!n.allow_comments) return fail(res, 403, "作者已关闭评论");
  const content = String(req.body?.content || "").trim();
  if (!content) return fail(res, 400, "评论内容不能为空");
  if (content.length > 500) return fail(res, 400, "评论最多 500 字");
  const me = authedUser(req);
  const c = (await must(
    getDb().from("comments").insert({ note_id: n.id, user_id: me.id, content, created_at: Date.now() }).select("*").single(),
  )) as CommentRow;
  // 通知：笔记作者收到评论通知；正文里的 @username 提及也会通知被提及者（去重、不通知自己）
  const notified = new Set<number>([me.id]);
  if (n.user_id !== me.id) {
    notified.add(n.user_id);
    void notify(n.user_id, "comment", { actorId: me.id, noteId: n.id, commentId: c.id, content });
  }
  const mentions = [...new Set((content.match(/@([A-Za-z0-9_一-龥]{2,24})/g) || []).map((m) => m.slice(1)))].slice(0, 5);
  for (const uname of mentions) {
    const target = await getUserByUsername(uname);
    if (!target || target.status !== "active" || notified.has(target.id)) continue;
    notified.add(target.id);
    void notify(target.id, "mention", { actorId: me.id, noteId: n.id, commentId: c.id, content });
  }
  ok(res, { comment: await commentJson(c) });
}));

// ---------- 通知中心 ----------
app.get("/api/notifications", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const rows = (await must(
    getDb().from("notifications").select("*").eq("user_id", u.id).order("id", { ascending: false }).limit(50),
  )) as { id: number; type: string; actor_id: number | null; note_id: number | null; comment_id: number | null; content: string; read_at: number | null; created_at: number }[];
  const actorIds = [...new Set(rows.map((r) => r.actor_id).filter((x): x is number => !!x))];
  const actors = actorIds.length
    ? (await must(getDb().from("users").select("id,username,nickname,avatar").in("id", actorIds))) as { id: number; username: string; nickname: string; avatar: string }[]
    : [];
  const amap = new Map(actors.map((a) => [a.id, a]));
  const noteIds = [...new Set(rows.map((r) => r.note_id).filter((x): x is number => !!x))];
  const notes = noteIds.length
    ? (await must(getDb().from("notes").select("id,title,content").in("id", noteIds))) as { id: number; title: string; content: string }[]
    : [];
  const nmap = new Map(notes.map((n) => [n.id, n]));
  ok(res, {
    notifications: rows.map((r) => {
      const a = r.actor_id ? amap.get(r.actor_id) : null;
      const n = r.note_id ? nmap.get(r.note_id) : null;
      return {
        id: r.id, type: r.type, content: r.content, read: !!r.read_at, createdAt: r.created_at,
        noteId: r.note_id, commentId: r.comment_id,
        noteTitle: n ? (n.title || n.content.slice(0, 24)) : "",
        actor: a ? { id: a.id, username: a.username, nickname: a.nickname || a.username, avatar: a.avatar } : null,
      };
    }),
    unread: rows.filter((r) => !r.read_at).length,
  });
}));
app.get("/api/notifications/unread", requireAuth, ah(async (req, res) => {
  const rows = (await must(getDb().from("notifications").select("id").eq("user_id", authedUser(req).id).is("read_at", null).limit(100))) as { id: number }[];
  ok(res, { unread: rows.length });
}));
app.post("/api/notifications/read", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const id = Number(req.body?.id) || 0;
  if (id > 0) await must(getDb().from("notifications").update({ read_at: Date.now() }).eq("id", id).eq("user_id", u.id));
  else await must(getDb().from("notifications").update({ read_at: Date.now() }).eq("user_id", u.id).is("read_at", null));
  ok(res);
}));
app.delete("/api/comments/:id", requireAuth, ah(async (req, res) => {
  const c = (await must(getDb().from("comments").select("*").eq("id", Number(req.params.id)).maybeSingle())) as CommentRow | null;
  if (!c) return fail(res, 404, "评论不存在");
  const me = authedUser(req);
  const n = (await must(getDb().from("notes").select("user_id").eq("id", c.note_id).maybeSingle())) as { user_id: number } | null;
  if (c.user_id !== me.id && (!n || n.user_id !== me.id) && me.role !== "admin") return fail(res, 403, "无权删除这条评论");
  await must(getDb().from("comments").delete().eq("id", c.id));
  ok(res);
}));
const countNoteImages = (content: string) => ((content || "").match(/!\[[^\]]*\]\([^)\s]+\)/g) || []).length;
const VIDEO_EXT = /\.(mp4|webm|mov)$/i;
const countNoteVideos = (content: string) => ((content || "").match(/!\[[^\]]*\]\([^)\s]+\.(mp4|webm|mov)\)/gi) || []).length;
// 删除不再被任何笔记引用的图床图片（画廊记录 + 源文件 + media 行）。
// excludeNoteId 用于"编辑移除"场景：只清理旧内容有、新内容没有的图片，
// 且该图片未被其他笔记引用，避免误删。
// 顺序：先试 DELETE /image-records?id=<imgbed_record_id>&purge=1（服务端 token），
// 失败则试 POST /api/file/delete（urls 里给该 URL）；任何一步失败只记日志，
// 不阻断主流程。media.path 即图床直链在 /api/f/ 之后的部分（见 imgbed.ts）。
const cleanupOrphanedImages = async (urls: string[], excludeNoteId?: number) => {
  for (const url of urls) {
    try {
      const like = `%${escapeLike(url)}%`;
      let q = getDb().from("notes").select("id").like("content", like).limit(1);
      if (excludeNoteId !== undefined) q = q.neq("id", excludeNoteId);
      const ref = (await must(q)) as { id: number }[];
      if (ref.length > 0) continue; // 仍被其他笔记引用，保留
      // 头像与站点 Logo 也算引用：用户头像(users.avatar)、站点 Logo(settings.site_logo)
      // 的 URL 若曾被写进某篇笔记正文，删笔记时不能跟着删，否则头像/Logo 会莫名丢失
      const usedAsAvatar = (await must(getDb().from("users").select("id").eq("avatar", url).limit(1))) as { id: number }[];
      if (usedAsAvatar.length > 0) continue;
      if ((await getSetting("site_logo", "")) === url) continue;
      const fileKey = imgbedFileKey(url);
      if (!fileKey) continue;
      const rows = (await must(
        getDb().from("media").select("id,imgbed_record_id").eq("path", fileKey).limit(1),
      )) as { id: number; imgbed_record_id: string | null }[];
      const row = rows[0];
      let purged = false;
      if (row?.imgbed_record_id) purged = await deleteImageRecord(row.imgbed_record_id);
      if (!purged) await deleteImgbedFiles([url]);
      await must(getDb().from("media").delete().eq("path", fileKey));
    } catch (e) {
      console.warn(`[imgbed-cleanup] ${url.slice(0, 120)}：${(e as Error).message}`);
    }
  }
};
// 到期清理 + 孤儿图片清理（供 GET /api/notes、GET /api/notes/:id 顺带调用，
// 以及 POST /api/admin/expire 同步调用；返回被删笔记数）
async function runExpiryCleanup(): Promise<number> {
  const rows = await deleteExpiredNotes();
  for (const r of rows) {
    const urls = imgbedUrlsOf(r.content);
    if (urls.length) await cleanupOrphanedImages(urls);
  }
  if (rows.length) console.log(`[expiry] deleted ${rows.length} expired note(s)`);
  return rows.length;
}
app.post("/api/notes", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const title = String(req.body?.title || "").trim().slice(0, 120);
  const content = String(req.body?.content || "");
  if (!content.trim() && !title) return fail(res, 400, "标题和正文至少填一项");
  if (countNoteImages(content) > 9) return fail(res, 400, "每篇笔记最多插入 9 张图片");
  if (countNoteVideos(content) > 3) return fail(res, 400, "每篇笔记最多插入 3 个视频");
  const tags = Array.isArray(req.body?.tags) ? (req.body.tags as unknown[]).map((t) => String(t).trim().slice(0, 24)).filter(Boolean).slice(0, 10) : [];
  const now = Date.now();
  const expiresAt = (() => {
    const v = req.body?.expiresAt;
    if (v === null || v === undefined || v === "") return null;
    const t = Number(v);
    return Number.isFinite(t) && t > now ? Math.floor(t) : null;
  })();
  const n = (await must(
    getDb().from("notes").insert({
      user_id: u.id, title, content, tags: JSON.stringify(tags),
      weather: String(req.body?.weather || "").slice(0, 30),
      location: String(req.body?.location || "").slice(0, 60),
      visibility: req.body?.visibility === "private" ? "private" : req.body?.visibility === "login" ? "login" : "public",
      pinned: req.body?.pinned ? 1 : 0, archived: req.body?.archived ? 1 : 0,
      allow_comments: req.body?.allowComments === false ? 0 : 1,
      created_at: now, updated_at: now, expires_at: expiresAt,
    }).select("*").single(),
  )) as NoteRow;
  ok(res, { note: (await notesJson([n]))[0] });
}));
app.put("/api/notes/:id", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const n = (await must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle())) as NoteRow | null;
  if (!n || n.user_id !== u.id) return fail(res, 404, "笔记不存在");
  const newContent = String(req.body?.content ?? n.content);
  if (countNoteImages(newContent) > 9) return fail(res, 400, "每篇笔记最多插入 9 张图片");
  if (countNoteVideos(newContent) > 3) return fail(res, 400, "每篇笔记最多插入 3 个视频");
  const tags = Array.isArray(req.body?.tags) ? (req.body.tags as unknown[]).map((t) => String(t).trim().slice(0, 24)).filter(Boolean).slice(0, 10) : JSON.parse(n.tags);
  const updated = (await must(
    getDb().from("notes").update({
      title: String(req.body?.title ?? n.title).slice(0, 120),
      content: newContent, tags: JSON.stringify(tags),
      weather: String(req.body?.weather ?? n.weather).slice(0, 30),
      location: String(req.body?.location ?? n.location).slice(0, 60),
      visibility: req.body?.visibility === "private" ? "private" : req.body?.visibility === "login" ? "login" : "public",
      pinned: req.body?.pinned ? 1 : 0, archived: req.body?.archived ? 1 : 0,
      allow_comments: req.body?.allowComments !== undefined ? (req.body.allowComments ? 1 : 0) : n.allow_comments,
      updated_at: Date.now(),
      expires_at: req.body?.expiresAt === undefined ? n.expires_at : (req.body.expiresAt === null || req.body.expiresAt === "" ? null : (() => { const t = Number(req.body.expiresAt); return Number.isFinite(t) && t > Date.now() ? Math.floor(t) : null; })()),
    }).eq("id", n.id).select("*").single(),
  )) as NoteRow;
  // 编辑时删掉的图片：若不再被其他笔记引用，删除图床文件释放空间
  const removed = imgbedUrlsOf(n.content).filter((p) => !imgbedUrlsOf(newContent).includes(p));
  if (removed.length) await cleanupOrphanedImages(removed, n.id);
  ok(res, { note: (await notesJson([updated]))[0] });
}));
app.delete("/api/notes/:id", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const n = (await must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle())) as NoteRow | null;
  if (!n || (n.user_id !== u.id && u.role !== "admin")) return fail(res, 404, "笔记不存在");
  const imgUrls = imgbedUrlsOf(n.content);
  await must(getDb().from("comments").delete().eq("note_id", n.id));
  await must(getDb().from("notes").delete().eq("id", n.id));
  // 笔记删除后，其图床图片若不再被其他笔记引用，删除文件释放空间
  if (imgUrls.length) await cleanupOrphanedImages(imgUrls);
  ok(res);
}));
app.get("/api/me/notes", requireAuth, ah(async (req, res) => {
  const f = String(req.query.filter || "all");
  let q = getDb().from("notes").select("*").eq("user_id", authedUser(req).id);
  if (f === "public") q = q.eq("visibility", "public").eq("archived", 0);
  if (f === "private") q = q.eq("visibility", "private").eq("archived", 0);
  if (f === "login") q = q.eq("visibility", "login").eq("archived", 0);
  if (f === "archived") q = q.eq("archived", 1);
  const rows = (await must(q.order("pinned", { ascending: false }).order("created_at", { ascending: false }).limit(200))) as NoteRow[];
  ok(res, { notes: await notesJson(rows, false) });
}));
app.get("/api/tags", ah(async (req, res) => {
  const me = await getSessionUser(req);
  const mine = req.query.mine === "1" && me;
  let rows: { tags: string; user_id?: number }[];
  if (mine) {
    const mineRows = (await must(
      getDb().from("notes").select("tags,expires_at").eq("user_id", me!.id).eq("archived", 0),
    )) as { tags: string; expires_at: number | null }[];
    rows = mineRows.filter((r) => !isExpiredNote(r));
  } else {
    // builder 没有 join：作者状态在 JS 里拼（只取涉及到的用户）
    const notes = (await must(
      getDb().from("notes").select("user_id,tags,expires_at").eq("visibility", "public").eq("archived", 0),
    )) as { user_id: number; tags: string; expires_at: number | null }[];
    const live = notes.filter((n) => !isExpiredNote(n));
    const uids = [...new Set(live.map((n) => n.user_id))];
    const active = uids.length
      ? new Set(((await must(getDb().from("users").select("id").in("id", uids).eq("status", "active"))) as { id: number }[]).map((u) => u.id))
      : new Set<number>();
    rows = live.filter((n) => active.has(n.user_id));
  }
  const counts = new Map<string, number>();
  for (const r of rows) for (const t of JSON.parse(r.tags || "[]") as string[]) counts.set(t, (counts.get(t) || 0) + 1);
  ok(res, { tags: [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count) });
}));
app.get("/api/calendar", ah(async (req, res) => {
  const me = await getSessionUser(req);
  const mine = req.query.mine === "1" && me;
  const month = String(req.query.month || "");
  if (!/^\d{4}-\d{2}$/.test(month)) return fail(res, 400, "月份格式应为 YYYY-MM");
  const rows = (await must(getDb().rpc("np_calendar_counts", {
    p_user_id: mine ? me!.id : null, p_month: month, p_tz: localTz(), p_viewer_id: me ? me.id : null,
  }))) as { day: string; cnt: number }[];
  ok(res, { days: Object.fromEntries(rows.map((r) => [r.day, Number(r.cnt)])) });
}));

// ---------- 管理员后台 ----------
app.get("/api/admin/overview", requireAdmin, ah(async (_req, res) => {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const t = new Date();
  const day = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  // 全部计数一次 rpc（select 没有 count，见 np_admin_overview）
  const o = (await must(getDb().rpc("np_admin_overview", { p_today_start: today.getTime(), p_today: day }))) as {
    users_cnt: number; notes_cnt: number; oauth_cnt: number; today_users: number;
    today_notes: number; today_visits: number; total_views: number; today_views: number;
  }[];
  const r = o[0];
  const recentUsers = (await must(getDb().from("users").select("*").order("id", { ascending: false }).limit(8))) as UserRow[];
  ok(res, {
    users: Number(r.users_cnt),
    notes: Number(r.notes_cnt),
    oauthBindings: Number(r.oauth_cnt),
    todayUsers: Number(r.today_users),
    todayNotes: Number(r.today_notes),
    todayVisits: Number(r.today_visits),
    totalViews: Number(r.total_views),
    todayViews: Number(r.today_views),
    recentUsers: recentUsers.map((u) => publicUser(u)),
  });
}));
app.get("/api/admin/users", requireAdmin, ah(async (req, res) => {
  const q = String(req.query.q || "").trim();
  const page = Math.max(1, Number(req.query.page || 1));
  const size = Math.min(100, Math.max(1, Number(req.query.size || 30)));
  const off = (page - 1) * size;
  let rows: UserRow[];
  if (q) {
    // builder 没有 or：用户名/昵称/邮箱三路 LIKE 后在 JS 里按 id 去重合并
    const like = `%${escapeLike(q)}%`;
    const [a, b, c] = await Promise.all([
      must(getDb().from("users").select("*").like("username", like).order("id", { ascending: false }).limit(200)),
      must(getDb().from("users").select("*").like("nickname", like).order("id", { ascending: false }).limit(200)),
      must(getDb().from("users").select("*").like("email", like).order("id", { ascending: false }).limit(200)),
    ]);
    const seen = new Map<number, UserRow>();
    for (const r of [...(a as UserRow[]), ...(b as UserRow[]), ...(c as UserRow[])]) seen.set(r.id, r);
    rows = [...seen.values()].sort((x, y) => y.id - x.id).slice(off, off + size);
  } else {
    rows = (await must(getDb().from("users").select("*").order("id", { ascending: false }).range(off, off + size - 1))) as UserRow[];
  }
  const binds = (await must(getDb().from("oauth_accounts").select("user_id,provider"))) as { user_id: number; provider: string }[];
  const map = new Map<number, string[]>();
  for (const b of binds) map.set(b.user_id, [...(map.get(b.user_id) || []), b.provider]);
  ok(res, { users: rows.map((u) => ({ ...publicUser(u), emailFull: u.email, oauth: map.get(u.id) || [] })), page, size, hasMore: rows.length === size });
}));
app.patch("/api/admin/users/:id", requireAdmin, ah(async (req, res) => {
  const me = authedUser(req);
  const target = await getUserById(Number(req.params.id));
  if (!target) return fail(res, 404, "用户不存在");
  if (req.body?.status !== undefined) {
    const status = req.body.status === "disabled" ? "disabled" : "active";
    await must(getDb().from("users").update({ status }).eq("id", target.id));
    if (status === "disabled") await destroyAllSessions(target.id);
  }
  if (req.body?.role !== undefined) {
    const role = req.body.role === "admin" ? "admin" : "user";
    if (role === "user" && target.role === "admin") {
      // 只需知道管理员是否只剩 1 个：limit(2) 足够
      const admins = (await must(getDb().from("users").select("id").eq("role", "admin").limit(2))) as { id: number }[];
      if (target.id === me.id) return fail(res, 400, "不能取消自己的管理员身份");
      if (admins.length <= 1) return fail(res, 400, "不能取消最后一个管理员");
    }
    await must(getDb().from("users").update({ role }).eq("id", target.id));
  }
  await logAdmin(me.id, "update_user", "user", target.id, JSON.stringify(req.body || {}).slice(0, 100));
  ok(res, { user: publicUser((await getUserById(target.id))!) });
}));
app.delete("/api/admin/users/:id", requireAdmin, ah(async (req, res) => {
  const me = authedUser(req);
  const target = await getUserById(Number(req.params.id));
  if (!target) return fail(res, 404, "用户不存在");
  if (target.id === me.id) return fail(res, 400, "不能删除自己");
  if (target.role === "admin") {
    const admins = (await must(getDb().from("users").select("id").eq("role", "admin").limit(2))) as { id: number }[];
    if (admins.length <= 1) return fail(res, 400, "不能删除最后一个管理员");
  }
  // 级联清理该用户全部数据（表间无外键级联，逐表删；否则笔记/私信/绑定/会话全成孤儿）
  const userNotes = (await must(getDb().from("notes").select("id,content").eq("user_id", target.id))) as { id: number; content: string }[];
  const noteIds = userNotes.map((n) => n.id);
  const noteImgUrls = userNotes.flatMap((n) => imgbedUrlsOf(n.content));
  if (noteIds.length) await must(getDb().from("comments").delete().in("note_id", noteIds));
  await must(getDb().from("comments").delete().eq("user_id", target.id));
  await must(getDb().from("notes").delete().eq("user_id", target.id));
  const threads = (await must(getDb().from("dm_threads").select("id,user_a,user_b"))) as { id: number; user_a: number; user_b: number }[];
  const threadIds = threads.filter((t) => t.user_a === target.id || t.user_b === target.id).map((t) => t.id);
  if (threadIds.length) {
    await must(getDb().from("dm_messages").delete().in("thread_id", threadIds));
    await must(getDb().from("dm_threads").delete().in("id", threadIds));
  }
  await must(getDb().from("dm_messages").delete().eq("sender_id", target.id));
  await must(getDb().from("oauth_accounts").delete().eq("user_id", target.id));
  await must(getDb().from("sessions").delete().eq("user_id", target.id));
  await must(getDb().from("sso_codes").delete().eq("user_id", target.id));
  await must(getDb().from("notifications").delete().eq("user_id", target.id));
  await must(getDb().from("notifications").delete().eq("actor_id", target.id));
  if (target.email) await must(getDb().from("email_codes").delete().eq("email", target.email));
  await must(getDb().from("invite_codes").update({ used_by: null }).eq("used_by", target.id));
  const files = (await must(getDb().from("media").select("path").eq("user_id", target.id))) as { path: string }[];
  await must(getDb().from("users").delete().eq("id", target.id));
  // 该用户的图床文件尽力删（按 path 拼直链；旧 /uploads 本地路径跳过，文件早已不在）；
  // 头像 Blob 尽力删；失败只记日志。media 行一并清掉。
  const imgbedUrls = files
    .map((f) => f.path)
    .filter((p) => p && !p.startsWith("/") && !p.startsWith("http"))
    .map((p) => `${IMGBED_F_PREFIX}${p}`);
  if (imgbedUrls.length) await deleteImgbedFiles(imgbedUrls);
  const avatarKey = target.avatar ? blobKeyOf(target.avatar, AVATAR_PREFIX) : null;
  if (avatarKey) await deleteBlobQuietly(`avatars/${avatarKey}`);
  await must(getDb().from("media").delete().eq("user_id", target.id));
  // 笔记正文里的图片：笔记已删，无其他引用时连图床文件一起清
  if (noteImgUrls.length) await cleanupOrphanedImages(noteImgUrls);
  await logAdmin(me.id, "delete_user", "user", target.id, `@${target.username}`);
  ok(res);
}));
app.get("/api/admin/notes", requireAdmin, ah(async (req, res) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const size = Math.min(100, Math.max(1, Number(req.query.size || 30)));
  const rows = (await must(getDb().from("notes").select("*").order("created_at", { ascending: false })
    .range((page - 1) * size, page * size - 1))) as NoteRow[];
  ok(res, { notes: await notesJson(rows), page, size, hasMore: rows.length === size });
}));
app.post("/api/admin/notes/:id/takedown", requireAdmin, ah(async (req, res) => {
  const me = authedUser(req);
  const n = (await must(getDb().from("notes").select("*").eq("id", Number(req.params.id)).maybeSingle())) as NoteRow | null;
  if (!n) return fail(res, 404, "笔记不存在");
  await must(getDb().from("notes").update({ visibility: "private" }).eq("id", n.id));
  const reason = String(req.body?.reason || "").trim().slice(0, 100);
  await notify(n.user_id, "takedown", { noteId: n.id, content: reason ? `你的笔记已被管理员下架（改为私密）：${reason}` : "你的笔记已被管理员下架（改为私密）" });
  await logAdmin(me.id, "takedown_note", "note", n.id, reason);
  ok(res);
}));
// 后台操作日志
app.get("/api/admin/logs", requireAdmin, ah(async (req, res) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const size = Math.min(100, Math.max(1, Number(req.query.size || 30)));
  const rows = (await must(getDb().from("admin_logs").select("*").order("id", { ascending: false })
    .range((page - 1) * size, page * size - 1))) as { id: number; admin_id: number; action: string; target_type: string; target_id: number | null; detail: string; created_at: number }[];
  const ids = [...new Set(rows.map((r) => r.admin_id))];
  const admins = ids.length ? (await must(getDb().from("users").select("id,username,nickname").in("id", ids))) as { id: number; username: string; nickname: string }[] : [];
  const amap = new Map(admins.map((a) => [a.id, a]));
  ok(res, {
    logs: rows.map((r) => ({ ...r, admin: amap.get(r.admin_id)?.nickname || amap.get(r.admin_id)?.username || `#${r.admin_id}` })),
    page, size, hasMore: rows.length === size,
  });
}));
// 到期清理手动触发：同步跑一次并返回被删笔记数（孤儿图片一并清理）
app.post("/api/admin/expire", requireAdmin, ah(async (_req, res) => {
  ok(res, { deleted: await runExpiryCleanup() });
}));

app.get("/api/admin/site", requireAdmin, ah(async (_req, res) => {
  const s = await getSettings(["site_name", "site_subtitle", "site_description", "site_keywords", "site_footer", "site_icp", "site_logo", "site_url", "site_accent", "site_register_open", "site_invite_only", "oauth_show_login", "nav_links"]);
  ok(res, {
    name: s.get("site_name") ?? "己素", subtitle: s.get("site_subtitle") ?? "Jisu",
    description: s.get("site_description") ?? "", keywords: s.get("site_keywords") ?? "",
    footer: s.get("site_footer") ?? "", icp: s.get("site_icp") ?? "黔ICP备2026016351号-1",
    logo: s.get("site_logo") ?? "", url: s.get("site_url") ?? "",
    accent: s.get("site_accent") ?? "",
    registerOpen: (s.get("site_register_open") ?? "1") === "1",
    inviteOnly: (s.get("site_invite_only") ?? "0") === "1",
    oauthShowLogin: (s.get("oauth_show_login") ?? "1") === "1",
    navLinks: parseNavLinks(s.get("nav_links")),
  });
}));
app.put("/api/admin/site", requireAdmin, ah(async (req, res) => {
  const b = req.body || {};
  const str = (k: string, max: number) => String(b[k] ?? "").slice(0, max);
  await setSetting("site_name", str("name", 60) || "己素");
  await setSetting("site_subtitle", str("subtitle", 120));
  await setSetting("site_description", str("description", 300));
  await setSetting("site_keywords", str("keywords", 200));
  await setSetting("site_footer", str("footer", 300));
  await setSetting("site_icp", str("icp", 60));
  await setSetting("site_url", str("url", 200).replace(/\/$/, ""));
  const accent = str("accent", 7);
  await setSetting("site_accent", /^#[0-9a-fA-F]{6}$/.test(accent) ? accent : "");
  await setSetting("site_register_open", b.registerOpen === false ? "0" : "1");
  if (b.inviteOnly !== undefined) await setSetting("site_invite_only", b.inviteOnly ? "1" : "0");
  await setSetting("oauth_show_login", b.oauthShowLogin === false ? "0" : "1");
  if (b.navLinks !== undefined) await setSetting("nav_links", JSON.stringify(sanitizeNavLinks(b.navLinks)));
  ok(res);
}));

// ---------- 邀请码 ----------
const INVITE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 去掉易混淆的 0/O/1/I/L
const genInviteCode = (): string => {
  let s = "";
  for (let i = 0; i < 10; i++) s += INVITE_ALPHABET[Math.floor(Math.random() * INVITE_ALPHABET.length)];
  return s;
};
app.get("/api/admin/invite-codes", requireAdmin, ah(async (_req, res) => {
  const codes = (await must(
    getDb().from("invite_codes").select("*").order("created_at", { ascending: false }).limit(500),
  )) as { code: string; created_at: number; used_at: number | null; used_by: number | null }[];
  // builder 没有 join：used_by 的用户名在 JS 里拼
  const usedByIds = [...new Set(codes.map((c) => c.used_by).filter((x): x is number => x !== null))];
  const users = usedByIds.length
    ? (await must(getDb().from("users").select("id,username").in("id", usedByIds))) as { id: number; username: string }[]
    : [];
  const nameMap = new Map(users.map((u) => [u.id, u.username]));
  ok(res, {
    codes: codes.map((c) => ({ ...c, used_by_name: c.used_by !== null ? nameMap.get(c.used_by) ?? null : null })),
    inviteOnly: (await getSetting("site_invite_only", "0")) === "1",
  });
}));
app.post("/api/admin/invite-codes", requireAdmin, rateLimit(30, 60_000, "invite-gen"), ah(async (req, res) => {
  const count = Math.max(1, Math.min(100, Math.floor(Number(req.body?.count) || 1)));
  const made: string[] = [];
  // 原 INSERT OR IGNORE 的等价写法：先查后插（随机 10 位码碰撞概率可忽略）
  for (let i = 0; i < count && made.length < count; i++) {
    const code = genInviteCode();
    const existing = (await must(
      getDb().from("invite_codes").select("code").eq("code", code).maybeSingle(),
    )) as { code: string } | null;
    if (existing) continue;
    await must(getDb().from("invite_codes").insert({ code, created_at: Date.now() }));
    made.push(code);
  }
  ok(res, { codes: made });
}));
app.delete("/api/admin/invite-codes/:code", requireAdmin, ah(async (req, res) => {
  const code = String(req.params.code || "").toUpperCase().trim();
  // delete 不返回受影响行数：先查后删
  const row = (await must(
    getDb().from("invite_codes").select("code").eq("code", code).is("used_at", null).maybeSingle(),
  )) as { code: string } | null;
  if (!row) return fail(res, 404, "邀请码不存在或已使用");
  await must(getDb().from("invite_codes").delete().eq("code", code));
  ok(res);
}));

// 按用户名查用户（发起私信用，仅返回公开信息）
app.get("/api/users/by-name/:username", requireAuth, ah(async (req, res) => {
  const u = await getUserByUsername(String(req.params.username || "").trim());
  if (!u || u.status !== "active") return fail(res, 404, "用户不存在");
  ok(res, { user: { id: u.id, username: u.username, nickname: u.nickname, avatar: u.avatar } });
}));

// 公开用户主页：用户信息（仅公开字段）+ 该用户公开笔记列表
// 注意注册在 by-name 之后：Express 按注册顺序匹配，/:username 绝不能先吞掉 by-name
app.get("/api/users/:username", ah(async (req, res) => {
  const u = await getUserByUsername(String(req.params.username || "").trim());
  if (!u || u.status !== "active") return fail(res, 404, "用户不存在");
  const page = Math.max(1, Number(req.query.page || 1));
  const size = Math.min(50, Math.max(1, Number(req.query.size || 20)));
  // 总数：同样过滤条件，只取 id 计数；登录用户另见该用户的登录可见笔记
  const me = await getSessionUser(req);
  const vis = me ? ["public", "login"] : ["public"];
  const countRows = (await must(getDb().from("notes").select("id,expires_at").eq("user_id", u.id).in("visibility", vis).eq("archived", 0))) as { id: number; expires_at: number | null }[];
  const total = countRows.filter((r) => !isExpiredNote(r)).length;
  const pageRows = (await must(getDb().from("notes").select("*").eq("user_id", u.id).in("visibility", vis).eq("archived", 0)
    .order("pinned", { ascending: false }).order("created_at", { ascending: false })
    .range((page - 1) * size, page * size - 1))) as NoteRow[];
  const rows = pageRows.filter((n) => !isExpiredNote(n));
  ok(res, {
    user: { id: u.id, username: u.username, nickname: u.nickname || u.username, avatar: u.avatar, signature: u.signature, createdAt: u.created_at },
    notes: await notesJson(rows, true),
    total, page, size,
  });
}));

// ---------- 上传设置（展示性） ----------
// 真实上限是图床强制执行的 10MB 图片 / 50MB 视频；video_max_mb 只做 1–50
// 夹取后存着，不再用于任何服务端校验；文件附件已取消，相关设置项不再返回、不再接受。
app.get("/api/admin/upload", requireAdmin, ah(async (_req, res) => {
  const s = await getSettings(["upload_video_enabled", "upload_video_max_mb"]);
  ok(res, {
    videoEnabled: videoEnabledFrom(s),
    videoMaxMb: videoMaxMbFrom(s),
  });
}));
app.put("/api/admin/upload", requireAdmin, ah(async (req, res) => {
  const b = req.body || {};
  if (b.videoEnabled !== undefined) await setSetting("upload_video_enabled", b.videoEnabled ? "1" : "0");
  if (b.videoMaxMb !== undefined) {
    const mb = Math.max(1, Math.min(50, Math.floor(Number(b.videoMaxMb)) || 50));
    await setSetting("upload_video_max_mb", String(mb));
  }
  ok(res);
}));

// ---------- 私信 ----------
const dmThreadOf = async (uid: number, tid: number): Promise<DmThreadRow | null> => {
  const t = (await must(getDb().from("dm_threads").select("*").eq("id", tid).maybeSingle())) as DmThreadRow | null;
  if (!t || (t.user_a !== uid && t.user_b !== uid)) return null;
  return t;
};
const dmOther = (t: { user_a: number; user_b: number }, uid: number) => (t.user_a === uid ? t.user_b : t.user_a);
// 会话列表：对方信息 + 最后一条 + 未读数（一次 rpc，见 np_dm_threads）
app.get("/api/dm/threads", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const rows = (await must(getDb().rpc("np_dm_threads", { p_user_id: u.id }))) as {
    thread_id: number; updated_at: number; unread: number;
    peer_id: number; peer_username: string; peer_nickname: string; peer_avatar: string;
    last_content: string | null; last_created_at: number | null; last_sender_id: number | null;
  }[];
  ok(res, {
    threads: rows.map((t) => ({
      id: Number(t.thread_id),
      updated_at: Number(t.updated_at),
      unread: Number(t.unread),
      peer: { id: Number(t.peer_id), username: t.peer_username, nickname: t.peer_nickname, avatar: t.peer_avatar },
      last: t.last_content !== null
        ? { content: t.last_content.slice(0, 80), created_at: Number(t.last_created_at), mine: Number(t.last_sender_id) === u.id }
        : null,
    })),
  });
}));
// 未读总数（顶栏红点）：复用同一 rpc，在 JS 里求和
app.get("/api/dm/unread", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const rows = (await must(getDb().rpc("np_dm_threads", { p_user_id: u.id }))) as { unread: number }[];
  ok(res, { unread: rows.reduce((a, r) => a + Number(r.unread), 0) });
}));
// 发起/获取会话
app.post("/api/dm/threads", requireAuth, rateLimit(30, 60_000, "dm-new"), ah(async (req, res) => {
  const u = authedUser(req);
  const peerId = Number(req.body?.userId);
  if (!peerId || peerId === u.id) return fail(res, 400, "不能给自己发私信");
  const peer = await getUserById(peerId);
  if (!peer || peer.status !== "active") return fail(res, 404, "用户不存在");
  const a = Math.min(u.id, peerId), b = Math.max(u.id, peerId);
  let t = (await must(
    getDb().from("dm_threads").select("id,updated_at").eq("user_a", a).eq("user_b", b).maybeSingle(),
  )) as { id: number; updated_at: number } | null;
  if (!t) {
    t = (await must(
      getDb().from("dm_threads").insert({ user_a: a, user_b: b, updated_at: Date.now() }).select("id,updated_at").single(),
    )) as { id: number; updated_at: number };
  }
  ok(res, { id: t.id, peer: { id: peer.id, username: peer.username, nickname: peer.nickname, avatar: peer.avatar } });
}));
// 消息列表（倒序取，标记已读）
app.get("/api/dm/threads/:id/messages", requireAuth, ah(async (req, res) => {
  const u = authedUser(req);
  const t = await dmThreadOf(u.id, Number(req.params.id));
  if (!t) return fail(res, 404, "会话不存在");
  const before = Number(req.query.before) || 0;
  let q = getDb().from("dm_messages").select("id,sender_id,content,created_at").eq("thread_id", t.id);
  if (before > 0) q = q.lt("id", before);
  const msgs = (await must(q.order("id", { ascending: false }).limit(30))) as { id: number; sender_id: number; content: string; created_at: number }[];
  // 标记已读
  const col = t.user_a === u.id ? "a_last_read" : "b_last_read";
  await must(getDb().from("dm_threads").update({ [col]: Date.now() }).eq("id", t.id));
  ok(res, { messages: msgs.reverse().map((m) => ({ ...m, mine: m.sender_id === u.id })) });
}));
// 发送
app.post("/api/dm/threads/:id/messages", requireAuth, rateLimit(60, 60_000, "dm-send"), ah(async (req, res) => {
  const u = authedUser(req);
  const t = await dmThreadOf(u.id, Number(req.params.id));
  if (!t) return fail(res, 404, "会话不存在");
  const content = String(req.body?.content || "").trim().slice(0, 2000);
  if (!content) return fail(res, 400, "消息不能为空");
  const ins = (await must(
    getDb().from("dm_messages").insert({ thread_id: t.id, sender_id: u.id, content, created_at: Date.now() }).select("id").single(),
  )) as { id: number };
  await must(getDb().from("dm_threads").update({ updated_at: Date.now() }).eq("id", t.id));
  ok(res, { id: Number(ins.id) });
}));

app.get("/api/admin/smtp", requireAdmin, ah(async (_req, res) => {
  const s = await getSettings(["smtp_host", "smtp_port", "smtp_secure", "smtp_user", "smtp_from", "smtp_from_name", "smtp_enabled", "smtp_pass_enc"]);
  ok(res, {
    host: s.get("smtp_host") || "", port: Number(s.get("smtp_port") ?? "465"), secure: (s.get("smtp_secure") ?? "1") === "1",
    user: s.get("smtp_user") || "", from: s.get("smtp_from") || "", fromName: s.get("smtp_from_name") || "",
    enabled: s.get("smtp_enabled") === "1", hasPass: !!s.get("smtp_pass_enc"),
  });
}));
app.put("/api/admin/smtp", requireAdmin, ah(async (req, res) => {
  const b = req.body || {};
  await setSetting("smtp_host", String(b.host || "").slice(0, 120));
  await setSetting("smtp_port", String(Number(b.port) || 465));
  await setSetting("smtp_secure", b.secure === false ? "0" : "1");
  await setSetting("smtp_user", String(b.user || "").slice(0, 120));
  await setSetting("smtp_from", String(b.from || "").slice(0, 120));
  await setSetting("smtp_from_name", String(b.fromName || "").slice(0, 60));
  await setSetting("smtp_enabled", b.enabled === false ? "0" : "1");
  if (b.pass) await setSetting("smtp_pass_enc", encryptSecret(String(b.pass)));
  ok(res);
}));
app.post("/api/admin/smtp/test", requireAdmin, ah(async (req, res) => {
  const cfg = await getSmtpConfig();
  if (!cfg) return fail(res, 400, "尚未配置可用的 SMTP（后台启用并填写主机与账号，或提供环境变量）");
  const to = String(req.body?.to || authedUser(req).email || "");
  if (!EMAIL_RE.test(to)) return fail(res, 400, "请填写有效的测试收件邮箱");
  const r = await sendMail(to, `${cfg.fromName || (await getSetting("site_name", "己素"))} · 测试邮件`, "这是一封 SMTP 配置测试邮件，收到即表示发信配置可用。");
  if (!r.ok) return fail(res, 502, `测试邮件发送失败：${r.error}`);
  ok(res, { to });
}));

// ---- 天气与位置设置（和风天气 KEY + 腾讯位置服务 KEY，AES-256-GCM 加密存储，接口永不回显明文） ----
app.get("/api/admin/geo", requireAdmin, ah(async (_req, res) => {
  const s = await getSettings(["weather_enabled", "geo_enabled", "amap_key_enc"]);
  ok(res, {
    amap: { weatherEnabled: s.get("weather_enabled") === "1", geoEnabled: s.get("geo_enabled") === "1", hasKey: !!s.get("amap_key_enc") },
  });
}));
app.put("/api/admin/geo", requireAdmin, ah(async (req, res) => {
  const b = req.body?.amap || {};
  if (b.weatherEnabled !== undefined) await setSetting("weather_enabled", b.weatherEnabled === false ? "0" : "1");
  if (b.geoEnabled !== undefined) await setSetting("geo_enabled", b.geoEnabled === false ? "0" : "1");
  if (b.clearKey) await setSetting("amap_key_enc", "");
  else if (b.key) await setSetting("amap_key_enc", encryptSecret(String(b.key).trim().slice(0, 80)));
  ok(res, {
    amap: { hasKey: !!(await getSetting("amap_key_enc")) },
  });
}));

// 和风实况：只读设置、不打日志、不回显 key
// 高德 Web 服务：只读设置、不打日志、不回显 key
// Key 在管理后台「天气与位置」配置（console.amap.com 申请 Web 服务 key）；逆地理与天气共用同一个 key。
// AMAP_API 仅用于测试时指向本地 stub，默认走官方域名；调用时读（import 时不读）
const amapApi = () => env("AMAP_API", "https://restapi.amap.com");
async function amapRegeo(lat: number, lon: number): Promise<{ province: string; city: string; district: string; adcode: string } | { qerror: string }> {
  const key = decryptSecret(await getSetting("amap_key_enc"));
  if (!key) return { qerror: "未配置高德 Key（请在管理后台「天气与位置」填写）" };
  let status = 0, d: any = null;
  try {
    const r = await fetch(`${amapApi()}/v3/geocode/regeo?key=${encodeURIComponent(key)}&location=${lon.toFixed(5)},${lat.toFixed(5)}&extensions=base&output=json`, { signal: AbortSignal.timeout(8000) });
    status = r.status;
    const text = await r.text();
    try { d = text.trim() ? JSON.parse(text) : null; } catch { d = null; }
  } catch {
    return { qerror: "请求高德接口失败（网络或超时）" };
  }
  if (d?.status === "1" && d?.regeocode?.addressComponent) {
    const ac = d.regeocode.addressComponent;
    return {
      province: String(ac.province || ""),
      city: String(Array.isArray(ac.city) ? ac.city[0] || "" : ac.city || ""),
      district: String(Array.isArray(ac.district) ? ac.district[0] || "" : ac.district || ""),
      adcode: String(ac.adcode || ""),
    };
  }
  return { qerror: `高德返回 ${d?.info || d?.infocode || ("HTTP " + status)}` };
}
// 高德逆地理：区县精度（label：区县 → 地级市 → 省）
async function amapReverse(lat: number, lon: number): Promise<{ district: string; city: string; province: string; adcode: string; label: string } | { qerror: string }> {
  if ((await getSetting("geo_enabled")) !== "1") return { qerror: "位置服务未启用" };
  const r = await amapRegeo(lat, lon);
  if ("qerror" in r) return r;
  const p = parseAmapAddressComponent(r);
  if (!p) return { qerror: "未解析到有效地址" };
  return p;
}
// 高德天气实况：先逆地理拿 adcode，再按城市查天气（天气状况与温度均为高德原文）
async function amapWeather(lat: number, lon: number): Promise<{ desc: string; temp: number } | { qerror: string }> {
  if ((await getSetting("weather_enabled")) !== "1") return { qerror: "天气服务未启用" };
  const r = await amapRegeo(lat, lon);
  if ("qerror" in r) return r;
  if (!r.adcode) return { qerror: "未解析到城市代码" };
  const key = decryptSecret(await getSetting("amap_key_enc"));
  if (!key) return { qerror: "未配置高德 Key（请在管理后台「天气与位置」填写）" };
  let status = 0, d: any = null;
  try {
    const resp = await fetch(`${amapApi()}/v3/weather/weatherInfo?key=${encodeURIComponent(key)}&city=${encodeURIComponent(r.adcode)}&extensions=base&output=json`, { signal: AbortSignal.timeout(8000) });
    status = resp.status;
    const text = await resp.text();
    try { d = text.trim() ? JSON.parse(text) : null; } catch { d = null; }
  } catch {
    return { qerror: "请求高德接口失败（网络或超时）" };
  }
  const live = d?.lives?.[0];
  if (d?.status === "1" && live?.weather) {
    const temp = Number(live.temperature);
    return { desc: String(live.weather), temp: Number.isFinite(temp) ? temp : NaN };
  }
  return { qerror: `高德返回 ${d?.info || d?.infocode || ("HTTP " + status)}` };
}
// 编辑器自动获取：高德天气实况（登录态，防额度滥用）；失败返回 503，客户端提示手动填写
app.get("/api/weather/current", requireAuth, ah(async (req, res) => {
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return fail(res, 400, "坐标无效");
  const r = await amapWeather(lat, lon);
  if ("qerror" in r) return res.status(503).json({ ok: false });
  ok(res, { desc: r.desc, temp: r.temp });
}));
// 编辑器自动获取：高德逆地理（登录态，防额度滥用）；失败返回 503，客户端提示手动填写
app.get("/api/geo/reverse", requireAuth, ah(async (req, res) => {
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return fail(res, 400, "坐标无效");
  const r = await amapReverse(lat, lon);
  if ("qerror" in r) return res.status(503).json({ ok: false });
  ok(res, { ...r });
}));
// 管理后台测试：逆地理 + 天气一次返回；默认用达州坐标验证 key 可用性与解析口径
app.post("/api/admin/geo/test", requireAdmin, ah(async (req, res) => {
  const lat = Number(req.body?.lat), lon = Number(req.body?.lon);
  const la = Number.isFinite(lat) ? lat : 31.21, lo = Number.isFinite(lon) ? lon : 107.47;
  const g = await amapReverse(la, lo);
  if ("qerror" in g) return ok(res, { ok: false, error: g.qerror });
  const w = await amapWeather(la, lo);
  if ("qerror" in w) return ok(res, { ok: true, ...g, weatherError: w.qerror });
  ok(res, { ok: true, ...g, desc: w.desc, temp: w.temp });
}));

// 图片代理：SSRF 防护 + 限流，供分享海报加载外链图（同源回源，无 CORS 问题）。
// 不要求登录：分享链接是给任何人看的，未登录访客打开分享、海报里也要能出图；
// 图本身就是公开的（图床直链无需登录即可访问），SSRF 防护与限流仍在，不会变成内网跳板。
// SSRF：只允许 http/https、默认端口，DNS 解析后逐 IP 拦截私网/回环/链路本地；重定向逐跳重验。
app.get("/api/proxy-image", rateLimit(60, 60_000, "proxyimg"), async (req, res) => {
  const raw = String(req.query.url || "");
  if (!raw) return fail(res, 400, "缺少 url 参数");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROXY_TIMEOUT_MS);
  try {
    const target = await assertProxyTarget(raw);
    const { bytes, contentType } = await fetchProxyImage(target, ctrl.signal);
    res.status(200)
      .set("Content-Type", contentType)
      .set("Content-Length", String(bytes.length))
      .set("Cache-Control", "public, max-age=86400")
      .end(bytes);
  } catch (e) {
    if (e instanceof ProxyImageError) {
      console.warn(`[proxy-image] ${e.status} ${raw.slice(0, 160)}: ${e.message}`);
      return fail(res, e.status === 400 ? 400 : 502, e.message);
    }
    console.warn(`[proxy-image] 502 ${raw.slice(0, 160)}: 图片抓取失败`);
    return fail(res, 502, "图片抓取失败");
  } finally {
    clearTimeout(timer);
  }
});

app.get("/api/admin/oauth", requireAdmin, ah(async (req, res) => {
  const s = await getSettings([
    "oauth_github_enabled", "oauth_github_id", "oauth_github_secret_enc",
    "oauth_qq_enabled", "oauth_qq_id", "oauth_qq_secret_enc",
  ]);
  const out: Record<string, unknown> = {};
  for (const p of PROVIDERS) {
    const cfg = providerConfigFrom(s, p);
    out[p] = { enabled: (s.get(`oauth_${p}_enabled`) ?? "0") === "1", clientId: cfg.clientId, hasSecret: cfg.hasSecret, callback: await callbackUri(req, p) };
  }
  ok(res, { providers: out });
}));
app.put("/api/admin/oauth/:provider", requireAdmin, ah(async (req, res) => {
  const p = req.params.provider as Provider;
  if (!PROVIDERS.includes(p)) return fail(res, 404, "不支持的第三方");
  const b = req.body || {};
  await saveProviderConfig(p, b.enabled === true, String(b.clientId || "").slice(0, 200), b.secret ? String(b.secret) : undefined);
  ok(res);
}));
app.post("/api/admin/oauth/test", requireAdmin, ah(async (req, res) => {
  // 低成本校验：仅检查已保存配置非空与回调地址可构造，不真发 OAuth 请求
  const p = req.body?.provider as Provider;
  if (!PROVIDERS.includes(p)) return fail(res, 400, "请选择第三方平台");
  const cfg = await getProviderConfig(p);
  if (!cfg.clientId || !cfg.hasSecret) return fail(res, 400, `${p === "github" ? "GitHub" : "QQ"} 配置不完整：请填写 Client ID/App ID 与密钥后保存`);
  ok(res, { callback: await callbackUri(req, p), message: "配置项完整，回调地址可正常构造" });
}));

// ---------- SSO（作为统一登录提供方，供云盘等自有应用跳转登录） ----------
// 发一次性登录码：已登录用户调用，redirect_uri 必须在管理后台白名单内
app.post("/api/sso/issue", requireAuth, rateLimit(30, 60_000, "sso-issue"), ah(async (req, res) => {
  const redirectUri = String(req.body?.redirect_uri || "");
  if (!(await isRedirectAllowed(redirectUri))) return fail(res, 400, "SSO 未启用或回调地址不在白名单内");
  const code = await issueSsoCode(authedUser(req).id);
  ok(res, { code });
}));
// 验码换身份：云盘服务端用共享密钥调用，一次性，10 分钟有效
app.post("/api/sso/verify", rateLimit(30, 60_000, "sso-verify"), ah(async (req, res) => {
  const userId = await verifySsoCode(String(req.body?.code || ""), String(req.body?.secret || ""));
  if (!userId) return fail(res, 401, "授权码无效或已过期");
  const u = await getUserById(userId);
  if (!u || u.status !== "active") return fail(res, 403, "账号不可用");
  ok(res, { user: { id: u.id, username: u.username, nickname: u.nickname || u.username, role: u.role, email: u.email || "" } });
}));
app.get("/api/admin/sso", requireAdmin, ah(async (_req, res) => {
  const cfg = await getSsoConfig();
  ok(res, { enabled: (await getSetting("sso_enabled")) === "1", hasSecret: cfg.hasSecret, redirectUris: cfg.redirectUris.join("\n") });
}));
app.put("/api/admin/sso", requireAdmin, ah(async (req, res) => {
  const b = req.body || {};
  await saveSsoConfig(b.enabled === true, b.secret ? String(b.secret) : undefined, String(b.redirectUris || ""));
  ok(res);
}));

app.get("/api/health", (_req, res) => ok(res, { time: Date.now() }));

// ---------- 数据备份（导出/恢复，仅管理员） ----------
// 导出走短期签名 token（60 秒有效）防盗链；恢复需二次确认（前端弹窗）。
// 与旧版不同：备份是 JSON（全表 select + upsert 导入），不再是 SQLite 文件；
// 导入为合并语义（备份里没有的行不会被删除），且恢复后立即生效、无需重启。
// 注意：云函数请求体上限 6MB，超大库的恢复文件传不上去（见交接）；
// 恢复前请先导一份当前备份留底——PG 模式下不再自动写 data/backups。
// 导出走短期签名 token（60 秒有效）防盗链；无状态签名，任意云函数实例都能验，
// 不再存进程内存（多实例下生成与下载落在不同实例会认不出令牌）。
// 代价：60 秒内可重复使用（旧版用后即焚），窗口极短且仅管理员能生成，可接受。
app.post("/api/admin/backup/token", requireAdmin, (_req, res) => {
  const token = signPayload({ purpose: "backup-download", exp: Date.now() + 60_000 });
  ok(res, { token });
});
app.get("/api/admin/backup/download", ah(async (req, res) => {
  const p = verifyPayload<{ purpose?: string; exp?: number }>(String(req.query.token || ""));
  if (!p || p.purpose !== "backup-download" || !p.exp || p.exp < Date.now()) {
    return fail(res, 403, "下载凭证无效或已过期，请重新点击导出");
  }
  const data = await exportAllTables();
  const t = new Date();
  const stamp = `${t.getFullYear()}${String(t.getMonth() + 1).padStart(2, "0")}${String(t.getDate()).padStart(2, "0")}-${String(t.getHours()).padStart(2, "0")}${String(t.getMinutes()).padStart(2, "0")}${String(t.getSeconds()).padStart(2, "0")}`;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Disposition", `attachment; filename="notepro-backup-${stamp}.json"`);
  res.send(JSON.stringify({ version: 1, exportedAt: Date.now(), tables: data }));
}));
const backupUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024 } });
app.post("/api/admin/backup/restore", requireAdmin, backupUpload.single("file"), ah(async (req, res) => {
  const buf = req.file?.buffer;
  if (!buf || buf.length < 10) return fail(res, 400, "未收到有效的备份文件");
  let json: unknown;
  try { json = JSON.parse(buf.toString("utf8")); } catch { return fail(res, 400, "文件不是有效的 JSON 备份"); }
  if (!json || typeof json !== "object" || Array.isArray(json)) return fail(res, 400, "备份格式无效");
  const tables = (json as { tables?: unknown }).tables;
  if (!tables || typeof tables !== "object" || Array.isArray(tables)) return fail(res, 400, "备份文件缺少 tables");
  for (const t of ["users", "notes", "settings", "comments", "oauth_accounts", "sessions"]) {
    if (!Array.isArray((tables as Record<string, unknown>)[t])) return fail(res, 400, `备份文件缺少数据表：${t}`);
  }
  await importAllTables(tables);
  console.log("[backup] database restored from JSON backup");
  ok(res, { message: "备份已恢复，立即生效，无需重启。" });
}));

// ---------- 前端静态与 SPA 回退 ----------
// 部分浏览器会兜底请求 /favicon.ico，统一跳到标签页图标
app.get("/favicon.ico", ah(async (_req, res) => {
  res.set("Cache-Control", "no-cache");
  res.redirect(302, DEFAULT_ICON);
}));

// 注册协议勾选指向的静态说明页（服务端直出，不依赖前端路由）
const legalPage = (title: string, body: string) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" /><title>${title}</title>
<style>body{max-width:760px;margin:0 auto;padding:28px 20px 60px;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;line-height:1.8;color:#202124;background:#fff}
h1{font-size:22px;margin-bottom:6px}h2{font-size:16px;margin:22px 0 6px}p,li{font-size:14px;color:#3c4043}ul{padding-left:20px}
a{color:#1a73e8;text-decoration:none}.back{display:inline-block;margin-top:24px;font-size:14px}</style></head>
<body><h1>${title}</h1>${body}<a class="back" href="/">← 返回首页</a></body></html>`;

app.get(["/terms", "/api/terms"], ah(async (_req, res) => {
  const s = await sitePayload();
  const name = s.name || "本站";
  res.type("html").set("Cache-Control", "public, max-age=600").send(legalPage(`${name} 用户协议`, `
<p>欢迎使用 ${name}。注册或使用账号即表示你同意以下约定。</p>
<h2>一、账号</h2>
<ul><li>请使用真实可用的邮箱注册，并妥善保管账号与密码；因个人保管不善造成的损失由本人承担。</li>
<li>账号仅限本人使用，不得出借、转让或用于违法用途。</li></ul>
<h2>二、内容规范</h2>
<ul><li>你对自己发布的笔记、评论、图片等内容负责，应确保拥有相应权利。</li>
<li>禁止发布违法违规、侵权、广告垃圾、恶意攻击他人的内容；平台有权对违规内容作隐藏、下架处理。</li></ul>
<h2>三、隐私与数据</h2>
<ul><li>我们仅收集提供服务所必需的信息（邮箱、用户名、登录会话等），不会出售你的个人信息。</li>
<li>你可以在用户中心导出自己的数据，或注销账号；注销后相关数据将被删除且不可恢复。</li></ul>
<h2>四、服务变更</h2>
<p>平台可能因维护或升级调整功能，并会尽量提前告知。如不同意变更，可停止使用并注销账号。</p>`));
}));

app.get(["/privacy", "/api/privacy"], ah(async (_req, res) => {
  const s = await sitePayload();
  const name = s.name || "本站";
  res.type("html").set("Cache-Control", "public, max-age=600").send(legalPage(`${name} 隐私政策`, `
<p>本政策说明 ${name} 如何收集、使用和保护你的信息。</p>
<h2>一、我们收集的信息</h2>
<ul><li>账号信息：用户名、昵称、邮箱、加密后的密码（不可逆哈希，不保存明文）。</li>
<li>内容信息：你发布的笔记、评论、上传的图片与私信。</li>
<li>登录信息：会话令牌（仅保存哈希）、登录设备与 IP，用于安全校验与登录设备管理。</li>
<li>访问统计：浏览计数按「笔记 + IP 哈希 + 日期」去重，仅保存哈希，不保存原始 IP。</li></ul>
<h2>二、信息的使用</h2>
<ul><li>用于登录验证、邮箱验证码、安全提醒（如换绑邮箱通知）和内容展示。</li>
<li>不会将你的个人信息出售或提供给第三方，法律法规另有规定的除外。</li></ul>
<h2>三、你的权利</h2>
<ul><li>你可以在用户中心查看、修改个人资料，导出自己的数据，或注销账号。</li>
<li>注销后，账号及其笔记、评论、私信、通知将被删除且无法恢复。</li></ul>
<h2>四、联系我们</h2>
<p>如对隐私处理有疑问，可通过站内私信联系管理员。</p>`));
}));

const PUBLIC_DIR = join(process.cwd(), "dist", "public");
if (existsSync(PUBLIC_DIR)) {
  // index:false 关掉静态目录直出首页：所有 HTML 统一经 renderIndex 注入站点信息，
  // 第一帧就是后台设置的站点名/Logo/标签图标，不再先闪默认「己素」与蓝 N，也省一次 /api/site 往返
  // Vite 构建产物带内容哈希：/assets/ 下长缓存 immutable；其余静态文件短缓存
  app.use("/assets", express.static(join(PUBLIC_DIR, "assets"), { maxAge: "365d", immutable: true, index: false, fallthrough: false }));
  app.use(express.static(PUBLIC_DIR, { maxAge: "1h", index: false }));
  let indexCache: string | null = null;
  const escHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  // 主题强调色衍生（与前端 api.ts 的 accentCss 同口径，保持两边一致）
  const shade = (hex: string, amt: number): string => {
    const n = parseInt(hex.slice(1), 16);
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    if (amt >= 0) { r += (255 - r) * amt; g += (255 - g) * amt; b += (255 - b) * amt; }
    else { r *= 1 + amt; g *= 1 + amt; b *= 1 + amt; }
    const c = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");
    return `#${c(r)}${c(g)}${c(b)}`;
  };
  const mix = (h1: string, h2: string, r: number): string => {
    const a = parseInt(h1.slice(1), 16), b = parseInt(h2.slice(1), 16);
    const ch = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");
    const m = (x: number, y: number) => ch(x * r + y * (1 - r));
    return `#${m((a >> 16) & 255, (b >> 16) & 255)}${m((a >> 8) & 255, (b >> 8) & 255)}${m(a & 255, b & 255)}`;
  };
  const luminance = (hex: string): number => {
    const n = parseInt(hex.slice(1), 16);
    const l = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * l((n >> 16) & 255) + 0.7152 * l((n >> 8) & 255) + 0.0722 * l(n & 255);
  };
  const accentStyle = (hex: string): string => {
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return "";
    const onL = luminance(hex) > 0.45 ? "#202124" : "#ffffff";
    const dAcc = shade(hex, 0.28);
    const onD = luminance(dAcc) > 0.45 ? "#202124" : "#ffffff";
    return `<style id="np-accent">:root{--accent:${hex};--accent-dark:${shade(hex, -0.15)};--accent-soft:${mix(hex, "#ffffff", 0.12)};--on-accent:${onL}}` +
      `[data-theme="dark"]{--accent:${dAcc};--accent-dark:${shade(hex, 0.42)};--accent-soft:${mix(hex, "#201d19", 0.30)};--on-accent:${onD}}</style>`;
  };
  const renderIndex = async (): Promise<string> => {
    if (indexCache === null) indexCache = readFileSync(join(PUBLIC_DIR, "index.html"), "utf8");
    const s = await sitePayload();
    const icon = escHtml(DEFAULT_ICON);
    const title = escHtml(s.subtitle ? `${s.name} - ${s.subtitle}` : s.name);
    const boot = JSON.stringify(s).replace(/</g, "\\u003c");
    return indexCache
      .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
      .replace(/(<meta name="description" content=")[^"]*(")/, `$1${escHtml(s.description)}$2`)
      .replace(/<link rel="icon"[^>]*>/, `<link rel="icon" href="${icon}" />`)
      .replace(/<link rel="apple-touch-icon"[^>]*>/, `<link rel="apple-touch-icon" href="${icon}" />`)
      .replace("</head>", `${accentStyle(s.accent)}<script>window.__NP_SITE__=${boot}</script></head>`);
  };
  app.get("*", ah(async (req, res, next) => {
    if (req.path.startsWith("/api/") || req.path.startsWith("/uploads/")) return next();
    res.set("Cache-Control", "no-cache");
    res.type("html").send(await renderIndex());
  }));
}

// 异步路由统一错误处理：DB 未配置等异常一律返回干净的 500 JSON，不泄露内部细节、不退出进程。
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error("[error]", err instanceof Error ? err.message : err);
  if (!res.headersSent) res.status(500).json({ ok: false, error: "服务器内部错误" });
});

// 模块顶层无副作用：到期清理已改由 GET /api/notes、GET /api/notes/:id 顺带触发
// 与 POST /api/admin/expire 手动触发；import 时不跑任何 DB 操作、不建目录、不写文件。

// 直接运行 node dist/server/index.js 时才起 HTTP 服务；
// 被云函数入口 import 时只导出 app、不 listen（监听由平台接管）。
const isMainEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainEntry) {
  // PORT 调用时读（import 时不读业务环境变量）
  const port = envInt("PORT", 3001);
  app.listen(port, () => {
    console.log(`NotePro server listening on :${port}`);
  });
}
