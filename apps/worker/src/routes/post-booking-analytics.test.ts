import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import { Hono } from 'hono';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Env } from '../index.js';
import { authMiddleware } from '../middleware/auth.js';
import { bookingReportPeriod, getPostBookingReport } from '../services/post-booking-analytics.js';
import { postBookingAnalytics } from './post-booking-analytics.js';

type SqlValue = string | number | null;
type Row = Record<string, SqlValue>;
type SQLite = {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    get(...args: SqlValue[]): Row | undefined;
    all(...args: SqlValue[]): Row[];
    run(...args: SqlValue[]): unknown;
  };
};

// Native SQLite is available on the Worker CI's Node 22+, while the OSS
// package also supports Node 20. Keep the date tests running on both.
function nativeSQLite() {
  try {
    return (createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => SQLite }).DatabaseSync;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') return null;
    throw error;
  }
}

const SQLiteCtor = nativeSQLite();
const NOW = new Date('2026-11-27T13:00:00.000Z');
const PERIOD_START = '2026-10-28T15:00:00.000Z';
const path = '/api/post-attribution/bookings';
const accountPath = `${path}?lineAccountId=account-a`;

function asD1(sqlite: SQLite): D1Database {
  return {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql);
      return {
        bind(...args: SqlValue[]) {
          return {
            async first() { return stmt.get(...args) ?? null; },
            async all() { return { success: true, results: stmt.all(...args) }; },
          };
        },
      };
    },
  } as unknown as D1Database;
}

function seed() {
  if (!SQLiteCtor) throw new Error('Native SQLite is unavailable');
  const sqlite = new SQLiteCtor(':memory:');
  sqlite.exec(readFileSync(new URL('../../../../packages/db/schema.sql', import.meta.url), 'utf8'));

  const account = sqlite.prepare(`INSERT INTO line_accounts
    (id, channel_id, name, channel_access_token, channel_secret) VALUES (?,?,?,?,?)`);
  const menu = sqlite.prepare(`INSERT INTO menus
    (id, line_account_id, name, duration_minutes, base_price) VALUES (?,?,'Demo menu',30,1500)`);
  const staff = sqlite.prepare(`INSERT INTO staff
    (id, line_account_id, name, display_name) VALUES (?,?,'Demo staff','Demo staff')`);
  for (const [id, channel] of [['account-a', '1234'], ['account-b', '5678'], ['empty', '9876']]) {
    account.run(id, channel, id, 'fixture-token', 'fixture-secret');
    menu.run(`menu-${id}`, id);
    staff.run(`staff-${id}`, id);
  }
  sqlite.prepare(`INSERT INTO staff_members (id, name, role, api_key) VALUES
    ('staff-fixture','Fixture staff','staff','fixture-staff-key')`).run();

  const friend = sqlite.prepare(`INSERT INTO friends (id, line_user_id) VALUES (?,?)`);
  for (const id of ['a', 'edge', 'unknown', 'late', 'other', 'same-time']) friend.run(id, `line-${id}`);

  const link = sqlite.prepare(`INSERT INTO post_attribution_links
    (id, line_account_id, platform, post_key, title, created_at)
    VALUES (?,?, 'tiktok', ?, 'Fixture post', '2026-10-01T03:00:00.000Z')`);
  link.run('post-a','account-a','key-a');
  link.run('post-edge','account-a','key-edge');
  link.run('post-b','account-b','key-b');
  const follow = sqlite.prepare(`INSERT INTO post_attribution_follows
    (line_account_id, link_id, line_user_id, followed_at) VALUES (?,?,?,?)`);
  follow.run('account-a','post-a','line-a','2026-10-28T14:00:00.000Z');
  follow.run('account-a','post-edge','line-edge','2026-10-02T04:30:00.000Z');
  follow.run('account-a','post-a','line-late','2026-11-16T03:00:00.000Z');
  follow.run('account-a','post-a','line-same-time','2026-11-16T02:00:00.000Z');
  follow.run('account-b','post-b','line-other','2026-10-28T13:00:00.000Z');
  follow.run('account-b','post-b','line-a','2026-10-28T10:00:00.000Z');

  const insert = sqlite.prepare(`INSERT INTO bookings
    (id, line_account_id, friend_id, staff_id, menu_id, starts_at, ends_at,
     block_ends_at, status, price_at_booking, requested_at)
    VALUES (?,?,?,?,?,'2026-12-05T00:00:00.000Z','2026-12-05T00:30:00.000Z',
            '2026-12-05T00:30:00.000Z',?,1500,?)`);
  const booking = (id: string, friendId: string, requestedAt: string, status = 'confirmed', accountId = 'account-a') =>
    insert.run(id, accountId, friendId, `staff-${accountId}`, `menu-${accountId}`, status, requestedAt);

  booking('period-start', 'a', PERIOD_START);
  booking('second-booking-of-same-friend', 'a', '2026-10-30T00:00:00.000Z', 'completed');
  booking('exactly-30-days-after-follow', 'edge', '2026-11-01T04:30:00.000Z');
  booking('greater-than-30-days-after-follow', 'edge', '2026-11-01T04:30:00.001Z');
  booking('untracked-friend', 'unknown', '2026-11-16T02:00:00.000Z');
  booking('same-account-booking-before-follow', 'late', '2026-11-16T02:00:00.000Z');
  booking('cannot-prove-sequence-on-equal-time', 'same-time', '2026-11-16T02:00:00.000Z');
  booking('only-other-account-has-attribution', 'other', '2026-11-12T01:00:00.000Z');
  booking('other-account-booking', 'other', '2026-11-12T03:00:00.000Z', 'confirmed', 'account-b');
  booking('same-subject-different-account', 'a', '2026-11-12T04:00:00.000Z', 'confirmed', 'account-b');
  booking('too-early', 'a', '2026-10-28T14:59:59.999Z');
  booking('period-end', 'a', NOW.toISOString());
  for (const status of ['requested', 'expired', 'cancelled', 'rejected', 'no_show']) {
    booking(status, 'a', '2026-11-20T03:00:00.000Z', status);
  }

  return sqlite;
}

