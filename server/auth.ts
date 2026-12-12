import type { Request, Response, NextFunction } from "express";
import { getDb, must, checkRateLimit } from "./db.js";
import type { UserRow } from "./db.js";
import { sha256, randomToken, maskEmail } from "./util.js";

export type { UserRow };

export async function getUserById(id: number): Promise<UserRow | undefined> {
  const row = (await must(
    getDb().from("users").select("*").eq("id", id).maybeSingle(),
  )) as UserRow | null;
  return row ?? undefined;
}
export async function getUserByUsername(u: string): Promise<UserRow | undefined> {
  const row = (await must(
    getDb().from("users").select("*").eq("username", u).maybeSingle(),
  )) as UserRow | null;
  return row ?? undefined;
}
export async function getUserByEmail(e: string): Promise<UserRow | undefined> {
  const row = (await must(
    getDb().from("users").select("*").eq("email", e).maybeSingle(),
  )) as UserRow | null;
  return row ?? undefined;
}

export function publicUser(u: UserRow, self = false) {
  return {
    id: u.id,
    username: u.username,
    nickname: u.nickname || u.username,
    avatar: u.avatar,
    signature: u.signature,
    role: u.role,
    status: u.status,
    createdAt: u.created_at,
    email: self ? u.email : (u.email ? maskEmail(u.email) : null),
    hasPassword: !!u.password_hash,
  };
}

// ---------- 会话（token 哈希存储，可按会话下线）----------
export async function createSession(req: Request, userId: number): Promise<string> {
  const token = randomToken(32);
  await must(getDb().from("sessions").insert({
    user_id: userId,
    token_hash: sha256(token),
    ua: String(req.headers["user-agent"] || "").slice(0, 200),
    ip: req.ip || "",
    created_at: Date.now(),
    expires_at: Date.now() + 30 * 24 * 3600_000,
  }));
  return token;
}
export function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
// HTTPS 下给会话 Cookie 加 Secure，防 HTTP 回落时被带出；本地 http 开发不加，免得登不上
function cookieSecure(req: Request): string {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  return proto === "https" || req.secure ? "; Secure" : "";
}
export function setSessionCookie(req: Request, res: Response, token: string) {
  res.setHeader("Set-Cookie", `np_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}${cookieSecure(req)}`);
}
export function clearSessionCookie(req: Request, res: Response) {
  res.setHeader("Set-Cookie", `np_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecure(req)}`);
}
export async function getSessionUser(req: Request): Promise<UserRow | null> {
  const token = parseCookies(req)["np_session"];
  if (!token) return null;
  const row = (await must(
    getDb().from("sessions").select("user_id")
      .eq("token_hash", sha256(token)).gt("expires_at", Date.now()).maybeSingle(),
  )) as { user_id: number } | null;
  if (!row) return null;
  const u = await getUserById(row.user_id);
  if (!u || u.status !== "active") return null;
  return u;
}
export async function destroySession(req: Request): Promise<void> {
  const token = parseCookies(req)["np_session"];
  if (token) await must(getDb().from("sessions").delete().eq("token_hash", sha256(token)));
}
export async function destroyOtherSessions(userId: number, req: Request): Promise<void> {
  const token = parseCookies(req)["np_session"];
  if (token) {
    await must(getDb().from("sessions").delete().eq("user_id", userId).neq("token_hash", sha256(token)));
  } else {
    await must(getDb().from("sessions").delete().eq("user_id", userId));
  }
}
export async function destroyAllSessions(userId: number): Promise<void> {
  await must(getDb().from("sessions").delete().eq("user_id", userId));
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  getSessionUser(req).then((u) => {
    if (!u) return res.status(401).json({ error: "请先登录" });
    (req as Request & { user: UserRow }).user = u;
    next();
  }).catch(next);
}
export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  getSessionUser(req).then((u) => {
    if (!u) return res.status(401).json({ error: "请先登录" });
    if (u.role !== "admin") return res.status(403).json({ error: "需要管理员权限" });
    (req as Request & { user: UserRow }).user = u;
    next();
  }).catch(next);
}
export const authedUser = (req: Request) => (req as Request & { user: UserRow }).user;

// ---------- 限流（参考程序的限流口径：按 IP 在窗口内计数；计数进 PG，多实例共享）----------
export function rateLimit(max: number, windowMs: number, keyPrefix = "") {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = keyPrefix + (req.ip || "");
    checkRateLimit(key, max, Math.ceil(windowMs / 1000)).then((allowed) => {
      if (!allowed) return res.status(429).json({ error: "请求过于频繁，请稍后再试" });
      next();
    }).catch(next);
  };
}
