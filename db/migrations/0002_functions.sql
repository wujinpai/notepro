-- NotePro PostgreSQL 函数（EdgeOne PostgreSQL）
--
-- 用途：makers-pg SDK 没有任意 SQL 入口、没有事务 API、builder 也没有
-- or / join / count / 自增 —— 多表原子操作与复杂查询只能是预先建好的
-- SQL 函数 + db.rpc() 调用。本文件定义全部 9 个函数。
--
-- 执行方式：手动在控制台 SQL 编辑器执行（平台自动迁移跑不了带 $$ 函数体
-- 的文件，2026-12-09 实测 0002 在部署集成步骤失败；edgeone.json 已去掉
-- migrations 配置）。db/pg-schema.sql 是唯一事实源，本文件与之保持一致；
-- 改函数先改 pg-schema.sql 再同步到这里，避免签名漂移（2026-12-13 曾漂移过）。
-- 全部 CREATE OR REPLACE FUNCTION，可重复执行。
--
-- 时区口径：created_at 等时间戳是毫秒 epoch（BIGINT）。原 SQLite 代码
-- 用 date(…,'unixepoch','localtime') 按服务器本地时区取日期；函数里
-- 用 to_timestamp(ms/1000) AT TIME ZONE p_tz 还原同一口径，p_tz 由
-- 应用层按 Intl.DateTimeFormat().resolvedOptions().timeZone 传入。

-- 1) 注册事务：插用户 + 消费邀请码，原子完成。
--    邀请码不存在/已被使用 → 抛 invite_used（函数整体回滚，用户也不会建出来），
--    应用层据此返回 400。p_invite_code 为 '' 表示不走邀请码。
--    返回新用户 id。rpc 返回恒为数组，应用层取 data[0]。
CREATE OR REPLACE FUNCTION np_register_user(
  p_username text, p_email text, p_password_hash text, p_nickname text,
  p_role text, p_invite_code text, p_now bigint
) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  v_uid bigint;
BEGIN
  INSERT INTO users(username, email, password_hash, nickname, role, created_at)
    VALUES (p_username, p_email, p_password_hash, p_nickname, p_role, p_now)
    RETURNING id INTO v_uid;
  IF p_invite_code IS NOT NULL AND p_invite_code <> '' THEN
    UPDATE invite_codes SET used_at = p_now, used_by = v_uid
      WHERE code = p_invite_code AND used_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invite_used';
    END IF;
  END IF;
  RETURN v_uid;
END;
$$;

