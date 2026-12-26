import { expect, request as pwRequest, test } from '@playwright/test';
import { API, createBoard, createUser, logOutUi, openBoard, signIn } from '../lib/helpers.js';

/**
 * Phase 9J.2: a production QA run signed users out after rapid navigation. Root cause (reproduced deterministically here): the server
 * rotates the refresh token when it processes POST /api/auth/refresh; if the browser leaves the page before it has the response, the new
 * cookie is never stored. The old cookie then works only for the server's 10 s grace period, and after that the replay protection ends the
 * session. The client now sends the refresh with `keepalive` so a navigation cannot cancel it half-way. The server's rotation, grace period
 * and replay protection are unchanged and are covered by tests/integration.
 *
 * "Interrupted" below is simulated faithfully: the request really reaches the server (which rotates), the answer is delayed, the page
 * navigates away, and the browser never receives the answer. Playwright's own request context keeps a separate cookie jar so the rotated
 * cookie is NOT silently stored for the page. No request failure is suppressed globally.
 */
const GRACE_PAST_MS = 15_000;
const LONG_AWAY_MS = 30_000;

const ownRequest = () => pwRequest.newContext();

/** Holds the page's first refresh after the server has processed it; the page is expected to leave meanwhile. */
async function holdNextRefresh(page, { holdMs = 1500 } = {}) {
  const raw = await ownRequest();
  const st = { seen: 0, processed: [], delivered: 0 };
  await page.route('**/api/auth/refresh', async (route) => {
    if (st.seen >= 1) return route.continue();
    st.seen++;
    const req = route.request();
    const res = await raw.fetch(req.url(), { method: 'POST', headers: await req.allHeaders() }); // the server rotates here
    st.processed.push(res.status());
    await new Promise((r) => setTimeout(r, holdMs));
    try {
      await route.fulfill({ response: res });
      st.delivered++;
    } catch {
      /* the page is gone */
    }
  });
  return st;
}

async function outcomeAfterReturning(page, boardId) {
  await page.goto(boardId ? `/board/${boardId}` : '/');
  return Promise.race([
    page.getByTestId(boardId ? 'canvas-container' : 'workspace-title').or(page.getByRole('heading', { name: /workspace/ }).first()).waitFor({ timeout: 15_000 }).then(() => 'signed-in'),
    page.waitForURL(/\/login/, { timeout: 15_000 }).then(() => 'login'),
  ]);
}

const refreshCalls = (page) => {
  const seen = { started: 0, statuses: [], failed: 0 };
  page.on('request', (r) => r.url().includes('/api/auth/refresh') && seen.started++);
  page.on('response', (r) => r.url().includes('/api/auth/refresh') && seen.statuses.push(r.status()));
  page.on('requestfailed', (r) => r.url().includes('/api/auth/refresh') && seen.failed++);
  return seen;
};

