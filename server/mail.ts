import nodemailer from "nodemailer";
import { getDb, must, setSetting, getSettings } from "./db.js";
import { encryptSecret, decryptSecret, sha256, randomToken } from "./util.js";
import { env } from "./env.js";

// ---------- SMTP 配置（后台优先 → env 回退）----------
export interface SmtpConfig {
  host: string; port: number; secure: boolean; user: string; pass: string;
  from: string; fromName: string; enabled: boolean;
}
export async function getSmtpConfig(): Promise<SmtpConfig | null> {
  const s = await getSettings(["smtp_enabled", "smtp_host", "smtp_port", "smtp_secure", "smtp_user", "smtp_pass_enc", "smtp_from", "smtp_from_name"]);
  const enabled = s.get("smtp_enabled") === "1";
  const host = s.get("smtp_host") || "";
  const user = s.get("smtp_user") || "";
  if (enabled && host && user) {
    return {
      host,
      port: Number(s.get("smtp_port") || "465") || 465,
      secure: (s.get("smtp_secure") || "1") === "1",
      user,
      pass: decryptSecret(s.get("smtp_pass_enc") || ""),
      from: s.get("smtp_from") || user,
      fromName: s.get("smtp_from_name") || "",
      enabled: true,
    };
  }
  const eHost = env("SMTP_HOST");
  const eUser = env("SMTP_USER");
  if (eHost && eUser) {
    return {
      host: eHost,
      port: Number(env("SMTP_PORT", "465")) || 465,
      secure: env("SMTP_SECURE", "true") !== "false",
      user: eUser,
      pass: env("SMTP_PASS"),
      from: env("SMTP_FROM") || eUser,
      fromName: env("SMTP_FROM_NAME"),
      enabled: true,
    };
  }
  return null;
}

const PURPOSE_LABEL: Record<string, string> = {
  register: "注册账号",
  reset: "重置密码",
  bind: "绑定邮箱",
  changepw: "修改密码",
};

