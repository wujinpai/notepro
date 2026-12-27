// /n/<id> 公开笔记 SSR 页 -> 云函数 /api/n/<id>（理由同 ../robots.txt.js）
export default async function onRequest(context) {
  const url = new URL(context.request.url);
  return fetch(new URL(`/api${url.pathname}`, url.origin));
}
