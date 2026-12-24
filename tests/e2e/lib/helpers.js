import crypto from 'node:crypto';
import { expect } from '@playwright/test';

export const RUN = process.env.MIRRO_E2E_RUN;
export const PASSWORD = 'e2e-password-123';
export const API = process.env.E2E_API_URL ?? 'http://localhost:5100';
export const SUPERVISOR = process.env.E2E_SUPERVISOR_URL ?? 'http://127.0.0.1:5199';
const WS_PORT = new URL(process.env.E2E_WS_URL ?? 'ws://localhost:5101/ws').port;

export const email = (label) => `${label}-${crypto.randomBytes(3).toString('hex')}@e2e-${RUN}.test.mirro.invalid`;

async function apiCall(method, path, { token, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-requested-with': 'mirro', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return json;
}

/** Create an account through the API (fast); sign in with signIn(). Returns what tests need to build fixtures. */
export async function createUser(label) {
  const mail = email(label);
  const data = await apiCall('POST', '/api/auth/register', { body: { name: `E2E ${label}`, email: mail, password: PASSWORD } });
  return { label, email: mail, id: data.user.id, token: data.accessToken, workspaceId: data.workspaceId };
}

export async function createBoard(owner, title = 'E2E board') {
  const data = await apiCall('POST', `/api/workspaces/${owner.workspaceId}/boards`, { token: owner.token, body: { title } });
  return data.board.id;
}

export const addMember = (owner, member, role) => apiCall('POST', `/api/workspaces/${owner.workspaceId}/members`, { token: owner.token, body: { email: member.email, role } });
export const setWorkspaceRole = (owner, member, role) => apiCall('PATCH', `/api/workspaces/${owner.workspaceId}/members/${member.id}`, { token: owner.token, body: { role } });
export const removeWorkspaceMember = (owner, member) => apiCall('DELETE', `/api/workspaces/${owner.workspaceId}/members/${member.id}`, { token: owner.token });
export const deleteBoard = (owner, boardId) => apiCall('DELETE', `/api/boards/${boardId}`, { token: owner.token });
export const apiLogin = async (user) => (await apiCall('POST', '/api/auth/login', { body: { email: user.email, password: PASSWORD } })).accessToken;

/**
 * Sign in through the real login form.
 * The wait is condition based: it waits for the login response and then for the dashboard heading, each with its OWN 20 s limit (not a
 * change of the global expect timeout), because a CPU-starved machine (six browsers, a build, a suspended laptop) can need more than the
 * default 5 s for a sign-in. When it still fails, the error says what actually happened (HTTP status of the login, URL, visible alerts)
 * so a real application failure is never hidden behind "element not found". E2E_TIMING=1 prints how long each sign-in took.
 */
export async function signIn(page, user, { timeout = 20_000 } = {}) {
  const started = Date.now();
  await page.goto('/login');
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  const login = page.waitForResponse((r) => r.url().includes('/api/auth/login') && r.request().method() === 'POST', { timeout }).catch(() => null);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const response = await login;
  try {
    await expect(page.getByRole('heading', { name: /workspace/ }).first()).toBeVisible({ timeout });
  } catch (err) {
    const alerts = await page.getByRole('alert').allTextContents().catch(() => []);
    throw new Error(`sign-in did not reach the dashboard after ${Date.now() - started} ms: login response ${response?.status() ?? 'none'}, page ${new URL(page.url()).pathname}, alerts ${JSON.stringify(alerts)}; ${String(err.message).split('\n')[0]}`);
  }
  if (process.env.E2E_TIMING === '1') console.log(`[signin] ${Date.now() - started} ms (login response ${response?.status() ?? 'none'})`);
}

/** A fresh browser context (own cookies, own IndexedDB) with the user signed in and the board open and synchronised. */
export async function openBoard(browser, user, boardId, { signedIn = false, waitSaved = true } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  if (!signedIn) await signIn(page, user);
  await page.goto(`/board/${boardId}`);
  await expect(page.getByTestId('canvas-container')).toBeVisible();
  if (waitSaved) await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  return { context, page };
}

// ---- reading state (read-only inspection hook) -----------------------------------------------------------------

export const boardState = (page) => page.evaluate(() => window.__mirro?.board?.() ?? null);
export const objectsOf = async (page) => (await boardState(page))?.objects ?? [];
export const saveState = (page) => page.getByTestId('save-status').getAttribute('data-state');

/** Poll the board's objects until `predicate(objects)` is true. */
export const expectObjects = (page, predicate, { timeout = 10_000, message = 'board objects' } = {}) =>
  expect.poll(async () => predicate(await objectsOf(page)), { timeout, message }).toBe(true);

export const expectSaved = (page, timeout = 10_000) => expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout });

// ---- driving the canvas with real mouse and keyboard --------------------------------------------------------------

export async function canvasBox(page) {
  const box = await page.getByTestId('canvas-container').boundingBox();
  if (!box) throw new Error('canvas not visible');
  return box;
}

