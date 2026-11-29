-- Expiring receipts for an SNSDir-initiated, signed LINE webhook test.
-- Do not store the LINE destination, webhook body, signature, or any credential.
CREATE TABLE IF NOT EXISTS platform_webhook_proofs (
  nonce              TEXT NOT NULL PRIMARY KEY,
  channel_id         TEXT NOT NULL REFERENCES line_accounts (channel_id) ON DELETE CASCADE,
  account_updated_at TEXT NOT NULL,
  expires_at         INTEGER NOT NULL
);
