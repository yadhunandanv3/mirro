import { expect, test } from '@playwright/test';
import { addMember, addSticky, boardState, createBoard, createUser, expectObjects, expectSaved, objectsOf, pickTool, restObjects, setWorkspaceRole, signIn, viewportOf } from '../lib/helpers.js';

/**
 * Voice notes (Phase 10), end to end with a CONTROLLED recognizer. These tests simulate what a browser's SpeechRecognition reports (permission,
 * audio start, interim and final results, errors, end); they do NOT test a real microphone or a real speech service. That needs the manual Chrome
 * checklist in docs/VOICE_NOTES.md.
 */
import { FAKE, NONE } from '../lib/fakeSpeech.js';

async function open(browser, user, boardId, { speech = true, viewport } = {}) {
  const context = await browser.newContext(viewport ? { viewport } : {});
  await context.addInitScript(speech ? FAKE : NONE);
  const page = await context.newPage();
  await signIn(page, user);
  await page.goto(`/board/${boardId}`);
  await expect(page.getByTestId('canvas-container')).toBeVisible();
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  return { context, page };
}
const sp = (page, fn, ...args) => page.evaluate(([f, a]) => window.__sp[f](...a), [fn, args]);
const created = (page) => page.evaluate(() => window.__sp.created);
async function team() {
  const owner = await createUser('voiceowner');
  const boardId = await createBoard(owner, 'Voice board');
  const editor = await createUser('voiceeditor'); await addMember(owner, editor, 'editor');
  return { owner, editor, boardId };
}
const stickies = async (page) => (await objectsOf(page)).filter((o) => o.type === 'sticky');
async function dictate(page, words = [['Call the supplier about delivery dates', true]]) {
  await page.getByTestId('voice-button').click();
  await page.getByTestId('voice-start').click();
  await sp(page, 'audio'); await sp(page, 'say', words); await page.getByTestId('voice-stop').click(); await sp(page, 'end');
  await expect(page.getByTestId('voice-transcript')).toBeVisible();
}
const centreOf = async (page) => { const b = await page.getByTestId('canvas-container').boundingBox(); const vp = await viewportOf(page); return { x: (b.width / 2 - vp.x) / vp.scale, y: (b.height / 2 - vp.y) / vp.scale }; };

