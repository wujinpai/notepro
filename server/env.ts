// 环境变量集中读取：server/ 内所有 process.env 读取都走这里。
//
// 两层来源（前者优先）：
// 1. setEnvSource() 注入的覆盖层 —— 云函数入口 [[default]].ts 在处理请求前
//    把 context.env 同步进来（EdgeOne 云函数规范要求经 context.env 读）；
// 2. process.env —— 本地 node / Pages Node 运行时（平台会把控制台环境变量
//    注入进程环境，图床同栈已验证）直接用它。
// import 时不读任何业务变量；所有读取都发生在调用时。
let overrideSource: Record<string, string | undefined> | null = null;

export function setEnvSource(source: Record<string, string | undefined> | null): void {
  overrideSource = source;
}

export function env(name: string, def = ""): string {
  const v = overrideSource?.[name];
  if (v !== undefined && v !== "") return v;
  const p = process.env[name];
  return p === undefined || p === "" ? def : p;
}

export function envInt(name: string, def: number): number {
  const n = Number(env(name, ""));
  return Number.isFinite(n) ? n : def;
}
