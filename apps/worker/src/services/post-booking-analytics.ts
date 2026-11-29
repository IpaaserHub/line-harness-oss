const DAYS_IN_BOOKING_REPORT = 30;
const DAYS_AFTER_FIRST_ADD = 30;
const DAY_MS = 24 * 60 * 60_000;
const JST_OFFSET_MS = 9 * 60 * 60_000;

type ReportPeriod = {
  from: string;
  to: string;
};

type CountRow = {
  linkId: string | null;
  bookings: number;
};

export type PostBookingReport = ReportPeriod & {
  reportingPeriodDays: number;
  attributionWindowDays: number;
  confirmedBookings: number;
  unattributedBookings: number;
  byLink: { linkId: string; bookings: number }[];
};

export function bookingReportPeriod(now: Date): ReportPeriod {
  // Today in Japan and the preceding 29 calendar days, ending as of the report.
  const nowMs = now.getTime();
  const jstToday = Math.floor((nowMs + JST_OFFSET_MS) / DAY_MS) * DAY_MS;
  const fromMs = jstToday - JST_OFFSET_MS - (DAYS_IN_BOOKING_REPORT - 1) * DAY_MS;
  return { from: new Date(fromMs).toISOString(), to: now.toISOString() };
}

export async function getPostBookingReport(
  db: D1Database,
  lineAccountId: string,
  now = new Date(),
): Promise<PostBookingReport | null> {
  const period = bookingReportPeriod(now);
  // A booking records its account at the time it is requested. Match that
  // immutable scope and the friend's LINE subject against the first signed
  // follow, not the friend's current account (which can change later).
  // LEFT JOIN preserves reservations that lack trustworthy attribution. The
  // follow table has a unique (LINE account, LINE subject) key, so each
  // booking selects at most one source regardless of link visits or re-follows.
  const result = await db.prepare(`
    SELECT l.id AS linkId, COUNT(b.id) AS bookings
    FROM line_accounts AS a
    LEFT JOIN bookings AS b ON b.line_account_id = a.id
      AND b.status IN ('confirmed', 'completed')
      AND b.requested_at >= ?2 AND b.requested_at < ?3
    LEFT JOIN friends AS f ON f.id = b.friend_id
    LEFT JOIN post_attribution_follows AS p ON p.line_account_id = b.line_account_id
      AND p.line_user_id = f.line_user_id
      AND julianday(p.followed_at) < julianday(b.requested_at)
      AND julianday(p.followed_at) >= julianday(b.requested_at, ?4)
    LEFT JOIN post_attribution_links AS l ON l.id = p.link_id
      AND l.line_account_id = b.line_account_id
    WHERE a.id = ?1
    GROUP BY l.id
    ORDER BY l.id
  `).bind(lineAccountId, period.from, period.to, `-${DAYS_AFTER_FIRST_ADD} days`).all<CountRow>();

  if (!result.success) throw new Error('Could not read booking totals');
  if (result.results.length === 0) return null;

  let confirmedBookings = 0;
  let unattributedBookings = 0;
  const byLink: PostBookingReport['byLink'] = [];
  for (const row of result.results) {
    confirmedBookings += row.bookings;
    if (row.linkId === null) {
      unattributedBookings += row.bookings;
    } else {
      byLink.push({ linkId: row.linkId, bookings: row.bookings });
    }
  }
  return {
    ...period,
    reportingPeriodDays: DAYS_IN_BOOKING_REPORT,
    attributionWindowDays: DAYS_AFTER_FIRST_ADD,
    confirmedBookings,
    unattributedBookings,
    byLink,
  };
}
