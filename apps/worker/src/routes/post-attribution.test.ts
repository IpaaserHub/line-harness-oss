import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Env } from '../index.js';
import { handlePostAuthCallback, postAttribution } from './post-attribution.js';

const db = vi.hoisted(() => ({
  findOrCreatePostAttributionLink: vi.fn(), findPostAttributionLink: vi.fn(), getLineAccountById: vi.fn(),
  incrementPostAttributionClick: vi.fn(), listPostAttributionLinks: vi.fn(), postAttributionSchemaReady: vi.fn(),
  prunePostAttributionEvidence: vi.fn(), recordVerifiedPostVisit: vi.fn(),
}));
vi.mock('@line-crm/db', () => db);

const origin = 'https://example.worker.test';
const link = {
  id: 'c5d73e62-534e-4a18-a785-097db88d6b43', line_account_id: 'account-one', platform: 'instagram',
  post_key: 'post-123', title: '店舗のお知らせ', clicks: 7, new_friends: 2,
};
const account = { id: 'account-one', is_active: 1, login_channel_id: '123456', login_channel_secret: 'synthetic-only-secret',
  channel_id: '234567', channel_access_token: 'fixture-messaging-token' };
const lineUserId = 'U00000000000000000000000000000001';
const configured = { DB: {} } as Env['Bindings'];
const headers = { 'User-Agent': 'Mozilla/5.0', 'Sec-Fetch-Mode': 'navigate' };

function appWithRole(role: 'owner' | 'admin' | 'staff' | null = 'owner') {
  const app = new Hono<Env>();
  app.use('/api/*', async (c, next) => {
    if (!role) return c.body(null, 401);
    c.set('staff', { id: 'test', name: 'test', role });
    return next();
  });
  app.get('/auth/callback', (c) => handlePostAuthCallback(c, c.req.query('state') ?? ''));
  app.route('/', postAttribution);
  return app;
}

function providerMock(nonce: string, verifiedOverrides: Record<string, unknown> = {}, issuingChannel = account.channel_id) {
  const provider = vi.fn(async (url: string, request: RequestInit) => {
    const body = request.body as URLSearchParams;
    expect(request.redirect).toBe('manual');
    if (url.endsWith('/v2/oauth/verify')) {
      expect(body.get('access_token')).toBe(account.channel_access_token);
      return Response.json({ client_id: issuingChannel });
    }
    if (url.endsWith('/v2/bot/info')) {
      expect(new Headers(request.headers).get('Authorization')).toBe(`Bearer ${account.channel_access_token}`);
      return Response.json({ basicId: '@fixture-store', displayName: 'テスト店舗' });
    }
    expect(body.get('client_id')).toBe(account.login_channel_id);
    if (url.endsWith('/token')) {
      expect(body.get('redirect_uri')).toBe(`${origin}/auth/callback`);
      return Response.json({ id_token: 'decoded-only-by-fixture' });
    }
    expect(body.get('nonce')).toBe(nonce);
    return Response.json({ sub: lineUserId, aud: account.login_channel_id, iss: 'https://access.line.me', nonce, ...verifiedOverrides });
  });
  vi.stubGlobal('fetch', provider);
  return provider;
}

async function openLink(app: ReturnType<typeof appWithRole>) {
  const response = await app.request(`${origin}/r/post/${link.id}`, { headers }, configured);
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('Location') ?? '');
  const cookie = response.headers.get('Set-Cookie') ?? '';
  expect(cookie).toContain('HttpOnly; Secure; SameSite=Lax');
  return { state: location.searchParams.get('state') ?? '', nonce: location.searchParams.get('nonce') ?? '', cookie: cookie.split(';')[0], location };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.findPostAttributionLink.mockResolvedValue(link);
  db.findOrCreatePostAttributionLink.mockResolvedValue(link);
  db.getLineAccountById.mockResolvedValue(account);
  db.listPostAttributionLinks.mockResolvedValue([link]);
  db.postAttributionSchemaReady.mockResolvedValue(true);
  db.incrementPostAttributionClick.mockResolvedValue(1);
});

afterEach(() => vi.unstubAllGlobals());

