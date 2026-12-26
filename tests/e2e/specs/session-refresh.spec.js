import { expect, test } from '@playwright/test';
import { createBoard, createUser, openBoard, signIn } from '../lib/helpers.js';

/**
 * Phase 9I follow-up: does a cancelled or interrupted session refresh ever sign the user out? The server tolerates the previous refresh token
 * for 10 seconds (unchanged by this phase). Each scenario ends by asserting the FINAL application state: still signed in, board still opens.
 * No request failure is suppressed globally; refresh requests that the browser cancelled are only counted and reported.
 */
const GRACE_PAST_MS = 11_000; // longer than the server's 10 s rotation grace period

const signedIn = async (page) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /workspace/ }).first()).toBeVisible({ timeout: 15_000 });
};

function trackRefresh(page) {
  const seen = { started: 0, failed: [], statuses: [] };
  page.on('request', (r) => { if (r.url().includes('/api/auth/refresh')) seen.started++; });
  page.on('requestfailed', (r) => { if (r.url().includes('/api/auth/refresh')) seen.failed.push(r.failure()?.errorText); });
  page.on('response', (r) => { if (r.url().includes('/api/auth/refresh')) seen.statuses.push(r.status()); });
  return seen;
}

test.describe('session refresh and navigation', () => {
  test('reloading repeatedly right after sign-in, then waiting past the grace period, keeps the user signed in', async ({ browser }) => {
    const user = await createUser('rf1');
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, user);
    const seen = trackRefresh(page); // tracked after sign-in: the refresh on the login page (no cookie yet) is legitimately 401
    for (let i = 0; i < 5; i++) await page.reload({ waitUntil: 'commit' }); // each reload starts a refresh that the next one may cancel
    await signedIn(page);
    await page.waitForTimeout(GRACE_PAST_MS); // waiting out the grace period is the point of this scenario
    await signedIn(page);
    expect(seen.statuses.filter((s) => s === 401), 'no refresh was rejected').toEqual([]);
    if (process.env.E2E_REPORT_ABORTS) console.log('reload scenario', JSON.stringify(seen));
    await context.close();
  });

  test('rapid navigation between the dashboard and a board during refresh, then returning after more than 10 seconds, keeps the session', async ({ browser }) => {
    const user = await createUser('rf2');
    const boardId = await createBoard(user, 'Refresh board');
    const { context, page } = await openBoard(browser, user, boardId);
    const seen = trackRefresh(page);
    for (let i = 0; i < 6; i++) {
      await page.goto('/', { waitUntil: 'commit' });
      await page.goto(`/board/${boardId}`, { waitUntil: 'commit' });
    }
    await page.goto('about:blank');
    await page.waitForTimeout(GRACE_PAST_MS);
    await page.goto(`/board/${boardId}`);
    await expect(page.getByTestId('canvas-container')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 15_000 });
    await expect(page).not.toHaveURL(/\/login/);
    expect(seen.statuses.filter((s) => s === 401)).toEqual([]);
    if (process.env.E2E_REPORT_ABORTS) console.log('navigation scenario', JSON.stringify(seen));
    await context.close();
  });

  test('a navigation cancelled while the refresh is in flight, then reopening the board after the grace period, does not sign the user out', async ({ browser }) => {
    const user = await createUser('rf3');
    const boardId = await createBoard(user, 'Cancelled refresh');
    const { context, page } = await openBoard(browser, user, boardId);
    // hold the refresh response so the page can be left while the server has already rotated the token
    let held = 0;
    await page.route('**/api/auth/refresh', async (route) => {
      held++;
      const response = await route.fetch(); // the server rotates the cookie here
      await new Promise((r) => setTimeout(r, 300));
      await route.fulfill({ response }).catch(() => {}); // the page may be gone: that is the scenario
    });
    const nav = page.goto('/', { waitUntil: 'commit' });
    await expect.poll(() => held, { message: 'the page started a session refresh', timeout: 10_000 }).toBeGreaterThan(0);
    await page.goto('about:blank').catch(() => {});
    await nav.catch(() => {});
    await page.unroute('**/api/auth/refresh');
    await page.waitForTimeout(GRACE_PAST_MS);
    await page.goto(`/board/${boardId}`);
    const outcome = await Promise.race([
      page.getByTestId('canvas-container').waitFor({ timeout: 15_000 }).then(() => 'board'),
      page.waitForURL(/\/login/, { timeout: 15_000 }).then(() => 'login'),
    ]);
    if (process.env.E2E_REPORT_ABORTS) console.log('cancelled-refresh scenario: refreshes held', held, 'outcome', outcome);
    expect(held, 'the scenario really interrupted a refresh').toBeGreaterThan(0);
    expect(outcome, 'the user is still signed in after a cancelled refresh').toBe('board');
    await context.close();
  });
});
