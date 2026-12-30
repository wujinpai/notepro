// /rss.xml -> 云函数 /api/rss.xml（理由同 robots.txt.js）
export default async function onRequest(context) {
  const url = new URL(context.request.url);
  return fetch(new URL("/api/rss.xml", url.origin));
}
