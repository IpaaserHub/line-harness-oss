import type { LineAccount } from '@line-crm/db';
import { timingSafeEqual } from '../utils/timing-safe.js';

const PROOF_NONCE = /^[0-9a-f]{64}$/;
const LINE_CHANNEL_ID = /^\d{5,24}$/;
const PROOF_TTL_MS = 120_000;
const MAX_PROOFS = 128;

type ProofAccount = Pick<LineAccount, 'channel_id' | 'updated_at'>;

export function isWebhookProofNonce(value: string | undefined): value is string {
  return typeof value === 'string' && PROOF_NONCE.test(value);
}

export function webhookProofAccount(accounts: LineAccount[], verifiedSecret: string): ProofAccount | undefined {
  if (!verifiedSecret) return undefined;
  const matched = accounts.filter((account) => account.is_active && timingSafeEqual(account.channel_secret, verifiedSecret));
  if (matched.length !== 1) return undefined;
  const account = matched[0];
  if (!LINE_CHANNEL_ID.test(account.channel_id)) return undefined;
  return { channel_id: account.channel_id, updated_at: account.updated_at };
}

export async function storeWebhookProof(
  db: D1Database,
  nonce: string,
  account: ProofAccount,
  now = Date.now(),
): Promise<void> {
  // Batch is atomic: cleanup and the row-count guard keep concurrent inserts bounded.
  // Repeated deliveries must not replace an observed channel or extend its TTL.
  await db.batch([
    db.prepare('DELETE FROM platform_webhook_proofs WHERE expires_at <= ?').bind(now),
    db.prepare(`
      INSERT OR IGNORE INTO platform_webhook_proofs (nonce, channel_id, account_updated_at, expires_at)
      SELECT ?, channel_id, updated_at, ? FROM line_accounts
      WHERE channel_id = ? AND updated_at = ? AND is_active = 1
        AND (SELECT COUNT(*) FROM platform_webhook_proofs) < ?
    `).bind(nonce, now + PROOF_TTL_MS, account.channel_id, account.updated_at, MAX_PROOFS),
  ]);
}

export async function readWebhookProof(db: D1Database, nonce: string, now = Date.now()): Promise<string | null> {
  const row = await db.prepare(`
    SELECT proof.channel_id
      FROM platform_webhook_proofs AS proof
      JOIN line_accounts AS line ON line.channel_id = proof.channel_id
      WHERE proof.nonce = ? AND proof.expires_at > ?
        AND line.is_active = 1 AND line.updated_at = proof.account_updated_at
  `).bind(nonce, now).first<{ channel_id: string }>();
  return row?.channel_id ?? null;
}
