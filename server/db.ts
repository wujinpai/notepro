// NotePro 数据层：@edgeone/makers-pg（EdgeOne PostgreSQL Data API）异步实现。
//
// 约定：
// - 客户端懒创建：只有第一次真正查询时才 createClient。MY_PG_URL /
//   MY_PG_SECRET_KEY 缺失时，import 与应用启动绝不抛错，只有查询时才报
//   清晰的错（getDb() 抛错 → 路由经统一错误中间件返回 500 JSON）。
// - 查询永不抛错、永远 resolve { data, error }，所以每个查询都要过 must()。
// - update/delete 必须带过滤器（否则本地 FILTER_REQUIRED）；查 NULL 用
//   .is() 不用 .eq(col, null)；upsert 按主键合并，没有 onConflict 参数。
// - from() 无泛型，行类型靠外层 as 断言。
// - 没有任意 SQL 入口、没有事务 API：多表原子操作与复杂查询走预先建好的
//   SQL 函数 + getDb().rpc()，定义见 db/migrations/0002_functions.sql
//   （与 db/pg-schema.sql 末尾同一份）。
// - 时间戳沿用旧口径：毫秒 epoch 整数（BIGINT），应用层全部按 Date.now() 读写。

import { createClient } from "@edgeone/makers-pg";
import type { Client, Result } from "@edgeone/makers-pg";
import { env } from "./env.js";

// ---------- 客户端（懒创建） ----------
let client: Client | null = null;

export function getDb(): Client {
  if (client) return client;
  const url = env("MY_PG_URL");
  const key = env("MY_PG_SECRET_KEY");
  if (!url || !key) {
    throw new Error("PostgreSQL 未配置：缺少 MY_PG_URL / MY_PG_SECRET_KEY 环境变量");
  }
  client = createClient(url, key);
  return client;
}

// ---------- 统一处理 { data, error }：有 error 就抛 Error ----------
export async function must<T>(p: PromiseLike<Result<T>>): Promise<T> {
  const r = await p;
  if (r.error) throw new Error(r.error.message);
  return r.data as T;
}

// ---------- 行类型（列名/类型与 db/pg-schema.sql 一致） ----------
export interface UserRow {
  id: number; username: string; email: string | null; password_hash: string | null;
  nickname: string; avatar: string; signature: string; role: string; status: string; created_at: number;
}
export interface OauthAccountRow {
  id: number; user_id: number; provider: string; openid: string; unionid: string;
  provider_nickname: string; provider_avatar: string; created_at: number;
}
export interface EmailCodeRow {
  id: number; email: string; purpose: string; code_hash: string;
  expires_at: number; created_at: number; consumed: number;
}
export interface SliderChallengeRow { id: string; answer: number; expires_at: number; used: number }
export interface WordChallengeRow {
  id: string; chars_json: string; targets_json: string; expires_at: number; used: number;
}
export interface TicketRow { token: string; expires_at: number; consumed: number }
export interface SessionRow {
  id: number; user_id: number; token_hash: string; ua: string; ip: string;
  created_at: number; expires_at: number;
}
export interface NoteRow {
  id: number; user_id: number; title: string; content: string; tags: string;
  weather: string; location: string; visibility: string; pinned: number; archived: number;
  allow_comments: number; created_at: number; updated_at: number;
  expires_at: number | null; share_token: string; view_count: number;
}
export interface CommentRow {
  id: number; note_id: number; user_id: number; content: string; created_at: number;
}
export interface MediaRow {
  id: number; user_id: number; filename: string; path: string; mime: string;
  size: number; created_at: number; imgbed_record_id: string | null;
}
export interface SettingRow { key: string; value: string }
export interface InviteCodeRow {
  code: string; created_at: number; used_at: number | null; used_by: number | null;
}
export interface DmThreadRow {
  id: number; user_a: number; user_b: number; a_last_read: number;
  b_last_read: number; updated_at: number;
}
export interface DmMessageRow {
  id: number; thread_id: number; sender_id: number; content: string; created_at: number;
}
export interface VisitRow { id: number; ip: string; ua: string; path: string; created_at: number }
export interface SiteViewRow { day: string; views: number }
export interface SsoCodeRow {
  code_hash: string; user_id: number; created_at: number; used: number;
}
export interface RateLimitRow { key: string; count: number; window_start: number }

