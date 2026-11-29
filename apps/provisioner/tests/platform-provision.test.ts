import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { CloudflareClient } from '../src/cloudflare.ts';
import app from '../src/index.ts';

const accountId = 'n790k15x3k49cxf8frchx4pwps13chbf';
const requestKey = 'ab'.repeat(32);
const serviceKey = 'fixture-provisioner-server-key';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const name = `lh-p-${digest(accountId).slice(0, 56)}`;
const workerUrl = `https://${name}.fixture.workers.dev`;
const env = {
  CLOUDFLARE_ACCOUNT_ID: 'fixture-account',
  CLOUDFLARE_API_TOKEN: 'fixture-cloudflare-token',
  PROVISIONER_API_KEY: serviceKey,
  WORKERS_SUBDOMAIN: 'fixture',
  WORKER_BUNDLE_URL: 'https://bundles.example/manifest.json',
  SCHEMA_SQL_URL: 'https://bundles.example/schema.sql',
  R2_IMAGES_ENABLED: 'true',
};

type RecordedRequest = { method: string; path: string };
const cfBase = '/client/v4/accounts/fixture-account';
const settingsPath = `/workers/scripts/${name}/settings`;
const secretsPath = `/workers/scripts/${name}/secrets`;
const subdomainPath = `/workers/scripts/${name}/subdomain`;
const legacyName = 'lh-legacy-fixture';
const legacySubdomainPath = `/workers/scripts/${legacyName}/subdomain`;
const scriptPath = `/workers/scripts/${name}`;
const usualBindings = [
  { type: 'd1', name: 'DB', id: 'fixture-db' },
  { type: 'plain_text', name: 'LH_PLATFORM_CONNECTION_SHA256', text: digest(accountId) },
  { type: 'plain_text', name: 'LH_PLATFORM_KEY_SHA256', text: digest(requestKey) },
];
type Database = { name: string; uuid: string };
type State = {
  databases: Database[];
  bindings?: unknown[];
  apiKey?: string;
  enabled: boolean;
  errorAt?: 'secret' | 'subdomain' | 'database' | 'schema' | 'metadata';
  winnerDuringStaging?: boolean;
  requests: RecordedRequest[];
};

const result = (data: unknown) => Response.json({ success: true, result: data, errors: [] });
const failure = (status: number, message = 'fixture cloud error') => Response.json({
  success: false, errors: [{ code: 1, message }], result: null,
}, { status });

let state: State;
const realFetch = globalThis.fetch;