export async function sendMail(to: string, subject: string, text: string, html?: string): Promise<{ ok: boolean; error?: string; logged?: boolean }> {
  const cfg = await getSmtpConfig();
  if (!cfg) {
    console.log(`[email-code] SMTP 未配置，邮件本应发送至 ${to}：${subject} | ${text}`);
    return { ok: true, logged: true };
  }
  try {
    const transport = nodemailer.createTransport({
      host: cfg.host, port: cfg.port, secure: cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass },
    });
    const from = cfg.fromName ? `${cfg.fromName} <${cfg.from}>` : cfg.from;
    await transport.sendMail({ from, to, subject, text, html: html || text });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ---------- 邮箱验证码：6 位 / 10 分钟 / 60 秒重发，purpose 隔离 ----------
export async function sendEmailCode(email: string, purpose: string): Promise<{ ok: boolean; error?: string; retryAfter?: number }> {
  const now = Date.now();
  const lastRows = (await must(
    getDb().from("email_codes").select("created_at")
      .eq("email", email).eq("purpose", purpose)
      .order("id", { ascending: false }).limit(1),
  )) as { created_at: number }[];
  const last = lastRows[0];
  if (last && now - last.created_at < 60_000) {
    return { ok: false, error: "发送过于频繁，请 60 秒后再试", retryAfter: Math.ceil((60_000 - (now - last.created_at)) / 1000) };
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  await must(getDb().from("email_codes").insert({
    email, purpose, code_hash: sha256(`${email}|${purpose}|${code}`),
    expires_at: now + 10 * 60_000, created_at: now,
  }));
  const label = PURPOSE_LABEL[purpose] || "验证";
  const s = await getSettings(["site_name", "site_icp", "site_url", "site_logo"]);
  const site = s.get("site_name") || "己素";
  const icp = s.get("site_icp") || "";
  const siteUrl = (s.get("site_url") || "").replace(/\/$/, "");
  const siteLogo = s.get("site_logo") || "";
  const year = new Date().getFullYear();
  const smtpCfg = await getSmtpConfig();
  const fromName = smtpCfg?.fromName || site;
  const subject = `${fromName} · ${label}验证码`;
  // 邮件内图片必须是绝对地址：logo = 站点地址 + logo 路径；无 logo 配置时用默认图标
  const logoUrl = siteUrl ? `${siteUrl}${siteLogo || "/favicon-32.png?v=2"}` : "";
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const footer = `© ${year} ${site} · Jisu${icp ? ` · ${icp}` : ""}`;
  const text = `您正在${label}，验证码是 ${code}（10 分钟内有效）。如非本人操作请忽略。${siteUrl ? `\n${site}：${siteUrl}` : ""}\n\n此邮件由系统自动发送，请勿直接回复。如非本人操作，请忽略本邮件。\n${footer}`;
  const html = `<div style="font-family:Arial,'Microsoft YaHei',sans-serif;max-width:560px;margin:0 auto;border:1px solid #dadce0;padding:24px">
  ${logoUrl ? `<a href="${esc(siteUrl)}" style="display:inline-block;text-decoration:none"><img src="${esc(logoUrl)}" alt="${esc(site)}" style="height:38px;display:block" /></a>` : ""}
  <h2 style="color:#1a73e8;margin:${logoUrl ? "16px" : "0"} 0 12px">${esc(site)} · ${label}验证码</h2>
  <p style="color:#3c4043;font-size:14px">您正在${label}，验证码是：</p>
  <p style="font-size:28px;letter-spacing:6px;color:#202124;margin:12px 0"><strong>${code}</strong></p>
  <p style="color:#80868b;font-size:12px">10 分钟内有效。</p>
  <hr style="border:none;border-top:1px solid #dadce0;margin:20px 0 12px" />
  <p style="color:#80868b;font-size:12px;margin:0 0 4px">此邮件由系统自动发送，请勿直接回复。如非本人操作，请忽略本邮件。</p>
  <p style="color:#80868b;font-size:12px;margin:0">${esc(footer)}</p></div>`;
  const r = await sendMail(email, subject, text, html);
  if (!r.ok) return { ok: false, error: `邮件发送失败：${r.error}` };
  if (r.logged) console.log(`[email-code] ${email} (${purpose}) 验证码：${code}`);
  return { ok: true };
}

// 单个验证码最多允许输错 5 次：超过后该码作废（防暴力枚举）
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export async function verifyEmailCode(email: string, purpose: string, code: string): Promise<boolean> {
  const rows = (await must(
    getDb().from("email_codes").select("id,code_hash,attempts")
      .eq("email", email).eq("purpose", purpose)
      .eq("consumed", 0).gt("expires_at", Date.now())
      .order("id", { ascending: false }).limit(1),
  )) as { id: number; code_hash: string; attempts: number }[];
  const row = rows[0];
  if (!row) return false;
  if (Number(row.attempts || 0) >= EMAIL_CODE_MAX_ATTEMPTS) return false;
  if (row.code_hash !== sha256(`${email}|${purpose}|${code}`)) {
    await must(getDb().from("email_codes").update({ attempts: Number(row.attempts || 0) + 1 }).eq("id", row.id));
    return false;
  }
  await must(getDb().from("email_codes").update({ consumed: 1 }).eq("id", row.id));
  return true;
}

// ---------- 滑块拼图：SVG 背景（带缺口）+ 滑块块，答案不下发 ----------
export const SLIDER_W = 320;
export const SLIDER_H = 120;
export const PIECE = 44;

const SLIDER_COLORS = ["#1a73e8", "#34a853", "#fbbc04", "#ea4335", "#9aa0a6", "#5f6368"];
function scenery(seed: number): string {
  // 用简单 LCG 生成可复现的几何背景纹样（圆/矩形），缺口填色固定 #202124 描边白
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  let shapes = "";
  for (let i = 0; i < 14; i++) {
    const c = SLIDER_COLORS[Math.floor(rnd() * SLIDER_COLORS.length)];
    if (rnd() > 0.5) {
      shapes += `<circle cx="${Math.floor(rnd() * SLIDER_W)}" cy="${Math.floor(rnd() * SLIDER_H)}" r="${8 + Math.floor(rnd() * 26)}" fill="${c}" opacity="0.55"/>`;
    } else {
      shapes += `<rect x="${Math.floor(rnd() * (SLIDER_W - 60))}" y="${Math.floor(rnd() * (SLIDER_H - 40))}" width="${24 + Math.floor(rnd() * 60)}" height="${16 + Math.floor(rnd() * 40)}" fill="${c}" opacity="0.5"/>`;
    }
  }
  return shapes;
}

export async function createSliderChallenge(): Promise<{ id: string; bg: string; piece: string; y: number }> {
  const id = randomToken(12);
  const answer = 40 + Math.floor(Math.random() * (SLIDER_W - PIECE - 60));
  const seed = Math.floor(Math.random() * 1e9);
  await must(getDb().from("slider_challenges").insert({ id, answer, expires_at: Date.now() + 5 * 60_000 }));
  const py = 30 + Math.floor(Math.random() * (SLIDER_H - PIECE - 60));
  const shapes = scenery(seed);
  const gapPath = `M ${answer} ${py} h ${PIECE} v ${PIECE} h -${PIECE} Z`;
  const bg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SLIDER_W}" height="${SLIDER_H}" viewBox="0 0 ${SLIDER_W} ${SLIDER_H}">
<rect width="${SLIDER_W}" height="${SLIDER_H}" fill="#e8f0fe"/>${shapes}
<path d="${gapPath}" fill="#202124" opacity="0.85" stroke="#ffffff" stroke-width="2"/></svg>`;
  const piece = `<svg xmlns="http://www.w3.org/2000/svg" width="${PIECE}" height="${PIECE}" viewBox="0 0 ${PIECE} ${PIECE}">
<svg x="${-answer}" y="${-py}" width="${SLIDER_W}" height="${SLIDER_H}"><rect width="${SLIDER_W}" height="${SLIDER_H}" fill="#e8f0fe"/>${shapes}</svg>
<path d="M 0 0 h ${PIECE} v ${PIECE} h -${PIECE} Z" fill="none" stroke="#ffffff" stroke-width="2"/></svg>`;
  return { id, bg, piece, y: py };
}

export async function verifySlider(challengeId: string, x: number): Promise<{ ok: boolean; ticket?: string; error?: string }> {
  const row = (await must(
    getDb().from("slider_challenges").select("answer,expires_at,used").eq("id", challengeId).maybeSingle(),
  )) as { answer: number; expires_at: number; used: number } | null;
  if (!row || row.used || row.expires_at < Date.now()) return { ok: false, error: "滑块验证已过期，请刷新" };
  await must(getDb().from("slider_challenges").update({ used: 1 }).eq("id", challengeId));
  if (Math.abs(x - row.answer) > 8) return { ok: false, error: "滑块位置不正确，请重试" };
  const ticket = randomToken(24);
  await must(getDb().from("tickets").insert({ token: ticket, expires_at: Date.now() + 5 * 60_000 }));
  return { ok: true, ticket };
}

export async function consumeTicket(token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const row = (await must(
    getDb().from("tickets").select("expires_at,consumed").eq("token", token).maybeSingle(),
  )) as { expires_at: number; consumed: number } | null;
  if (!row || row.consumed || row.expires_at < Date.now()) return false;
  await must(getDb().from("tickets").update({ consumed: 1 }).eq("token", token));
  return true;
}

// ---------- 点字验证（替代滑块）：点击图片中指定的汉字 ----------
export const WORD_W = 300;
export const WORD_H = 110;
const WORD_CHARS = ["人","大","小","中","上","下","左","右","天","地","日","月","水","火","木","金","土","好","学","乐","爱","心","手","目","耳","口","山","石","田","力"];
const WORD_COUNT = 6;      // 图中总字数
const WORD_TARGET = 3;     // 需按序点击的字数
const WORD_TOL = 26;       // 点击容差（像素）

export async function createWordChallenge(): Promise<{ id: string; svg: string; targets: string[] }> {
  const id = randomToken(12);
  // 随机选 6 个不重复的字
  const pool = [...WORD_CHARS].sort(() => Math.random() - 0.5);
  const chars = pool.slice(0, WORD_COUNT);
  // 随机选 3 个作为目标（按在 chars 中的随机顺序）
  const idxs = [...Array(WORD_COUNT).keys()].sort(() => Math.random() - 0.5).slice(0, WORD_TARGET);
  const targets = idxs.map(i => chars[i]);
  // 随机位置（避免重叠）：6 个字分两行，每行 3 个，x 在列内随机，y 在行内随机
  const placed: { ch: string; x: number; y: number }[] = [];
  const cols = 3, rows = 2;
  const cw = WORD_W / cols, rh = WORD_H / rows;
  let k = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = Math.floor(c * cw + 18 + Math.random() * (cw - 52));
      const y = Math.floor(r * rh + 34 + Math.random() * (rh - 58));
      placed.push({ ch: chars[k++], x, y });
    }
  }
  // 背景点缀
  let deco = "";
  const rnd = Math.random;
  for (let i = 0; i < 8; i++) {
    deco += `<circle cx="${Math.floor(rnd() * WORD_W)}" cy="${Math.floor(rnd() * WORD_H)}" r="${3 + Math.floor(rnd() * 8)}" fill="#dbe7f5" opacity="0.7"/>`;
  }
  const texts = placed.map(p =>
    `<text x="${p.x}" y="${p.y}" font-size="30" fill="#1a1a1a" font-family="sans-serif" text-anchor="middle" dominant-baseline="middle">${p.ch}</text>`
  ).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WORD_W}" height="${WORD_H}" viewBox="0 0 ${WORD_W} ${WORD_H}"><rect width="${WORD_W}" height="${WORD_H}" fill="#f2f6fc"/>${deco}${texts}</svg>`;
  await must(getDb().from("word_challenges").insert({
    id, chars_json: JSON.stringify(placed), targets_json: JSON.stringify(targets),
    expires_at: Date.now() + 5 * 60_000,
  }));
  return { id, svg, targets };
}

export async function verifyWord(challengeId: string, points: { x: number; y: number }[]): Promise<{ ok: boolean; ticket?: string; error?: string }> {
  const row = (await must(
    getDb().from("word_challenges").select("chars_json,targets_json,expires_at,used").eq("id", challengeId).maybeSingle(),
  )) as { chars_json: string; targets_json: string; expires_at: number; used: number } | null;
  if (!row || row.used || row.expires_at < Date.now()) return { ok: false, error: "验证已过期，请刷新" };
  await must(getDb().from("word_challenges").update({ used: 1 }).eq("id", challengeId));
  let placed: { ch: string; x: number; y: number }[];
  let targets: string[];
  try {
    placed = JSON.parse(row.chars_json);
    targets = JSON.parse(row.targets_json);
  } catch {
    return { ok: false, error: "验证数据异常，请刷新" };
  }
  if (!Array.isArray(points) || points.length !== targets.length) return { ok: false, error: "请按顺序点击全部指定文字" };
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const pos = placed.find(p => p.ch === t);
    const pt = points[i];
    if (!pos || typeof pt?.x !== "number" || typeof pt?.y !== "number") return { ok: false, error: "点击顺序不正确，请重试" };
    const dx = pt.x - pos.x, dy = pt.y - pos.y;
    if (dx * dx + dy * dy > WORD_TOL * WORD_TOL) return { ok: false, error: "点击位置不正确，请重试" };
  }
  const ticket = randomToken(24);
  await must(getDb().from("tickets").insert({ token: ticket, expires_at: Date.now() + 5 * 60_000 }));
  return { ok: true, ticket };
}

export { setSetting, encryptSecret };
