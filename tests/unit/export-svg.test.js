import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { createObject, patchObject } from '@mirro/shared/doc';
import { BoardView } from '../../client/src/canvas/boardView.js';
import { ExportError, buildSvg, contentBounds, escapeXml, safeColor, wrapText } from '../../client/src/export/svgBuilder.js';
import { collectObjects, exportFilename } from '../../client/src/export/exportBoard.js';

/** Fixed-width measure so wrapping is exact: 10 px per character at any font size. */
const M = (t) => [...t].length * 10;

/** A strict-enough XML check: balanced tags, quoted attributes, only known entities, no stray < or &. */
function assertWellFormed(xml) {
  const body = xml.replace(/^<\?xml[^>]*\?>\s*/, '');
  const stack = []; let i = 0;
  while (i < body.length) {
    if (body[i] === '<') {
      const end = body.indexOf('>', i); if (end < 0) throw new Error('unterminated tag');
      const tag = body.slice(i + 1, end);
      if (tag.startsWith('/')) { const name = tag.slice(1).trim(); if (stack.pop() !== name) throw new Error(`mismatched </${name}>`); }
      else {
        const self = tag.endsWith('/'); const m = /^([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"<&]*(?:&(?:amp|lt|gt|quot|apos);[^"<&]*)*")*)\s*\/?$/.exec(tag);
        if (!m) throw new Error(`bad tag <${tag.slice(0, 60)}>`);
        if (!self) stack.push(m[1]);
      }
      i = end + 1;
    } else {
      const next = body.indexOf('<', i); const text = body.slice(i, next < 0 ? body.length : next);
      if (/&(?!(amp|lt|gt|quot|apos);)/.test(text)) throw new Error(`bad entity in text: ${text.slice(0, 40)}`);
      i = next < 0 ? body.length : next;
    }
  }
  if (stack.length) throw new Error(`unclosed ${stack.join(',')}`);
  return true;
}
const sticky = (o = {}) => ({ id: 's', type: 'sticky', x: 0, y: 0, w: 180, h: 150, text: 'hello', ...o });

describe('escaping and colours', () => {
  it('escapes XML metacharacters and drops characters XML cannot carry', () => {
    expect(escapeXml(`<script>alert("x") & 'y'</script>`)).toBe('&lt;script&gt;alert(&quot;x&quot;) &amp; &apos;y&apos;&lt;/script&gt;');
    expect(escapeXml('a\u0000b\u0008c\u000Bd')).toBe('abcd');
    expect(escapeXml('ok \uD800 lone')).toBe('ok  lone');
    expect(escapeXml('日本語 😀 Ünïcödé')).toBe('日本語 😀 Ünïcödé');
  });
  it('uses document colours only when they look like plain CSS colours', () => {
    expect(safeColor('#ff0', 'x')).toBe('#ff0'); expect(safeColor('rgba(1, 2, 3, 0.5)', 'x')).toBe('rgba(1, 2, 3, 0.5)'); expect(safeColor('red', 'x')).toBe('red');
    for (const bad of ['url(javascript:alert(1))', '"/><script>', 'red" onload="x', '#12', null, 5]) expect(safeColor(bad, 'fb')).toBe('fb');
  });
});

describe('wrapText', () => {
  it('wraps by words, keeps newlines and blank lines', () => {
    expect(wrapText('aaaa bbbb cccc', 90, 10, M)).toEqual(['aaaa bbbb', 'cccc']);
    expect(wrapText('one\n\ntwo', 500, 10, M)).toEqual(['one', '', 'two']);
    expect(wrapText('a\r\nb', 500, 10, M)).toEqual(['a', 'b']);
  });
  it('breaks a word longer than the box and truncates with an ellipsis when lines run out', () => {
    expect(wrapText('abcdefghijkl', 50, 10, M)).toEqual(['abcde', 'fghij', 'kl']);
    const cut = wrapText('one two three four five six', 70, 10, M, 2);
    expect(cut).toHaveLength(2); expect(cut[1].endsWith('…')).toBe(true);
    expect(cut.every((l) => M(l) <= 70)).toBe(true);
  });
});