test('reports a half-open time window with JST calendar-day boundaries', () => {
  expect(bookingReportPeriod(NOW)).toEqual({ from: PERIOD_START, to: NOW.toISOString() });
  expect(bookingReportPeriod(new Date('2026-11-26T14:59:59.999Z')).from).toBe('2026-10-27T15:00:00.000Z');
  expect(bookingReportPeriod(new Date('2026-11-26T15:00:00.000Z')).from).toBe(PERIOD_START);
});

describe.runIf(SQLiteCtor !== null)('booking attribution with the provisioned schema', () => {
  afterEach(() => vi.restoreAllMocks());

  test('groups actual bookings by proven account and first-add time without guessing unknown sources', async () => {
    const sqlite = seed();
    try {
      const db = asD1(sqlite);
      expect(await getPostBookingReport(db, 'account-a', NOW)).toEqual({
        from: PERIOD_START,
        to: NOW.toISOString(),
        attributionWindowDays: 30,
        reportingPeriodDays: 30,
        confirmedBookings: 8,
        unattributedBookings: 5,
        byLink: [{ linkId: 'post-a', bookings: 2 }, { linkId: 'post-edge', bookings: 1 }],
      });
      expect(await getPostBookingReport(db, 'account-b', NOW)).toMatchObject({
        confirmedBookings: 2, unattributedBookings: 0, byLink: [{ linkId: 'post-b', bookings: 2 }],
      });
      expect(await getPostBookingReport(db, 'empty', NOW)).toMatchObject({
        confirmedBookings: 0, unattributedBookings: 0, byLink: [],
      });
      expect(await getPostBookingReport(db, 'missing', NOW)).toBeNull();

      sqlite.prepare(`UPDATE bookings SET status = 'cancelled' WHERE id = 'period-start'`).run();
      expect(await getPostBookingReport(db, 'account-a', NOW)).toMatchObject({
        confirmedBookings: 7, unattributedBookings: 5,
        byLink: [{ linkId: 'post-a', bookings: 1 }, { linkId: 'post-edge', bookings: 1 }],
      });
    } finally {
      sqlite.close();
    }
  });

  test('serves authenticated aggregate totals and distinguishes data unavailability from zero', async () => {
    const sqlite = seed();
    const app = new Hono<Env>().use('*', authMiddleware).route('/', postBookingAnalytics);
    const env = { DB: asD1(sqlite), API_KEY: 'fixture-owner-key' };
    const request = (url: string, key?: string) => app.request(url,
      key ? { headers: { Authorization: `Bearer ${key}` } } : undefined, env);
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(NOW);
    try {
      expect((await request(accountPath)).status).toBe(401);
      expect((await request(accountPath, 'unknown-key')).status).toBe(401);
      const response = await request(accountPath, 'fixture-staff-key');
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toMatchObject({ success: true, data: {
        confirmedBookings: 8, unattributedBookings: 5,
        byLink: [{ linkId: 'post-a', bookings: 2 }, { linkId: 'post-edge', bookings: 1 }],
      } });
      expect((await request(path, 'fixture-owner-key')).status).toBe(400);
      expect((await request(`${accountPath}&lineAccountId=account-b`, 'fixture-owner-key')).status).toBe(400);
      const missing = await request(`${path}?lineAccountId=missing`, 'fixture-owner-key');
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ success: false, error: 'line_account_not_found' });

      // An old database never returns a zero-sales report by mistake.
      sqlite.exec('DROP TABLE post_attribution_follows');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const unavailable = await request(accountPath, 'fixture-owner-key');
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({ success: false, error: 'booking_attribution_unavailable' });
    } finally {
      vi.useRealTimers();
      sqlite.close();
    }
  });
});
