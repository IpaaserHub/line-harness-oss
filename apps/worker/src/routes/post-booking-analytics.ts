import { Hono } from 'hono';
import type { Env } from '../index.js';
import { requireRole } from '../middleware/role-guard.js';
import { getPostBookingReport } from '../services/post-booking-analytics.js';

const postBookingAnalytics = new Hono<Env>();
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;

postBookingAnalytics.get(
  '/api/post-attribution/bookings',
  requireRole('owner', 'admin', 'staff'),
  async (c) => {
    c.header('Cache-Control', 'no-store');
    const accountIds = c.req.queries('lineAccountId');
    const accountId = accountIds?.[0];
    if (accountIds?.length !== 1 || !accountId || !ACCOUNT_ID.test(accountId)) {
      return c.json({ success: false, error: 'invalid_line_account_id' }, 400);
    }

    try {
      const report = await getPostBookingReport(c.env.DB, accountId);
      if (!report) return c.json({ success: false, error: 'line_account_not_found' }, 404);
      return c.json({ success: true, data: report });
    } catch (error) {
      console.error('[post-booking-analytics] booking report unavailable', error);
      // Old Worker/D1 deployments can lack the verified attribution tables.
      // An unavailable report must not look like zero conversions.
      return c.json({ success: false, error: 'booking_attribution_unavailable' }, 503);
    }
  },
);

export { postBookingAnalytics };
