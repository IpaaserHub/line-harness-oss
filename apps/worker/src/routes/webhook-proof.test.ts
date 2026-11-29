import { beforeEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

vi.mock('@line-crm/db', () => ({
  getLineAccounts: vi.fn(),
  getStaffByApiKey: vi.fn(),
  POST_ATTRIBUTION_WINDOW_MS: 24 * 60 * 60 * 1_000,
  recordSignedPostFirstFollow: vi.fn(),
  updateFriendFollowStatus: vi.fn(),
  upsertFriend: vi.fn(),
}));
vi.mock('@line-crm/line-sdk', async (importOriginal) => ({
  ...await importOriginal<typeof import('@line-crm/line-sdk')>(),
  LineClient: class { async getProfile() { return undefined; } },
}));
vi.mock('../services/event-bus.js', () => ({ fireEvent: vi.fn() }));
vi.mock('../services/step-delivery.js', () => ({ buildMessage: vi.fn(), expandVariables: vi.fn() }));

import { getLineAccounts, getStaffByApiKey, recordSignedPostFirstFollow, updateFriendFollowStatus, upsertFriend } from '@line-crm/db';
import { authMiddleware } from '../middleware/auth.js';
import { webhook } from './webhook.js';

const NONCE = 'ab'.repeat(32);
const SECRET = 'test-channel-secret';
const CHANNEL_ID = '123456789';
const API_KEY = 'test-worker-key';
const DESTINATION = `U${'ab'.repeat(16)}`;
const UPDATED_AT = '2026-11-29T12:00:00.000';
const TEST_BODY = JSON.stringify({ destination: DESTINATION, events: [] });
const CALLBACK = `/webhook?snsdir_verify=${NONCE}`;
const LOOKUP = `/api/platform/webhook-proof/${NONCE}`;
const OWNER = { Authorization: `Bearer ${API_KEY}` };

const account = {
  id: 'test-account', channel_id: CHANNEL_ID, channel_secret: SECRET,
  channel_access_token: 'test-line-token', is_active: 1, updated_at: UPDATED_AT,
} as Awaited<ReturnType<typeof getLineAccounts>>[number];

function setup({ envSecret = SECRET, receipt }: { envSecret?: string; receipt?: { channel_id: string } } = {}) {
  const first = vi.fn().mockResolvedValue(receipt ?? null);
  const prepare = vi.fn((sql: string) => ({
    bind: (...values: (string | number)[]) => ({ sql, values, first }),
  }));
  const batch = vi.fn().mockResolvedValue([]);
  const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
  const app = new Hono<Env>();
  app.use('*', authMiddleware);
  app.route('/', webhook);
  const env = {
    DB: { batch, prepare }, LINE_CHANNEL_ACCESS_TOKEN: 'fallback-line-token',
    LINE_CHANNEL_SECRET: envSecret, API_KEY,
  } as unknown as Env['Bindings'];
  const context = { waitUntil } as unknown as ExecutionContext;
  return {
    app, env, batch, prepare, first, context, waitUntil,
    lookup: (headers: Record<string, string> = OWNER, path = LOOKUP) => app.request(path, { headers }, env, context),
  };
}

async function signedPost(
  runtime: ReturnType<typeof setup>,
  path = CALLBACK,
  body = TEST_BODY,
  secret = SECRET,
) {
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', text.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = await crypto.subtle.sign('HMAC', key, text.encode(body));
  return runtime.app.request(path, {
    method: 'POST', headers: { 'X-Line-Signature': btoa(String.fromCharCode(...new Uint8Array(bytes))) }, body,
  }, runtime.env, runtime.context);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getLineAccounts).mockResolvedValue([account]);
  vi.mocked(getStaffByApiKey).mockResolvedValue(null);
});