// ---------- settings KV ----------
// 读缓存：settings 表很小，整表一次取回并缓存 30 秒，避免每个 SSR/RSS 请求
// 都打一次数据库（单实例内存缓存；多实例各自缓存，最坏 30 秒内看到旧值）。
// 写入（setSetting / 备份恢复）立即失效本实例缓存。
const SETTINGS_TTL_MS = 30_000;
let settingsCache: { at: number; map: Map<string, string> } | null = null;

export function invalidateSettingsCache(): void {
  settingsCache = null;
}

async function loadSettings(): Promise<Map<string, string>> {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.map;
  const rows = (await must(
    getDb().from("settings").select("key,value"),
  )) as SettingRow[];
  const map = new Map(rows.map((r) => [r.key, r.value]));
  settingsCache = { at: Date.now(), map };
  return map;
}

export async function getSetting(key: string, def = ""): Promise<string> {
  const map = await loadSettings();
  const v = map.get(key);
  return v === undefined ? def : v;
}

// 一次取多个 key（供 /api/site 等一次读很多设置的热路径用）
export async function getSettings(keys: string[]): Promise<Map<string, string>> {
  if (!keys.length) return new Map();
  const map = await loadSettings();
  const out = new Map<string, string>();
  for (const k of keys) { const v = map.get(k); if (v !== undefined) out.set(k, v); }
  return out;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await must(getDb().from("settings").upsert({ key, value }));
  invalidateSettingsCache();
}

// ---------- 限流（固定窗口，PG 原子递增；多实例共享计数且并发不失效） ----------
// 返回 true = 本次请求放行，false = 超限。窗口起始时间到即重置计数。
// 原子性靠 np_rate_limit 单语句 INSERT ... ON CONFLICT DO UPDATE（见 db/pg-schema.sql）；
// 旧版先读再更新，并发请求会读到同一计数绕过限制。语义微调：超限请求也计入计数
// （窗口结束时间不变，到点照样重置），防持续锤击。
export async function checkRateLimit(key: string, limit: number, windowSec: number): Promise<boolean> {
  const rows = (await must(
    getDb().rpc("np_rate_limit", { p_key: key, p_limit: limit, p_window_sec: windowSec }),
  )) as { allowed: boolean }[];
  return !!rows[0]?.allowed;
}

// ---------- 到期笔记删除 ----------
// 删 expires_at 已到的笔记及评论行；返回被删笔记的 id/content，供调用方
// 清理正文中引用的本地图片文件（连带删 media 行，见 index.ts 的清理逻辑）。
// media 行本身不直接挂笔记，无外键，孤儿文件清理时按 path 删。
// expires_at 为 NULL 的行：NULL <= now 不成立，天然排除在外。
export async function deleteExpiredNotes(): Promise<{ id: number; content: string }[]> {
  const rows = (await must(
    getDb().from("notes").select("id,content").lte("expires_at", Date.now()),
  )) as { id: number; content: string }[];
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  await must(getDb().from("comments").delete().in("note_id", ids));
  await must(getDb().from("notes").delete().in("id", ids));
  return rows;
}

// ---------- 备份导出 / 导入 ----------
export const EXPORT_TABLES = [
  "users", "oauth_accounts", "email_codes", "slider_challenges", "word_challenges",
  "tickets", "sessions", "notes", "comments", "media", "settings", "invite_codes",
  "dm_threads", "dm_messages", "visits", "site_views", "sso_codes", "rate_limits",
  "notifications", "note_view_dedup", "admin_logs",
] as const;

// 全表 select，返回 { 表名: 行数组 }。下载路由直接 JSON 序列化。
export async function exportAllTables(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const t of EXPORT_TABLES) {
    out[t] = (await must(getDb().from(t).select("*"))) as unknown[];
  }
  return out;
}

// 全表 upsert（按主键合并）。注意：这是合并语义，不是替换——
// 备份里没有的行不会被删除（与旧版“整个 SQLite 文件替换”不同，见交接）。
// 显式 id 写入后 identity 序列不会自动跟进，导入后调 np_reset_sequences()
// 把各表序列重置为 max(id)，否则下次插入撞主键。
export async function importAllTables(json: unknown): Promise<void> {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("备份格式无效：顶层应为对象");
  }
  const data = json as Record<string, unknown>;
  for (const t of EXPORT_TABLES) {
    const rows = data[t];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) throw new Error(`备份格式无效：${t} 应为数组`);
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      if (chunk.length) await must(getDb().from(t).upsert(chunk as object[]));
    }
  }
  await must(getDb().rpc("np_reset_sequences"));
  invalidateSettingsCache();
}
