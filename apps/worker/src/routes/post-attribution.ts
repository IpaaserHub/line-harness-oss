import { Hono, type Context } from 'hono';
import {
  findOrCreatePostAttributionLink,
  findPostAttributionLink,
  getLineAccountById,
  incrementPostAttributionClick,
  listPostAttributionLinks,
  postAttributionSchemaReady,
  prunePostAttributionEvidence,
  recordVerifiedPostVisit,
  type LineAccount,
  type PostAttributionLink,
  type PostAttributionSource,
} from '@line-crm/db';
import type { Env } from '../index.js';
import { isLinkPreviewBot } from '../lib/og-bot.js';
import { requireRole } from '../middleware/role-guard.js';
import { verifyMessagingConnection } from '../services/messaging-connection.js';

export const postAttribution = new Hono<Env>();
const POST_AUTH_PREFIX = 'post_';
const CALLBACK_PATH = '/auth/callback';
const AUTH_MAX_AGE_SECONDS = 10 * 60;
const MAX_LINE_RESPONSE_MS = 8_000;
const MAX_BOT_LOOKUP_MS = 3_000;
const CLEANUP_CLICK_INTERVAL = 64;
const CLEANUP_CLICK_BATCH = 100;
const encoder = new TextEncoder();
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const postKeyPattern = /^[A-Za-z0-9_.:-]{1,160}$/;
const accountIdPattern = /^[A-Za-z0-9_-]{1,100}$/;
const lineIdPattern = /^U[0-9a-f]{32}$/i;
const base64UrlPattern = /^[A-Za-z0-9_-]+$/;
const linkPreviewPattern = /bot|crawler|spider|preview|prefetch|headless|linkcheck|curl|wget/i;

export function hasLinePostLogin(account: LineAccount): account is LineAccount & { login_channel_id: string; login_channel_secret: string } {
  return Boolean(account.is_active && account.login_channel_id && /^\d{5,24}$/.test(account.login_channel_id)
    && account.login_channel_secret && account.login_channel_secret.trim());
}

export function postSource(value: unknown): PostAttributionSource | null {
  if (!value || typeof value !== 'object') return null;
  const platform = 'platform' in value ? value.platform : null;
  if (platform !== 'tiktok' && platform !== 'instagram' && platform !== 'youtube') return null;
  const postKey = 'postKey' in value ? value.postKey : null;
  if (typeof postKey !== 'string' || !postKeyPattern.test(postKey)) return null;
  const rawTitle = 'title' in value ? value.title : null;
  if (typeof rawTitle !== 'string') return null;
  const title = rawTitle.replace(/\s+/gu, ' ').trim();
  return title && title.length <= 200 ? { platform, postKey, title } : null;
}

function apiLink(origin: string, link: PostAttributionLink & { new_friends: number }) {
  return {
    id: link.id,
    platform: link.platform,
    postKey: link.post_key,
    title: link.title,
    url: `${origin}/r/post/${encodeURIComponent(link.id)}`,
    clicks: link.clicks,
    newFriends: link.new_friends,
  };
}

postAttribution.get('/api/post-attribution', async (c) => {
  c.header('Cache-Control', 'no-store');
  const accountId = c.req.query('lineAccountId') ?? '';
  if (!accountIdPattern.test(accountId)) return c.json({ success: false, error: 'INVALID_LINE_ACCOUNT_ID' }, 400);
  try {
    if (!(await getLineAccountById(c.env.DB, accountId))) return c.json({ success: false, error: 'LINE_ACCOUNT_NOT_FOUND' }, 404);
    if (!(await postAttributionSchemaReady(c.env.DB))) return c.json({ success: false, error: 'TRACKING_UNAVAILABLE' }, 404);
    const links = await listPostAttributionLinks(c.env.DB, accountId);
    const origin = new URL(c.req.url).origin;
    return c.json({ success: true, data: links.map((item) => apiLink(origin, item)) });
  } catch {
    return c.json({ success: false, error: 'TRACKING_UNAVAILABLE' }, 503);
  }
});

