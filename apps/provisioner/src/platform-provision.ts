import { CloudflareClient, CloudflareError, type WorkerBinding } from './cloudflare.js';

const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const API_KEY = /^[a-f0-9]{64}$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ACCOUNT_BINDING = 'LH_PLATFORM_CONNECTION_SHA256';
const KEY_FINGERPRINT_BINDING = 'LH_PLATFORM_KEY_SHA256';
const API_KEY_BINDING = 'API_KEY';
const NAME_DIGEST_LENGTH = 56;

export type PlatformProvisionInput = { accountId: string; apiKey: string };

export function readPlatformProvisionInput(value: unknown): PlatformProvisionInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!('accountId' in value) || typeof value.accountId !== 'string' || !ACCOUNT_ID.test(value.accountId) || value.accountId.trim() !== value.accountId) return null;
  if (!('apiKey' in value) || typeof value.apiKey !== 'string' || value.apiKey.length !== 64 || !API_KEY.test(value.apiKey)) return null;
  if ('label' in value && (typeof value.label !== 'string' || value.label.length > 80)) return null;
  return { accountId: value.accountId, apiKey: value.apiKey };
}

export class PlatformProvisionConflict extends Error {
  constructor() {
    super('The Platform instance cannot be reconciled');
    this.name = 'PlatformProvisionConflict';
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function readMarker(bindings: unknown[], name: string): string | null {
  const matches = bindings.filter((binding) => binding && typeof binding === 'object' && 'name' in binding && binding.name === name);
  if (matches.length !== 1) return null;
  const marker = matches[0];
  if (!marker || typeof marker !== 'object' || !('type' in marker) || marker.type !== 'plain_text' || !('text' in marker)) return null;
  return typeof marker.text === 'string' ? marker.text : null;
}

function verifyWorkerIdentity(
  bindings: unknown[],
  accountDigest: string,
  keyFingerprint: string,
  timingSafeEqual: (left: string, right: string) => boolean,
): void {
  const existingAccount = readMarker(bindings, ACCOUNT_BINDING);
  const existingFingerprint = readMarker(bindings, KEY_FINGERPRINT_BINDING);
  if (existingAccount !== accountDigest || !existingFingerprint || !timingSafeEqual(existingFingerprint, keyFingerprint)) {
    throw new PlatformProvisionConflict();
  }
}

async function ensureDatabase(cf: CloudflareClient, name: string): Promise<string> {
  const existing = await cf.findD1Database(name, true);
  if (existing) return existing.uuid;
  try {
    return (await cf.createD1Database(name)).uuid;
  } catch (err) {
    if (!(err instanceof CloudflareError) || ![400, 409].includes(err.status)) throw err;
    // A simultaneous retry can win creation. Only use an exact, unique match.
    const winner = await cf.findD1Database(name, true);
    if (!winner) throw err;
    return winner.uuid;
  }
}

export async function provisionPlatformInstance({ cf, input, subdomain, deploy, timingSafeEqual }: {
  cf: CloudflareClient;
  input: PlatformProvisionInput;
  subdomain: string;
  deploy: (name: string, databaseId: string, bindings: WorkerBinding[], mayUpload: () => Promise<boolean>) => Promise<boolean>;
  timingSafeEqual: (left: string, right: string) => boolean;
}): Promise<{ workerUrl: string }> {
  if (typeof subdomain !== 'string' || !DNS_LABEL.test(subdomain) || subdomain.trim() !== subdomain) {
    throw new Error('Invalid workers.dev subdomain configuration');
  }
  const [accountDigest, keyFingerprint] = await Promise.all([sha256Hex(input.accountId), sha256Hex(input.apiKey)]);
  // Older routes are capped at 43 characters including `lh-`. Keeping the
  // Platform name longer makes it unreachable even via legacy deprovisioning.
  const name = `lh-p-${accountDigest.slice(0, NAME_DIGEST_LENGTH)}`;
  const workerUrl = `https://${name}.${subdomain}.workers.dev`;
  const existing = await cf.getWorkerBindings(name);
  let didUpload = false;

  if (existing) {
    verifyWorkerIdentity(existing, accountDigest, keyFingerprint, timingSafeEqual);
  } else {
    const databaseId = await ensureDatabase(cf, name);
    didUpload = await deploy(name, databaseId, [
      { type: 'd1', name: 'DB', id: databaseId },
      { type: 'plain_text', name: ACCOUNT_BINDING, text: accountDigest },
      { type: 'plain_text', name: KEY_FINGERPRINT_BINDING, text: keyFingerprint },
    ], async () => {
      // Another attempt may have deployed this instance while we staged the
      // schema and bundle. Recheck immediately before the script API write.
      const winner = await cf.getWorkerBindings(name);
      if (!winner) return true;
      verifyWorkerIdentity(winner, accountDigest, keyFingerprint, timingSafeEqual);
      return false;
    });
  }

  // A successful prior deploy may have failed before writing its key or
  // exposing the route. Do not re-upload or reinitialize a live instance.
  if (didUpload || !(await cf.hasWorkerSecret(name, API_KEY_BINDING))) {
    await cf.putWorkerSecret(name, API_KEY_BINDING, input.apiKey);
  }
  if (!(await cf.isWorkersDevEnabled(name))) {
    // The long Platform name fits the stable URL but not Cloudflare's preview URLs.
    await cf.enableWorkersDev(name, { previewsEnabled: false });
  }
  return { workerUrl };
}
