import { Hono } from 'hono';
import type { Env } from '../index.js';
import { requireRole } from '../middleware/role-guard.js';

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// Keep the same LIFF ID form as the existing LINE launch route (`/o`).
const LIFF_ID_PATTERN = /^[0-9]+-[A-Za-z0-9]+$/;

type BookingAccount = { liff_id: string | null; shared_liff: 0 | 1 };
type BookingOption = { id: string; name: string; url: string };

export const postAttributionBookingOptions = new Hono<Env>();

function buildBookingUrl(liffId: string, menuId: string): string {
  const url = new URL(`https://liff.line.me/${liffId}/`);
  url.search = new URLSearchParams({ page: 'salon-book', menu_id: menuId, liffId }).toString();
  return url.href;
}

postAttributionBookingOptions.get(
  '/api/post-attribution/booking-options',
  requireRole('owner', 'admin', 'staff'),
  async (c) => {
    c.header('Cache-Control', 'no-store');
    const accountIds = c.req.queries('lineAccountId');
    const lineAccountId = accountIds?.[0];
    if (accountIds?.length !== 1 || !lineAccountId || !ACCOUNT_ID_PATTERN.test(lineAccountId)) {
      return c.json({ success: false, error: 'invalid_line_account' }, 400);
    }

    // The public `salon-book` route resolves by active line_accounts.liff_id.
    // Never infer a destination from the instance-wide LIFF_URL (or another
    // account). Ambiguous legacy bindings must be corrected before sharing.
    const account = await c.env.DB.prepare(`
      SELECT la.liff_id,
             EXISTS (SELECT 1 FROM line_accounts other
                      WHERE other.liff_id = la.liff_id AND other.is_active = 1
                        AND other.id <> la.id) AS shared_liff
        FROM line_accounts la
       WHERE la.id = ? AND la.is_active = 1
    `).bind(lineAccountId).first<BookingAccount>();

    if (!account) return c.json({ success: false, error: 'line_account_not_found' }, 404);
    const liffId = account.liff_id;
    if (!liffId || !LIFF_ID_PATTERN.test(liffId) || account.shared_liff) {
      return c.json({ success: true, data: { status: 'needs_liff', options: [] } });
    }
    // Unlike the authenticated API, the public booking client is served from
    // this binding. An API-only provisioned Worker cannot host that screen.
    if (typeof c.env.ASSETS?.fetch !== 'function') {
      return c.json({ success: true, data: { status: 'needs_assets', options: [] } });
    }

    // Match the native booking restrictions. Listing a menu without any
    // selectable staff would send customers to a dead end.
    const menuRows = await c.env.DB.prepare(`
      SELECT m.id, m.name
        FROM menus m
       WHERE m.line_account_id = ? AND m.is_active = 1 AND m.deleted_at IS NULL
         AND EXISTS (
           SELECT 1 FROM staff_menus sm
             JOIN staff s ON s.id = sm.staff_id AND s.line_account_id = m.line_account_id
            WHERE sm.menu_id = m.id AND sm.is_offered = 1
              AND s.is_active = 1 AND s.deleted_at IS NULL
         )
       ORDER BY m.sort_order ASC, m.id ASC
    `).bind(lineAccountId).all<{ id: string; name: string }>();
    const options: BookingOption[] = menuRows.results.map(({ id, name }) => ({
      id,
      name,
      url: buildBookingUrl(liffId, id),
    }));

    return c.json({ success: true, data: { status: options.length > 0 ? 'ready' : 'needs_menu', options } });
  },
);
