import { expect, test } from '@playwright/test';
import {
  addMember, addSticky, boardState, createBoard, createUser, expectObjects, expectSaved, fingerprint, marquee, newEvalSession, objectsOf, openBoard, openEvalBoard, realtime, rest, restObjects, setWorkspaceRole, viewportOf, worldPoint,
} from '../lib/helpers.js';

/**
 * Mirro AI end to end: the real browser UI, the real API, the real worker (deterministic TestProvider: NODE_ENV=test), the
 * real realtime service and mirro_test_db. Nothing here ever talks to Gemini.
 */
const NOTES = ['Login API returns errors', 'Database queries are slow', 'Improve button colors', 'Improve mobile navigation', 'Add payment integration', 'Add chatbot support'];

async function team(names = []) {
  const owner = await createUser('owner');
  const boardId = await createBoard(owner, 'AI board');
  const members = {};
  for (const [label, role] of names) {
    const u = await createUser(label);
    await addMember(owner, u, role);
    members[label] = u;
  }
  return { owner, boardId, members };
}
const openAi = async (page) => {
  if (!(await page.getByTestId('ai-panel').isVisible())) await page.getByTestId('ai-button').click();
  await expect(page.getByTestId('ai-panel')).toBeVisible();
};
const job = (page, status) => page.locator(`[data-testid=ai-job]${status ? `[data-status=${status}]` : ''}`).first();
const frames = async (page) => (await objectsOf(page)).filter((o) => o.type === 'frame');
async function addNotes(page, texts = NOTES) {
  const ids = [];
  for (const [i, t] of texts.entries()) ids.push(await addSticky(page, 120 + (i % 3) * 200, 140 + Math.floor(i / 3) * 200, t));
  return ids;
}
async function selectAllNotes(page) {
  await marquee(page, { x: 20, y: 40 }, { x: 760, y: 560 });
  await expect.poll(async () => (await boardState(page)).selectedIds.length).toBeGreaterThanOrEqual(2);
}

