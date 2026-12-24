import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';

const RUN = process.env.MIRRO_E2E_RUN;
const email = (label) => `${label}-${crypto.randomBytes(3).toString('hex')}@e2e-${RUN}.test.mirro.invalid`;
const PASSWORD = 'e2e-password-123';

async function register(page, { name, mail, returnTo }) {
  await page.goto(returnTo ? `/register?returnTo=${encodeURIComponent(returnTo)}` : '/register');
  await page.getByLabel('Full name').fill(name);
  await page.getByLabel('Email').fill(mail);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Confirm password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
}

async function logOut(page) {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await expect(page).toHaveURL(/\/login/);
}

test.describe('registration, login and session', () => {
  test('validates the form, registers, survives a reload, logs out and logs back in', async ({ page }) => {
    const mail = email('alice');
    await page.goto('/register');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByText('Name is required')).toBeVisible();
    await expect(page.getByText('Enter a valid email address')).toBeVisible();
    await expect(page.getByText('Password must be at least 8 characters')).toBeVisible();

    await register(page, { name: 'Alice E2E', mail });
    await expect(page.getByRole('heading', { name: "Alice E2E's workspace" })).toBeVisible(); // personal workspace
    await expect(page.getByTestId('role-badge').first()).toHaveText('Owner');

    await page.reload(); // the HttpOnly cookie restores the session; no login page flash
    await expect(page.getByRole('heading', { name: "Alice E2E's workspace" })).toBeVisible();

    // nothing sensitive is reachable from JavaScript or storage
    const exposure = await page.evaluate(() => ({ cookie: document.cookie, local: JSON.stringify(localStorage), session: JSON.stringify(sessionStorage) }));
    expect(exposure.cookie).toBe('');
    expect(exposure.local + exposure.session).not.toMatch(/eyJ|token|refresh/i);

    await logOut(page);
    await page.goto('/'); // protected route sends anonymous users back to login
    await expect(page).toHaveURL(/\/login\?returnTo=%2F/);

    await page.getByLabel('Email').fill(mail);
    await page.getByLabel('Password', { exact: true }).fill('wrong-password-1');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toContainText('Incorrect email or password');

    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: "Alice E2E's workspace" })).toBeVisible();
  });

  test('rejects a duplicate email with a clear message', async ({ page }) => {
    const mail = email('dup');
    await register(page, { name: 'First', mail });
    await expect(page.getByRole('heading', { name: "First's workspace" })).toBeVisible();
    await logOut(page);
    await register(page, { name: 'Second', mail });
    await expect(page.getByText('An account with this email already exists')).toBeVisible();
  });
});

