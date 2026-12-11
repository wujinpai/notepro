import { useEffect, useState } from "react";
import { api, bootSite, cacheSite, applyAccent, fmtTime, type NoteInfo, type SiteInfo } from "./api";
import { AuthDialog, Avatar, BubbleIcon, GithubIcon, Lightbox, LocationBadge, WeatherBadge, imageHit } from "./components";
import { renderMarkdown } from "./md";

// 独立分享页（/s/<token> 真实路径）与公开笔记只读页（/n/<id>）：极简品牌行 + 笔记正文 + 页脚备案，无任何作者控件
// 分享链接与广场同口径：登录可见的笔记未登录时只显示门禁并弹登录框，凭 token 也不放行
export function SharePage({ token, noteId }: { token?: string; noteId?: number }) {
  // 初始站点信息与主应用同口径：本地缓存，未就绪时品牌区只占位，不闪蓝 N 与默认名
  const [site, setSite] = useState<SiteInfo | null>(() => {
    const s = bootSite();
    if (s?.accent) applyAccent(s.accent);
    return s;
  });
  const [note, setNote] = useState<NoteInfo | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "bad" | "login">("loading");
  const [lb, setLb] = useState<{ images: string[]; index: number } | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const fetchUrl = token ? `/api/share/${token}?view=1` : `/api/public/notes/${noteId}?view=1`;

  useEffect(() => {
    api.get<SiteInfo>("/api/site").then((d) => { setSite(d); cacheSite(d); if (d.accent) applyAccent(d.accent); }).catch(() => undefined);
  }, []);
  useEffect(() => {
    let dead = false;
    api.get<{ note: NoteInfo }>(fetchUrl)
      .then((d) => { if (!dead) { setNote(d.note); setState("ok"); } })
      .catch((e) => {
        if (dead) return;
        // 服务端 401「登录可见」：显示门禁并自动弹登录框，登录成功后重拉
        if (e instanceof Error && e.message === "登录可见") { setState("login"); setAuthOpen(true); }
        else setState("bad");
      });
    return () => { dead = true; };
  }, [fetchUrl, retry]);
  useEffect(() => {
    if (note) document.title = `${note.title || (token ? "分享笔记" : "笔记")}${site ? ` - ${site.name}` : ""}`;
  }, [note, site, token]);

  return (
    <div className="app share-page">
      <a className="share-brand" href="/">
        {site?.logo
          ? <img src={site.logo} alt="" className="brand-logo" />
          : site?.name ? <span className="brand-badge">{site.name.slice(0, 1)}</span> : <span className="brand-badge brand-badge-blank" aria-hidden="true" />}
        <span className="brand-name">{site?.name || ""}</span>
        {site?.subtitle && <span className="brand-sub">{site.subtitle}</span>}
      </a>

      <main className="share-main">
        {state === "loading" && <div className="empty">加载中…</div>}
        {state === "bad" && (
          <div className="share-card">
            <div className="empty">
              链接不存在或已失效。
              <div className="share-home-row">
                <a className="btn btn-primary" href="/">回首页</a>
              </div>
            </div>
          </div>
        )}
        {state === "login" && (
          <div className="share-card">
            <div className="empty">
              这篇笔记仅登录可见。
              <div className="share-home-row">
                <button type="button" className="btn btn-primary" onClick={() => setAuthOpen(true)}>登录查看</button>
                <a className="btn btn-ghost" href="/">回首页</a>
              </div>
            </div>
          </div>
        )}
        {state === "ok" && note && (
          <>
            <article className="note-card moment">
              {note.author && (
                <a href={`/user/${note.author.username}`} className="note-author-link moment-avatar" title={`查看 ${note.author.nickname} 的主页`}>
                  <Avatar url={note.author.avatar} name={note.author.nickname} size={40} />
                </a>
              )}
              <div className="moment-main">
                <header>
                  <div className="note-meta">
                    <span className="note-meta-top">
                      {note.author ? (
                        <a href={`/user/${note.author.username}`} className="note-author-link" title={`查看 ${note.author.nickname} 的主页`}>
                          <strong>{note.author.nickname}</strong>
                        </a>
                      ) : (
                        <strong>用户</strong>
                      )}
                      {note.tags.length > 1 && (
                        <span className="head-tags">{note.tags.map((t) => <span key={t} className="chip">#{t}</span>)}</span>
                      )}
                    </span>
                  </div>
                  {note.expiresAt && <span className="badge">{Math.max(1, Math.ceil((note.expiresAt - Date.now()) / 86400000))}天后删除</span>}
                  {note.pinned && <span className="badge badge-pin">置顶</span>}
                  {note.visibility === "private" && <span className="badge">私密</span>}
                  {note.tags.length === 1 && <span className="chip head-tag-right">#{note.tags[0]}</span>}
                </header>
                {note.title && <h3>{note.title}</h3>}
                <div className="note-body">
                  <div className="markdown"
                    onClick={(e) => { const hit = imageHit(e); if (hit) setLb(hit); }}
                    dangerouslySetInnerHTML={{ __html: renderMarkdown(note.content) }} />
                </div>
                <div className="note-card-foot">
                  <span className="foot-time">{fmtTime(note.createdAt)}</span>
                  {(note.weather || note.location) && (
                    <span className="foot-env">
                      {note.weather && <WeatherBadge text={note.weather} />}
                      {note.location && <LocationBadge text={note.location} />}
                    </span>
                  )}
                  <span className="foot-acts">
                    {note.allowComments && (
                      <a href={`/note/${note.id}`} className="act-btn" aria-label={`评论（${note.commentCount} 条）`} title="评论">
                        <BubbleIcon /><span className="act-count">{note.commentCount}</span>
                      </a>
                    )}
                  </span>
                </div>
              </div>
            </article>
            <div className="share-home-row">
              {note.author && <a className="btn btn-ghost" href={`/user/${note.author.username}`}>查看作者主页</a>}
              <a className="btn btn-ghost" href="/">回首页看更多</a>
            </div>
          </>
        )}
      </main>

      <footer className="site-footer">
        <span>{site?.name || ""}{site?.subtitle ? ` · ${site.subtitle}` : ""}</span>
        <a className="gh-link" href="https://github.com/wujinpai/notepro" target="_blank" rel="noopener noreferrer" aria-label="GitHub 项目地址" title="GitHub 项目地址"><GithubIcon /></a>
        {site?.footer && <span>{site.footer}</span>}
        {site?.icp && (
          <a className="icp-link" href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">{site.icp}</a>
        )}
      </footer>

      {lb && <Lightbox images={lb.images} index={lb.index} onClose={() => setLb(null)} />}
      {authOpen && site && (
        <AuthDialog site={site}
          onClose={() => setAuthOpen(false)}
          onAuthed={() => { setAuthOpen(false); setRetry((r) => r + 1); }} />
      )}
    </div>
  );
}
