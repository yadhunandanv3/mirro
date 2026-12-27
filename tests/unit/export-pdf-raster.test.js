import { describe, expect, it } from 'vitest';
import { MARGIN, buildPdf, layoutPage } from '../../client/src/export/pdf.js';
import { MAX_PIXELS, MAX_SIDE, planRaster } from '../../client/src/export/raster.js';

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 0xff, 0xd9]);
const text = (u8) => Buffer.from(u8).toString('latin1');

describe('PDF writer', () => {
  it('writes a structurally valid one-page PDF: header, objects, correct xref offsets, trailer, the JPEG embedded unchanged', () => {
    const place = layoutPage(1600, 900);
    const pdf = buildPdf({ jpeg, imgW: 1600, imgH: 900, place, title: 'Sprint (plan) \\ 1' });
    const s = text(pdf);
    expect(s.startsWith('%PDF-1.4\n')).toBe(true); expect(s.trimEnd().endsWith('%%EOF')).toBe(true);
    const start = Number(/startxref\n(\d+)\n%%EOF/.exec(s)[1]);
    expect(s.slice(start, start + 4)).toBe('xref');
    const rows = s.slice(start).split('\n').slice(2, 9);
    expect(rows[0]).toBe('0000000000 65535 f ');
    rows.slice(1).forEach((row, i) => { const off = Number(row.slice(0, 10)); expect(s.slice(off, off + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`); });
    expect(s).toContain('/Filter /DCTDecode'); expect(s).toContain('/Width 1600 /Height 900'); expect(s).toContain(`/Length ${jpeg.length}`);
    const at = s.indexOf('stream\n') + 7; expect([...pdf.slice(at, at + jpeg.length)]).toEqual([...jpeg]);
    expect(s).toContain('/Title (Sprint \\(plan\\) \\\\ 1)');
    expect(s).toContain('/MediaBox [0 0 841.89 595.28]'); // landscape A4
  });
  it('non-ASCII titles are written as UTF-16 hex strings', () => {
    const s = text(buildPdf({ jpeg, imgW: 10, imgH: 10, place: layoutPage(10, 10), title: 'Zażółć 日本' }));
    expect(s).toMatch(/\/Title <FEFF[0-9a-f]+>/);
  });
  it('page orientation follows the content, nothing is cropped, aspect ratio is kept, margins respected, small content is not blown up', () => {
    const wide = layoutPage(4000, 1000); const tall = layoutPage(1000, 4000); const small = layoutPage(100, 80);
    expect(wide.landscape).toBe(true); expect(tall.landscape).toBe(false);
    for (const p of [wide, tall, small]) { expect(p.x).toBeGreaterThanOrEqual(MARGIN - 0.01); expect(p.y).toBeGreaterThanOrEqual(MARGIN - 0.01); expect(p.x + p.w).toBeLessThanOrEqual(p.pageW - MARGIN + 0.01); expect(p.y + p.h).toBeLessThanOrEqual(p.pageH - MARGIN + 0.01); }
    expect(wide.w / wide.h).toBeCloseTo(4, 5); expect(tall.w / tall.h).toBeCloseTo(0.25, 5);
    expect(small.w).toBeLessThanOrEqual(100.01); // never enlarged beyond 1 pt per px
  });
});

describe('raster limits', () => {
  it('keeps the requested resolution when it fits', () => {
    const p = planRaster(1000, 600, 2); expect(p).toMatchObject({ scale: 2, width: 2000, height: 1200, reduced: false });
  });
  it('reduces a request that would exceed the side or the pixel limit, and says so', () => {
    const wide = planRaster(6000, 500, 2); expect(wide.width).toBeLessThanOrEqual(MAX_SIDE); expect(wide.reduced).toBe(true);
    const big = planRaster(7000, 7000, 1); expect(big.width * big.height).toBeLessThanOrEqual(MAX_PIXELS * 1.001); expect(big.reduced).toBe(true);
  });
  it('refuses content that would have to shrink below a tenth of its size, and empty content', () => {
    expect(() => planRaster(200_000, 50_000, 1)).toThrow(/too large/);
    expect(() => planRaster(0, 10, 1)).toThrow(/nothing to export/);
  });
  it('a 2,000-object board (about 11,000 x 8,000 units) is scaled down to the pixel limit, not refused, at both resolutions', () => {
    const w = 50 * 220 + 64; const h = 40 * 200 + 64;
    for (const req of [1, 2]) { const p = planRaster(w, h, req); expect(p.reduced).toBe(true); expect(p.scale).toBeGreaterThan(0.3); expect(p.width * p.height).toBeLessThanOrEqual(MAX_PIXELS * 1.001); }
  });
});