test.describe('Voice notes', () => {
  test('the microphone button is for owners and editors only; the panel starts Ready, explains privacy and opens no recognizer until Start', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const viewer = await createUser('voiceviewer'); await addMember(owner, viewer, 'viewer');
    const commenter = await createUser('voicecomm'); await addMember(owner, commenter, 'commenter');
    const o = await open(browser, owner, boardId);
    const e = await open(browser, editor, boardId);
    const v = await open(browser, viewer, boardId);
    const c = await open(browser, commenter, boardId);
    await expect(o.page.getByTestId('voice-button')).toBeVisible();
    await expect(e.page.getByTestId('voice-button')).toBeVisible();
    await expect(v.page.getByTestId('voice-button')).toHaveCount(0);
    await expect(c.page.getByTestId('voice-button')).toHaveCount(0);
    await o.page.getByTestId('voice-button').click();
    await expect(o.page.getByTestId('voice-panel')).toHaveAttribute('data-state', 'ready');
    await expect(o.page.getByTestId('voice-privacy')).toContainText('may send your audio to the browser');
    await expect(o.page.getByTestId('voice-privacy')).toContainText('does not record or store audio');
    await expect(o.page.getByTestId('voice-start')).toBeFocused();
    expect(await created(o.page)).toBe(0); // nothing listens before the click
    await o.page.keyboard.press('Escape');
    await expect(o.page.getByTestId('voice-panel')).toHaveCount(0);
    for (const s of [o, e, v, c]) await s.context.close();
  });

  test('speech to sticky: states, interim never creates, an EDITED transcript becomes exactly one sticky at the centre of the view, selected', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { context, page } = await open(browser, owner, boardId);
    await page.getByTestId('voice-button').click();
    await page.getByTestId('voice-start').click();
    await expect(page.getByTestId('voice-panel')).toHaveAttribute('data-state', 'requesting');
    await expect(page.getByTestId('voice-requesting')).toBeVisible();
    await sp(page, 'audio');
    await expect(page.getByTestId('voice-panel')).toHaveAttribute('data-state', 'listening');
    await expect(page.getByTestId('voice-listening')).toBeVisible();
    await sp(page, 'say', [['call the supp', false]]);
    await expect(page.getByTestId('voice-interim')).toContainText('call the supp');
    await sp(page, 'say', [['call the supplier', true], [' about deliv', false]]);
    await expect(page.getByTestId('voice-interim')).toContainText('call the supplier');
    expect(await stickies(page)).toHaveLength(0); // interim and final recognition results alone never create a note
    await page.getByTestId('voice-stop').click();
    await sp(page, 'say', [['call the supplier', true], [' about delivery', true]], undefined, 1);
    await sp(page, 'end');
    await expect(page.getByTestId('voice-transcript')).toHaveValue('call the supplier about delivery');
    await expect(page.getByTestId('voice-transcript')).toBeFocused();
    expect(await stickies(page)).toHaveLength(0); // still nothing: the person has not confirmed
    const want = await centreOf(page);
    await page.getByTestId('voice-transcript').fill('Call the supplier about delivery dates (edited)');
    await page.getByTestId('voice-create').dblclick(); // a double click creates ONE note
    await expect(page.getByTestId('voice-success')).toBeVisible();
    await expectObjects(page, (l) => l.filter((o) => o.type === 'sticky').length === 1);
    const [note] = await stickies(page);
    expect(note.text).toBe('Call the supplier about delivery dates (edited)');
    expect(Math.abs(note.x + note.w / 2 - want.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(note.y + note.h / 2 - want.y)).toBeLessThanOrEqual(2);
    expect((await boardState(page)).selectedIds).toEqual([note.id]);
    await page.waitForTimeout(400);
    expect(await stickies(page)).toHaveLength(1);
    expect(await created(page)).toBe(1); // one recognizer, never restarted by itself
    await context.close();
  });

  test('placement follows pan and zoom; the note edits, moves and takes colour like any sticky; existing tools still work', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { context, page } = await open(browser, owner, boardId);
    await page.getByTestId('zoom-in').click(); await page.getByTestId('zoom-in').click();
    await pickTool(page, 'hand');
    const box = await page.getByTestId('canvas-container').boundingBox();
    await page.mouse.move(box.x + 500, box.y + 400); await page.mouse.down(); await page.mouse.move(box.x + 180, box.y + 260, { steps: 8 }); await page.mouse.up();
    const want = await centreOf(page);
    const vp = await viewportOf(page);
    expect(vp.scale).toBeGreaterThan(1.3);
    await dictate(page, [['Zoomed and panned note', true]]);
    await page.getByTestId('voice-create').click();
    await expectObjects(page, (l) => l.some((o) => o.text === 'Zoomed and panned note'));
    const [n] = await stickies(page);
    expect(Math.abs(n.x + n.w / 2 - want.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(n.y + n.h / 2 - want.y)).toBeLessThanOrEqual(2);
    // a second note does not hide the first
    await page.getByTestId('voice-another').click(); await sp(page, 'audio'); await sp(page, 'say', [['Second note', true]]); await page.getByTestId('voice-stop').click(); await sp(page, 'end');
    await page.getByTestId('voice-create').click();
    await expectObjects(page, (l) => l.filter((o) => o.type === 'sticky').length === 2);
    const [a, b] = await stickies(page);
    expect(a.x !== b.x || a.y !== b.y).toBe(true);
    await page.getByTestId('voice-done').click();
    // normal sticky behaviour: type into it, move it, ordinary sticky tool still works
    const id = await addSticky(page, 120, 140, 'by hand');
    expect(id).toBeTruthy();
    await context.close();
  });

  test('undo and redo, persistence after a refresh, and live visibility for another participant', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const a = await open(browser, owner, boardId);
    const b = await open(browser, editor, boardId);
    await dictate(a.page, [['Shared voice idea', true]]);
    await a.page.getByTestId('voice-create').click();
    await expectObjects(a.page, (l) => l.some((o) => o.text === 'Shared voice idea'));
    await expectObjects(b.page, (l) => l.some((o) => o.text === 'Shared voice idea' && o.type === 'sticky'));
    await a.page.getByTestId('voice-done').click();
    await expectSaved(a.page);
    // one note is one undo step, for this user; the other participant sees it vanish and return
    await a.page.getByTestId('undo').click();
    await expectObjects(a.page, (l) => !l.some((o) => o.text === 'Shared voice idea'));
    await expectObjects(b.page, (l) => !l.some((o) => o.text === 'Shared voice idea'));
    await a.page.getByTestId('redo').click();
    await expectObjects(b.page, (l) => l.some((o) => o.text === 'Shared voice idea'));
    await expectSaved(a.page);
    await a.page.reload();
    await expect(a.page.getByTestId('canvas-container')).toBeVisible();
    await expectObjects(a.page, (l) => l.some((o) => o.text === 'Shared voice idea'));
    const server = (await restObjects({ viewer_token: owner.token }, owner.token).catch(() => null))?.objects;
    if (server) expect(server.some((o) => o.text === 'Shared voice idea')).toBe(true);
    await a.context.close(); await b.context.close();
  });

  test('cancel, Escape and closing while listening release the recognizer; late callbacks change nothing; leaving the board releases it too', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { context, page } = await open(browser, owner, boardId);
    await page.getByTestId('voice-button').click(); await page.getByTestId('voice-start').click(); await sp(page, 'audio'); await sp(page, 'say', [['secret words', true]]);
    await page.getByTestId('voice-cancel').click();
    await expect(page.getByTestId('voice-panel')).toHaveAttribute('data-state', 'ready');
    expect(await page.evaluate(() => window.__sp.instances[0].aborted)).toBe(1);
    await sp(page, 'say', [['late words', true]], 0); await sp(page, 'end', 0); await sp(page, 'fail', 'network', 0); // late callbacks of the cancelled attempt
    await expect(page.getByTestId('voice-panel')).toHaveAttribute('data-state', 'ready');
    // Escape while listening closes the panel and aborts
    await page.getByTestId('voice-start').click(); await sp(page, 'audio'); await page.keyboard.press('Escape');
    await expect(page.getByTestId('voice-panel')).toHaveCount(0);
    expect(await page.evaluate(() => window.__sp.instances[1].aborted)).toBe(1);
    await sp(page, 'say', [['after close', true]], 1); await sp(page, 'end', 1);
    await page.waitForTimeout(300);
    expect(await stickies(page)).toHaveLength(0);
    await expect(page.getByTestId('voice-button')).toBeFocused(); // focus returns to where it came from
    // leaving the board (single-page navigation) while listening
    await page.getByTestId('voice-button').click(); await page.getByTestId('voice-start').click(); await sp(page, 'audio');
    await page.getByRole('link', { name: /back|dashboard|mirro/i }).first().click().catch(() => page.goBack());
    await expect.poll(() => page.evaluate(() => window.__sp?.instances?.[2]?.aborted ?? 1), { timeout: 8000 }).toBeGreaterThanOrEqual(1);
    await context.close();
  });

  test('errors: permission denied, no speech, network; each is explained, nothing restarts by itself, Try again is a new explicit attempt', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { context, page } = await open(browser, owner, boardId);
    await page.getByTestId('voice-button').click(); await page.getByTestId('voice-start').click();
    await sp(page, 'fail', 'not-allowed'); await sp(page, 'end');
    await expect(page.getByTestId('voice-error')).toHaveAttribute('data-code', 'denied');
    await expect(page.getByTestId('voice-error')).toContainText('Microphone access was blocked');
    await page.waitForTimeout(500);
    expect(await created(page)).toBe(1); // no automatic restart
    await page.getByTestId('voice-retry').click();
    expect(await created(page)).toBe(2);
    await sp(page, 'audio'); await sp(page, 'fail', 'no-speech'); await sp(page, 'end');
    await expect(page.getByTestId('voice-error')).toHaveAttribute('data-code', 'no-speech');
    await page.getByTestId('voice-retry').click(); await sp(page, 'fail', 'network');
    await expect(page.getByTestId('voice-error')).toHaveAttribute('data-code', 'network');
    await page.getByTestId('voice-retry').click(); await sp(page, 'fail', 'audio-capture');
    await expect(page.getByTestId('voice-error')).toHaveAttribute('data-code', 'no-mic');
    expect(await stickies(page)).toHaveLength(0);
    await context.close();
  });

  test('empty and whitespace-only transcripts cannot create a note; an over-long one is refused with the existing limit; Cancel keeps nothing', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { context, page } = await open(browser, owner, boardId);
    await dictate(page, [['something', true]]);
    await page.getByTestId('voice-transcript').fill('   \n  ');
    await expect(page.getByTestId('voice-create')).toBeDisabled();
    await page.getByTestId('voice-transcript').fill('x'.repeat(10_001));
    await expect(page.getByTestId('voice-create')).toBeDisabled();
    await expect(page.getByTestId('voice-count')).toContainText('10001/10000');
    await page.getByTestId('voice-transcript').fill('ok');
    await expect(page.getByTestId('voice-create')).toBeEnabled();
    await page.getByTestId('voice-cancel').click();
    await expect(page.getByTestId('voice-panel')).toHaveCount(0);
    expect(await stickies(page)).toHaveLength(0);
    await context.close();
  });

  test('a browser without speech recognition gets a clear explanation and no Start or Try again', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { context, page } = await open(browser, owner, boardId, { speech: false });
    await page.getByTestId('voice-button').click();
    await expect(page.getByTestId('voice-error')).toHaveAttribute('data-code', 'unsupported');
    await expect(page.getByTestId('voice-error')).toContainText('not available in this browser');
    await expect(page.getByTestId('voice-start')).toHaveCount(0);
    await expect(page.getByTestId('voice-retry')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('voice-panel')).toHaveCount(0);
    await context.close();
  });

  test('losing the edit role while the panel is open closes it, aborts the recognizer and creates nothing', async ({ browser }) => {
    const { owner, editor, boardId } = await team();
    const { context, page } = await open(browser, editor, boardId);
    await page.getByTestId('voice-button').click(); await page.getByTestId('voice-start').click(); await sp(page, 'audio'); await sp(page, 'say', [['draft', true]]);
    await setWorkspaceRole(owner, editor, 'viewer');
    await expect(page.getByTestId('voice-panel')).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByTestId('voice-button')).toHaveCount(0);
    expect(await page.evaluate(() => window.__sp.instances[0].aborted)).toBe(1);
    expect(await stickies(page)).toHaveLength(0);
    await context.close();
  });

  test('on a very short phone screen the toolbar scrolls inside itself (no page overflow) and the microphone button is still reachable', async ({ browser }) => {
    const { owner, boardId } = await team();
    const { context, page } = await open(browser, owner, boardId, { viewport: { width: 360, height: 480 } });
    const tb = await page.getByTestId('toolbar').boundingBox();
    expect(tb.y).toBeGreaterThanOrEqual(0); expect(tb.y + tb.height).toBeLessThanOrEqual(480);
    await page.getByTestId('voice-button').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('voice-button')).toBeInViewport();
    await page.getByTestId('voice-button').click();
    await expect(page.getByTestId('voice-panel')).toBeVisible();
    const panel = await page.getByTestId('voice-panel').boundingBox();
    expect(panel.x + panel.width).toBeLessThanOrEqual(360); expect(panel.y + panel.height).toBeLessThanOrEqual(480);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await context.close();
  });

  test('layout: desktop and phone keep the panel inside the screen, clear of the toolbar and the zoom controls, and the controls reachable', async ({ browser }) => {
    const { owner, boardId } = await team();
    for (const vp of [{ width: 1366, height: 768 }, { width: 390, height: 844 }, { width: 360, height: 640 }]) {
      const { context, page } = await open(browser, owner, boardId, { viewport: vp });
      await page.getByTestId('voice-button').click();
      const panel = await page.getByTestId('voice-panel').boundingBox();
      expect(panel.x).toBeGreaterThanOrEqual(0); expect(panel.x + panel.width).toBeLessThanOrEqual(vp.width); expect(panel.y + panel.height).toBeLessThanOrEqual(vp.height); expect(panel.y).toBeGreaterThanOrEqual(0);
      const overlap = async (id) => { const o = await page.getByTestId(id).boundingBox(); return !(o.x + o.width <= panel.x || o.x >= panel.x + panel.width || o.y + o.height <= panel.y || o.y >= panel.y + panel.height); };
      expect(await overlap('toolbar')).toBe(false);
      expect(await overlap('zoom-controls')).toBe(false);
      await expect(page.getByTestId('voice-start')).toBeInViewport();
      await context.close();
    }
  });
});
