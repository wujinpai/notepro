// /sitemap.xml -> 云函数 /api/sitemap.xml（理由同 robots.txt.js）
export default async function onRequest(context) {
  const url = new URL(context.request.url);
  return fetch(new URL("/api/sitemap.xml", url.origin));
}