test.describe('Mirro AI', () => {
  test('panel: owners and editors see it, viewers and commenters do not; it lists the three actions and the privacy notice', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor'], ['viewer', 'viewer'], ['commenter', 'commenter']]);
    const o = await openBoard(browser, owner, boardId);
    const e = await openBoard(browser, members.editor, boardId);
    const v = await openBoard(browser, members.viewer, boardId);
    const c = await openBoard(browser, members.commenter, boardId);
    await expect(o.page.getByTestId('ai-button')).toBeVisible();
    await expect(e.page.getByTestId('ai-button')).toBeVisible();
    await expect(v.page.getByTestId('ai-button')).toHaveCount(0);
    await expect(c.page.getByTestId('ai-button')).toHaveCount(0);
    await openAi(o.page);
    await expect(o.page.getByTestId('ai-cluster-card')).toContainText('Cluster Notes');
    await expect(o.page.getByTestId('ai-diagram-card')).toContainText('Generate Diagram');
    await expect(o.page.getByTestId('ai-summary-card')).toContainText('Summarize Board');
    await expect(o.page.getByTestId('ai-privacy-note')).toContainText('Google Gemini');
    await expect(o.page.getByTestId('ai-cluster-button')).toBeDisabled();
    await expect(o.page.getByTestId('ai-cluster-count')).toHaveAttribute('data-count', '0');
    await expect(o.page.getByTestId('ai-diagram-button')).toBeDisabled();
    await o.page.getByTestId('ai-example').first().click();
    await expect(o.page.getByTestId('ai-diagram-prompt')).toHaveValue('Draw a URL shortener architecture.');
    await expect(o.page.getByTestId('ai-diagram-button')).toBeEnabled();
    await expect(o.page.getByTestId('ai-diagram-chars')).toContainText('/500');
    // the canvas keeps working space next to the panel, and closing the panel keeps the board
    const panel = await o.page.getByTestId('ai-panel').boundingBox();
    expect(panel.width).toBeGreaterThanOrEqual(340);
    expect(panel.width).toBeLessThanOrEqual(400);
    await expect(o.page.getByTestId('canvas-container')).toBeVisible();
    await o.page.getByTestId('ai-close').click();
    await expect(o.page.getByTestId('ai-panel')).toHaveCount(0);
    for (const s of [o, e, v, c]) await s.context.close();
  });

  test('cluster: notes become labelled frames for everyone, ids and text stay, progress shows real stages, editing continues meanwhile, undo and redo reach every browser', async ({ browser }) => {
    test.setTimeout(150_000); // three browsers and a deliberately held 6 s model call: about 50 s when idle, so the default 60 s is too tight under load
    const { owner, boardId, members } = await team([['editor', 'editor'], ['viewer', 'viewer']]);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members.editor, boardId);
    const v = await openBoard(browser, members.viewer, boardId);
    const texts = NOTES.map((t, i) => (i === 0 ? `${t} [[slow:6000]]` : t)); // holds the "generating" stage long enough to watch it
    const ids = await addNotes(a.page, texts);
    await expectObjects(b.page, (l) => l.length === 6);
    await selectAllNotes(a.page);
    await openAi(a.page);
    await expect(a.page.getByTestId('ai-cluster-count')).toHaveAttribute('data-count', '6');
    await a.page.getByTestId('ai-cluster-button').click();
    await expect(job(a.page)).toBeVisible();
    await expect(a.page.getByTestId('ai-stages')).toHaveAttribute('data-stage', 'generating', { timeout: 15_000 });
    await expect(a.page.locator('[data-testid=ai-stages] [data-step=generating]')).toHaveAttribute('data-state', 'current');
    await expect(a.page.locator('[data-testid=ai-stages] [data-step=reading]')).toHaveAttribute('data-state', 'done');
    await expect(a.page.getByTestId('ai-working-dot')).toBeVisible();
    // another request while one is running is refused: one job per board
    await expect(a.page.getByTestId('ai-summary-button')).toBeDisabled();
    // the user closes the panel and keeps editing; so does the other editor
    await a.page.getByTestId('ai-close').click();
    await expect(a.page.getByTestId('ai-working-dot')).toBeVisible(); // the header still shows that the AI is working
    const extra = await addSticky(b.page, 500, 480, 'added by Bob while the AI works');
    await expectObjects(a.page, (l) => l.some((o) => o.id === extra));
    await expect.poll(async () => (await frames(a.page)).length, { timeout: 20_000 }).toBe(3);
    // all three browsers (the viewer too) converge on the same board
    for (const s of [b, v]) await expectObjects(s.page, (l) => l.filter((o) => o.type === 'frame').length === 3);
    await expect.poll(async () => fingerprint(await objectsOf(v.page)) === fingerprint(await objectsOf(a.page))).toBe(true);
    const all = new Map((await objectsOf(a.page)).map((o) => [o.id, o]));
    expect((await frames(a.page)).map((f) => f.text).sort()).toEqual(['Backend and reliability', 'New features', 'User experience']);
    for (const [i, id] of ids.entries()) {
      expect(all.get(id).text).toBe(texts[i]); // same id, same text
      expect(all.get(id).parentId).toBeTruthy();
    }
    expect(all.get(extra).parentId ?? null).toBeNull(); // the note added meanwhile is not touched
    await openAi(a.page);
    await expect(job(a.page, 'succeeded')).toBeVisible();
    await expect(job(a.page, 'succeeded')).toContainText('Grouped 6 notes into 3 themes');
    await expect(a.page.getByTestId('ai-working-dot')).toHaveCount(0);
    // zoom to result only changes this browser's view
    const before = await viewportOf(a.page);
    const otherBefore = await viewportOf(b.page);
    await a.page.getByTestId('ai-zoom').click();
    expect(await viewportOf(a.page)).not.toEqual(before);
    expect(await viewportOf(b.page)).toEqual(otherBefore);
    // Undo AI: every browser goes back to the original board, notes keep ids and place
    await a.page.getByTestId('ai-undo').click();
    await expect(job(a.page, 'succeeded')).toHaveAttribute('data-op-state', 'undone');
    for (const s of [a, b, v]) await expectObjects(s.page, (l) => l.filter((o) => o.type === 'frame').length === 0 && l.length === 7);
    const back = new Map((await objectsOf(b.page)).map((o) => [o.id, o]));
    for (const id of ids) expect(back.get(id).parentId ?? null).toBeNull();
    // it survives a reload, and Redo AI brings the frames back for everybody
    await a.page.reload();
    await openAi(a.page);
    await expect(job(a.page, 'succeeded')).toHaveAttribute('data-op-state', 'undone');
    await a.page.getByTestId('ai-redo').click();
    for (const s of [a, b, v]) await expectObjects(s.page, (l) => l.filter((o) => o.type === 'frame').length === 3);
    await expect(job(a.page, 'succeeded')).toHaveAttribute('data-op-state', 'applied');
    await a.context.close();
    await b.context.close();
    await v.context.close();
  });

  test('diagram: native shapes and anchored connectors, editable by anyone, laid out clear of existing notes', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const a = await openBoard(browser, owner, boardId);
    const b = await openBoard(browser, members.editor, boardId);
    await addSticky(a.page, 120, 140, 'existing note');
    await openAi(a.page);
    await a.page.getByTestId('ai-diagram-prompt').fill('Draw the architecture of a URL shortener including client, API service, cache and database');
    await a.page.getByTestId('ai-diagram-button').click();
    await expect(job(a.page, 'succeeded')).toBeVisible({ timeout: 20_000 });
    await expect(job(a.page, 'succeeded')).toContainText('4 shapes and 4 connectors');
    await expectObjects(b.page, (l) => l.length === 9);
    const objects = await objectsOf(b.page);
    const shapes = objects.filter((o) => o.aiJobId && o.type !== 'connector');
    const connectors = objects.filter((o) => o.aiJobId && o.type === 'connector');
    expect(shapes.map((s) => s.text).sort()).toEqual(['API Service', 'Cache', 'Client', 'Database']);
    const note = objects.find((o) => o.text === 'existing note');
    for (const s of shapes) expect(s.x < note.x + note.w && note.x < s.x + s.w && s.y < note.y + note.h && note.y < s.y + s.h, `${s.text} overlaps the existing note`).toBe(false);
    // editable by a DIFFERENT user in the browser: drag a generated shape and watch its connector follow
    const cache = shapes.find((s) => s.text === 'Cache');
    const touching = connectors.find((c) => c.from.id === cache.id || c.to.id === cache.id);
    await a.page.getByTestId('ai-close').click();
    await a.page.getByTestId('zoom-fit').click();
    const p = await worldPoint(b.page, cache.x + cache.w / 2, cache.y + cache.h / 2);
    await b.page.getByTestId('zoom-fit').click();
    const q = await worldPoint(b.page, cache.x + cache.w / 2, cache.y + cache.h / 2);
    expect(p).not.toBeNull();
    await b.page.mouse.move(q.x, q.y);
    await b.page.mouse.down();
    await b.page.mouse.move(q.x + 10, q.y + 70, { steps: 6 });
    await b.page.mouse.up();
    await expect.poll(async () => (await objectsOf(a.page)).find((o) => o.id === cache.id).y).toBeGreaterThan(cache.y);
    const after = (await objectsOf(a.page)).find((o) => o.id === touching.id);
    expect(after.x !== touching.x || after.y !== touching.y || after.w !== touching.w || after.h !== touching.h).toBe(true);
    await expectSaved(b.page);
    // Undo AI keeps the object a person moved (edited since) and removes the rest
    await openAi(a.page);
    await a.page.getByTestId('ai-undo').click();
    await expect(job(a.page, 'succeeded')).toHaveAttribute('data-op-state', 'undone');
    await expect(a.page.getByTestId('ai-skipped')).toContainText('skipped');
    await expectObjects(b.page, (l) => l.filter((o) => o.type !== 'connector').length === 2 && l.some((o) => o.id === cache.id));
    await a.context.close();
    await b.context.close();
  });

  test('summary: an editable frame with key points and action items; empty board is handled; undo removes it', async ({ browser }) => {
    const { owner, boardId } = await team();
    const a = await openBoard(browser, owner, boardId);
    await openAi(a.page);
    await a.page.getByTestId('ai-summary-button').click();
    await expect(job(a.page, 'succeeded')).toContainText('no text to summarise', { timeout: 15_000 });
    await expect(job(a.page, 'succeeded')).not.toContainText('Undo');
    expect(await objectsOf(a.page)).toHaveLength(0);
    for (const t of ['We decided to launch in May', 'Action: Dana will write the release notes', 'What about pricing?', 'Users like the new editor']) await addSticky(a.page, 120 + Math.random() * 400, 120 + Math.random() * 300, t);
    await a.page.getByTestId('ai-summary-button').click();
    await expect(a.page.locator('[data-testid=ai-job][data-status=succeeded]').first().getByTestId('ai-summary-text')).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => (await objectsOf(a.page)).some((o) => o.type === 'frame' && o.text === 'Board Summary')).toBe(true);
    const objects = await objectsOf(a.page);
    const frame = objects.find((o) => o.text === 'Board Summary');
    const kids = objects.filter((o) => o.parentId === frame.id);
    expect(kids.some((k) => k.type === 'sticky' && /release notes/.test(k.text))).toBe(true);
    expect(kids.some((k) => /We decided to launch in May/.test(k.text))).toBe(true);
    await a.page.locator('[data-testid=ai-job][data-op-state=applied]').first().getByTestId('ai-undo').click();
    await expect.poll(async () => (await objectsOf(a.page)).some((o) => o.text === 'Board Summary')).toBe(false);
    expect((await objectsOf(a.page)).filter((o) => o.type === 'sticky')).toHaveLength(4);
    await a.context.close();
  });

  test('failures are shown honestly and never change the board: invalid output, an exhausted retry budget, cancel, and a lost editor role', async ({ browser }) => {
    const { owner, boardId, members } = await team([['editor', 'editor']]);
    const a = await openBoard(browser, owner, boardId);
    await addNotes(a.page, ['alpha api [[bad-json]]', 'beta design']);
    await selectAllNotes(a.page);
    await openAi(a.page);
    await a.page.getByTestId('ai-cluster-button').click();
    await expect(job(a.page, 'failed')).toBeVisible({ timeout: 20_000 });
    await expect(a.page.getByTestId('ai-error')).toHaveAttribute('data-code', 'invalid_output');
    await expect(a.page.getByTestId('ai-retry')).toHaveCount(0); // retrying invalid output only spends quota
    expect((await frames(a.page)).length).toBe(0);

    // retryable failure: the worker tries three times, then says so
    await a.page.getByTestId('ai-diagram-prompt').fill('Draw a thing [[server-error:9]]');
    await a.page.getByTestId('ai-diagram-button').click();
    await expect(a.page.locator('[data-testid=ai-job][data-type=diagram][data-status=failed]')).toBeVisible({ timeout: 30_000 });
    await expect(a.page.locator('[data-testid=ai-job][data-type=diagram] [data-testid=ai-error]')).toContainText('gave up after 3 attempts');
    await expect(a.page.locator('[data-testid=ai-job][data-type=diagram]').getByTestId('ai-retry')).toBeVisible();

    // cancel a running job
    await a.page.getByTestId('ai-diagram-prompt').fill('Draw something slow [[slow:6000]]');
    await a.page.getByTestId('ai-diagram-button').click();
    await expect(a.page.getByTestId('ai-stages')).toHaveAttribute('data-stage', 'generating', { timeout: 15_000 });
    await a.page.getByTestId('ai-cancel').click();
    await expect(a.page.locator('[data-testid=ai-job][data-status=canceled]')).toBeVisible({ timeout: 15_000 });
    expect((await objectsOf(a.page)).filter((o) => o.aiJobId)).toHaveLength(0);

    // the requester loses the editor role while the model is thinking
    const e = await openBoard(browser, members.editor, boardId);
    await openAi(e.page);
    await e.page.getByTestId('ai-diagram-prompt').fill('Draw a URL shortener [[slow:2500]]');
    await e.page.getByTestId('ai-diagram-button').click();
    await expect(e.page.getByTestId('ai-stages')).toHaveAttribute('data-stage', 'generating', { timeout: 15_000 });
    await setWorkspaceRole(owner, members.editor, 'viewer');
    await expect(a.page.locator('[data-testid=ai-job][data-type=diagram]').first()).toBeVisible();
    await expect.poll(async () => (await a.page.locator('[data-testid=ai-job]').first().getAttribute('data-status')), { timeout: 20_000 }).toBe('canceled');
    expect((await objectsOf(a.page)).filter((o) => o.aiJobId)).toHaveLength(0);
    await a.context.close();
    await e.context.close();
  });

  test('duplicate clicks create one job', async ({ browser }) => {
    const { owner, boardId } = await team();
    const a = await openBoard(browser, owner, boardId);
    await addSticky(a.page, 150, 150, 'We decided to ship [[slow:1500]]');
    await openAi(a.page);
    const button = a.page.getByTestId('ai-summary-button');
    await button.dblclick();
    await expect(a.page.locator('[data-testid=ai-job]')).toHaveCount(1);
    await expect(job(a.page, 'succeeded')).toBeVisible({ timeout: 20_000 });
    await expect(a.page.locator('[data-testid=ai-job]')).toHaveCount(1);
    await a.context.close();
  });

  test('six browsers converge after an AI operation and after its undo; undo survives a realtime restart', async ({ browser }) => {
    test.setTimeout(180_000);
    const names = ['p1', 'p2', 'p3', 'p4', 'p5'].map((n) => [n, 'editor']);
    const { owner, boardId, members } = await team(names);
    const sessions = [await openBoard(browser, owner, boardId)];
    for (const [n] of names) sessions.push(await openBoard(browser, members[n], boardId));
    const [a] = sessions;
    await openAi(a.page);
    await a.page.getByTestId('ai-diagram-prompt').fill('Design an e-commerce backend');
    await a.page.getByTestId('ai-diagram-button').click();
    await expect(job(a.page, 'succeeded')).toBeVisible({ timeout: 30_000 });
    for (const s of sessions) await expectObjects(s.page, (l) => l.length === 11, { timeout: 20_000 }); // 6 shapes + 5 connectors
    const reference = fingerprint(await objectsOf(a.page));
    for (const s of sessions) expect(fingerprint(await objectsOf(s.page))).toBe(reference);
    await realtime.restart(); // a restart of the realtime service in between
    for (const s of sessions) await expect(s.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 40_000 });
    // a DIFFERENT editor undoes it: everybody converges on the empty board
    const [, other] = sessions;
    await openAi(other.page);
    await expect(job(other.page, 'succeeded')).toBeVisible({ timeout: 15_000 });
    await other.page.getByTestId('ai-undo').click();
    for (const s of sessions) await expectObjects(s.page, (l) => l.length === 0, { timeout: 20_000 });
    for (const s of sessions) await s.context.close();
  });

  test('REST: GET objects returns exactly what the AI created and what undo leaves', async ({ browser }) => {
    const session = await newEvalSession();
    const { context, page } = await openEvalBoard(browser, session, 'owner');
    await openAi(page);
    await page.getByTestId('ai-diagram-prompt').fill('Draw a URL shortener');
    await page.getByTestId('ai-diagram-button').click();
    await expect(job(page, 'succeeded')).toBeVisible({ timeout: 20_000 });
    await expectObjects(page, (l) => l.length === 8);
    const viaRest = await restObjects(session);
    expect(viaRest).toHaveLength(8);
    expect(viaRest.filter((o) => o.type === 'connector')).toHaveLength(4);
    expect(fingerprint(viaRest.filter((o) => o.type !== 'connector'))).toBe(fingerprint((await objectsOf(page)).filter((o) => o.type !== 'connector')));
    for (const o of viaRest) for (const k of ['id', 'type', 'x', 'y', 'w', 'h', 'text']) expect(o, `${o.type}.${k}`).toHaveProperty(k);
    // the API for a viewer-role token is refused, a normal token works
    const refused = await rest(session.viewer_token, 'POST', `/api/boards/${session.board_id}/ai/summary`, {});
    expect(refused.status).toBe(403);
    await page.getByTestId('ai-undo').click();
    await expect.poll(async () => (await restObjects(session)).length).toBe(0);
    await context.close();
  });
});