describe('SNSDir post-specific links', () => {
  test('the report shape matches SNSDir and excludes internal identities', async () => {
    const res = await appWithRole('staff').request(`${origin}/api/post-attribution?lineAccountId=account-one`, {}, configured);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: [{
      id: link.id, platform: link.platform, postKey: link.post_key, title: link.title,
      url: `${origin}/r/post/${link.id}`, clicks: 7, newFriends: 2,
    }] });
    expect(db.listPostAttributionLinks).toHaveBeenCalledWith(configured.DB, account.id);
  });

  test('only authorized operators issue links, and Login setup gates creation', async () => {
    const body = { lineAccountId: account.id, platform: 'instagram', postKey: 'share:abc', title: ' 投稿から来店予約 ' };
    const request = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    expect((await appWithRole('staff').request(`${origin}/api/post-attribution`, request, configured)).status).toBe(403);
    expect((await appWithRole(null).request(`${origin}/api/post-attribution`, request, configured)).status).toBe(401);
    db.getLineAccountById.mockResolvedValueOnce({ ...account, login_channel_secret: null });
    const notReady = await appWithRole().request(`${origin}/api/post-attribution`, request, configured);
    expect(notReady.status).toBe(409);
    expect(await notReady.json()).toEqual({ success: false, error: 'TRACKING_SETUP_REQUIRED' });
    expect(db.findOrCreatePostAttributionLink).not.toHaveBeenCalled();
    expect((await appWithRole('admin').request(`${origin}/api/post-attribution`, request, configured)).status).toBe(201);
    expect(db.findOrCreatePostAttributionLink).toHaveBeenCalledWith(configured.DB, account.id, {
      platform: 'instagram', postKey: 'share:abc', title: '投稿から来店予約',
    });
  });

  test('previews and prefetches are not counted', async () => {
    const app = appWithRole();
    for (const previewHeaders of [{ 'User-Agent': 'facebookexternalhit/1.1' }, { ...headers, 'Sec-Purpose': 'prefetch' }]) {
      expect((await app.request(`${origin}/r/post/${link.id}`, { headers: previewHeaders }, configured)).status).toBe(204);
    }
    expect(db.incrementPostAttributionClick).not.toHaveBeenCalled();
    const visit = await openLink(app);
    expect(visit.location.origin).toBe('https://access.line.me');
    expect(visit.location.searchParams.get('bot_prompt')).toBe('aggressive');
    expect(visit.location.searchParams.get('client_id')).toBe(account.login_channel_id);
    expect(db.incrementPostAttributionClick).toHaveBeenCalledTimes(1);
    expect(db.incrementPostAttributionClick).toHaveBeenCalledWith(configured.DB, link);
  });

  test('LINE-verified callback persists a qualified identity for the pinned post without sending messages', async () => {
    const app = appWithRole();
    const visit = await openLink(app);
    const provider = providerMock(visit.nonce);
    const callback = await app.request(`${origin}/auth/callback?state=${visit.state}&code=fixture`, { headers: { Cookie: visit.cookie } }, configured);
    expect(callback.status).toBe(200);
    expect(callback.headers.get('Set-Cookie')).toContain('Max-Age=0');
    const html = await callback.text();
    expect(html).toContain('https://line.me/R/ti/p/@fixture-store');
    expect(html).not.toContain(lineUserId);
    expect(db.recordVerifiedPostVisit).toHaveBeenCalledTimes(1);
    expect(db.recordVerifiedPostVisit).toHaveBeenCalledWith(configured.DB, link, lineUserId, expect.any(Number));
    expect(provider).toHaveBeenCalledTimes(4);
  });

  test('a token issued for another Messaging channel never supplies a friend-add link', async () => {
    const app = appWithRole();
    const visit = await openLink(app);
    const provider = providerMock(visit.nonce, {}, 'different-issuing-channel');
    const callback = await app.request(`${origin}/auth/callback?state=${visit.state}&code=fixture`, { headers: { Cookie: visit.cookie } }, configured);
    expect(callback.status).toBe(200);
    const html = await callback.text();
    expect(html).toContain('LINEアプリで、投稿で案内された公式アカウントをご確認ください。');
    expect(html).not.toContain('https://line.me/R/ti/p/');
    expect(provider).toHaveBeenCalledTimes(3);
  });

  test('eligible tracked traffic prunes only after the persisted click interval', async () => {
    const app = appWithRole();
    db.incrementPostAttributionClick.mockResolvedValueOnce(63).mockResolvedValueOnce(64);
    await openLink(app);
    expect(db.prunePostAttributionEvidence).not.toHaveBeenCalled();
    await openLink(app);
    expect(db.prunePostAttributionEvidence).toHaveBeenCalledTimes(1);
    expect(db.prunePostAttributionEvidence).toHaveBeenCalledWith(configured.DB, expect.any(Date), 100);
  });

  test('callback fails closed if login session, cookie signature, nonce or audience is invalid', async () => {
    const app = appWithRole();
    const visit = await openLink(app);
    const url = `${origin}/auth/callback?state=${visit.state}&code=fixture`;
    const provider = providerMock(visit.nonce, { nonce: 'incorrect', aud: 'different-channel' });
    expect((await app.request(url, {}, configured)).status).toBe(400);
    // Deliberately invalid test cookie is rejected before contacting LINE.
    const invalidCookie = `${visit.cookie.slice(0, -10)}fake_only_`;
    expect((await app.request(url, { headers: { Cookie: invalidCookie } }, configured)).status).toBe(400);
    expect(provider).not.toHaveBeenCalled();
    expect((await app.request(url, { headers: { Cookie: visit.cookie } }, configured)).status).toBe(400);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(db.recordVerifiedPostVisit).not.toHaveBeenCalled();
  });
});
