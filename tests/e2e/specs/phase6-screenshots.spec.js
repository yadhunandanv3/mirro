import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { addMember, addSticky, createBoard, createUser, expectObjects, expectSaved, marquee, objectsOf, openBoard } from '../lib/helpers.js';

/**
 * Real screenshots of the running app for docs/screenshots/phase6/. EVERY image here was produced with the deterministic TEST
 * provider (NODE_ENV=test, the worker's TestProvider): automated tests never call Gemini. See the README next to the images and
 * docs/ai-live-smoke.json for what the real Gemini runs did.
 */
const OUT = path.resolve('docs/screenshots/phase6');
fs.mkdirSync(OUT, { recursive: true });
const shot = (page, name, options = {}) => page.screenshot({ path: path.join(OUT, name), ...options });
/** A screenshot of the board with nothing selected (no handles or toolbars in the way). */
const shotBoard = async (page, name) => {
  await page.keyboard.press('Escape');
  await page.mouse.click(page.viewportSize().width * 0.45, 40);
  await page.waitForTimeout(250);
  return shot(page, name);
};
const job = (page, status) => page.locator(`[data-testid=ai-job]${status ? `[data-status=${status}]` : ''}`).first();
const openAi = async (page) => {
  if (!(await page.getByTestId('ai-panel').isVisible())) await page.getByTestId('ai-button').click();
  await expect(page.getByTestId('ai-panel')).toBeVisible();
};