test.describe('session continuity in the browser', () => {
  // The deterministic reproduction of the production sign-out, three independent repetitions.
  for (const run of [1, 2, 3]) {
    test(`a refresh interrupted by navigation, then returning after 15 s, keeps the user signed in (repetition ${run})`, async ({ browser }) => {
      test.setTimeout(90_000);
      const user = await createUser(`intr${run}`);
      const boardId = await createBoard(user, 'Interrupted');
      const { context, page } = await openBoard(browser, user, boardId);
      const st = await holdNextRefresh(page);
      page.goto('/', { waitUntil: 'commit' }).catch(() => {});
      await expect.poll(() => st.seen, { message: 'the page started a refresh', timeout: 10_000 }).toBe(1);
      await page.goto('about:blank'); // leave while the answer is on its way
      await expect.poll(() => st.processed.length, { message: 'the server processed it' }).toBe(1);
      await page.waitForTimeout(2500);
      await page.unroute('**/api/auth/refresh');
      await page.waitForTimeout(GRACE_PAST_MS - 2500);
      expect(st.processed, 'the server really answered 200 (and rotated)').toEqual([200]);
      expect(await outcomeAfterReturning(page, boardId), 'still signed in').toBe('signed-in');
      await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 15_000 });
      await context.close();
    });
  }

  test('three rapid reloads, then returning after 15 s and after another 30 s, stays signed in as the same user', async ({ browser }) => {
    test.setTimeout(120_000);
    const user = await createUser('reloads');
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, user);
    const seen = refreshCalls(page);
    for (let i = 0; i < 3; i++) await page.reload({ waitUntil: 'commit' });
    await expect(page.getByRole('heading', { name: /workspace/ }).first()).toBeVisible({ timeout: 15_000 });
    await page.goto('about:blank');
    await page.waitForTimeout(GRACE_PAST_MS);
    expect(await outcomeAfterReturning(page)).toBe('signed-in');
    await expect(page.getByRole('heading', { name: /E2E reloads/ }).first()).toBeVisible(); // identity: this user's own workspace
    await page.goto('about:blank');
    await page.waitForTimeout(LONG_AWAY_MS);
    expect(await outcomeAfterReturning(page)).toBe('signed-in');
    expect(seen.statuses.filter((s) => s === 401), 'no refresh was rejected').toEqual([]);
    await context.close();
  });

  test('repeated dashboard to board navigation, then 15 s away, keeps the session', async ({ browser }) => {
    test.setTimeout(90_000);
    const user = await createUser('nav');
    const boardId = await createBoard(user, 'Nav board');
    const { context, page } = await openBoard(browser, user, boardId);
    const seen = refreshCalls(page);
    for (let i = 0; i < 6; i++) {
      await page.goto('/', { waitUntil: 'commit' });
      await page.goto(`/board/${boardId}`, { waitUntil: 'commit' });
    }
    await page.goto('about:blank');
    await page.waitForTimeout(GRACE_PAST_MS);
    expect(await outcomeAfterReturning(page, boardId)).toBe('signed-in');
    expect(seen.statuses.filter((s) => s === 401)).toEqual([]);
    await context.close();
  });

  test('two tabs of one browser refreshing at the same time keep the session; the other tab still works after 15 s', async ({ browser }) => {
    test.setTimeout(90_000);
    const user = await createUser('tabs');
    const boardId = await createBoard(user, 'Tabs board');
    const { context, page } = await openBoard(browser, user, boardId);
    const second = await context.newPage();
    await Promise.all([page.reload({ waitUntil: 'commit' }), second.goto(`/board/${boardId}`, { waitUntil: 'commit' })]);
    await expect(page.getByTestId('canvas-container')).toBeVisible({ timeout: 15_000 });
    await expect(second.getByTestId('canvas-container')).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(GRACE_PAST_MS);
    expect(await outcomeAfterReturning(second, boardId)).toBe('signed-in');
    expect(await outcomeAfterReturning(page, boardId)).toBe('signed-in');
    await context.close();
  });

  test('logging out in one tab ends the session for the other tab, and a reload stays signed out', async ({ browser }) => {
    const user = await createUser('logout');
    const { context, page } = await openBoard(browser, user, await createBoard(user, 'Logout board'));
    const other = await context.newPage();
    await other.goto('/');
    await expect(other.getByRole('heading', { name: /workspace/ }).first()).toBeVisible();
    await logOutUi(page);
    await other.reload();
    await expect(other).toHaveURL(/\/login/);
    await page.reload();
    await expect(page).toHaveURL(/\/login/);
    await context.close();
  });

  test('a temporary network failure during startup does not end the server session and causes no refresh retry loop', async ({ browser }) => {
    const user = await createUser('net');
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, user);
    const seen = refreshCalls(page);
    await page.route('**/api/auth/refresh', (route) => route.abort('internetdisconnected'));
    await page.reload({ waitUntil: 'commit' }).catch(() => {});
    await page.waitForTimeout(4000); // a loop would show as a pile of requests here
    expect(seen.started, 'one attempt, not a retry loop').toBeLessThanOrEqual(2);
    await page.unroute('**/api/auth/refresh');
    expect(await outcomeAfterReturning(page), 'the cookie was never touched, so the next load restores the session').toBe('signed-in');
    await context.close();
  });

  test('going offline and back online keeps the session', async ({ browser }) => {
    const user = await createUser('offline');
    const boardId = await createBoard(user, 'Offline board');
    const { context, page } = await openBoard(browser, user, boardId);
    await context.setOffline(true);
    await page.waitForTimeout(1500);
    await context.setOffline(false);
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 20_000 });
    expect(await outcomeAfterReturning(page, boardId)).toBe('signed-in');
    await context.close();
  });

  test('an idle signed-in page makes no refresh storm', async ({ browser }) => {
    const user = await createUser('idle');
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, user);
    const seen = refreshCalls(page);
    await page.reload();
    await page.waitForTimeout(4000);
    expect(seen.started).toBeLessThanOrEqual(2);
    await context.close();
  });

  test.describe('refresh in flight and logout', () => {
    // The page's own refresh is started through the app's module (development server only: the production bundle has no importable module).
    test.skip(Boolean(process.env.E2E_PRODUCTION), 'starts the refresh through the dev server module');
    const startRefresh = (page) => page.evaluate(() => import('/src/lib/api.js').then((m) => { window.__refreshDone = m.refreshSession().then((ok) => ok); }));
    const holdAfterProcessing = async (page, st) => {
      const raw = await ownRequest();
      await page.route('**/api/auth/refresh', async (route) => {
        if (st.seen) return route.continue();
        st.seen = true;
        const req = route.request();
        const res = await raw.fetch(req.url(), { method: 'POST', headers: await req.allHeaders() }); // the server processes it NOW
        st.status = res.status();
        await new Promise((resolve) => { st.release = resolve; }); // ... and the answer is held back
        await route.fulfill({ response: res }).catch(() => {});
      });
    };

    const logOutInPlace = async (page) => {
      // no page.goto: the page (and its in-flight refresh) must stay alive while the logout happens
      await page.getByRole('button', { name: 'Account menu' }).click();
      await page.getByRole('menuitem', { name: 'Log out' }).click();
      await expect(page).toHaveURL(/\/login/);
    };

    test('a refresh the server processed before a logout cannot sign the user back in when its answer arrives late', async ({ browser }) => {
      const user = await createUser('late');
      const context = await browser.newContext();
      const page = await context.newPage();
      await signIn(page, user); // stays on the dashboard
      const st = { seen: false };
      await holdAfterProcessing(page, st);
      await startRefresh(page);
      await expect.poll(() => st.status, { timeout: 10_000 }).toBe(200);
      await logOutInPlace(page); // the logout runs in the same page while the answer is still on its way
      await page.evaluate(() => import('/src/stores/authStore.js').then((m) => { window.__seen = []; m.useAuthStore.subscribe((x) => window.__seen.push(x.status)); }));
      st.release();
      const delivered = await page.evaluate(() => window.__refreshDone);
      expect(delivered, 'the late answer was refused by the client').toBe(false);
      expect(await page.evaluate(() => window.__seen), 'the session was never "authenticated" again, not even briefly').not.toContain('authenticated');
      await page.waitForTimeout(1500);
      const state = await page.evaluate(() => import('/src/stores/authStore.js').then((m) => ({ status: m.useAuthStore.getState().status, token: Boolean(m.useAuthStore.getState().accessToken) })));
      expect(state, 'the late answer did not restore an in-memory session').toEqual({ status: 'anonymous', token: false });
      await expect(page).toHaveURL(/\/login/);
      await page.reload();
      await expect(page).toHaveURL(/\/login/); // and the server session is really over
      await context.close();
    });

    test('a refresh delayed before the server saw it is rejected after a logout (the session is revoked)', async ({ browser }) => {
      const user = await createUser('delayed');
      const { context, page } = await openBoard(browser, user, await createBoard(user, 'Delayed'));
      const cookies = await context.cookies();
      const refreshCookie = cookies.find((c) => c.name === 'mirro_refresh')?.value;
      expect(refreshCookie).toBeTruthy();
      await logOutUi(page); // revokes the session
      const raw = await ownRequest();
      const res = await raw.post(`${API}/api/auth/refresh`, { headers: { Cookie: `mirro_refresh=${refreshCookie}`, 'X-Requested-With': 'mirro', Origin: new URL(page.url()).origin } });
      expect(res.status(), 'a delayed refresh with the pre-logout cookie cannot restore the session').toBe(401);
      await context.close();
    });

    test('a refresh in one tab while the other tab logs out leaves both tabs signed out', async ({ browser }) => {
      const user = await createUser('twotab');
      const { context, page } = await openBoard(browser, user, await createBoard(user, 'Two tab'));
      const other = await context.newPage();
      await other.goto('/');
      await expect(other.getByRole('heading', { name: /workspace/ }).first()).toBeVisible();
      const st = { seen: false };
      await holdAfterProcessing(other, st);
      await startRefresh(other);
      await expect.poll(() => st.status, { timeout: 10_000 }).toBe(200);
      await logOutUi(page);
      st.release();
      await other.waitForTimeout(2500);
      await other.reload();
      await expect(other).toHaveURL(/\/login/);
      await context.close();
    });
  });
});
