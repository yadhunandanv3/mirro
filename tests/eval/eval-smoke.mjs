// Evaluation smoke test: the company's four hooks, end to end, with a clear PASS/FAIL summary.
//
//   npm run test:eval                                  starts its OWN isolated stack (Express + realtime on random ports,
//                                                      EVAL_ENABLED=true, database mirro_test_db) and removes what it created
//   npm run test:eval -- --base-url https://host       tests an already running deployment instead (EVAL_BASE_URL also works)
//
// It only ever uses sessions it creates itself, never touches real user boards and never prints a full token.
import process from 'node:process';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const externalBase = (flag('--base-url') ?? process.env.EVAL_BASE_URL ?? '').replace(/\/+$/, '');
const CONCURRENCY = Number(flag('--concurrency') ?? 60);

const results = [];
const mask = (t) => (typeof t === 'string' && t.length > 14 ? `${t.slice(0, 6)}...${t.slice(-4)}` : '***');
const redact = (text) => String(text).replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, (m) => mask(m));

async function check(name, fn) {
  const started = performance.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: performance.now() - started });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, ms: performance.now() - started, error: redact(err?.message ?? err) });
    console.log(`  FAIL  ${name}\n        ${redact(err?.message ?? err)}`);
  }
}
function expect(cond, message) {
  if (!cond) throw new Error(message);
}
const same = (a, b, what) => expect(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

async function main() {
  let base = externalBase;
  let stop = async () => {};
  const boardIds = [];
  let cleanup = async () => {};

  if (!base) {
    const { startApi, cleanupEvalSessions, cleanupTestData } = await import('../helpers/api.js');
    const { startRealtime } = await import('../helpers/realtime.js');
    const rt = await startRealtime({ env: { EVAL_ENABLED: 'true' } });
    const api = await startApi({ env: { EVAL_ENABLED: 'true', REALTIME_INTERNAL_URL: rt.httpUrl }, rateLimit: true });
    base = api.base;
    console.log(`Isolated stack: Express ${base}, realtime ${rt.httpUrl}, database mirro_test_db (rate limiters ON)`);
    cleanup = async () => {
      await cleanupEvalSessions(rt.pool, boardIds);
      await cleanupTestData(rt.pool);
    };
    stop = async () => {
      await api.close();
      await rt.stop().catch(() => {});
      await rt.end();
    };
  } else {
    console.log(`Target: ${base} (external; the evaluation sessions it creates are left in place)`);
  }

  const call = async (token, method, path, body) => {
    const t0 = performance.now();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, body: json, ms: performance.now() - t0 };
  };
  const newSession = async () => {
    const r = await call(null, 'POST', '/api/eval/session');
    expect(r.status === 200, `POST /api/eval/session returned ${r.status}, expected 200 (is EVAL_ENABLED=true?)`);
    boardIds.push(r.body.board_id);
    return { ...r.body, path: `/api/boards/${r.body.board_id}/objects` };
  };
  const roles = (s) => ({ owner: s.owner_token, editor: s.editor_token, commenter: s.commenter_token, viewer: s.viewer_token });

  console.log('\nEvaluation contract');
  const s = await newSession();
  const tokens = roles(s);
  console.log(`  session: board ${s.board_id}, tokens ${Object.values(tokens).map(mask).join(' ')}`);

  await check('POST /api/eval/session returns 200 with exactly the five keys', async () => {
    same(Object.keys(s).filter((k) => k !== 'path').sort(), ['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token'], 'keys');
    expect(Object.values(tokens).every((t) => typeof t === 'string' && t.length > 20), 'tokens must be non-empty strings');
    expect(new Set(Object.values(tokens)).size === 4, 'the four tokens must be distinct');
  });

  await check('a new board is empty: GET returns {"objects": []}', async () => {
    const r = await call(tokens.viewer, 'GET', s.path);
    expect(r.status === 200, `status ${r.status}`);
    same(r.body, { objects: [] }, 'body');
  });

  const created = {};
  await check('owner and editor can create; the response is 200 with exactly {id}', async () => {
    for (const who of ['owner', 'editor']) {
      const r = await call(tokens[who], 'POST', s.path, { type: 'sticky', x: 100, y: 200, w: 180, h: 180, text: `hello from ${who}` });
      expect(r.status === 200, `${who} POST status ${r.status}`);
      same(Object.keys(r.body), ['id'], 'response keys');
      created[who] = r.body.id;
    }
    expect(created.owner !== created.editor, 'ids must be unique');
  });

  await check('commenter and viewer cannot create or patch (403)', async () => {
    for (const who of ['commenter', 'viewer']) {
      const post = await call(tokens[who], 'POST', s.path, { type: 'sticky', x: 1, y: 1, text: 'nope' });
      expect(post.status === 403, `${who} POST status ${post.status}`);
      const patch = await call(tokens[who], 'PATCH', `${s.path}/${created.owner}`, { x: 1 });
      expect(patch.status === 403, `${who} PATCH status ${patch.status}`);
    }
  });

  await check('all four roles can read the objects', async () => {
    for (const [who, token] of Object.entries(tokens)) {
      const r = await call(token, 'GET', s.path);
      expect(r.status === 200 && r.body.objects.length === 2, `${who} GET status ${r.status}`);
      for (const o of r.body.objects) for (const k of ['id', 'type', 'x', 'y', 'w', 'h', 'text']) expect(k in o, `${who}: object has no "${k}"`);
    }
  });

  await check('PATCH is partial: omitted fields are preserved; owner and editor succeed', async () => {
    const id = created.owner;
    const a = await call(tokens.owner, 'PATCH', `${s.path}/${id}`, { x: 500, y: 300 });
    expect(a.status === 200, `status ${a.status}`);
    expect(a.body.x === 500 && a.body.y === 300 && a.body.w === 180 && a.body.h === 180 && a.body.text === 'hello from owner', `after move: ${JSON.stringify(a.body)}`);
    const b = await call(tokens.editor, 'PATCH', `${s.path}/${id}`, { text: 'Updated note' });
    expect(b.status === 200 && b.body.text === 'Updated note' && b.body.x === 500, `after text: ${JSON.stringify(b.body)}`);
    const c = await call(tokens.owner, 'PATCH', `${s.path}/${id}`, { w: 250, h: 180 });
    expect(c.status === 200 && c.body.w === 250 && c.body.text === 'Updated note' && c.body.y === 300, `after resize: ${JSON.stringify(c.body)}`);
    expect(c.body.id === id && c.body.type === 'sticky', 'identity and type are unchanged');
  });

  await check('all six object types round-trip; decimals and negative numbers survive', async () => {
    const types = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'];
    const made = new Map();
    for (const [i, type] of types.entries()) {
      const input = { type, x: -10.5 - i, y: 0.125 + i, w: type === 'connector' ? -80.5 : 100.25, h: type === 'connector' ? -20 : 40.75, text: `a ${type}` };
      const r = await call(tokens.owner, 'POST', s.path, input);
      expect(r.status === 200, `${type} POST status ${r.status}`);
      made.set(r.body.id, input);
    }
    const list = (await call(tokens.commenter, 'GET', s.path)).body.objects;
    for (const [id, input] of made) {
      const o = list.find((x) => x.id === id);
      expect(o, `${input.type} not found in GET`);
      for (const k of ['type', 'x', 'y', 'w', 'h', 'text']) expect(o[k] === input[k], `${input.type}.${k}: expected ${input[k]}, got ${o[k]}`);
    }
  });

  await check('errors: 401 (none, bad), 400 (bad type), 404 (missing object), 403 (other board)', async () => {
    expect((await call(null, 'GET', s.path)).status === 401, 'no token should be 401');
    expect((await call('garbage', 'GET', s.path)).status === 401, 'bad token should be 401');
    const bad = await call(tokens.owner, 'POST', s.path, { type: 'hexagon', x: 1, y: 1 });
    expect(bad.status === 400 && bad.body?.error?.code, `invalid type: ${bad.status} ${JSON.stringify(bad.body)}`);
    expect((await call(tokens.owner, 'PATCH', `${s.path}/no-such-object`, { x: 1 })).status === 404, 'missing object should be 404');
    const other = await newSession();
    expect((await call(other.owner_token, 'GET', s.path)).status === 403, 'another session must get 403');
    expect((await call(tokens.owner, 'GET', `/api/boards/${other.board_id}/objects`)).status === 403, 'cross-board read must get 403');
  });

  console.log('\nConcurrency');
  let concurrentCreate;
  await check(`${CONCURRENCY} concurrent creations (owner and editor alternating): none lost, ids unique`, async () => {
    const c = await newSession();
    const started = performance.now();
    const rs = await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => call(i % 2 ? c.editor_token : c.owner_token, 'POST', c.path, { type: 'rect', x: i, y: i, w: 10, h: 10, text: `n${i}` })));
    const ms = performance.now() - started;
    const bad = rs.filter((r) => r.status !== 200);
    expect(bad.length === 0, `${bad.length} failed: statuses ${[...new Set(bad.map((r) => r.status))]}`);
    expect(new Set(rs.map((r) => r.body.id)).size === CONCURRENCY, 'duplicate ids');
    const list = (await call(c.viewer_token, 'GET', c.path)).body.objects;
    expect(list.length === CONCURRENCY, `GET returned ${list.length} objects, expected ${CONCURRENCY}`);
    const lat = rs.map((r) => r.ms).sort((a, b) => a - b);
    concurrentCreate = { requests: CONCURRENCY, totalMs: Math.round(ms), p50: Math.round(lat[Math.floor(lat.length / 2)]), max: Math.round(lat.at(-1)) };
  });

  await check('concurrent PATCHes of different fields of one object all survive', async () => {
    const c = await newSession();
    const { id } = (await call(c.owner_token, 'POST', c.path, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'start' })).body;
    const rs = await Promise.all([
      call(c.owner_token, 'PATCH', `${c.path}/${id}`, { x: 11 }),
      call(c.editor_token, 'PATCH', `${c.path}/${id}`, { y: 22 }),
      call(c.owner_token, 'PATCH', `${c.path}/${id}`, { text: 'three' }),
      call(c.editor_token, 'PATCH', `${c.path}/${id}`, { w: 44, h: 55 }),
    ]);
    expect(rs.every((r) => r.status === 200), `statuses ${rs.map((r) => r.status)}`);
    const o = (await call(c.viewer_token, 'GET', c.path)).body.objects.find((x) => x.id === id);
    expect(o.x === 11 && o.y === 22 && o.text === 'three' && o.w === 44 && o.h === 55, `final object ${JSON.stringify(o)}`);
  });

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed} of ${results.length} checks passed${concurrentCreate ? `  (${concurrentCreate.requests} concurrent creates in ${concurrentCreate.totalMs} ms, p50 ${concurrentCreate.p50} ms, max ${concurrentCreate.max} ms)` : ''}`);
  await cleanup().catch((e) => console.log(`cleanup problem: ${redact(e.message)}`));
  await stop();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.log(`FAIL: the evaluation smoke test could not run: ${redact(err?.stack ?? err)}`);
  process.exit(2);
});
