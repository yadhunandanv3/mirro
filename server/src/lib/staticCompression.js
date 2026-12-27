import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const COMPRESSIBLE = new Set(['.js', '.css', '.html', '.svg', '.json', '.txt', '.webmanifest']);
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
const MIN_BYTES = 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024; // larger files are left to the normal static handler
const MAX_CACHE_BYTES = 24 * 1024 * 1024; // compressed copies kept in memory (the whole client is well under 1 MB compressed; the host has 512 MB)

/** The coding to answer with, from an Accept-Encoding header: Brotli, else gzip, else null. A coding with q=0 is refused; q values are honoured only as accepted or not. */
export function chooseEncoding(header) {
  const q = new Map();
  for (const part of String(header ?? '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    let v = 1;
    for (const p of params) { if (!/^\s*q\s*=/.test(p)) continue; const m = /^\s*q\s*=\s*([0-9]*\.?[0-9]+)\s*$/.exec(p); v = m ? Number(m[1]) : 0; } // a malformed q is treated as refused
    q.set(name.trim(), Number.isFinite(v) ? v : 0);
  }
  const ok = (c) => (q.has(c) ? q.get(c) > 0 : (q.get('*') ?? 0) > 0);
  if (ok('br')) return 'br';
  if (ok('gzip')) return 'gzip';
  return null;
}


/**
 * Static files of the built client, compressed (Brotli, else gzip) once and served from memory. The client bundle is about 1 MB of JavaScript
 * and CSS; uncompressed it was the biggest part of the time to open a board on a slower link (Phase 9N.1). Files are compressed in the
 * background right after start (Brotli quality 5: much faster than 11, within about 10 % of its size) and on first use otherwise.
 * Only files below `root` are served; anything else falls through to the normal static handler. Nothing here changes what is cached or served.
 */
export function compressedStatic(root, { cacheControl }) {
  const cache = new Map(); // `${enc}:${file}:${mtimeMs}` -> { promise, size }; Map order = least recently used first
  let cached = 0;
  const evict = () => {
    for (const [k, e] of cache) {
      if (cached <= MAX_CACHE_BYTES) break;
      if (e.size === 0) continue; // still being produced
      cache.delete(k); cached -= e.size;
    }
  };
  const compress = (enc, file, mtimeMs) => {
    const key = `${enc}:${file}:${mtimeMs}`;
    let e = cache.get(key);
    if (e) { cache.delete(key); cache.set(key, e); return e.promise; } // refresh LRU position
    // an older version of the same file (changed on disk) is dropped at once
    for (const [k, old] of cache) if (k.startsWith(`${enc}:${file}:`)) { cache.delete(k); cached -= old.size; }
    e = { size: 0, promise: null };
    e.promise = fs.promises.readFile(file).then((raw) => (enc === 'br' ? brotli(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }) : gzip(raw, { level: 6 }))).then((out) => { e.size = Math.max(1, out.length); cached += e.size; evict(); return out; }, (err) => { if (cache.get(key) === e) cache.delete(key); throw err; });
    cache.set(key, e);
    return e.promise;
  };
  const stats = () => ({ entries: cache.size, bytes: cached });

  // warm the cache in the background, one file at a time (never blocks a request)
  void (async () => {
    try {
      const walk = async (dir) => { for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) await walk(p); else if (COMPRESSIBLE.has(path.extname(e.name))) { const st = await fs.promises.stat(p); if (st.size >= MIN_BYTES && st.size <= MAX_FILE_BYTES) { await compress('br', p, st.mtimeMs); await compress('gzip', p, st.mtimeMs); } } } };
      await walk(root);
    } catch { /* a missing or unreadable file is served by the normal handler */ }
  })();

  const mw = async (req, res, next) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (/^\/(api|internal)(\/|$)/.test(req.path)) return next(); // never anything dynamic, whatever the file name looks like
      const ext = path.extname(req.path);
      if (!COMPRESSIBLE.has(ext)) return next();
      const enc = chooseEncoding(req.headers['accept-encoding']);
      if (!enc) return next();
      const file = path.resolve(root, `.${decodeURIComponent(req.path)}`);
      if (!file.startsWith(root + path.sep)) return next(); // never outside the client folder
      const st = await fs.promises.stat(file).catch(() => null);
      if (!st?.isFile() || st.size < MIN_BYTES || st.size > MAX_FILE_BYTES) return next();
      const etag = `"${enc}-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('ETag', etag);
      res.setHeader('Last-Modified', st.mtime.toUTCString());
      res.setHeader('Cache-Control', cacheControl(file));
      const inm = req.headers['if-none-match'];
      const ims = Date.parse(req.headers['if-modified-since'] ?? '');
      const fresh = inm ? inm.split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}` || t.trim() === '*') : Number.isFinite(ims) && Math.floor(st.mtimeMs / 1000) * 1000 <= ims;
      if (fresh) { res.statusCode = 304; return res.end(); }
      const body = await compress(enc, file, st.mtimeMs);
      res.setHeader('Content-Type', TYPES[ext]);
      res.setHeader('Content-Encoding', enc);
      res.setHeader('Content-Length', body.length);
      if (req.method === 'HEAD') return res.end();
      return res.end(body);
    } catch (err) {
      return next(err.code === 'ENOENT' || err instanceof URIError ? undefined : err);
    }
  };
  mw.stats = stats;
  return mw;
}