-- 2) 笔记列表（含标题/正文搜索）：广场与“我的”共用。
--    builder 没有 or/join/count，一次 rpc 解决过滤 + 分页 + 总数。
--    p_user_id 为 NULL = 广场（公开 + 未归档 + 作者 active）；
--    非 NULL = 某用户的全部未归档笔记。
--    p_tag_like / p_q_like 为 '' 表示不过滤，否则为已转义的 LIKE 模式
--    （如 %"...“% / %关键词%；q 用 ILIKE，还原 SQLite LIKE 的 ASCII
--    不区分大小写）。p_date 为 '' 或 YYYY-MM-DD（p_tz 时区下的日期）。
--    total 为过滤后总数（每行重复带一份，无结果时应用层按 0 处理）。
-- 2) 笔记列表：广场口径（公开 + 未归档 + 作者 active；登录用户另见登录可见）
--    或该用户自己的未归档笔记。p_viewer_id 为当前登录用户 id（未登录传 NULL）。
--    标签/搜索/日期过滤 + 分页 + 总数一次返回。
--    注意：加参数后签名变了，须先 DROP 旧签名，否则会留下旧函数重载。
DROP FUNCTION IF EXISTS np_list_notes(bigint, text, text, text, text, integer, integer);
CREATE OR REPLACE FUNCTION np_list_notes(
  p_user_id bigint, p_tag_like text, p_q_like text, p_date text, p_tz text,
  p_limit integer, p_offset integer, p_viewer_id bigint DEFAULT NULL
) RETURNS TABLE(
  total bigint, id bigint, user_id bigint, title text, content text, tags text,
  weather text, location text, visibility text, pinned integer, archived integer,
  allow_comments integer, created_at bigint, updated_at bigint, expires_at bigint,
  share_token text, view_count integer
) LANGUAGE sql STABLE AS $$
  SELECT COUNT(*) OVER() AS total, n.id, n.user_id, n.title, n.content, n.tags,
    n.weather, n.location, n.visibility, n.pinned, n.archived, n.allow_comments,
    n.created_at, n.updated_at, n.expires_at, n.share_token, n.view_count
  FROM notes n
  JOIN users u ON u.id = n.user_id
  WHERE ((p_user_id IS NOT NULL AND n.user_id = p_user_id AND n.archived = 0)
         OR (p_user_id IS NULL AND n.visibility = 'public' AND n.archived = 0 AND u.status = 'active')
         OR (p_user_id IS NULL AND n.visibility = 'login' AND n.archived = 0 AND u.status = 'active'))
    AND (n.expires_at IS NULL OR n.expires_at > floor(extract(epoch from now()) * 1000)::bigint)
    AND (p_tag_like = '' OR n.tags LIKE p_tag_like ESCAPE '\')
    AND (p_q_like = '' OR n.title ILIKE p_q_like ESCAPE '\' OR n.content ILIKE p_q_like ESCAPE '\')
    AND (p_date = '' OR to_char(to_timestamp(n.created_at / 1000.0) AT TIME ZONE p_tz, 'YYYY-MM-DD') = p_date)
  ORDER BY n.pinned DESC, n.created_at DESC
  LIMIT p_limit OFFSET p_offset;
$$;

-- 3) 日历按月统计：某月每天的笔记数。
--    p_user_id 为 NULL = 广场口径（公开 + 未归档 + 作者 active；登录用户另见登录可见），
--    非 NULL = 该用户自己的未归档笔记。月份格式 YYYY-MM（p_tz 时区）。
--    注意：加参数后签名变了，须先 DROP 旧签名，否则会留下旧函数重载。
DROP FUNCTION IF EXISTS np_calendar_counts(bigint, text, text);
CREATE OR REPLACE FUNCTION np_calendar_counts(p_user_id bigint, p_month text, p_tz text, p_viewer_id bigint DEFAULT NULL)
RETURNS TABLE(day text, cnt bigint) LANGUAGE sql STABLE AS $$
  SELECT to_char(to_timestamp(n.created_at / 1000.0) AT TIME ZONE p_tz, 'YYYY-MM-DD') AS day,
         COUNT(*) AS cnt
  FROM notes n
  JOIN users u ON u.id = n.user_id
  WHERE n.archived = 0
    AND (n.expires_at IS NULL OR n.expires_at > floor(extract(epoch from now()) * 1000)::bigint)
    AND to_char(to_timestamp(n.created_at / 1000.0) AT TIME ZONE p_tz, 'YYYY-MM') = p_month
    AND ((p_user_id IS NOT NULL AND n.user_id = p_user_id)
         OR (p_user_id IS NULL AND n.visibility = 'public' AND u.status = 'active')
         OR (p_user_id IS NULL AND n.visibility = 'login' AND u.status = 'active'))
  GROUP BY 1
  ORDER BY 1;
$$;

-- 4) 后台总览计数：select 没有 count，一次 rpc 返回全部 8 个数。
--    p_today_start 为今日 0 点毫秒 epoch，p_today 为今日 YYYY-MM-DD。
CREATE OR REPLACE FUNCTION np_admin_overview(p_today_start bigint, p_today text)
RETURNS TABLE(
  users_cnt bigint, notes_cnt bigint, oauth_cnt bigint,
  today_users bigint, today_notes bigint, today_visits bigint,
  total_views bigint, today_views bigint
) LANGUAGE sql STABLE AS $$
  SELECT
    (SELECT COUNT(*) FROM users),
    (SELECT COUNT(*) FROM notes),
    (SELECT COUNT(*) FROM oauth_accounts),
    (SELECT COUNT(*) FROM users WHERE created_at >= p_today_start),
    (SELECT COUNT(*) FROM notes WHERE created_at >= p_today_start),
    (SELECT COUNT(*) FROM visits WHERE created_at >= p_today_start),
    (SELECT COALESCE(SUM(views), 0) FROM site_views),
    (SELECT COALESCE(views, 0) FROM site_views WHERE day = p_today);
$$;