/** Screen position of canvas pixel (x, y) (initially world coordinates equal canvas pixels). */
export async function at(page, x, y) {
  const b = await canvasBox(page);
  return { x: b.x + x, y: b.y + y };
}

export async function clickCanvas(page, x, y, options) {
  const p = await at(page, x, y);
  await page.mouse.click(p.x, p.y, options);
}

export async function dragCanvas(page, from, to, { steps = 8 } = {}) {
  const a = await at(page, from.x, from.y);
  const b = await at(page, to.x, to.y);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps });
  await page.mouse.up();
}

export const pickTool = (page, tool) => page.getByTestId(`tool-${tool}`).click();

/** Place a sticky note with the sticky tool, type its text, and leave the editor. Returns the new object's id. */
export async function addSticky(page, x, y, text) {
  const before = new Set((await objectsOf(page)).map((o) => o.id));
  await pickTool(page, 'sticky');
  await clickCanvas(page, x, y);
  await expect(page.getByTestId('text-editor')).toBeFocused();
  if (text) await page.keyboard.type(text);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('text-editor')).toHaveCount(0);
  let id;
  await expect
    .poll(async () => {
      id = (await objectsOf(page)).find((o) => !before.has(o.id))?.id;
      return Boolean(id);
    })
    .toBe(true);
  return id;
}

export async function addRect(page, from, to) {
  const before = new Set((await objectsOf(page)).map((o) => o.id));
  await pickTool(page, 'rect');
  if (to) await dragCanvas(page, from, to);
  else await clickCanvas(page, from.x, from.y);
  let id;
  await expect
    .poll(async () => {
      id = (await objectsOf(page)).find((o) => !before.has(o.id))?.id;
      return Boolean(id);
    })
    .toBe(true);
  return id;
}

export const objectById = async (page, id) => (await objectsOf(page)).find((o) => o.id === id);

// ---- controlling the realtime service ---------------------------------------------------------------------------

export const realtime = {
  stop: () => fetch(`${SUPERVISOR}/realtime/stop`, { method: 'POST' }).then((r) => r.json()),
  start: () => fetch(`${SUPERVISOR}/realtime/start`, { method: 'POST' }).then((r) => r.json()),
  restart: () => fetch(`${SUPERVISOR}/realtime/restart`, { method: 'POST' }).then((r) => r.json()),
};

// ---- more shared helpers ------------------------------------------------------------------------------------------

export const viewportOf = async (page) => (await boardState(page)).viewport;
export const screenOfWorld = async (page, wx, wy) => {
  const vp = await viewportOf(page);
  return { x: wx * vp.scale + vp.x, y: wy * vp.scale + vp.y };
};

/** Click or drag at a WORLD position (works at any pan/zoom). */
export async function worldPoint(page, wx, wy) {
  const s = await screenOfWorld(page, wx, wy);
  return at(page, s.x, s.y);
}

export const socketCount = (page) => page.evaluate((port) => ({ created: window.__mirro.sockets.created, open: window.__mirro.sockets.open, urls: window.__mirro.sockets.urls.filter((u) => u.includes(`:${port}`)) }), WS_PORT);

export async function logOutUi(page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await expect(page).toHaveURL(/\/login/);
}

export const idbNames = (page) => page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).filter(Boolean));

/** Compare boards in a stable form (ids, type, geometry, text). */
export const fingerprint = (objects) => JSON.stringify([...objects].map((o) => [o.id, o.type, o.x, o.y, o.w, o.h, o.text]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));

// ---- evaluation API (company contract) ------------------------------------------------------------------------------

/** POST /api/eval/session */
export async function newEvalSession() {
  const res = await fetch(`${API}/api/eval/session`, { method: 'POST' });
  if (res.status !== 200) throw new Error(`eval session failed: ${res.status}`);
  return res.json();
}

/** One REST call with a Bearer token; returns { status, body }. */
export async function rest(token, method, path, body) {
  const res = await fetch(`${API}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

export const restObjects = async (session, token = session.viewer_token) => (await rest(token, 'GET', `/api/boards/${session.board_id}/objects`)).body.objects;

/** Open the evaluation board the way the company's browser would: one URL with the token in the fragment. */
export async function openEvalBoard(browser, session, role = 'owner', { context } = {}) {
  const ctx = context ?? (await browser.newContext());
  const page = await ctx.newPage();
  await page.goto(`/board/${session.board_id}#eval_token=${session[`${role}_token`]}`);
  await expect(page.getByTestId('canvas-container')).toBeVisible();
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', { timeout: 20_000 });
  return { context: ctx, page };
}

// ---- Phase 4: editing tools ------------------------------------------------------------------------------------------

export const selectedIdsOf = async (page) => (await boardState(page)).selectedIds;
export const expectSelected = (page, ids) => expect.poll(async () => [...(await selectedIdsOf(page))].sort(), { message: 'selection' }).toEqual([...ids].sort());
export const press = (page, combo) => page.keyboard.press(combo);

/** Click a world point (any pan or zoom). */
export async function clickWorld(page, wx, wy, { modifiers = [], ...options } = {}) {
  const p = await worldPoint(page, wx, wy);
  for (const k of modifiers) await page.keyboard.down(k); // mouse.click has no `modifiers` option, so hold the keys ourselves
  await page.mouse.click(p.x, p.y, options);
  for (const k of modifiers) await page.keyboard.up(k);
}

/** Drag between two WORLD points with the real mouse. `hold` keys (for example 'Shift') are pressed around the drag. */
export async function dragWorld(page, from, to, { steps = 8, hold = [], pauseMs = 0 } = {}) {
  const a = await worldPoint(page, from.x, from.y);
  const b = await worldPoint(page, to.x, to.y);
  for (const k of hold) await page.keyboard.down(k);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(a.x + ((b.x - a.x) * i) / steps, a.y + ((b.y - a.y) * i) / steps);
    if (pauseMs) await page.waitForTimeout(pauseMs);
  }
  await page.mouse.up();
  for (const k of hold) await page.keyboard.up(k);
}