test('phase 6 screenshots (test provider)', async ({ browser }) => {
  test.setTimeout(300_000);
  const owner = await createUser('olivia');
  const editor = await createUser('edgar');
  await addMember(owner, editor, 'editor');
  const boardId = await createBoard(owner, 'Q3 product retrospective');
  const a = await openBoard(browser, owner, boardId);
  const b = await openBoard(browser, editor, boardId);

  // ---- 01: the panel on an empty board ---------------------------------------------------------------------------------
  await openAi(a.page);
  await a.page.waitForTimeout(300);
  await shot(a.page, '01-ai-panel.png');
  await a.page.getByTestId('ai-close').click();

  // ---- 02: sticky notes selected, ready to cluster ----------------------------------------------------------------------
  const notes = ['Login API returns errors', 'Database queries are slow', 'Improve button colors', 'Improve mobile navigation', 'Add payment integration', 'Add chatbot support'];
  for (const [i, t] of notes.entries()) await addSticky(a.page, 130 + (i % 3) * 210, 150 + Math.floor(i / 3) * 210, t);
  await marquee(a.page, { x: 20, y: 40 }, { x: 760, y: 560 });
  await openAi(a.page);
  await expect(a.page.getByTestId('ai-cluster-count')).toHaveAttribute('data-count', '6');
  await a.page.waitForTimeout(300);
  await shot(a.page, '02-cluster-selection.png');

  // ---- 03: clustered ------------------------------------------------------------------------------------------------------
  await a.page.getByTestId('ai-cluster-button').click();
  await expect(job(a.page, 'succeeded')).toBeVisible({ timeout: 20_000 });
  await expectObjects(a.page, (l) => l.filter((o) => o.type === 'frame').length === 3);
  await a.page.getByTestId('ai-zoom').click();
  await a.page.waitForTimeout(500);
  await shotBoard(a.page, '03-clustered-sticky-notes.png');

  // ---- 09: undo (shown on the same activity list) is captured later; now the diagram ---------------------------------------------
  await a.page.getByTestId('ai-undo').click();
  await expect(job(a.page, 'succeeded')).toHaveAttribute('data-op-state', 'undone');
  await expectObjects(a.page, (l) => l.filter((o) => o.type === 'frame').length === 0);
  await a.page.waitForTimeout(400);
  await shot(a.page, '09-ai-undo.png');
  await a.page.getByTestId('ai-redo').click();
  await expect(job(a.page, 'succeeded')).toHaveAttribute('data-op-state', 'applied');
  await expectObjects(a.page, (l) => l.filter((o) => o.type === 'frame').length === 3);

  // ---- 04 / 05: diagram on a fresh board -----------------------------------------------------------------------------------------
  const board2 = await createBoard(owner, 'URL shortener design');
  await a.page.goto(`/board/${board2}`);
  await expect(a.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  await openAi(a.page);
  await a.page.getByTestId('ai-diagram-prompt').fill('Draw the architecture of a URL shortener including client, API service, cache and database.');
  await a.page.waitForTimeout(200);
  await shot(a.page, '04-diagram-prompt.png');
  await a.page.getByTestId('ai-diagram-button').click();
  await expect(job(a.page, 'succeeded')).toBeVisible({ timeout: 20_000 });
  await expectObjects(a.page, (l) => l.length === 8);
  await a.page.getByTestId('ai-zoom').click();
  await a.page.waitForTimeout(500);
  await shotBoard(a.page, '05-url-shortener-architecture.png');

  // ---- 07: real stages of a running job (panel only). It runs on its own board with a held job and is cancelled afterwards, so the
  //          test-only hold marker never ends up in a summary.
  const held = await createBoard(owner, 'Planning meeting (held job)');
  const d = await openBoard(browser, owner, held);
  await addSticky(d.page, 150, 150, 'Roadmap planning [[slow:8000]]');
  await expectSaved(d.page);
  await openAi(d.page);
  await d.page.getByTestId('ai-summary-button').click();
  await expect(d.page.getByTestId('ai-stages')).toHaveAttribute('data-stage', 'generating', { timeout: 15_000 });
  await d.page.waitForTimeout(400);
  await shot(d.page, '07-ai-progress.png', { clip: await d.page.getByTestId('ai-panel').boundingBox() });
  await d.page.getByTestId('ai-cancel').click();
  await expect(d.page.locator('[data-testid=ai-job][data-status=canceled]')).toBeVisible({ timeout: 15_000 });
  await d.context.close();

  const board3 = await createBoard(owner, 'Planning meeting');
  const c = await openBoard(browser, owner, board3);
  const meeting = ['Q3 roadmap planning meeting', 'We decided to ship the mobile redesign in September', 'Decision: keep the free tier for small teams', 'Action: Priya will draft the pricing page copy', 'Action: Marco will benchmark the search API', 'Open question: should we localise to German first?', 'Customers asked for dark mode', 'Support tickets about login are down 20 percent'];
  for (const [i, t] of meeting.entries()) await addSticky(c.page, 120 + (i % 4) * 190, 140 + Math.floor(i / 4) * 200, t);
  await expectSaved(c.page);
  await openAi(c.page);
  await c.page.getByTestId('ai-summary-button').click();

  // ---- 06: the summary on the board ----------------------------------------------------------------------------------------------------------
  await expect(job(c.page, 'succeeded')).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await objectsOf(c.page)).some((o) => o.text === 'Board Summary')).toBe(true);
  await c.page.getByTestId('ai-zoom').click();
  await c.page.waitForTimeout(600);
  await shotBoard(c.page, '06-board-summary.png');

  // ---- 08: activity history: done, undone and failed jobs side by side ----------------------------------------------------------------------
  await c.page.getByTestId('ai-undo').click();
  await expect(job(c.page, 'succeeded')).toHaveAttribute('data-op-state', 'undone');
  await c.page.getByTestId('ai-diagram-prompt').fill('Draw a deployment pipeline [[bad-json]]');
  await c.page.getByTestId('ai-diagram-button').click();
  await expect(c.page.locator('[data-testid=ai-job][data-status=failed]')).toBeVisible({ timeout: 20_000 });
  await c.page.getByTestId('ai-diagram-prompt').fill('Draw a CI/CD pipeline from commit to production');
  await c.page.getByTestId('ai-diagram-button').click();
  await expect(c.page.locator('[data-testid=ai-job][data-type=diagram][data-status=succeeded]')).toBeVisible({ timeout: 20_000 });
  await c.page.waitForTimeout(400);
  await shot(c.page, '08-ai-history.png', { clip: await c.page.getByTestId('ai-panel').boundingBox() });

  // ---- 10: two browsers: the AI result appears for the second user too ----------------------------------------------------------------------
  await b.page.goto(`/board/${boardId}`);
  await expect(b.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  await a.page.goto(`/board/${boardId}`);
  await expect(a.page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  await openAi(a.page);
  await a.page.getByTestId('ai-diagram-prompt').fill('Design an e-commerce backend');
  await a.page.getByTestId('ai-diagram-button').click();
  await expect(job(a.page, 'succeeded')).toBeVisible({ timeout: 20_000 });
  await expectObjects(b.page, (l) => l.some((o) => o.text === 'Order Service'), { timeout: 15_000 });
  await a.page.getByTestId('ai-close').click();
  await a.page.getByTestId('zoom-fit').click();
  await b.page.getByTestId('zoom-fit').click();
  await a.page.waitForTimeout(600);
  const left = (await shot(a.page, '.tmp-left.png')) && fs.readFileSync(path.join(OUT, '.tmp-left.png'));
  const right = (await shot(b.page, '.tmp-right.png')) && fs.readFileSync(path.join(OUT, '.tmp-right.png'));
  const composite = await browser.newPage({ viewport: { width: 2580, height: 780 } });
  await composite.setContent(`<body style="margin:0;background:#e2e8f0;font-family:Inter,Segoe UI,sans-serif"><div style="display:flex;gap:20px;padding:20px"><figure style="margin:0"><figcaption style="padding:0 0 8px;font-weight:600;color:#334155">Olivia (owner): asked Mirro AI for a diagram</figcaption><img style="width:1260px;border:1px solid #94a3b8" src="data:image/png;base64,${left.toString('base64')}"></figure><figure style="margin:0"><figcaption style="padding:0 0 8px;font-weight:600;color:#334155">Edgar (editor, second browser): the same shapes and connectors, live</figcaption><img style="width:1260px;border:1px solid #94a3b8" src="data:image/png;base64,${right.toString('base64')}"></figure></div></body>`);
  await shot(composite, '10-two-browser-ai-sync.png', { fullPage: true });
  fs.rmSync(path.join(OUT, '.tmp-left.png'));
  fs.rmSync(path.join(OUT, '.tmp-right.png'));
  await composite.close();

  fs.writeFileSync(
    path.join(OUT, 'README.md'),
    `# Phase 6 screenshots (Mirro AI)

**Every image in this folder was produced with the deterministic TEST provider** (the worker's \`TestProvider\`, only available under \`NODE_ENV=test\`), by \`tests/e2e/specs/phase6-screenshots.spec.js\`. Automated tests never call Gemini.

What the **real Gemini** runs did (two of three succeeded, one timed out; synthetic content, no screenshots because the three-request budget had no room for demonstration runs) is in [\`docs/ai-live-smoke.json\`](../../ai-live-smoke.json) and \`docs/AI_FACILITATOR.md\`.

| File | Shows |
|---|---|
| 01-ai-panel.png | The Mirro AI panel: three actions, example prompts, privacy notice, quota line |
| 02-cluster-selection.png | Six sticky notes selected; the panel counts them and enables Cluster |
| 03-clustered-sticky-notes.png | The result: three labelled pastel frames, notes moved in, original text kept (after Zoom to result) |
| 04-diagram-prompt.png | A diagram description typed into the panel |
| 05-url-shortener-architecture.png | The generated diagram: native shapes, anchored connectors, laid out by Dagre |
| 06-board-summary.png | The Board Summary frame: summary, key points, decisions, one sticky per action item |
| 07-ai-progress.png | A running job: the real stages (Queued, Reading board, Generating, Validating, Applying) |
| 08-ai-history.png | Recent AI activity: a finished-then-undone summary, a failed job with its reason, a finished diagram |
| 09-ai-undo.png | After Undo AI: the board is back to the six original notes; the job shows Undone and offers Redo AI |
| 10-two-browser-ai-sync.png | Two browsers: the diagram one user asked for appears for the other |

No API keys, tokens, invitation links or passwords appear in the images.
`,
  );
  await a.context.close();
  await b.context.close();
  await c.context.close();
});
