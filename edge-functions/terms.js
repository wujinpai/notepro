// /terms -> 云函数 /api/terms（理由同 robots.txt.js）
export default async function onRequest(context) {
  const url = new URL(context.request.url);
  return fetch(new URL("/api/terms", url.origin));
}