/** Draw a shape with a tool (rect, ellipse) by dragging; returns the new object's id. */
export async function drawShape(page, tool, from, to, options) {
  const before = new Set((await objectsOf(page)).map((o) => o.id));
  await pickTool(page, tool);
  if (to) await dragWorld(page, from, to, options);
  else await clickWorld(page, from.x, from.y);
  let id;
  await expect.poll(async () => (id = (await objectsOf(page)).find((o) => !before.has(o.id))?.id) !== undefined).toBe(true);
  return id;
}

export async function addText(page, wx, wy, text) {
  const before = new Set((await objectsOf(page)).map((o) => o.id));
  await pickTool(page, 'text');
  await clickWorld(page, wx, wy);
  await expect(page.getByTestId('text-editor')).toBeFocused();
  if (text) await page.keyboard.type(text);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('text-editor')).toHaveCount(0);
  if (!text) return null;
  let id;
  await expect.poll(async () => (id = (await objectsOf(page)).find((o) => !before.has(o.id))?.id) !== undefined).toBe(true);
  return id;
}

/** Draw a connector with the connector tool between two world points; returns the new id. */
export async function drawConnector(page, from, to) {
  const before = new Set((await objectsOf(page)).map((o) => o.id));
  await pickTool(page, 'connector');
  await dragWorld(page, from, to);
  let id;
  await expect.poll(async () => (id = (await objectsOf(page)).find((o) => !before.has(o.id))?.id) !== undefined).toBe(true);
  return id;
}

/** Drag a resize handle ('nw' ... 'w') of the selected object by a delta in WORLD units. */
export async function dragHandle(page, id, handle, dx, dy, options) {
  const o = await objectById(page, id);
  const pts = { nw: [o.x, o.y], n: [o.x + o.w / 2, o.y], ne: [o.x + o.w, o.y], e: [o.x + o.w, o.y + o.h / 2], se: [o.x + o.w, o.y + o.h], s: [o.x + o.w / 2, o.y + o.h], sw: [o.x, o.y + o.h], w: [o.x, o.y + o.h / 2] };
  const [hx, hy] = pts[handle];
  await dragWorld(page, { x: hx, y: hy }, { x: hx + dx, y: hy + dy }, options);
}

export async function marquee(page, from, to, options) {
  await pickTool(page, 'select');
  await dragWorld(page, from, to, options);
}

export const ctx = (page, testId) => page.getByTestId(testId);
export const undo = (page) => page.getByTestId('undo').click();
export const redo = (page) => page.getByTestId('redo').click();
export const objectCount = async (page) => (await objectsOf(page)).length;

// ---- Phase 5: presence and frames ------------------------------------------------------------------------------------------

export const presenceOf = (page) => page.evaluate(() => window.__mirro?.presence?.() ?? null);
export const remoteCursors = (page) => page.getByTestId('remote-cursor');

/** The on-screen position (page coordinates, top-left of the pointer) of a remote cursor element. */
export async function cursorScreenPos(page, name) {
  return page.evaluate((n) => {
    const el = [...document.querySelectorAll('[data-testid=remote-cursor]')].find((e) => e.dataset.userName === n);
    if (!el) return null;
    const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
    const box = document.querySelector('[data-testid=canvas-container]').getBoundingClientRect();
    return { x: m.m41 + box.left, y: m.m42 + box.top };
  }, name);
}

/** A point on a frame's LEFT border (a quarter down: the middle holds the resize handle) (the contextual toolbar of a selected child sits above the frame). */
export const frameGrab = (f) => ({ x: f.x, y: f.y + f.h / 4 });

/** Select a frame by clicking its border (the body of a frame does not catch clicks). */
export async function clickFrame(page, id, options) {
  const f = await objectById(page, id);
  const g = frameGrab(f);
  await clickWorld(page, g.x, g.y, options);
}

export const childrenOfFrame = async (page, frameId) => (await objectsOf(page)).filter((o) => o.parentId === frameId).map((o) => o.id).sort();
