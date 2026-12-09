import { useEffect, useState } from "react";
import { api, type NoteInfo, type SiteInfo } from "./api";
import { Avatar, NoteCard } from "./components";

interface ProfileUser {
  id: number; username: string; nickname: string; avatar: string; signature: string; createdAt: number;
}

// 公开用户主页（#user/:username）：用户信息 + 该用户公开笔记列表
export function UserProfilePage({ username, site, onOpenNote, onComment, onTag }: {
  username: string; site: SiteInfo; onOpenNote: (n: NoteInfo) => void; onComment: (n: NoteInfo) => void; onTag?: (t: string) => void;
}) {
  const [profile, setProfile] = useState<ProfileUser | null>(null);
  const [notes, setNotes] = useState<NoteInfo[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const size = 20;

  useEffect(() => {
    let dead = false;
    setLoading(true); setError("");
    api.get<{ user: ProfileUser; notes: NoteInfo[]; total: number; page: number; size: number }>(
      `/api/users/${encodeURIComponent(username)}?page=${page}&size=${size}`,
    ).then((d) => {
      if (dead) return;
      setProfile(d.user); setNotes(d.notes); setTotal(d.total); setLoading(false);
    }).catch((e) => {
      if (dead) return;
      setError((e as Error).message); setLoading(false);
    });
    return () => { dead = true; };
  }, [username, page]);

  useEffect(() => {
    if (profile) document.title = `${profile.nickname} - ${site.name}`;
    return () => { document.title = site.subtitle ? `${site.name} - ${site.subtitle}` : site.name; };
  }, [profile, site]);

  if (loading) {
    return (
      <div className="skel-list" role="status" aria-label="加载中">
        {[0, 1, 2].map((i) => (
          <div key={i} className="skel-card" aria-hidden="true">
            <div className="skel-line skel-w40" />
            <div className="skel-line" />
            <div className="skel-line skel-w75" />
          </div>
        ))}
      </div>
    );
  }
  if (error || !profile) return <div className="empty">{error || "用户不存在"}</div>;

  return (
    <div>
      <div className="user-profile-head">
        <Avatar url={profile.avatar} name={profile.nickname} size={72} />
        <div className="user-profile-meta">
          <strong>{profile.nickname}</strong>
          <span className="muted">@{profile.username}</span>
          {profile.signature && <span>{profile.signature}</span>}
          <span className="muted tiny">{total} 篇公开笔记 · {new Date(profile.createdAt).toLocaleDateString("zh-CN")} 加入</span>
        </div>
      </div>
      {notes.length === 0 ? (
        <div className="empty">暂无公开笔记</div>
      ) : (
        <>
          <div className="feed">
            {notes.map((n) => (
              <NoteCard key={n.id} note={n} onOpen={onOpenNote} onComment={onComment} onTag={onTag} />
            ))}
          </div>
          {total > size && (
            <div className="pager">
              <button className="btn btn-ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
              <span className="muted">{page} / {Math.ceil(total / size)}</span>
              <button className="btn btn-ghost" disabled={page * size >= total} onClick={() => setPage(page + 1)}>下一页</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
