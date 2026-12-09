// 己素图床（share.jisu.cn）服务端调用：一次性上传 token 签发、画廊记录、文件删除。
//
// 约定（图床侧已定稿，照抄）：
// - 一次性 token：v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>；
//   payload = {exp（unix 秒）, nonce（32 位小写 hex）, uid, purpose: "upload"}；
//   HMAC 密钥 = IMGBED_SERVICE_TOKEN，HMAC 输入是 base64url payload 段本身。
//   图床验签顺序：签名 → purpose → exp → nonce 格式 → 查 KV（upload_nonce_<nonce>，存在即 401 复用）。
// - 服务端 token：Authorization: Bearer <IMGBED_SERVICE_TOKEN>；放行 POST /api/upload、
//   POST /api/file/delete、/image-records 写操作。
// - POST /image-records：单条 body 即记录对象，必填 id、url、createdAt；批量 {records: [...]} 最多 50 条。
// - POST /api/upload 成功返回 data {url, path, thumbnailUrl, size, type, isVideo}，
//   其中 url = https://share.jisu.cn/api/f/<path>，即 path 是直链在 /api/f/ 之后的部分，
//   孤儿清理可由 URL 反查 media 行（media.path = 图床返回的 path）。
// - 所有图床调用失败只记日志、不抛错：调用方按“失败即未删/未记”走降级路径，绝不阻断主流程。

import { randomBytes, createHmac } from "node:crypto";
import { env } from "./env.js";

export const IMGBED_BASE = "https://share.jisu.cn";
export const IMGBED_UPLOAD_URL = `${IMGBED_BASE}/api/upload`;
export const IMGBED_F_PREFIX = `${IMGBED_BASE}/api/f/`;
export const UPLOAD_TOKEN_TTL_SEC = 600;

export function imgbedServiceToken(): string {
  return env("IMGBED_SERVICE_TOKEN");
}

// ---------- 一次性上传 token ----------
export interface OneTimeUploadPayload {
  exp: number;
  nonce: string;
  uid: number;
  purpose: "upload";
}

export function signUploadToken(uid: number): string | null {
  const secret = imgbedServiceToken();
  if (!secret) return null;
  const payload: OneTimeUploadPayload = {
    exp: Math.floor(Date.now() / 1000) + UPLOAD_TOKEN_TTL_SEC,
    nonce: randomBytes(16).toString("hex"),
    uid,
    purpose: "upload",
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(payloadB64).digest("base64url");
  return `v1.${payloadB64}.${sig}`;
}

// ---------- 正文里的图床直链 ----------
const IMGBED_URL_RE = /https:\/\/share\.jisu\.cn\/api\/f\/[^\s)"'\]]+/g;
export function imgbedUrlsOf(content: string): string[] {
  return [...new Set((content || "").match(IMGBED_URL_RE) || [])];
}
// 直链在 /api/f/ 之后的部分就是图床返回的 path（即 media.path）
export function imgbedFileKey(url: string): string | null {
  if (!url.startsWith(IMGBED_F_PREFIX)) return null;
  const key = url.slice(IMGBED_F_PREFIX.length).split(/[?#]/)[0];
  return key || null;
}

// ---------- 画廊记录 ----------
export interface ImageRecordInput {
  id: string;
  name?: string;
  url: string;
  thumbnailUrl?: string;
  size?: number;
  type?: string;
  isVideo?: boolean;
  width?: number;
  height?: number;
  createdAt: number;
}

// 写一条画廊记录。成功返回 true；失败只记日志返回 false（调用方不阻断）。
export async function saveImageRecord(rec: ImageRecordInput): Promise<boolean> {
  const token = imgbedServiceToken();
  if (!token) {
    console.warn("[imgbed] IMGBED_SERVICE_TOKEN 未配置，跳过画廊记录写入");
    return false;
  }
  try {
    const r = await fetch(`${IMGBED_BASE}/image-records`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(rec),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      console.warn(`[imgbed] 写画廊记录失败：HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
      return false;
    }
    return true;
  } catch (e) {
    console.warn(`[imgbed] 写画廊记录失败：${(e as Error).message}`);
    return false;
  }
}

// 彻底删除一条画廊记录（联动删 CNB 源文件）。成功返回 true，失败返回 false。
export async function deleteImageRecord(recordId: string): Promise<boolean> {
  const token = imgbedServiceToken();
  if (!token) {
    console.warn("[imgbed] IMGBED_SERVICE_TOKEN 未配置，跳过画廊记录删除");
    return false;
  }
  try {
    const r = await fetch(`${IMGBED_BASE}/image-records?id=${encodeURIComponent(recordId)}&purge=1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      console.warn(`[imgbed] 删画廊记录失败：HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
      return false;
    }
    return true;
  } catch (e) {
    console.warn(`[imgbed] 删画廊记录失败：${(e as Error).message}`);
    return false;
  }
}

// 直接删图床文件（按 URL，404 视为成功）。成功返回 true，失败返回 false。
export async function deleteImgbedFiles(urls: string[]): Promise<boolean> {
  const list = [...new Set(urls)].filter(Boolean).slice(0, 50);
  if (!list.length) return true;
  const token = imgbedServiceToken();
  if (!token) {
    console.warn("[imgbed] IMGBED_SERVICE_TOKEN 未配置，跳过图床文件删除");
    return false;
  }
  try {
    const r = await fetch(`${IMGBED_BASE}/api/file/delete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ urls: list }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      console.warn(`[imgbed] 删图床文件失败：HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
      return false;
    }
    return true;
  } catch (e) {
    console.warn(`[imgbed] 删图床文件失败：${(e as Error).message}`);
    return false;
  }
}