beforeEach(() => {
  state = { databases: [], enabled: false, requests: [] };
  globalThis.fetch = (async (resource, init) => {
    const url = new URL(resource instanceof Request ? resource.url : String(resource));
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(cfBase, '');
    state.requests.push({ method, path });
    if (url.origin === 'https://bundles.example') {
      if (path === '/schema.sql') return new Response('CREATE TABLE IF NOT EXISTS t (id TEXT);');
      if (path === '/manifest.json') return Response.json({ main_module: 'index.js', files: ['index.js'] });
      if (path === '/index.js') {
        if (state.winnerDuringStaging) {
          state.bindings = usualBindings;
          state.apiKey = requestKey;
          state.enabled = true;
        }
        return new Response('export default {fetch() { return new Response("fixture") }}');
      }
    }
    if (url.origin !== 'https://api.cloudflare.com') throw new Error('Unexpected fixture origin');

    if (path === settingsPath && method === 'GET') {
      if (state.errorAt === 'metadata') return result({ notBindings: true });
      return state.bindings ? result({ bindings: state.bindings }) : failure(404);
    }
    if (path === '/d1/database' && method === 'GET') {
      expect(url.searchParams.get('name')).toBe(name);
      return result(state.databases);
    }
    if (path === '/d1/database' && method === 'POST') {
      expect(JSON.parse(String(init?.body))).toEqual({ name });
      const db = { name, uuid: 'fixture-db' };
      state.databases.push(db);
      return state.errorAt === 'database' ? failure(409) : result(db);
    }
    if (path === '/d1/database/fixture-db/query' && method === 'POST') {
      if (state.errorAt === 'schema') return failure(502);
      expect(JSON.parse(String(init?.body)).sql).toContain('CREATE TABLE IF NOT EXISTS');
      return result([]);
    }
    if (path === scriptPath && method === 'PUT') {
      const metadata = (init?.body as FormData).get('metadata') as Blob;
      const parsed = JSON.parse(await metadata.text());
      expect(parsed.main_module).toBe('index.js');
      state.bindings = parsed.bindings;
      return result({});
    }
    if (path === secretsPath && method === 'GET') {
      return result(state.apiKey ? [{ name: 'API_KEY', type: 'secret_text' }] : []);
    }
    if (path === secretsPath && method === 'PUT') {
      const body = JSON.parse(String(init?.body));
      expect(body.name).toBe('API_KEY');
      expect(body.type).toBe('secret_text');
      if (state.errorAt === 'secret') return failure(502, `Upstream incorrectly included ${body.text}`);
      state.apiKey = body.text;
      return result({});
    }
    if (path === subdomainPath && method === 'GET') return result({ enabled: state.enabled, previews_enabled: false });
    if (path === subdomainPath && method === 'POST') {
      expect(JSON.parse(String(init?.body))).toEqual({ enabled: true, previews_enabled: false });
      if (state.errorAt === 'subdomain') return failure(502);
      state.enabled = true;
      return result({ enabled: true, previews_enabled: false });
    }
    if (path === legacySubdomainPath && method === 'POST') {
      expect(JSON.parse(String(init?.body))).toEqual({ enabled: true });
      return result({ enabled: true });
    }
    throw new Error(`Unexpected fixture request ${method} ${path}`);
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

const provision = (body: unknown = { accountId, apiKey: requestKey, label: 'LINE設定' }, serverKey = serviceKey, bindings = env) =>
  app.request('/platform/provision', {
    method: 'POST',
    headers: { Authorization: `Bearer ${serverKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, bindings);

const writePaths = () => state.requests.filter(({ method }) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method));
const expectedResult = { success: true, data: { workerUrl } };

it('keeps the original workers.dev API body for legacy callers', async () => {
  const cf = new CloudflareClient(env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_API_TOKEN);
  await cf.enableWorkersDev(legacyName);
  expect(writePaths()).toEqual([{ method: 'POST', path: legacySubdomainPath }]);
});

describe('server-only Platform provisioning', () => {
  it('rejects wrong or unconfigured service authentication before calling Cloudflare', async () => {
    expect((await provision(undefined, requestKey)).status).toBe(401);
    expect((await provision(undefined, serviceKey, { ...env, PROVISIONER_API_KEY: '' })).status).toBe(401);
    expect(state.requests).toEqual([]);
  });

  it('rejects malformed ids, credentials and oversized labels', async () => {
    for (const body of [null, {}, { accountId, apiKey: `${requestKey}\n` }, { accountId, apiKey: requestKey.toUpperCase() },
      { accountId: '../other-worker', apiKey: requestKey }, { accountId: `${accountId}\n`, apiKey: requestKey },
      { accountId, apiKey: requestKey, label: 'x'.repeat(81) }]) {
      expect((await provision(body)).status).toBe(400);
    }
    expect(state.requests).toEqual([]);
  });

  it('creates a reserved D1 and Worker, enables its stable URL without previews, and returns only the URL', async () => {
    const response = await provision();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual(expectedResult);
    expect(name).toHaveLength(61);
    expect(state.databases).toEqual([{ name, uuid: 'fixture-db' }]);
    expect(state.bindings).toEqual(usualBindings);
    expect(state.apiKey).toBe(requestKey);
    expect(state.enabled).toBe(true);
    expect(state.requests).not.toContainEqual({ method: 'GET', path: scriptPath });
  });

  it('returns the same result without changing a ready Worker or D1', async () => {
    expect((await provision()).status).toBe(200);
    state.requests = [];
    expect(await (await provision()).json()).toEqual(expectedResult);
    expect(writePaths()).toEqual([]);
    expect(state.requests.map(({ path }) => path)).toEqual([settingsPath, secretsPath, subdomainPath]);
  });

  it('repairs missing secret and route after a partial deployment without returning the key or upstream errors', async () => {
    state.errorAt = 'secret';
    const failure = await provision();
    expect(failure.status).toBe(502);
    expect(await failure.text()).not.toContain(requestKey);
    expect(state.bindings).toBeDefined();
    expect(state.enabled).toBe(false);
    state.errorAt = undefined;
    state.requests = [];
    expect(await (await provision()).json()).toEqual(expectedResult);
    expect(writePaths()).toEqual([{ method: 'PUT', path: secretsPath }, { method: 'POST', path: subdomainPath }]);
  });

  it('repairs only a missing subdomain after the key was installed', async () => {
    state.errorAt = 'subdomain';
    expect((await provision()).status).toBe(502);
    expect(state.apiKey).toBe(requestKey);
    state.errorAt = undefined;
    state.requests = [];
    expect(await (await provision()).json()).toEqual(expectedResult);
    expect(writePaths()).toEqual([{ method: 'POST', path: subdomainPath }]);
  });

  it('reuses only the matching unique D1 created before an interrupted deploy', async () => {
    state.errorAt = 'schema';
    expect((await provision()).status).toBe(502);
    expect(state.bindings).toBeUndefined();
    state.errorAt = undefined;
    state.requests = [];
    expect(await (await provision()).json()).toEqual(expectedResult);
    expect(writePaths()).not.toContainEqual({ method: 'POST', path: '/d1/database' });
  });

  it('recovers D1 create conflict from another in-flight attempt and rejects an ambiguous result', async () => {
    state.errorAt = 'database';
    expect(await (await provision()).json()).toEqual(expectedResult);
    state.bindings = undefined;
    state.databases.push({ name, uuid: 'other' });
    state.requests = [];
    expect((await provision()).status).toBe(502);
    expect(writePaths()).toEqual([]);
  });

  it('reuses an instance that materializes while a retry stages its bundle', async () => {
    state.databases = [{ name, uuid: 'fixture-db' }];
    state.winnerDuringStaging = true;
    expect(await (await provision()).json()).toEqual(expectedResult);
    expect(writePaths()).toEqual([{ method: 'POST', path: '/d1/database/fixture-db/query' }]);
  });

  it('fails closed on an unrelated existing script, a different fingerprint, or invalid metadata', async () => {
    state.bindings = [{ type: 'd1', name: 'DB', id: 'unrelated' }];
    expect((await provision()).status).toBe(409);
    expect(writePaths()).toEqual([]);
    state.bindings = undefined;
    expect((await provision()).status).toBe(200);
    state.requests = [];
    expect((await provision({ accountId, apiKey: 'cd'.repeat(32) })).status).toBe(409);
    state.errorAt = 'metadata';
    expect((await provision()).status).toBe(502);
    expect(writePaths()).toEqual([]);
  });
});
