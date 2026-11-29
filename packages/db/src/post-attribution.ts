export type PostAttributionPlatform = 'tiktok' | 'instagram' | 'youtube';

export type PostAttributionSource = {
  platform: PostAttributionPlatform;
  postKey: string;
  title: string;
};

export type PostAttributionLink = {
  id: string;
  line_account_id: string;
  platform: PostAttributionPlatform;
  post_key: string;
  title: string;
  clicks: number;
  created_at: string;
};

type PostAttributionCounts = PostAttributionLink & { new_friends: number };

export const POST_ATTRIBUTION_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function postAttributionSchemaReady(db: D1Database): Promise<boolean> {
  try {
    const row = await db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
      WHERE type = 'table' AND name IN ('post_attribution_links', 'post_attribution_follows',
        'post_attribution_pending_visits', 'post_attribution_first_events')`).first<{ count: number }>();
    return row?.count === 4;
  } catch {
    return false;
  }
}

export async function findPostAttributionLink(db: D1Database, id: string): Promise<PostAttributionLink | null> {
  return await db.prepare('SELECT * FROM post_attribution_links WHERE id = ?').bind(id).first<PostAttributionLink>();
}

export async function listPostAttributionLinks(db: D1Database, accountId: string): Promise<PostAttributionCounts[]> {
  const result = await db.prepare(`SELECT l.*, (SELECT COUNT(*) FROM post_attribution_follows f
        WHERE f.line_account_id = l.line_account_id AND f.link_id = l.id) AS new_friends
    FROM post_attribution_links l WHERE l.line_account_id = ? ORDER BY l.created_at DESC, l.id DESC`)
    .bind(accountId).all<PostAttributionCounts>();
  return result.results;
}

export async function findOrCreatePostAttributionLink(db: D1Database, accountId: string, source: PostAttributionSource): Promise<PostAttributionCounts> {
  await db.prepare(`INSERT INTO post_attribution_links (id, line_account_id, platform, post_key, title, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(line_account_id, platform, post_key) DO NOTHING`)
    .bind(crypto.randomUUID(), accountId, source.platform, source.postKey, source.title, new Date().toISOString()).run();
  const link = await db.prepare(`SELECT l.*, (SELECT COUNT(*) FROM post_attribution_follows f
        WHERE f.line_account_id = l.line_account_id AND f.link_id = l.id) AS new_friends
    FROM post_attribution_links l WHERE l.line_account_id = ? AND l.platform = ? AND l.post_key = ?`)
    .bind(accountId, source.platform, source.postKey).first<PostAttributionCounts>();
  if (!link) throw new Error('Post attribution link could not be loaded for its account');
  return link;
}

export async function incrementPostAttributionClick(db: D1Database, link: PostAttributionLink): Promise<number> {
  const row = await db.prepare('UPDATE post_attribution_links SET clicks = clicks + 1 WHERE id = ? AND line_account_id = ? RETURNING clicks')
    .bind(link.id, link.line_account_id).first<{ clicks: number }>();
  return row?.clicks ?? 0;
}

// Called with the canonical account and user acquired by full LINE verification.
function confirmPostAttribution(db: D1Database, accountId: string, lineUserId: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO post_attribution_follows (line_account_id, link_id, line_user_id, followed_at)
    SELECT p.line_account_id, p.link_id, p.line_user_id, f.followed_at
    FROM post_attribution_pending_visits p
    JOIN post_attribution_first_events f ON p.line_account_id = f.line_account_id AND p.line_user_id = f.line_user_id
    WHERE p.line_account_id = ? AND p.line_user_id = ? AND f.followed_at >= p.opened_at AND f.followed_at <= p.expires_at
    ON CONFLICT(line_account_id, line_user_id) DO NOTHING`).bind(accountId, lineUserId);
}

export async function recordVerifiedPostVisit(db: D1Database, link: PostAttributionLink, lineUserId: string, openedAtMs: number): Promise<void> {
  const accountId = link.line_account_id;
  // Reject replacement of a still-open first verified visit, and never rewrite a confirmed friend.
  const insert = db.prepare(`INSERT INTO post_attribution_pending_visits (line_account_id, line_user_id, link_id, opened_at, expires_at)
    SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS(SELECT 1 FROM post_attribution_follows WHERE line_account_id = ? AND line_user_id = ?)
    ON CONFLICT(line_account_id, line_user_id) DO UPDATE SET link_id = excluded.link_id, opened_at = excluded.opened_at,
      expires_at = excluded.expires_at WHERE post_attribution_pending_visits.expires_at < excluded.opened_at`)
    .bind(accountId, lineUserId, link.id, new Date(openedAtMs).toISOString(), new Date(openedAtMs + POST_ATTRIBUTION_WINDOW_MS).toISOString(), accountId, lineUserId);
  await db.batch([insert, confirmPostAttribution(db, accountId, lineUserId)]);
}

export async function recordSignedPostFirstFollow(db: D1Database, accountId: string, lineUserId: string, followedAtMs: number): Promise<void> {
  const eventTime = new Date(followedAtMs).toISOString();
  const insert = db.prepare(`INSERT INTO post_attribution_first_events (line_account_id, line_user_id, followed_at)
    SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM post_attribution_links WHERE line_account_id = ? AND created_at <= ?)
    ON CONFLICT(line_account_id, line_user_id) DO NOTHING`).bind(accountId, lineUserId, eventTime, accountId, eventTime);
  await db.batch([insert, confirmPostAttribution(db, accountId, lineUserId)]);
}

export async function prunePostAttributionEvidence(db: D1Database, now: Date, batchLimit = 1_000): Promise<void> {
  if (!(await postAttributionSchemaReady(db))) return;
  await db.batch([
    db.prepare(`DELETE FROM post_attribution_pending_visits WHERE rowid IN (
      SELECT rowid FROM post_attribution_pending_visits WHERE expires_at < ? ORDER BY expires_at LIMIT ?)`)
      .bind(now.toISOString(), batchLimit),
    db.prepare(`DELETE FROM post_attribution_first_events WHERE rowid IN (
      SELECT rowid FROM post_attribution_first_events WHERE followed_at < ? ORDER BY followed_at LIMIT ?)`)
      .bind(new Date(now.getTime() - POST_ATTRIBUTION_WINDOW_MS).toISOString(), batchLimit),
  ]);
}
