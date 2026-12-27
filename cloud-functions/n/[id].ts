// EdgeOne Pages 云函数入口（框架模式）：导出 Express app 实例，不 listen。
//
// 环境变量接线（context.env → server/env.ts）：
// - server/ 内所有业务环境变量都只在调用时经 env()/envInt() 读（模块顶层
//   不读，见 server/env.ts 的审计说明），所以静态 import app 是安全的；
// - 本文件额外导出 onRequest(context)：平台若按云函数规范经 onRequest 分发，
//   每次请求先把 context.env 经 setEnvSource() 同步进 env.ts 的覆盖层，
//   再把请求经本机回环转发给 Express app 处理（见 onRequest 与 ensureLoopback）。
//   同步的是覆盖层而非直接写 process.env：process.env 在同一进程内多路
//   处理共享，写它会污染其他请求；覆盖层只影响 env() 的读取路径。
// - 平台若直接使用默认导出的 Express app（文档里的 Express 集成模式），
//   onRequest 不会被调用，env 回退到 process.env——Pages Node 运行时会把
//   控制台环境变量注入进程环境（图床同栈已验证：其 node-functions 全程
//   读 process.env，线上可用）。
// - 部署时未验证的点：打包器是否能沿着 server/*.ts 里的 NodeNext 风格
//   "./db.js" 后缀 import 解析到对应的 .ts；平台对同时导出 default app
//   与 onRequest 的文件以哪种方式分发（优先哪一个）；回环监听在函数
//   沙箱里是否放行。首次部署时实测：若分发走 onRequest，/api/health 应
//   200 且带 context.env 的变量生效；若分发走 default app，功能一样
//   正常但 env 来自 process.env；若两者冲突导致部署失败，删掉 onRequest
//   导出只留 default app 即可回退（env 仍经 process.env 工作）。

import express from "express";
import http from "node:http";
import { setEnvSource } from "../../server/env.js";
import { app } from "../../server/index.ts";

// 不走 /api 前缀的公开路由：归一化时原样放行，不补前缀。
const PUBLIC_NON_API_PATHS = new Set(["/sitemap.xml", "/robots.txt", "/favicon.ico"]);
// /sitemap.xml、/robots.txt、/n/<id> 各有独立云函数文件把请求送到 app；
// 没有那几个文件时这些路径会被 SPA 兜底吃掉、永远到不了 app。
const PUBLIC_NOTE_PATH = /^\/n\/\d+$/;

// /api 前缀归一化：平台可能在调用函数前剥离 /api 前缀，也可能不剥。
// - 不剥：请求 path 已是 /api/...（或 /sitemap.xml 等公开路由），原样交给 app。
// - 剥了：请求 path 是 /site、/auth/login……且不在公开路由里，补上 /api 前缀
//   再交给 app（app 内全部业务路由都是 /api/... 开头）。
// 只改 req.url（Express 由它派生 req.path），query 部分原样保留。
function normalizeApiPrefix(
  req: express.Request,
  _res: express.Response,
  next: express.NextFunction,
): void {
  const rawUrl = req.url || "/";
  const qIndex = rawUrl.indexOf("?");
  const path = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const query = qIndex === -1 ? "" : rawUrl.slice(qIndex);
  if (path !== "/api" && !path.startsWith("/api/") && !PUBLIC_NON_API_PATHS.has(path) && !PUBLIC_NOTE_PATH.test(path)) {
    req.url = `/api${path}${query}`;
  }
  next();
}

const api = express();
// onRequest 回环转发时原始 Host 经 x-forwarded-host 带过来：
// 没有它，app 内 siteOrigin 会退化成 127.0.0.1（sitemap/分享链接的域名会错）。
// 直接走默认导出时平台不设这个头，无影响。
api.use((req, _res, next) => {
  const h = req.headers["x-forwarded-host"];
  if (typeof h === "string" && h) req.headers.host = h;
  next();
});
api.use(normalizeApiPrefix);
api.use(app);

export default api;

// ---------- onRequest 分发：context.env 同步 + 回环转发 ----------
// Express app 是 Node 的 (req, res) 监听器，平台的 Fetch 风格 Request
// 不能直接交给它；用本机回环 http 服务做适配（应用内 Express 行为与
// 直连完全一致，包括 multipart 流式解析）。服务只建一次、随实例复用。
let loopbackPort: Promise<number> | null = null;
function ensureLoopback(): Promise<number> {
  if (!loopbackPort) {
    loopbackPort = new Promise<number>((resolve, reject) => {
      const server = http.createServer(api);
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("无法获取回环端口"));
      });
    });
    // 监听失败时清掉，下次请求重试（不把坏 promise 钉死）
    loopbackPort.catch(() => { loopbackPort = null; });
  }
  return loopbackPort;
}

interface FunctionContext {
  request: Request;
  env?: Record<string, string | undefined>;
  clientIp?: string;
}

export async function onRequest(context: FunctionContext): Promise<Response> {
  // 1) 先同步环境变量，再处理请求（server 代码只在调用时读 env，同步后生效）
  setEnvSource(context.env ?? null);
  let port: number;
  try {
    port = await ensureLoopback();
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: `云函数回环服务不可用：${(e as Error).message}` }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }
  // 2) 转发：原始方法/路径/查询/请求头/请求体原样透传；回环侧重算 Host，
  // 原始 Host/协议/客户端 IP 经 x-forwarded-* 带过去（app 内 trust proxy 已开）。
  const incoming = context.request;
  const url = new URL(incoming.url);
  const headers = new Headers();
  incoming.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (k === "host" || k === "connection" || k === "transfer-encoding") return;
    if (k === "content-length" && incoming.body) return; // 流式体改走 chunked，原长度失效
    headers.set(key, value);
  });
  headers.set("x-forwarded-host", url.host);
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
  if (context.clientIp && !headers.has("x-forwarded-for")) headers.set("x-forwarded-for", context.clientIp);
  const init: RequestInit & { duplex?: "half" } = { method: incoming.method, headers };
  if (incoming.body && incoming.method !== "GET" && incoming.method !== "HEAD") {
    init.body = incoming.body;
    init.duplex = "half";
  }
  return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
}
