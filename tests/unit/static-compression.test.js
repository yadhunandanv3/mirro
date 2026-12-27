import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chooseEncoding, compressedStatic } from '../../server/src/lib/staticCompression.js';

const JS = `export const x = "${'abcdefghij'.repeat(400)}";\n`;
let dir; let server; let port; let mw;

function get(p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirro-static-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'app-abc.js'), JS);
  fs.writeFileSync(path.join(dir, 'assets', 'tiny.js'), 'x=1');
  fs.writeFileSync(path.join(dir, 'assets', 'logo.png'), Buffer.alloc(5000, 1));
  fs.writeFileSync(path.join(dir, 'index.html'), `<html><body>${'<p>hello</p>'.repeat(200)}</body></html>`);
  fs.mkdirSync(path.join(dir, 'api'));
  fs.writeFileSync(path.join(dir, 'api', 'secret.json'), JSON.stringify({ a: 'x'.repeat(2000) }));
  fs.writeFileSync(path.join(path.dirname(dir), 'mirro-outside.js'), JS);
  const root = path.resolve(dir);
  const app = express();
  mw = compressedStatic(root, { cacheControl: (f) => (f.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600') });
  app.use(mw);
  app.use(express.static(root, { index: false }));
  app.get('/api/me', (req, res) => res.json({ user: 'private', pad: 'y'.repeat(3000) })); // a dynamic, authenticated-style response
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(root, 'index.html'), { headers: { 'Cache-Control': 'no-cache' } }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
afterAll(() => { server?.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(path.join(path.dirname(dir), 'mirro-outside.js'), { force: true }); });

describe('chooseEncoding', () => {
  it.each([
    ['br, gzip', 'br'], ['gzip, deflate, br', 'br'], ['gzip', 'gzip'], ['gzip;q=0.5, br;q=0.1', 'br'],
    ['br;q=0, gzip', 'gzip'], ['br;q=0, gzip;q=0', null], ['identity', null], ['', null], [undefined, null],
    ['*', 'br'], ['*;q=0', null], ['br;q=0, *', 'gzip'], ['BR , GZIP', 'br'], ['gzip;q=abc', null],
  ])('%s -> %s', (h, want) => expect(chooseEncoding(h)).toBe(want));
});

describe('static compression middleware', () => {
  it('Brotli when accepted: right headers, type, length and a body that decodes to the original', async () => {
    const r = await get('/assets/app-abc.js', { headers: { 'accept-encoding': 'gzip, br' } });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('br');
    expect(r.headers.vary).toMatch(/Accept-Encoding/i);
    expect(r.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(Number(r.headers['content-length'])).toBe(r.body.length);
    expect(r.body.length).toBeLessThan(Buffer.byteLength(JS) / 5);
    expect(zlib.brotliDecompressSync(r.body).toString()).toBe(JS);
    expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });
  it('gzip when only gzip is accepted, and when br is refused with q=0', async () => {
    for (const ae of ['gzip', 'br;q=0, gzip;q=0.8']) {
      const r = await get('/assets/app-abc.js', { headers: { 'accept-encoding': ae } });
      expect(r.headers['content-encoding']).toBe('gzip');
      expect(zlib.gunzipSync(r.body).toString()).toBe(JS);
    }
  });
  it('falls back to the uncompressed file when nothing usable is accepted (identity, q=0, no header)', async () => {
    for (const ae of ['identity', 'br;q=0, gzip;q=0', undefined]) {
      const r = await get('/assets/app-abc.js', { headers: ae === undefined ? {} : { 'accept-encoding': ae } });
      expect(r.status).toBe(200);
      expect(r.headers['content-encoding']).toBeUndefined();
      expect(r.body.toString()).toBe(JS);
    }
  });
  it('HEAD has the same headers and length as GET and no body', async () => {
    const g = await get('/assets/app-abc.js', { headers: { 'accept-encoding': 'br' } });
    const h = await get('/assets/app-abc.js', { method: 'HEAD', headers: { 'accept-encoding': 'br' } });
    expect(h.status).toBe(200);
    expect(h.body.length).toBe(0);
    expect(h.headers['content-length']).toBe(g.headers['content-length']);
    expect(h.headers['content-encoding']).toBe('br');
    expect(h.headers.etag).toBe(g.headers.etag);
  });
  it('conditional requests: 304 for a matching ETag or an unchanged date, 200 for another coding or a stale ETag', async () => {
    const first = await get('/assets/app-abc.js', { headers: { 'accept-encoding': 'br' } });
    const etag = first.headers.etag;
    expect(etag).toBeTruthy();
    const a = await get('/assets/app-abc.js', { headers: { 'accept-encoding': 'br', 'if-none-match': etag } });
    expect(a.status).toBe(304); expect(a.body.length).toBe(0);
    const b = await get('/assets/app-abc.js', { headers: { 'accept-encoding': 'br', 'if-modified-since': first.headers['last-modified'] } });
    expect(b.status).toBe(304);
    const c = await get('/assets/app-abc.js', { headers: { 'accept-encoding': 'gzip', 'if-none-match': etag } });
    expect(c.status).toBe(200); expect(c.headers['content-encoding']).toBe('gzip'); // the ETag differs per coding
    const d = await get('/assets/app-abc.js', { headers: { 'accept-encoding': 'br', 'if-none-match': '"nope"' } });
    expect(d.status).toBe(200);
  });
  it('leaves small files, other types and missing files to the normal handlers', async () => {
    expect((await get('/assets/tiny.js', { headers: { 'accept-encoding': 'br' } })).headers['content-encoding']).toBeUndefined();
    const png = await get('/assets/logo.png', { headers: { 'accept-encoding': 'br' } });
    expect(png.status).toBe(200); expect(png.headers['content-encoding']).toBeUndefined();
    const miss = await get('/assets/missing-123.js', { headers: { 'accept-encoding': 'br' } });
    expect(miss.status).toBe(200); // not a file: the SPA fallback answers (a page), never a compressed asset
    expect(miss.headers['content-encoding']).toBeUndefined();
    expect(miss.headers['content-type']).toMatch(/text\/html/);
  });
  it('normal SPA navigation still gets index.html with no-cache', async () => {
    const r = await get('/board/abc', { headers: { 'accept-encoding': 'br, gzip' } });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/html/);
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(r.body.toString()).toContain('<p>hello</p>');
  });
  it('never touches dynamic API responses (no coding, no static caching headers, no ETag from here), even for a name that looks like a file', async () => {
    const r = await get('/api/me', { headers: { 'accept-encoding': 'br, gzip' } });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.headers['cache-control'] ?? '').not.toMatch(/immutable|max-age=3600/);
    expect(JSON.parse(r.body.toString()).user).toBe('private');
    const f = await get('/api/secret.json', { headers: { 'accept-encoding': 'br' } });
    expect(f.headers['content-encoding']).toBeUndefined(); // a file below an /api path is not served by this middleware
    expect(f.headers['content-type']).not.toMatch(/application\/json.*charset=utf-8.*br/);
  });
  it('refuses paths outside the client folder', async () => {
    for (const p of ['/..%2Fmirro-outside.js', '/%2e%2e/mirro-outside.js', '/assets/..%2f..%2Fmirro-outside.js', '/%00.js']) {
      const r = await get(p, { headers: { 'accept-encoding': 'br' } });
      expect(r.headers['content-encoding']).toBeUndefined();
      expect(r.body.toString()).not.toBe(JS);
    }
  });
  it('keeps a bounded cache: one entry per file and coding, replaced when a file changes', async () => {
    await get('/assets/app-abc.js', { headers: { 'accept-encoding': 'br' } });
    const before = mw.stats();
    expect(before.bytes).toBeGreaterThan(0);
    expect(before.bytes).toBeLessThan(24 * 1024 * 1024);
    const file = path.join(dir, 'assets', 'app-abc.js');
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(file, `${JS}// v${i}\n`);
      const t = new Date(Date.now() + (i + 1) * 5000); fs.utimesSync(file, t, t);
      const r = await get('/assets/app-abc.js', { headers: { 'accept-encoding': 'br' } });
      expect(zlib.brotliDecompressSync(r.body).toString()).toContain(`// v${i}`);
    }
    expect(mw.stats().entries).toBeLessThanOrEqual(before.entries); // old versions did not pile up
  });
});