-- 5) 批量评论计数：一次查多篇笔记的评论数（列表页 N+1 的替代）。
CREATE OR REPLACE FUNCTION np_comment_counts(p_note_ids bigint[])
RETURNS TABLE(note_id bigint, cnt bigint) LANGUAGE sql STABLE AS $$
  SELECT c.note_id, COUNT(*) AS cnt FROM comments c
  WHERE c.note_id = ANY(p_note_ids)
  GROUP BY c.note_id;
$$;

-- 6) 浏览计数：详情真实渲染 +1，并累计站点当日访问。
--    builder 做不了 view_count = view_count + 1，只能走函数。
CREATE OR REPLACE FUNCTION np_bump_views(p_note_id bigint, p_day text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE notes SET view_count = view_count + 1 WHERE id = p_note_id;
  INSERT INTO site_views(day, views) VALUES (p_day, 1)
  ON CONFLICT (day) DO UPDATE SET views = site_views.views + 1;
END;
$$;

-- 7) DM 会话列表：对方信息 + 最后一条 + 未读数，一次 rpc。
--    对方已禁用（status <> 'active'）的会话直接排除（与旧逻辑一致）。
--    无消息的会话 last_* 为 NULL。
CREATE OR REPLACE FUNCTION np_dm_threads(p_user_id bigint)
RETURNS TABLE(
  thread_id bigint, updated_at bigint, unread bigint,
  peer_id bigint, peer_username text, peer_nickname text, peer_avatar text,
  last_content text, last_created_at bigint, last_sender_id bigint
) LANGUAGE sql STABLE AS $$
  SELECT t.id, t.updated_at,
    (SELECT COUNT(*) FROM dm_messages m
      WHERE m.thread_id = t.id AND m.sender_id <> p_user_id
        AND m.created_at > CASE WHEN t.user_a = p_user_id THEN t.a_last_read ELSE t.b_last_read END),
    ou.id, ou.username, ou.nickname, ou.avatar,
    lm.content, lm.created_at, lm.sender_id
  FROM dm_threads t
  JOIN users ou ON ou.id = CASE WHEN t.user_a = p_user_id THEN t.user_b ELSE t.user_a END
  LEFT JOIN LATERAL (
    SELECT m.content, m.created_at, m.sender_id FROM dm_messages m
    WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1
  ) lm ON true
  WHERE (t.user_a = p_user_id OR t.user_b = p_user_id)
    AND ou.status = 'active'
  ORDER BY t.updated_at DESC
  LIMIT 100;
$$;

-- 8) 重置 identity 序列：备份导入显式写 id 后序列不会自动跟进，
--    把各表序列重置为 max(id)，否则下次插入撞主键。
--    importAllTables() 在导入完成后调用。
CREATE OR REPLACE FUNCTION np_reset_sequences()
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  tbl text;
  max_id bigint;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['users', 'oauth_accounts', 'email_codes', 'sessions', 'notes',
                             'comments', 'media', 'dm_threads', 'dm_messages', 'visits'] LOOP
    EXECUTE format('SELECT COALESCE(MAX(id), 0) FROM %I', tbl) INTO max_id;
    PERFORM setval(pg_get_serial_sequence(tbl, 'id'), GREATEST(max_id, 1), max_id > 0);
  END LOOP;
END;
$$;

-- 9) 限流原子递增：固定窗口，单语句 INSERT ... ON CONFLICT DO UPDATE，
--    并发请求不会读到同一计数绕过限制（旧版先读再更新有竞态）。
--    超限请求也计入计数（窗口结束时间不变，到点照样重置）。
CREATE OR REPLACE FUNCTION np_rate_limit(p_key text, p_limit integer, p_window_sec integer)
RETURNS TABLE(allowed boolean) LANGUAGE sql AS $$
  WITH up AS (
    INSERT INTO rate_limits(key, count, window_start)
    VALUES (p_key, 1, floor(extract(epoch from now()) * 1000)::bigint)
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN rate_limits.window_start + p_window_sec::bigint * 1000
                        <= floor(extract(epoch from now()) * 1000)::bigint
                   THEN 1 ELSE rate_limits.count + 1 END,
      window_start = CASE WHEN rate_limits.window_start + p_window_sec::bigint * 1000
                               <= floor(extract(epoch from now()) * 1000)::bigint
                          THEN floor(extract(epoch from now()) * 1000)::bigint
                          ELSE rate_limits.window_start END
    RETURNING count
  )
  SELECT count <= p_limit FROM up;
$$;