test.describe('boards and sharing', () => {
  test('creates, renames, searches and deletes a board', async ({ page }) => {
    await register(page, { name: 'Board Owner', mail: email('boards') });
    await expect(page.getByText('No boards yet')).toBeVisible();

    await page.getByRole('button', { name: 'New board' }).click();
    await page.getByLabel('Board name').fill('Roadmap planning');
    await page.getByRole('button', { name: 'Create board' }).click();
    await expect(page).toHaveURL(/\/board\//);
    await expect(page.getByTestId('board-title')).toHaveText('Roadmap planning');
    await expect(page.getByTestId('board-workspace')).toHaveText("Board Owner's workspace");
    await expect(page.getByTestId('role-badge')).toHaveText('Owner');

    await page.getByRole('link', { name: 'Back to dashboard' }).click();
    const card = page.getByTestId('board-card').filter({ hasText: 'Roadmap planning' });
    await expect(card).toBeVisible();

    await card.getByRole('button', { name: /Actions for Roadmap planning/ }).click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    await page.getByLabel('Board name').fill('Roadmap 2027');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByTestId('board-card').filter({ hasText: 'Roadmap 2027' })).toBeVisible();

    await page.getByRole('searchbox', { name: 'Search boards' }).fill('2027');
    await expect(page.getByRole('heading', { name: /Results for/ })).toBeVisible();
    await expect(page.getByTestId('board-card')).toHaveCount(1);
    await page.getByRole('searchbox', { name: 'Search boards' }).fill('nothing-matches-this');
    await expect(page.getByText('No boards found')).toBeVisible();
    await page.getByRole('searchbox', { name: 'Search boards' }).fill('');

    const target = page.getByTestId('board-card').filter({ hasText: 'Roadmap 2027' });
    await target.getByRole('button', { name: /Actions for Roadmap 2027/ }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete board' }).click();
    await expect(page.getByText('No boards yet')).toBeVisible();
  });

  test('shares a board by link: sign-in redirect, viewer access, role change, revoke and removal', async ({ browser }) => {
    const ownerCtx = await browser.newContext();
    const guestCtx = await browser.newContext();
    const owner = await ownerCtx.newPage();
    const guest = await guestCtx.newPage();
    const ownerMail = email('owner');
    const guestMail = email('guest');

    try {
      await register(owner, { name: 'Olivia Owner', mail: ownerMail });
      await owner.getByRole('button', { name: 'New board' }).click();
      await owner.getByLabel('Board name').fill('Shared design review');
      await owner.getByRole('button', { name: 'Create board' }).click();
      await expect(owner.getByTestId('board-title')).toHaveText('Shared design review');
      const boardUrl = owner.url();

      await owner.getByTestId('share-button').click();
      await owner.getByRole('button', { name: 'Generate link' }).click();
      const link = await owner.getByLabel('Share link').inputValue();
      expect(link).toMatch(/\/join\/[A-Za-z0-9_-]{43}$/);
      await expect(owner.getByTestId('active-links').getByRole('listitem')).toHaveCount(1);

      // An anonymous visitor is sent to sign in and returned to the invitation afterwards.
      const joinPath = new URL(link).pathname;
      await guest.goto(joinPath);
      await expect(guest).toHaveURL(/\/login\?returnTo=/);
      await expect(guest.getByText('Sign in to accept your invitation.')).toBeVisible();
      await guest.getByRole('link', { name: 'Create an account' }).click();
      await register(guest, { name: 'Gary Guest', mail: guestMail, returnTo: joinPath });
      await expect(guest).toHaveURL(/\/board\//);
      await expect(guest.getByTestId('board-title')).toHaveText('Shared design review');
      await expect(guest.getByTestId('role-badge')).toHaveText('Viewer');
      // Phase 2B replaced the placeholder permission list with the real canvas: a viewer gets no drawing tools and a read-only status.
      await expect(guest.getByTestId('save-status')).toHaveText('Read-only');
      await expect(guest.getByTestId('tool-sticky')).toHaveCount(0);
      await expect(guest.getByTestId('tool-select')).toBeVisible();

      // The viewer sees who has access but cannot manage anything.
      await guest.getByTestId('share-button').click();
      await expect(guest.getByTestId('person-row')).toHaveCount(2);
      await expect(guest.getByText('Only owners can change who has access or create invite links.')).toBeVisible();
      await expect(guest.getByRole('button', { name: 'Generate link' })).toHaveCount(0);
      await guest.keyboard.press('Escape');

      // The owner upgrades the guest; the change is enforced immediately by the server.
      await owner.reload();
      await owner.getByTestId('share-button').click();
      const row = owner.getByTestId('person-row').filter({ hasText: 'Gary Guest' });
      await row.getByRole('combobox', { name: 'Role for Gary Guest' }).selectOption('editor');
      await expect(owner.getByText('Gary Guest is now editor')).toBeVisible();
      await guest.reload();
      await expect(guest.getByTestId('role-badge')).toHaveText('Editor');

      // Revoking the link blocks new joiners but not existing members.
      await owner.getByRole('button', { name: /Revoke viewer link/ }).click();
      await expect(owner.getByText('No active links.')).toBeVisible();
      const late = await browser.newContext();
      const latePage = await late.newPage();
      await register(latePage, { name: 'Late Larry', mail: email('late') });
      await expect(latePage.getByRole('heading', { name: "Late Larry's workspace" })).toBeVisible();
      await latePage.goto(joinPath);
      await expect(latePage.getByText('This invitation link was revoked by the board owner')).toBeVisible();
      await late.close();
      await guest.reload();
      await expect(guest.getByTestId('role-badge')).toHaveText('Editor'); // still has access

      // Removing the person ends their access.
      await row.getByRole('button', { name: 'Remove Gary Guest' }).click();
      await expect(owner.getByText('Gary Guest no longer has access')).toBeVisible();
      await guest.goto(new URL(boardUrl).pathname);
      await expect(guest.getByText("You don't have access to this board")).toBeVisible();
    } finally {
      await ownerCtx.close();
      await guestCtx.close();
    }
  });
});
