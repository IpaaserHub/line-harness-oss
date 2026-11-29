const LINE_CONNECTION_TIMEOUT_MS = 8_000;
const LINE_CHANNEL_ID = /^\d{5,24}$/;
const LINE_CREDENTIAL = /^[!-~]{1,4096}$/;
const LINE_BASIC_ID = /^@[A-Za-z0-9_.-]{1,80}$/;

type MessagingConnection = { status: 'ready'; basicId: string; displayName: string } | { status: 'unconfigured' | 'unavailable' };

export async function readMessagingConnection(accessToken: string, signal = AbortSignal.timeout(LINE_CONNECTION_TIMEOUT_MS)): Promise<MessagingConnection> {
  if (!LINE_CREDENTIAL.test(accessToken)) return { status: 'unconfigured' };
  try {
    const result = await fetch('https://api.line.me/v2/bot/info', {
      headers: { Authorization: `Bearer ${accessToken}` }, redirect: 'manual', signal,
    });
    if (result.status === 400 || result.status === 401 || result.status === 403) return { status: 'unconfigured' };
    if (!result.ok) return { status: 'unavailable' };
    const response = await result.json() as { basicId?: unknown; displayName?: unknown };
    if (typeof response.basicId !== 'string' || !LINE_BASIC_ID.test(response.basicId)) return { status: 'unconfigured' };
    return { status: 'ready', basicId: response.basicId, displayName: typeof response.displayName === 'string' ? response.displayName : '' };
  } catch {
    return { status: 'unavailable' };
  }
}

export async function verifyMessagingConnection(
  channelId: unknown, accessToken: unknown, signal = AbortSignal.timeout(LINE_CONNECTION_TIMEOUT_MS),
): Promise<MessagingConnection> {
  if (typeof channelId !== 'string' || !LINE_CHANNEL_ID.test(channelId)
    || typeof accessToken !== 'string' || !LINE_CREDENTIAL.test(accessToken)) return { status: 'unconfigured' };
  try {
    // This official endpoint verifies the long-lived Messaging API token and
    // returns the issuing channel ID. Bot info alone does not return channel ID.
    const verified = await fetch('https://api.line.me/v2/oauth/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: accessToken }), redirect: 'manual',
      signal,
    });
    if ([400, 401, 403].includes(verified.status)) return { status: 'unconfigured' };
    if (!verified.ok) return { status: 'unavailable' };
    const payload = await verified.json() as { client_id?: unknown };
    if (payload.client_id !== channelId) return { status: 'unconfigured' };
    return await readMessagingConnection(accessToken, signal);
  } catch {
    return { status: 'unavailable' };
  }
}

export async function verifyMessagingCredentials(channelId: unknown, accessToken: unknown, channelSecret: unknown): Promise<'ready' | 'invalid' | 'unavailable'> {
  if (typeof channelSecret !== 'string' || !LINE_CREDENTIAL.test(channelSecret)) return 'invalid';
  const connection = await verifyMessagingConnection(channelId, accessToken);
  return connection.status === 'unconfigured' ? 'invalid' : connection.status;
}
