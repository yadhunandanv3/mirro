import { expect, test } from '@playwright/test';
import {
  addSticky, boardState, canvasBox, clickCanvas, createBoard, createUser, dragCanvas, expectObjects, expectSaved, fingerprint, newEvalSession, objectById, objectsOf, openEvalBoard, realtime, rest, restObjects, signIn,
} from '../lib/helpers.js';

const path = (s) => `/api/boards/${s.board_id}/objects`;
const sameAsRest = async (page, session) => {
  await expect
    .poll(async () => fingerprint(await objectsOf(page)) === fingerprint(await restObjects(session)), { timeout: 20_000, message: 'browser equals REST GET' })
    .toBe(true);
};

test.describe('the company evaluation flow, end to end', () => {
  test('1-8. REST creates and moves objects; an evaluation browser sees them live, without refreshing', async ({ browser }) => {
    const session = await newEvalSession(); // 1
    expect(Object.keys(session).sort()).toEqual(['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token']);
    const sticky = await rest(session.owner_token, 'POST', path(session), { type: 'sticky', x: 120, y: 90, w: 180, h: 180, text: 'created by REST' }); // 2
    expect(sticky.status).toBe(200);

    const { context, page } = await openEvalBoard(browser, session, 'owner'); // 3
    await page.evaluate(() => (window.__noRefresh = true));
    expect(page.url()).not.toContain('#'); // the fragment was removed from the address bar at once
    expect(page.url()).not.toContain('eval_token');
    await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0); // no login form was needed
    await expectObjects(page, (l) => l.some((o) => o.id === sticky.body.id && o.text === 'created by REST')); // 4
    await expect(page.getByTestId('board-canvas-area')).toHaveAttribute('data-object-count', '1');
    await expect(page.getByTestId('board-canvas-area')).toHaveAttribute('data-mirro-ready', 'true');

    // where the token is and is not kept
    const storage = await page.evaluate(() => ({ local: JSON.stringify({ ...localStorage }), session: Object.keys(sessionStorage), cookie: document.cookie }));
    expect(storage.local).not.toMatch(/eyJ/);
    expect(storage.cookie).not.toMatch(/eyJ/);
    expect(storage.session).toEqual(['mirro.eval.token']);

    const second = await rest(session.editor_token, 'POST', path(session), { type: 'rect', x: 400, y: 90, w: 200, h: 100, text: 'second' }); // 5
    await expectObjects(page, (l) => l.some((o) => o.id === second.body.id)); // 6
    await expect(page.getByTestId('board-canvas-area')).toHaveAttribute('data-object-count', '2');

    const patched = await rest(session.owner_token, 'PATCH', `${path(session)}/${sticky.body.id}`, { x: 500, y: 300 }); // 7
    expect(patched.status).toBe(200);
    await expectObjects(page, (l) => l.find((o) => o.id === sticky.body.id)?.x === 500); // 8
    expect(await objectById(page, sticky.body.id)).toMatchObject({ x: 500, y: 300, w: 180, h: 180, text: 'created by REST' });
    expect(await page.evaluate(() => window.__noRefresh)).toBe(true);

    // a reload keeps the evaluation session (tab-scoped), still without any login form
    await page.reload();
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 20_000 });
    await expectObjects(page, (l) => l.length === 2);
    await context.close();
  });

  test('9-12. changes made in the browser are what the REST API returns', async ({ browser }) => {
    const session = await newEvalSession();
    const { context, page } = await openEvalBoard(browser, session, 'editor');
    const id = await addSticky(page, 300, 200, 'typed in the browser'); // 9
    await expectSaved(page);
    const fromRest = (await restObjects(session)).find((o) => o.id === id); // 10
    expect(fromRest).toMatchObject({ type: 'sticky', x: 210, y: 110, w: 180, h: 180, text: 'typed in the browser' });

    await clickCanvas(page, 300, 250, { clickCount: 2 }); // 11
    await page.keyboard.press('Control+A');
    await page.keyboard.type('edited in the browser');
    await page.keyboard.press('Escape');
    await expectSaved(page);
    await expect.poll(async () => (await restObjects(session)).find((o) => o.id === id)?.text).toBe('edited in the browser'); // 12

    await dragCanvas(page, { x: 300, y: 250 }, { x: 400, y: 330 });
    await expect.poll(async () => (await restObjects(session)).find((o) => o.id === id)?.x).toBe(310);
    await context.close();
  });

  test('13. objects of all six types created through REST are rendered on the board', async ({ browser }) => {
    const session = await newEvalSession();
    const specs = [
      { type: 'sticky', x: 40, y: 60, w: 180, h: 120, text: 'sticky note' },
      { type: 'rect', x: 260, y: 60, w: 160, h: 100, text: 'rectangle' },
      { type: 'ellipse', x: 460, y: 60, w: 160, h: 100, text: 'ellipse' },
      { type: 'text', x: 40, y: 260, w: 220, h: 40, text: 'plain text object' },
      { type: 'connector', x: 300, y: 300, w: 200, h: -60, text: '' },
      { type: 'frame', x: 560, y: 240, w: 300, h: 220, text: 'frame title' },
    ];
    for (const spec of specs) expect((await rest(session.owner_token, 'POST', path(session), spec)).status).toBe(200);
    const { context, page } = await openEvalBoard(browser, session, 'viewer');
    await expectObjects(page, (l) => new Set(l.map((o) => o.type)).size === 6);
    const state = await boardState(page);
    expect(state.renderedObjects).toBe(6);
    await expect(page.getByTestId('board-canvas-area')).toHaveAttribute('data-object-count', '6');
    for (const spec of specs) expect(state.objects.find((o) => o.type === spec.type)).toMatchObject({ x: spec.x, y: spec.y, w: spec.w, h: spec.h, text: spec.text });

    // really painted: the canvas has non-background pixels where each object sits
    const box = await canvasBox(page);
    const painted = await page.evaluate(
      ({ rects }) => {
        const canvas = document.querySelector('[data-testid=canvas-container] canvas');
        const ctx = canvas.getContext('2d');
        return rects.map((r) => {
          const ratio = canvas.width / canvas.clientWidth;
          const data = ctx.getImageData(Math.max(0, Math.floor(r.x * ratio)), Math.max(0, Math.floor(r.y * ratio)), Math.max(1, Math.floor(r.w * ratio)), Math.max(1, Math.floor(r.h * ratio))).data;
          let ink = 0;
          for (let i = 3; i < data.length; i += 4) if (data[i] > 0) ink++;
          return ink;
        });
      },
      { rects: specs.map((s) => ({ x: s.x, y: Math.min(s.y, s.y + s.h), w: Math.abs(s.w), h: Math.max(Math.abs(s.h), 4) })) },
    );
    expect(box.width).toBeGreaterThan(0);
    painted.forEach((ink, i) => expect(ink, `${specs[i].type} was painted`).toBeGreaterThan(0));
    await page.screenshot({ path: 'docs/screenshots/07-evaluation-six-object-types.png' });
    await context.close();
  });

  test('14-15. owner, editor, commenter and viewer evaluation browsers get the right restrictions', async ({ browser }) => {
    const session = await newEvalSession();
    const seeded = await rest(session.owner_token, 'POST', path(session), { type: 'sticky', x: 210, y: 110, text: 'seed' });
    const results = {};
    for (const role of ['owner', 'editor', 'commenter', 'viewer']) {
      const { context, page } = await openEvalBoard(browser, session, role);
      await expect(page.getByTestId('role-badge')).toHaveText(role[0].toUpperCase() + role.slice(1));
      const canEdit = role === 'owner' || role === 'editor';
      await expect(page.getByTestId('tool-sticky')).toHaveCount(canEdit ? 1 : 0);
      await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', canEdit ? 'saved' : 'read-only');
      await expectObjects(page, (l) => l.some((o) => o.id === seeded.body.id));
      // double-click and drag
      await clickCanvas(page, 300, 200, { clickCount: 2 });
      await expect(page.getByTestId('text-editor')).toHaveCount(canEdit ? 1 : 0);
      await page.keyboard.press('Escape');
      await dragCanvas(page, { x: 300, y: 250 }, { x: 330, y: 270 });
      results[role] = { canEdit };
      await context.close();
    }
    const after = (await restObjects(session)).find((o) => o.id === seeded.body.id);
    // the owner's and editor's drags moved it by (30, 20) each; the read-only roles changed nothing
    expect(after.x).toBe(210 + 60);
    expect(after.y).toBe(110 + 40);
    expect(results.owner.canEdit && results.editor.canEdit && !results.commenter.canEdit && !results.viewer.canEdit).toBe(true);
  });

  test('16. simultaneous browser and REST mutations all land', async ({ browser }) => {
    const session = await newEvalSession();
    const { context, page } = await openEvalBoard(browser, session, 'editor');
    const rest40 = Promise.all(Array.from({ length: 40 }, (_, i) => rest(i % 2 ? session.owner_token : session.editor_token, 'POST', path(session), { type: 'rect', x: i * 20, y: 600, w: 15, h: 15, text: `rest ${i}` })));
    const browserWork = (async () => {
      for (let i = 0; i < 4; i++) await addSticky(page, 150 + i * 220, 150, `browser ${i}`);
    })();
    const [results] = await Promise.all([rest40, browserWork]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    await expectSaved(page, 20_000);
    await expectObjects(page, (l) => l.length === 44, { timeout: 20_000 });
    await sameAsRest(page, session);
    expect((await restObjects(session)).length).toBe(44);
    await context.close();
  });

  test('17. six isolated browsers and the REST API converge on one board', async ({ browser }) => {
    test.setTimeout(180_000);
    const session = await newEvalSession();
    const roles = ['owner', 'editor', 'commenter', 'viewer', 'owner', 'editor'];
    const open = [];
    for (const role of roles) open.push({ role, ...(await openEvalBoard(browser, session, role)) });
    const writers = open.filter((o) => o.role === 'owner' || o.role === 'editor');

    await Promise.all([
      ...writers.map(async ({ page }, i) => {
        await addSticky(page, 180 + (i % 2) * 260, 160 + Math.floor(i / 2) * 260, `browser ${i}`);
      }),
      ...Array.from({ length: 12 }, (_, i) => rest(i % 2 ? session.owner_token : session.editor_token, 'POST', path(session), { type: ['rect', 'ellipse', 'frame'][i % 3], x: 900 + i * 40, y: 80 + i * 10, w: 30, h: 30, text: `api ${i}` })),
    ]);
    const first = (await restObjects(session)).find((o) => o.text.startsWith('api'));
    await rest(session.editor_token, 'PATCH', `${path(session)}/${first.id}`, { x: 1234.5, text: 'moved by REST' });

    for (const { page } of open) await expectObjects(page, (l) => l.length === 16 && l.find((o) => o.id === first.id)?.x === 1234.5, { timeout: 30_000 });
    const truth = fingerprint(await restObjects(session));
    for (const { page } of open) expect(fingerprint(await objectsOf(page))).toBe(truth);
    for (const { page, role } of open) if (role === 'owner' || role === 'editor') await expectSaved(page, 20_000);
    for (const o of open) await o.context.close();
  });

  test('18. after a hard realtime restart every acknowledged object is still there, and REST keeps working', async ({ browser }) => {
    const session = await newEvalSession();
    const made = [];
    for (let i = 0; i < 10; i++) made.push((await rest(session.owner_token, 'POST', path(session), { type: 'sticky', x: i * 30, y: 10, text: `acked ${i}` })).body.id);
    const { context, page } = await openEvalBoard(browser, session, 'owner');
    await expectObjects(page, (l) => l.length === 10);

    await realtime.restart();
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 40_000 });
    const list = await restObjects(session); // answered by a freshly rebuilt room
    expect(list.map((o) => o.id).sort()).toEqual([...made].sort());
    const later = await rest(session.editor_token, 'POST', path(session), { type: 'ellipse', text: 'after restart' });
    expect(later.status).toBe(200);
    await expectObjects(page, (l) => l.length === 11 && l.some((o) => o.id === later.body.id), { timeout: 20_000 });
    await sameAsRest(page, session);
    await context.close();
  });

  test('an evaluation tab never disturbs a normal user signed in in the same browser', async ({ browser }) => {
    const user = await createUser('normal');
    const board = await createBoard(user, 'My real board');
    const session = await newEvalSession();
    const context = await browser.newContext();
    const normal = await context.newPage();
    await signIn(normal, user);
    await normal.goto(`/board/${board}`);
    await expect(normal.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');

    const { page: evalPage } = await openEvalBoard(browser, session, 'viewer', { context });
    await expect(evalPage.getByTestId('role-badge')).toHaveText('Viewer');
    await expect(evalPage.getByTestId('board-title')).toHaveText('Evaluation board');

    await normal.reload(); // the cookie session of the normal user is untouched
    await expect(normal.getByTestId('board-title')).toHaveText('My real board');
    await expect(normal.getByTestId('role-badge')).toHaveText('Owner');
    await normal.goto('/');
    await expect(normal.getByRole('heading', { name: /workspace/ }).first()).toBeVisible();
    await expect(normal.getByText('Evaluation board')).toHaveCount(0); // evaluation boards are not in the dashboard

    // the normal user cannot open the evaluation board
    await normal.goto(`/board/${session.board_id}`);
    await expect(normal.getByText("You don't have access to this board")).toBeVisible();
    await context.close();
  });

  test('a normal visitor with a stray fragment gets no session, and an invalid evaluation token is ignored', async ({ browser }) => {
    const session = await newEvalSession();
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`/board/${session.board_id}#eval_token=not-a-real-token`);
    await expect(page).toHaveURL(/\/login\?returnTo=/); // no session was created
    expect(page.url()).not.toContain('not-a-real-token');
    expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
    await context.close();
  });
});
