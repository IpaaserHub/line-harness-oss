import { Hono } from 'hono';
import { describe, expect, test, vi } from 'vitest';
import type { Env } from '../index.js';
import { postAttributionBookingOptions } from './post-attribution-booking-options.js';

type Account = { liff_id: string | null; shared_liff: 0 | 1 };
type Menu = { id: string; name: string };
type Setup = {
  account?: Account | null;
  menus?: Menu[];
  authenticated?: boolean;
  assetsBound?: boolean;
};

const PATH = '/api/post-attribution/booking-options';
const ACCOUNT_ID = 'salon-1';
const LIFF_ID = '1234567890-SalonAbcd';

function setup({
  account = { liff_id: LIFF_ID, shared_liff: 0 },
  menus = [],
  authenticated = true,
  assetsBound = true,
}: Setup = {}) {
  const accountQuery = { bind: vi.fn().mockReturnValue({ first: vi.fn().mockResolvedValue(account) }) };
  const menuQuery = { bind: vi.fn().mockReturnValue({ all: vi.fn().mockResolvedValue({ results: menus }) }) };
  const prepare = vi.fn((sql: string) => sql.includes('FROM line_accounts la') ? accountQuery : menuQuery);
  const assetsFetch = vi.fn().mockResolvedValue(new Response());
  const bindings = {
    DB: { prepare },
    LIFF_URL: 'https://liff.line.me/00000-WrongAccount/',
    ...(assetsBound ? { ASSETS: { fetch: assetsFetch } } : {}),
  } as unknown as Env['Bindings'];

  const app = new Hono<Env>();
  if (authenticated) {
    app.use('*', async (c, next) => {
      c.set('staff', { id: 'staff-1', name: 'Staff', role: 'staff' });
      await next();
    });
  }
  app.route('/', postAttributionBookingOptions);

  return {
    run: (query = `?lineAccountId=${ACCOUNT_ID}`) => app.request(PATH + query, {}, bindings),
    prepare,
    accountQuery,
    menuQuery,
    assetsFetch,
  };
}

describe('post attribution booking options', () => {
  test('requires an authenticated operator before reading booking data', async () => {
    const { run, prepare } = setup({ authenticated: false });
    expect((await run()).status).toBe(403);
    expect(prepare).not.toHaveBeenCalled();
  });

  test.each(['', '?lineAccountId=', '?lineAccountId=two%20words', '?lineAccountId=a&lineAccountId=b'])(
    'rejects an invalid or ambiguous LINE account scope (%s)',
    async (query) => {
      const { run, prepare } = setup();
      expect((await run(query)).status).toBe(400);
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  test('returns nothing for an absent or inactive account', async () => {
    const { run, prepare, accountQuery } = setup({ account: null });
    expect((await run()).status).toBe(404);
    expect(accountQuery.bind).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(prepare.mock.calls[0][0]).toContain('la.id = ? AND la.is_active = 1');
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  test.each<Account>([
    { liff_id: null, shared_liff: 0 },
    { liff_id: 'https://liff.line.me/12345-TooMuch', shared_liff: 0 },
    { liff_id: LIFF_ID, shared_liff: 1 },
  ])('does not fall back to an unrelated LIFF URL (%j)', async (account) => {
    const { run, menuQuery } = setup({ account });
    const response = await run();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: { status: 'needs_liff', options: [] } });
    expect(menuQuery.bind).not.toHaveBeenCalled();
  });

  test('distinguishes a missing published booking UI from an empty menu list', async () => {
    const { run, menuQuery, assetsFetch } = setup({ assetsBound: false });
    const response = await run();
    expect(await response.json()).toEqual({ success: true, data: { status: 'needs_assets', options: [] } });
    expect(menuQuery.bind).not.toHaveBeenCalled();
    expect(assetsFetch).not.toHaveBeenCalled();
  });

  test('requests bookable menus only for the selected LINE account', async () => {
    const { run, prepare, menuQuery } = setup();
    const response = await run();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ success: true, data: { status: 'needs_menu', options: [] } });
    expect(menuQuery.bind).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(prepare.mock.calls[1][0]).toContain('m.line_account_id = ? AND m.is_active = 1 AND m.deleted_at IS NULL');
    expect(prepare.mock.calls[1][0]).toContain('s.line_account_id = m.line_account_id');
    expect(prepare.mock.calls[1][0]).toContain('sm.is_offered = 1');
    expect(prepare.mock.calls[1][0]).toContain('s.is_active = 1 AND s.deleted_at IS NULL');
  });

  test('constructs the native booking URL from the linked LIFF ID and safely encodes the menu ID', async () => {
    const menu = { id: 'menu-1&liffId=wrong', name: 'スタンダードコース' };
    const { run, assetsFetch } = setup({ menus: [menu] });
    const response = await run(`?lineAccountId=${ACCOUNT_ID}&liffId=9999-Wrong&page=wrong`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      data: {
        status: 'ready',
        options: [{
          ...menu,
          url: `https://liff.line.me/${LIFF_ID}/?page=salon-book&menu_id=menu-1%26liffId%3Dwrong&liffId=${LIFF_ID}`,
        }],
      },
    });
    expect(assetsFetch).not.toHaveBeenCalled();
  });
});
