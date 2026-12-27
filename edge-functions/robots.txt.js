// /robots.txt -> 云函数 /api/robots.txt（cloud-functions 只路由 /api/*，
// rewrites 改写到 /api 也不进云函数，只能在边缘层转发）
export default async function onRequest(context) {
  const url = new URL(context.request.url);
  return fetch(new URL("/api/robots.txt", url.origin));
}