describe('LINE webhook proof', () => {
  test.each(['env-secret', 'db-secret'])('records redacted receipt for valid empty LINE test (%s)', async (path) => {
    const runtime = setup({ envSecret: path === 'env-secret' ? SECRET : '' });
    expect((await signedPost(runtime)).status).toBe(200);
    await Promise.all(runtime.waitUntil.mock.calls.map(([work]) => work));
    expect(runtime.batch).toHaveBeenCalledOnce();
    const [cleanup, insert] = runtime.batch.mock.calls[0][0];
    expect(cleanup.sql).toContain('expires_at <= ?');
    expect(insert.sql).toContain('INSERT OR IGNORE');
    expect(insert.sql).toContain('SELECT COUNT(*)');
    expect(insert.values).toEqual([NONCE, cleanup.values[0] + 120_000, CHANNEL_ID, UPDATED_AT, 128]);
    expect(JSON.stringify(runtime.batch.mock.calls)).not.toContain(DESTINATION);
    expect(JSON.stringify(runtime.batch.mock.calls)).not.toContain(SECRET);
  });

  test.each(['/webhook', '/webhook?snsdir_verify=invalid', `${CALLBACK}&snsdir_verify=${NONCE}`])(
    'does not store receipt for an absent or ambiguous nonce (%s)', async (path) => {
      const runtime = setup();
      expect((await signedPost(runtime, path)).status).toBe(200);
      expect(runtime.batch).not.toHaveBeenCalled();
    },
  );

  test('rejects fake signature for the explicit test without changing unmarked webhook behavior', async () => {
    const runtime = setup();
    expect((await signedPost(runtime, CALLBACK, TEST_BODY, 'wrong-secret')).status).toBe(401);
    expect((await signedPost(runtime, '/webhook', TEST_BODY, 'wrong-secret')).status).toBe(200);
    expect(runtime.batch).not.toHaveBeenCalled();
  });

  test('does not record missing, inactive, or ambiguous LINE account signatures', async () => {
    const runtime = setup();
    for (const accounts of [[], [{ ...account, is_active: 0 }], [account, { ...account, id: 'another', channel_id: '123456780' }]]) {
      vi.mocked(getLineAccounts).mockResolvedValue(accounts);
      expect((await signedPost(runtime)).status).toBe(200);
    }
    expect(runtime.batch).not.toHaveBeenCalled();
  });

  test('does not count nonempty events as test proof and still processes them', async () => {
    const runtime = setup();
    const body = JSON.stringify({ destination: DESTINATION, events: [{ type: 'unfollow', source: { type: 'user', userId: DESTINATION } }] });
    expect((await signedPost(runtime, CALLBACK, body)).status).toBe(200);
    await Promise.all(runtime.waitUntil.mock.calls.map(([work]) => work));
    expect(runtime.batch).not.toHaveBeenCalled();
    expect(updateFriendFollowStatus).toHaveBeenCalledWith(runtime.env.DB, DESTINATION, false);
  });

  test.each([false, true])('keeps signed follow handling separate from test proof (unblocked=%s)', async (isUnblocked) => {
    const runtime = setup();
    const timestamp = Date.now();
    const body = JSON.stringify({ destination: DESTINATION, events: [{
      type: 'follow', mode: 'active', timestamp, follow: { isUnblocked },
      source: { type: 'user', userId: DESTINATION },
    }] });
    // Stop the normal follow flow at enrollment. No profile or message call leaves this test.
    vi.mocked(upsertFriend).mockRejectedValueOnce(new Error('test stops at enrollment'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await signedPost(runtime, CALLBACK, body)).status).toBe(200);
      await Promise.all(runtime.waitUntil.mock.calls.map(([work]) => work));
    } finally {
      log.mockRestore();
    }
    expect(runtime.batch).not.toHaveBeenCalled();
    expect(upsertFriend).toHaveBeenCalledOnce();
    if (isUnblocked) expect(recordSignedPostFirstFollow).not.toHaveBeenCalled();
    else expect(recordSignedPostFirstFollow).toHaveBeenCalledWith(runtime.env.DB, account.id, DESTINATION, timestamp);
  });

  test('an old or failing D1 schema never disrupts webhook receipt', async () => {
    const runtime = setup();
    runtime.batch.mockRejectedValueOnce(new Error('test migration missing'));
    expect((await signedPost(runtime)).status).toBe(200);
    await Promise.all(runtime.waitUntil.mock.calls.map(([work]) => work));
    runtime.first.mockRejectedValueOnce(new Error('test migration missing'));
    const result = await runtime.lookup();
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ success: false, error: 'WEBHOOK_PROOF_UNAVAILABLE' });
  });

  test('requires owner auth and returns only channel ID, never a cached receipt', async () => {
    const runtime = setup({ receipt: { channel_id: CHANNEL_ID } });
    expect((await runtime.lookup({})).status).toBe(401);
    const staff = { id: 'admin-id', name: 'Test Admin', role: 'admin' } as NonNullable<Awaited<ReturnType<typeof getStaffByApiKey>>>;
    vi.mocked(getStaffByApiKey).mockResolvedValueOnce(staff);
    expect((await runtime.lookup({ Authorization: 'Bearer admin-key' })).status).toBe(403);
    expect(runtime.prepare).not.toHaveBeenCalled();
    const result = await runtime.lookup();
    expect(result.status).toBe(200);
    expect(result.headers.get('Cache-Control')).toBe('no-store');
    expect(await result.json()).toEqual({ success: true, data: { channelId: CHANNEL_ID } });
    expect(runtime.prepare.mock.calls[0][0]).toContain('proof.expires_at > ?');
    expect(runtime.prepare.mock.calls[0][0]).toContain('line.updated_at = proof.account_updated_at');
  });

  test('returns equivalent 404 for a malformed nonce or no live proof', async () => {
    const runtime = setup();
    const malformed = await runtime.lookup(OWNER, '/api/platform/webhook-proof/short');
    expect(malformed.status).toBe(404);
    expect(runtime.prepare).not.toHaveBeenCalled();
    const unknown = await runtime.lookup();
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual(await malformed.json());
  });
});
