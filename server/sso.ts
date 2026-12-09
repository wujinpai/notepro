import { getDb, must, setSetting, getSettings } from "./db.js";
import { decryptSecret, encryptSecret, sha256, randomToken } from "./util.js";

// 过期码清理：原来是 sso.ts 里每小时的 setInterval；云函数无常驻进程，
// 改成 issue/verify 时顺带删（fire-and-forget，不阻塞主流程）。

export interface SsoConfig {
  enabled: boolean;
  secret: string; // 明文仅服务端内部使用
  hasSecret: boolean;
  redirectUris: string[];
}

// 纯函数：从一次取回的 settings Map 里拼配置（供 getSsoConfig 与管理后台共用）
export function ssoConfigFrom(s: Map<string, string>): SsoConfig {
  const secEnc = s.get("sso_secret_enc") || "";
  const uris = (s.get("sso_redirect_uris") || "").split("\n").map((x) => x.trim()).filter(Boolean);
  return {
    enabled: (s.get("sso_enabled") || "") === "1" && !!secEnc && uris.length > 0,
    secret: secEnc ? decryptSecret(secEnc) : "",
    hasSecret: !!secEnc,
    redirectUris: uris,
  };
}

export async function getSsoConfig(): Promise<SsoConfig> {
  const s = await getSettings(["sso_enabled", "sso_secret_enc", "sso_redirect_uris"]);
  return ssoConfigFrom(s);
}

export async function saveSsoConfig(enabled: boolean, secretPlain: string | undefined, redirectUris: string) {
  await setSetting("sso_enabled", enabled ? "1" : "0");
  if (secretPlain) await setSetting("sso_secret_enc", encryptSecret(secretPlain));
  await setSetting("sso_redirect_uris", redirectUris.split("\n").map((s) => s.trim()).filter(Boolean).join("\n"));
}

export async function isRedirectAllowed(uri: string): Promise<boolean> {
  const cfg = await getSsoConfig();
  if (!cfg.enabled) return false;
  try {
    const u = new URL(uri);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return cfg.redirectUris.some((allow) => {
      // 精确匹配，或允许子路径
      return uri === allow || uri.startsWith(allow.endsWith("/") ? allow : allow + "/");
    });
  } catch { return false; }
}

// 顺带删 24 小时前的过期码；失败静默（不影响发码/验码主流程）
function purgeExpiredSsoCodes(): void {
  void must(
    getDb().from("sso_codes").delete().lt("created_at", Date.now() - 24 * 3600_000),
  ).catch(() => { /* ignore */ });
}

// 发一次性码（10 分钟有效，单次使用）
export async function issueSsoCode(userId: number): Promise<string> {
  const code = randomToken(32);
  await must(getDb().from("sso_codes").insert({
    code_hash: sha256(code), user_id: userId, created_at: Date.now(), used: 0,
  }));
  purgeExpiredSsoCodes();
  return code;
}

// 验码：secret 对 + 码有效 → 返回用户 id，码作废
export async function verifySsoCode(code: string, secret: string): Promise<number | null> {
  const cfg = await getSsoConfig();
  if (!cfg.enabled || !cfg.secret || secret !== cfg.secret) return null;
  const row = (await must(
    getDb().from("sso_codes").select("user_id,created_at,used").eq("code_hash", sha256(code)).maybeSingle(),
  )) as { user_id: number; created_at: number; used: number } | null;
  if (!row || row.used || Date.now() - row.created_at > 10 * 60_000) return null;
  await must(getDb().from("sso_codes").update({ used: 1 }).eq("code_hash", sha256(code)));
  purgeExpiredSsoCodes();
  return row.user_id;
}
