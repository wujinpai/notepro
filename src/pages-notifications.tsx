import { useCallback, useEffect, useState } from "react";
import { api, fmtTime, type UserInfo } from "./api";
import { Avatar } from "./components";

interface NotifActor { id: number; username: string; nickname: string; avatar: string }
interface NotifItem {
  id: number; type: string; content: string; read: boolean; createdAt: number;
  noteId: number | null; commentId: number | null; noteTitle: string;
  actor: NotifActor | null;
}

// 通知类型 → 文案前缀（actor 昵称由渲染处拼在前面）
function notifTitle(n: NotifItem): string {
  switch (n.type) {
    case "comment": return "评论了你的笔记";
    case "mention": return "在评论中提到了你";
    case "takedown": return "系统通知";
    default: return "新通知";
  }
}

export function NotificationsPage({ user, onOpenNote, onUnreadChange }: {
  user: UserInfo;
  // 点击通知跳转到对应笔记（带评论 id 时定位到评论区）
  onOpenNote: (noteId: number, commentId?: number | null) => void;
  onUnreadChange?: (n: number) => void;
}) {
  const [items, setItems] = useState<NotifItem[]>([]);
  const [unread, setUnread] = useState(0);
  const [tab, setTab] = useState<"all" | "unread">("all");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const d = await api.get<{ notifications: NotifItem[]; unread: number }>("/api/notifications");
      setItems(d.notifications);
      setUnread(d.unread);
      onUnreadChange?.(d.unread);
      setErr("");
    } catch (e) {
      if (!silent) setErr((e as Error).message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [onUnreadChange]);

  useEffect(() => { void load(); }, [load]);

  const markRead = async (id: number) => {
    try {
      await api.post("/api/notifications/read", { id });
    } catch { /* 标记失败不阻断跳转 */ }
  };

  const open = async (n: NotifItem) => {
    if (!n.read) {
      setItems((list) => list.map((x) => (x.id === n.id ? { ...x, read: true } : x)));
      setUnread((u) => { const v = Math.max(0, u - 1); onUnreadChange?.(v); return v; });
      await markRead(n.id);
    }
    if (n.noteId) onOpenNote(n.noteId, n.commentId);
  };

  const readAll = async () => {
    if (busy || unread === 0) return;
    setBusy(true);
    try {
      await api.post("/api/notifications/read", { id: 0 });
      setItems((list) => list.map((x) => ({ ...x, read: true })));
      setUnread(0);
      onUnreadChange?.(0);
    } catch (e) {
      setErr((e as Error).message);
    } finally { setBusy(false); }
  };

  const shown = tab === "unread" ? items.filter((n) => !n.read) : items;

  return (
    <div className="notif-page">
      <div className="notif-head">
        <h2>通知中心</h2>
        <div className="notif-head-acts">
          <div className="notif-tabs" role="tablist">
            <button role="tab" aria-selected={tab === "all"} className={tab === "all" ? "on" : ""} onClick={() => setTab("all")}>全部</button>
            <button role="tab" aria-selected={tab === "unread"} className={tab === "unread" ? "on" : ""} onClick={() => setTab("unread")}>
              未读{unread > 0 ? `（${unread > 99 ? "99+" : unread}）` : ""}
            </button>
          </div>
          <button className="btn btn-ghost btn-sm" disabled={busy || unread === 0} onClick={() => void readAll()}>全部已读</button>
        </div>
      </div>
      {err && <div className="notif-err">{err}</div>}
      {loading ? (
        <div className="empty">加载中…</div>
      ) : shown.length === 0 ? (
        <div className="empty">{tab === "unread" ? "没有未读通知" : "还没有通知"}</div>
      ) : (
        <ul className="notif-list">
          {shown.map((n) => (
            <li key={n.id}>
              <button type="button" className={`notif-item${n.read ? "" : " unread"}`} onClick={() => void open(n)}>
                <span className="notif-avatar">
                  {n.actor
                    ? <Avatar url={n.actor.avatar} name={n.actor.nickname} size={36} />
                    : <span className="notif-sys" aria-hidden="true">🔔</span>}
                  {!n.read && <i className="notif-dot" aria-label="未读" />}
                </span>
                <span className="notif-body">
                  <span className="notif-line">
                    {n.actor && <strong>{n.actor.nickname}</strong>}
                    {n.actor ? " " : ""}
                    {notifTitle(n)}
                    {n.noteId && n.noteTitle && n.type !== "takedown" && <span className="notif-note">《{n.noteTitle}》</span>}
                  </span>
                  {n.content && <span className="notif-content">{n.content}</span>}
                  <span className="notif-time muted tiny">{fmtTime(n.createdAt)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
