-- snsdir: first confirmed LINE friend-add attribution for individual posts.
-- Dates used for joins are normalized to ISO UTC (millisecond precision).
CREATE TABLE IF NOT EXISTS post_attribution_links (
  id TEXT PRIMARY KEY,
  line_account_id TEXT NOT NULL REFERENCES line_accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('tiktok', 'instagram', 'youtube')),
  post_key TEXT NOT NULL,
  title TEXT NOT NULL,
  clicks INTEGER NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  created_at TEXT NOT NULL,
  UNIQUE (line_account_id, platform, post_key),
  UNIQUE (line_account_id, id)
);

-- A visit is eligible only after successful LINE Login with a bound nonce.
CREATE TABLE IF NOT EXISTS post_attribution_pending_visits (
  line_account_id TEXT NOT NULL,
  line_user_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (line_account_id, line_user_id),
  FOREIGN KEY (line_account_id, link_id) REFERENCES post_attribution_links(line_account_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_post_attribution_visit_expiry ON post_attribution_pending_visits (expires_at);

-- Verified first-follow webhooks can arrive before the OAuth callback.
CREATE TABLE IF NOT EXISTS post_attribution_first_events (
  line_account_id TEXT NOT NULL REFERENCES line_accounts(id) ON DELETE CASCADE,
  line_user_id TEXT NOT NULL,
  followed_at TEXT NOT NULL,
  PRIMARY KEY (line_account_id, line_user_id)
);
CREATE INDEX IF NOT EXISTS idx_post_attribution_event_time ON post_attribution_first_events (followed_at);

-- Keep one immutable, confirmed first-touch attribution per account and person.
CREATE TABLE IF NOT EXISTS post_attribution_follows (
  line_account_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  line_user_id TEXT NOT NULL,
  followed_at TEXT NOT NULL,
  PRIMARY KEY (line_account_id, line_user_id),
  FOREIGN KEY (line_account_id, link_id) REFERENCES post_attribution_links(line_account_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_post_attribution_follows_link ON post_attribution_follows (line_account_id, link_id);
CREATE INDEX IF NOT EXISTS idx_bookings_account_status_requested ON bookings (line_account_id, status, requested_at);