postAttribution.post('/api/post-attribution', requireRole('owner', 'admin'), async (c) => {
  c.header('Cache-Control', 'no-store');
  const body = await c.req.json<unknown>().catch(() => null);
  const source = postSource(body);
  const accountId = body && typeof body === 'object' && 'lineAccountId' in body ? body.lineAccountId : null;
  if (typeof accountId !== 'string' || !accountIdPattern.test(accountId) || !source) {
    return c.json({ success: false, error: 'INVALID_POST_ATTRIBUTION_SOURCE' }, 400);
  }
  try {
    const account = await getLineAccountById(c.env.DB, accountId);
    if (!account) return c.json({ success: false, error: 'LINE_ACCOUNT_NOT_FOUND' }, 404);
    if (!(await postAttributionSchemaReady(c.env.DB))) return c.json({ success: false, error: 'TRACKING_UNAVAILABLE' }, 404);
    if (!hasLinePostLogin(account)) return c.json({ success: false, error: 'TRACKING_SETUP_REQUIRED' }, 409);
    const link = await findOrCreatePostAttributionLink(c.env.DB, accountId, source);
    return c.json({ success: true, data: apiLink(new URL(c.req.url).origin, link) }, 201);
  } catch {
    return c.json({ success: false, error: 'TRACKING_UNAVAILABLE' }, 503);
  }
});