describe('buildSvg', () => {
  it('is a vector document: real elements, no raster image, no script, no external reference', () => {
    const objs = [
      { id: 'f', type: 'frame', x: 0, y: 0, w: 600, h: 400, text: 'Plan' },
      sticky({ id: 'a', x: 40, y: 40, fill: '#FDE68A', text: 'Buy milk' }),
      { id: 'r', type: 'rect', x: 260, y: 40, w: 120, h: 80, text: 'Box', fill: '#DBEAFE', stroke: '#1D4ED8' },
      { id: 'e', type: 'ellipse', x: 260, y: 200, w: 140, h: 90, text: 'Round' },
      { id: 't', type: 'text', x: 40, y: 250, w: 200, h: 40, text: 'Free text' },
      { id: 'c', type: 'connector', x: 220, y: 100, w: 40, h: 0, from: { id: 'a' }, to: { id: 'r' } },
    ];
    const { svg, objects } = buildSvg(objs, { measure: M, title: 'My board' });
    expect(objects).toBe(6);
    assertWellFormed(svg);
    expect(svg).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    expect(svg.match(/<rect /g).length).toBeGreaterThanOrEqual(5); // background, frame (2), sticky, rect
    expect(svg).toContain('<ellipse'); expect(svg).toContain('<line'); expect(svg).toContain('<polygon');
    expect(svg).toContain('stroke-dasharray="8 5"'); // frame border
    expect(svg).toContain('>Plan</text>'); expect(svg).toContain('>Buy milk</text>'); expect(svg).toContain('>Free text</text>');
    expect(svg).toContain('fill="#FDE68A"');
    expect(svg).toContain('<title>My board</title>');
    for (const bad of ['<image', '<script', 'href=', 'xlink', 'onload', 'javascript:', '<foreignObject', 'data:image']) expect(svg).not.toContain(bad);
  });
  it('draws frames first, then everything else in the given order (layering is kept)', () => {
    const { svg } = buildSvg([{ id: 'f', type: 'frame', x: 0, y: 0, w: 300, h: 300, text: 'F' }, sticky({ id: 'a', text: 'FIRST' }), sticky({ id: 'b', x: 20, text: 'SECOND' })], { measure: M });
    expect(svg.indexOf('>F</text>')).toBeLessThan(svg.indexOf('FIRST')); expect(svg.indexOf('FIRST')).toBeLessThan(svg.indexOf('SECOND'));
  });
  it('negative coordinates: the viewBox starts left of and above the origin and contains every object, plus padding', () => {
    const { svg, bounds } = buildSvg([sticky({ x: -500, y: -300 }), sticky({ id: 'b', x: 700, y: 400 })], { measure: M, padding: 32 });
    expect(bounds.x).toBeLessThan(-500); expect(bounds.y).toBeLessThan(-300);
    expect(bounds.x + bounds.w).toBeGreaterThan(880); expect(bounds.y + bounds.h).toBeGreaterThan(550);
    expect(svg).toMatch(/viewBox="-5\d\d(\.\d+)? -3\d\d(\.\d+)? /);
    assertWellFormed(svg);
  });
  it('a single object, and the output pixel size follows the scale', () => {
    const a = buildSvg([sticky()], { measure: M, scale: 1 }); const b = buildSvg([sticky()], { measure: M, scale: 2 });
    expect(b.width).toBe(a.width * 2); expect(b.height).toBe(a.height * 2);
    expect(a.bounds.w).toBeGreaterThan(180); // padding included
  });
  it('unicode, markup in text and multiline text are written safely as text', () => {
    const { svg } = buildSvg([sticky({ w: 400, text: 'Zażółć gęślą 日本語 😀\n<b>bold</b> & "quotes"\nthird line' })], { measure: M });
    assertWellFormed(svg);
    expect(svg).toContain('Zażółć gęślą 日本語 😀'); expect(svg).toContain('&lt;b&gt;bold&lt;/b&gt; &amp; &quot;quotes&quot;'); expect(svg).toContain('third line');
    expect(svg).not.toContain('<b>');
  });
  it('hostile colours and text cannot add elements or attributes', () => {
    const { svg } = buildSvg([sticky({ fill: '"/><script>alert(1)</script>', color: 'red" onload="x', text: '</text><script>x</script>' })], { measure: M });
    assertWellFormed(svg); expect(svg).not.toContain('<script'); expect(svg).not.toContain('onload');
  });
  it('an empty selection is an explicit error, and unknown types are skipped', () => {
    expect(() => buildSvg([], {})).toThrow(ExportError);
    expect(() => buildSvg([{ id: 'x', type: 'banana', x: 0, y: 0, w: 1, h: 1 }], {})).toThrow(/nothing to export/);
    const { objects } = buildSvg([sticky(), { id: 'x', type: 'banana' }], { measure: M });
    expect(objects).toBe(1);
  });
  it('contentBounds includes the frame title above a frame and the arrowhead of a connector', () => {
    const b = contentBounds([{ type: 'frame', x: 0, y: 100, w: 50, h: 50 }]); expect(b.y).toBeLessThan(100);
    const c = contentBounds([{ type: 'connector', x: 0, y: 0, w: 100, h: 0 }]); expect(c.w).toBeGreaterThan(100);
  });
  it('a 2,000-object board produces a large but fast, well-formed SVG', () => {
    const objs = Array.from({ length: 2000 }, (_, i) => sticky({ id: `o${i}`, x: (i % 50) * 220, y: Math.floor(i / 50) * 200, text: `Note ${i}` }));
    const t0 = Date.now(); const { svg, objects } = buildSvg(objs, { measure: M });
    expect(objects).toBe(2000); expect(Date.now() - t0).toBeLessThan(3000); expect(svg.length).toBeLessThan(2_500_000);
    assertWellFormed(svg);
  });
});

describe('collecting objects from the real board view', () => {
  const make = () => {
    const doc = new Y.Doc();
    const frame = createObject(doc, { type: 'frame', x: 0, y: 0, w: 500, h: 400, text: 'Group' }, { id: 'frame1' });
    const a = createObject(doc, { type: 'sticky', x: 20, y: 40, text: 'in frame' }, { id: 'a' });
    const b = createObject(doc, { type: 'sticky', x: 700, y: 40, text: 'outside' }, { id: 'b' });
    const c = createObject(doc, { type: 'sticky', x: 900, y: 40, text: 'other' }, { id: 'c' });
    patchObject(doc, a, { parentId: frame });
    const k1 = createObject(doc, { type: 'connector', x: 0, y: 0, w: 10, h: 10, from: { id: a }, to: { id: b } }, { id: 'k1' });
    const k2 = createObject(doc, { type: 'connector', x: 0, y: 0, w: 10, h: 10, from: { id: b }, to: { id: c } }, { id: 'k2' });
    return { doc, view: new BoardView(doc), ids: { frame, a, b, c, k1, k2 } };
  };
  it('the whole board, frames first; a selection takes frame contents and only connectors whose ends are both included; nothing is written', () => {
    const { doc, view, ids } = make();
    let updates = 0; doc.on('update', () => { updates++; });
    const all = collectObjects(view); expect(all.map((o) => o.id)[0]).toBe('frame1'); expect(all).toHaveLength(6);
    const sel = collectObjects(view, { selectedIds: [ids.frame, ids.b] }).map((o) => o.id);
    expect(sel).toEqual(expect.arrayContaining(['frame1', 'a', 'b', 'k1'])); expect(sel).not.toContain('c'); expect(sel).not.toContain('k2');
    expect(collectObjects(view, { selectedIds: [ids.c] }).map((o) => o.id)).toEqual(['c']);
    expect(collectObjects(view, { selectedIds: ['gone'] })).toEqual([]);
    const { svg } = buildSvg(all, { measure: M }); assertWellFormed(svg);
    expect(updates).toBe(0); // reading and building change nothing in the document
  });
});

describe('filenames', () => {
  const d = new Date(2026, 11, 27);
  it('are board name plus date, safe on every system, any language kept', () => {
    expect(exportFilename('Sprint planning', 'png', d)).toBe('Sprint-planning-2026-12-27.png');
    expect(exportFilename('a/b\\c:d*e?"<>|', 'svg', d)).toBe('a-b-c-d-e-2026-12-27.svg');
    expect(exportFilename('Zażółć 日本語', 'pdf', d)).toBe('Zażółć-日本語-2026-12-27.pdf');
    expect(exportFilename('   ', 'png', d)).toBe('mirro-board-2026-12-27.png');
    expect(exportFilename('x'.repeat(200), 'png', d).length).toBeLessThan(80);
  });
});
