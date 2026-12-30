export interface UserInfo {
  id: number; username: string; nickname: string; avatar: string; signature: string;
  role: string; status: string; createdAt: number; email: string | null; hasPassword?: boolean;
}
export interface AuthorInfo { id: number; username: string; nickname: string; avatar: string }
export interface NoteInfo {
  id: number; userId: number; title: string; content: string; tags: string[];
  weather: string; location: string; visibility: string; pinned: boolean; archived: boolean;
  createdAt: number; updatedAt: number; author: AuthorInfo | null;
  allowComments: boolean; commentCount: number; viewCount: number; expiresAt: number | null;
  // gated：未登录时首页的登录可见卡片（标题/正文/标签等已抹掉，只剩作者与时间）
  gated?: boolean;
}
export interface CommentInfo {
  id: number; noteId: number; userId: number; content: string; createdAt: number;
  author: AuthorInfo | null;
}
export interface SiteInfo {
  name: string; subtitle: string; description: string; keywords: string; footer: string;
  icp: string; logo: string; accent: string; registerOpen: boolean; inviteOnly: boolean;
  videoUpload: { enabled: boolean; maxMb: number }; oauthProviders: string[];
  navLinks: { name: string; url: string }[];
}

// ---------- 主题强调色 ----------
// 全站强调色收敛到 --accent 及其衍生（--accent-dark 悬停、--accent-soft 浅底、--on-accent 其上文字），
// 默认蓝色；后台设置后服务端随 HTML 注入、客户端水合时同步，首帧即生效
function shade(hex: string, amt: number): string {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  if (amt >= 0) { r += (255 - r) * amt; g += (255 - g) * amt; b += (255 - b) * amt; }
  else { r *= 1 + amt; g *= 1 + amt; b *= 1 + amt; }
  const c = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}
function mix(h1: string, h2: string, r: number): string {
  const a = parseInt(h1.slice(1), 16), b = parseInt(h2.slice(1), 16);
  const ch = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");
  const m = (x: number, y: number) => ch(x * r + y * (1 - r));
  return `#${m((a >> 16) & 255, (b >> 16) & 255)}${m((a >> 8) & 255, (b >> 8) & 255)}${m(a & 255, b & 255)}`;
}
function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const l = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * l((n >> 16) & 255) + 0.7152 * l((n >> 8) & 255) + 0.0722 * l(n & 255);
}
export function accentCss(hex: string): string {
  const onL = luminance(hex) > 0.45 ? "#202124" : "#ffffff";
  const dAcc = shade(hex, 0.28);
  const onD = luminance(dAcc) > 0.45 ? "#202124" : "#ffffff";
  return `:root{--accent:${hex};--accent-dark:${shade(hex, -0.15)};--accent-soft:${mix(hex, "#ffffff", 0.12)};--on-accent:${onL}}` +
    `[data-theme="dark"]{--accent:${dAcc};--accent-dark:${shade(hex, 0.42)};--accent-soft:${mix(hex, "#201d19", 0.30)};--on-accent:${onD}}`;
}
export function applyAccent(hex: string): void {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
  let el = document.getElementById("np-accent") as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.id = "np-accent";
    document.head.appendChild(el);
  }
  el.textContent = accentCss(hex);
}

// 首屏站点信息：只读上次访问的本地缓存，没有则返回 null（调用方先渲染中性占位，
// 等 /api/site 回来再填真品牌；首帧品牌闪烁可接受，不再依赖服务端注入）
export function bootSite(): SiteInfo | null {
  try {
    const c = localStorage.getItem("np-site");
    if (c) {
      const s = JSON.parse(c) as SiteInfo;
      if (s && typeof s.name === "string") return s;
    }
  } catch { /* 缓存损坏则忽略 */ }
  return null;
}
export function cacheSite(s: SiteInfo): void {
  try { localStorage.setItem("np-site", JSON.stringify(s)); } catch { /* 存储不可用则忽略 */ }
}
export const DEFAULT_ICON = "/favicon-32.png?v=3";
export function syncFavicon(href: string): void {
  for (const rel of ["icon", "apple-touch-icon"]) {
    const link = document.querySelector(`link[rel="${rel}"]`);
    if (link && link.getAttribute("href") !== href) link.setAttribute("href", href);
  }
}

// 接口错误：保留服务端返回的 code（如 login_required），供页面区分同类失败
export class ApiError extends Error {
  code?: string;
  status: number;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok || data.ok === false) {
    throw new ApiError(String(data.error || `请求失败（${r.status}）`), r.status, typeof data.code === "string" ? data.code : undefined);
  }
  return data as T;
}
export const api = {
  get: <T>(url: string) => req<T>("GET", url),
  post: <T>(url: string, body?: unknown) => req<T>("POST", url, body ?? {}),
  put: <T>(url: string, body?: unknown) => req<T>("PUT", url, body ?? {}),
  patch: <T>(url: string, body?: unknown) => req<T>("PATCH", url, body ?? {}),
  del: <T>(url: string) => req<T>("DELETE", url),
  async upload(url: string, file: File): Promise<{ path: string; url: string }> {
    const fd = new FormData();
    fd.append("file", file);
    const r = await fetch(url, { method: "POST", body: fd, credentials: "same-origin" });
    const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok || data.ok === false) throw new Error(String(data.error || "上传失败"));
    return data as unknown as { path: string; url: string };
  },
  // 笔记内图片/视频：浏览器直传图床（己素图床），不经过本站 /api/upload。
  // 1) 向本站换一次性上传 token；2) 直传图床；3) 回本站登记完成，正文用登记返回的 url。
  async uploadToken(): Promise<{ token: string; uploadUrl: string; expiresIn: number }> {
    return req<{ token: string; uploadUrl: string; expiresIn: number }>("POST", "/api/upload/token", {});
  },
  async uploadNoteMedia(file: File): Promise<{ url: string }> {
    const { token, uploadUrl } = await api.uploadToken();
    const fd = new FormData();
    fd.append("file", file);
    const r = await fetch(uploadUrl, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: fd });
    const data = (await r.json().catch(() => ({}))) as {
      code?: number; msg?: string;
      data?: { url: string; path: string; thumbnailUrl: string; size: number; type: string; isVideo: boolean };
    };
    if (!r.ok || data.code !== 0 || !data.data) throw new Error(String(data.msg || "上传失败"));
    const d = data.data;
    const done = await req<{ ok: boolean; url: string }>("POST", "/api/upload/complete", {
      url: d.url, path: d.path, thumbnailUrl: d.thumbnailUrl, size: d.size, type: d.type, isVideo: d.isVideo, name: file.name,
    });
    return { url: done.url };
  },
};

export const fmtTime = (ts: number) => {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
// 到期删除倒计时：超过一天按天，最后一天按小时，最后一小时按分钟
export const fmtExpiry = (expiresAt: number, now = Date.now()): string => {
  const ms = expiresAt - now;
  if (ms <= 0) return "即将删除";
  const min = Math.ceil(ms / 60000);
  if (min >= 1440) return `${Math.ceil(min / 1440)}天后删除`;
  if (min >= 60) return `${Math.ceil(min / 60)}小时后删除`;
  return `${min}分钟后删除`;
};
export const fmtDate = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