type AuthVisit = { state: string; linkId: string; nonce: string; openedAt: number };

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function cookieKey(loginSecret: string): Promise<CryptoKey> {
  return await crypto.subtle.importKey('raw', encoder.encode(loginSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function authCookieValue(visit: AuthVisit, loginSecret: string): Promise<string> {
  const value = toBase64Url(encoder.encode(JSON.stringify(visit)));
  const signed = await crypto.subtle.sign('HMAC', await cookieKey(loginSecret), encoder.encode(`line-post-auth:${value}`));
  return `${value}.${toBase64Url(new Uint8Array(signed))}`;
}

function authCookieName(state: string) {
  return `__Host-line-post-${state.slice(POST_AUTH_PREFIX.length)}`;
}

function readCookie(header: string, name: string): string | null {
  const prefix = `${name}=`;
  for (const entry of header.split(';')) {
    const part = entry.trim();
    if (part.startsWith(prefix)) return part.slice(prefix.length);
  }
  return null;
}

function decodeVisit(value: string, state: string): { visit: AuthVisit; payload: string; signature: Uint8Array<ArrayBuffer> } | null {
  if (value.length > 700) return null;
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined || !base64UrlPattern.test(payload)
    || !base64UrlPattern.test(signature) || signature.length !== 43) return null;
  try {
    const visit = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as Partial<AuthVisit> | null;
    if (!visit || visit.state !== state || typeof visit.linkId !== 'string' || !uuidPattern.test(visit.linkId)
      || typeof visit.nonce !== 'string' || !uuidPattern.test(visit.nonce) || typeof visit.openedAt !== 'number'
      || !Number.isSafeInteger(visit.openedAt) || visit.openedAt > Date.now()
      || Date.now() - visit.openedAt > AUTH_MAX_AGE_SECONDS * 1000) return null;
    return { visit: { state, linkId: visit.linkId, nonce: visit.nonce, openedAt: visit.openedAt }, payload, signature: fromBase64Url(signature) };
  } catch {
    return null;
  }
}

function publicHeaders(c: Context<Env>) {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Robots-Tag', 'noindex, nofollow');
}

function canCountPostClick(c: Context<Env>): boolean {
  const agent = c.req.header('User-Agent');
  const purpose = `${c.req.header('Purpose') ?? ''} ${c.req.header('Sec-Purpose') ?? ''}`;
  const mode = c.req.header('Sec-Fetch-Mode');
  return c.req.method === 'GET' && Boolean(agent) && !isLinkPreviewBot(agent) && !linkPreviewPattern.test(agent ?? '')
    && !/prefetch|preview|prerender/i.test(purpose) && (!mode || mode === 'navigate');
}

postAttribution.get('/r/post/:id', async (c) => {
  publicHeaders(c);
  if (!canCountPostClick(c)) return c.body(null, 204);
  const id = c.req.param('id');
  if (!uuidPattern.test(id)) return c.text('計測リンクが見つかりません。', 404);
  try {
    const link = await findPostAttributionLink(c.env.DB, id);
    if (!link) return c.text('計測リンクが見つかりません。', 404);
    const account = await getLineAccountById(c.env.DB, link.line_account_id);
    if (!account || !hasLinePostLogin(account)) return c.text('このLINEリンクは現在ご利用いただけません。', 503);
    const state = `${POST_AUTH_PREFIX}${crypto.randomUUID()}`;
    const nonce = crypto.randomUUID();
    const visit: AuthVisit = { state, linkId: id, nonce, openedAt: Date.now() };
    const cookie = await authCookieValue(visit, account.login_channel_secret);
    const oauth = new URL('https://access.line.me/oauth2/v2.1/authorize');
    oauth.search = new URLSearchParams({
      response_type: 'code', client_id: account.login_channel_id, scope: 'openid',
      redirect_uri: new URL(CALLBACK_PATH, c.req.url).href, bot_prompt: 'aggressive', state, nonce,
    }).toString();
    const clicks = await incrementPostAttributionClick(c.env.DB, link);
    // Provisioner installations may not have cron. Use the atomic D1 click
    // counter on this link to occasionally release expired evidence; no
    // in-memory cross-request state or unbounded request-path deletion.
    if (clicks > 0 && clicks % CLEANUP_CLICK_INTERVAL === 0) {
      try {
        await prunePostAttributionEvidence(c.env.DB, new Date(), CLEANUP_CLICK_BATCH);
      } catch {
        console.error('Failed to expire pending post attribution evidence');
      }
    }
    c.header('Set-Cookie', `${authCookieName(state)}=${cookie}; Path=/; Max-Age=${AUTH_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Lax`);
    return c.redirect(oauth.href, 302);
  } catch {
    return c.text('LINEリンクを開けませんでした。時間をおいて、もう一度お試しください。', 503);
  }
});

async function providerPost(path: 'token' | 'verify', values: Record<string, string>): Promise<unknown> {
  const response = await fetch(`https://api.line.me/oauth2/v2.1/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values), signal: AbortSignal.timeout(MAX_LINE_RESPONSE_MS), redirect: 'manual',
  });
  return response.ok ? await response.json() : null;
}

export function isPostAuthCallback(state: string): boolean {
  return state.startsWith(POST_AUTH_PREFIX);
}

export async function handlePostAuthCallback(c: Context<Env>, state: string): Promise<Response> {
  publicHeaders(c);
  const fail = () => c.text('LINEログインを確認できませんでした。元のリンクから、もう一度お試しください。', 400);
  if (!uuidPattern.test(state.slice(POST_AUTH_PREFIX.length))) return fail();
  const cookieName = authCookieName(state);
  c.header('Set-Cookie', `${cookieName}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  const cookie = readCookie(c.req.header('Cookie') ?? '', cookieName);
  const code = c.req.query('code');
  if (!cookie || !code || code.length > 1024 || c.req.query('error')) return fail();
  const decoded = decodeVisit(cookie, state);
  if (!decoded) return fail();
  try {
    const { visit, payload, signature } = decoded;
    const link = await findPostAttributionLink(c.env.DB, visit.linkId);
    if (!link) return fail();
    const account = await getLineAccountById(c.env.DB, link.line_account_id);
    if (!account || !hasLinePostLogin(account)) return fail();
    const valid = await crypto.subtle.verify('HMAC', await cookieKey(account.login_channel_secret), signature, encoder.encode(`line-post-auth:${payload}`));
    if (!valid) return fail();
    const tokens = await providerPost('token', {
      grant_type: 'authorization_code', code, redirect_uri: new URL(CALLBACK_PATH, c.req.url).href,
      client_id: account.login_channel_id, client_secret: account.login_channel_secret,
    });
    if (!tokens || typeof tokens !== 'object' || !('id_token' in tokens) || typeof tokens.id_token !== 'string' || !tokens.id_token) return fail();
    const verified = await providerPost('verify', { id_token: tokens.id_token, client_id: account.login_channel_id, nonce: visit.nonce });
    if (!verified || typeof verified !== 'object' || !('sub' in verified) || typeof verified.sub !== 'string'
      || !lineIdPattern.test(verified.sub) || !('nonce' in verified) || verified.nonce !== visit.nonce
      || !('iss' in verified) || verified.iss !== 'https://access.line.me' || !('aud' in verified) || verified.aud !== account.login_channel_id) return fail();
    const [, messaging] = await Promise.all([
      recordVerifiedPostVisit(c.env.DB, link, verified.sub, visit.openedAt),
      verifyMessagingConnection(account.channel_id, account.channel_access_token, AbortSignal.timeout(MAX_BOT_LOOKUP_MS)),
    ]);
    // The login callback only verifies identity. It neither sends a message nor confirms a booking.
    const next = messaging.status === 'ready'
      ? `<p>まだ友だち追加していない場合は、ボタンから追加できます。</p><p><a href="https://line.me/R/ti/p/${messaging.basicId}" rel="noreferrer">公式LINEを開く・友だち追加</a></p>`
      : '<p>公式LINEを開くボタンを用意できませんでした。LINEアプリで、投稿で案内された公式アカウントをご確認ください。</p>';
    return c.html(`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>LINEログイン完了</title><body><main><h1>LINEログインが完了しました</h1>${next}</main></body></html>`);
  } catch {
    return fail();
  }
}
