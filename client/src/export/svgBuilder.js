/**
 * Board export (Phase 11A): a genuine SVG document built from the board's render data. PNG and PDF are rasterised FROM this SVG, so all three
 * formats show the same thing. The builder is pure (data in, string out): it never touches the Y.Doc, the canvas, the viewport or the undo history.
 *
 * Mirrors the drawing rules of canvas/ObjectNode.jsx: frames behind everything, then objects in the board's own order (z, createdAt, id); sticky
 * notes with a soft shadow, rectangles and ellipses with stroke, text objects without padding, frames with a dashed border and a bold title above,
 * connectors as a line with a filled arrowhead (their ends are already resolved by BoardView). Text is wrapped by words, never overflows its box
 * (the last visible line ends with an ellipsis, as on the canvas) and is written as real <text>, XML-escaped. Colours are validated, never copied raw.
 */
export const FONT_FAMILY = "Inter, 'Segoe UI', system-ui, -apple-system, Arial, sans-serif";
export const LINE_HEIGHT = 1.25;
export const PADDING = 12;
export const EXPORT_PADDING = 32;
export const FRAME_TITLE_RISE = 24;

export class ExportError extends Error {
  constructor(code, message) { super(message); this.name = 'ExportError'; this.code = code; }
}

/** Escapes text for XML (element text and attribute values) and drops characters XML 1.0 cannot carry. */
export function escapeXml(value) {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '') // lone surrogates
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const COLOR_OK = [/^#[0-9a-f]{3,8}$/i, /^rgba?\(\s*[\d.]+%?\s*(,\s*[\d.]+%?\s*){2,3}\)$/i, /^[a-z]{3,20}$/i];
/** A colour from the document is used only when it looks like a plain CSS colour; anything else falls back (no injection through a colour field). */
export const safeColor = (value, fallback) => (typeof value === 'string' && COLOR_OK.some((re) => re.test(value.trim())) ? value.trim() : fallback);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const r2 = (n) => Math.round(n * 100) / 100;

let canvasCtx = null;
/** Text width in px. In a browser it measures with a canvas; elsewhere (tests) it is a stable estimate. */
export function defaultMeasure(text, fontSize, bold = false) {
  try {
    if (!canvasCtx && typeof document !== 'undefined') canvasCtx = document.createElement('canvas').getContext('2d');
  } catch { canvasCtx = null; }
  if (canvasCtx) {
    canvasCtx.font = `${bold ? '700 ' : ''}${fontSize}px ${FONT_FAMILY}`;
    return canvasCtx.measureText(text).width;
  }
  let w = 0;
  for (const ch of text) w += /[\u1100-\u11FF\u2E80-\uA4CF\uAC00-\uD7AF\uFF00-\uFFEF]/.test(ch) ? fontSize : fontSize * (/[A-Z]/.test(ch) ? 0.64 : ch === ' ' ? 0.3 : 0.55);
  return w;
}

/** Word wrap like the canvas (wrap="word"): explicit newlines kept, over-long words broken, at most `maxLines` lines with an ellipsis on the last. */
export function wrapText(text, maxWidth, fontSize, measure = defaultMeasure, maxLines = Infinity, bold = false) {
  const width = (t) => measure(t.trimEnd(), fontSize, bold);
  const lines = [];
  for (const para of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const tokens = para.match(/\S+\s*/g) ?? [];
    if (!tokens.length) { lines.push(''); continue; }
    let cur = '';
    const place = (tok) => {
      if (width(tok) <= maxWidth) { cur = tok; return; }
      const parts = breakLong(tok, maxWidth, fontSize, measure, bold);
      lines.push(...parts.slice(0, -1));
      cur = parts[parts.length - 1];
    };
    for (const tok of tokens) {
      if (cur === '') place(tok);
      else if (width(cur + tok) <= maxWidth) cur += tok;
      else { lines.push(cur.trimEnd()); place(tok); }
    }
    lines.push(cur.trimEnd());
  }
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, Math.max(1, maxLines));
  kept[kept.length - 1] = ellipsize(`${kept[kept.length - 1]}…`, maxWidth, fontSize, measure, bold, true);
  return kept;
}
function breakLong(word, maxWidth, fontSize, measure, bold) {
  const out = []; let cur = '';
  for (const ch of word.trimEnd()) { if (cur && measure(cur + ch, fontSize, bold) > maxWidth) { out.push(cur); cur = ch; } else cur += ch; }
  out.push(cur);
  return out;
}
/** One line cut to `maxWidth` with a trailing ellipsis (used for frame titles and truncated blocks). */
export function ellipsize(text, maxWidth, fontSize, measure = defaultMeasure, bold = false, hasEllipsis = false) {
  if (measure(text, fontSize, bold) <= maxWidth) return text;
  let s = hasEllipsis ? text.slice(0, -1) : text;
  while (s.length > 0 && measure(`${s}…`, fontSize, bold) > maxWidth) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}

const defaultFontSize = (o) => o.fontSize ?? (o.type === 'text' ? 20 : 16);

function textBlock({ lines, left, top, width, height, fontSize, color, align, vAlign, bold = false }) {
  const lh = fontSize * LINE_HEIGHT;
  const block = lines.length * lh;
  const start = vAlign === 'middle' ? top + Math.max(0, (height - block) / 2) : top;
  const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
  const x = align === 'center' ? left + width / 2 : align === 'right' ? left + width : left;
  const tspans = lines.map((line, i) => (line === '' ? '' : `<text x="${r2(x)}" y="${r2(start + i * lh + lh / 2 + fontSize * 0.35)}">${escapeXml(line)}</text>`)).join('');
  return `<g font-family="${escapeXml(FONT_FAMILY)}" font-size="${fontSize}"${bold ? ' font-weight="700"' : ''} fill="${color}" text-anchor="${anchor}">${tspans}</g>`;
}

/** Bounding box of what will be drawn (world coordinates), or null when there is nothing. */
export function contentBounds(objects) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  const grow = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
  for (const o of objects) {
    const x = num(o.x); const y = num(o.y); const w = num(o.w); const h = num(o.h);
    if (o.type === 'connector') {
      const m = num(o.strokeWidth, 2) * 1.5 + 12; // arrowhead
      grow(Math.min(x, x + w) - m, Math.min(y, y + h) - m); grow(Math.max(x, x + w) + m, Math.max(y, y + h) + m);
    } else {
      const sw = o.type === 'sticky' ? 0 : num(o.strokeWidth, 2) / 2;
      const shadow = o.type === 'sticky' ? 10 : 0;
      grow(Math.min(x, x + Math.max(w, 1)) - sw, Math.min(y, y + Math.max(h, 1)) - sw - (o.type === 'frame' ? FRAME_TITLE_RISE : 0));
      grow(x + Math.max(w, 1) + sw, y + Math.max(h, 1) + sw + shadow);
    }
  }
  return Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

function drawObject(o, measure) {
  const x = num(o.x); const y = num(o.y);
  const w = Math.max(num(o.w), 1); const h = Math.max(num(o.h), 1);
  const fontSize = defaultFontSize(o);
  const color = safeColor(o.color, '#1e293b');
  const align = ['left', 'center', 'right'].includes(o.align) ? o.align : (o.type === 'sticky' || o.type === 'text' ? 'left' : 'center');
  const text = typeof o.text === 'string' ? o.text : '';
  const stroke = safeColor(o.stroke, '#6366F1');
  const sw = num(o.strokeWidth, 2);
  const label = (vAlign) => {
    if (!text) return '';
    const iw = Math.max(w - PADDING * 2, 1); const ih = Math.max(h - PADDING * 2, 1);
    const maxLines = Math.max(1, Math.floor(ih / (fontSize * LINE_HEIGHT)));
    return textBlock({ lines: wrapText(text, iw, fontSize, measure, maxLines), left: PADDING, top: PADDING, width: iw, height: ih, fontSize, color, align, vAlign });
  };
  let inner = '';
  switch (o.type) {
    case 'sticky':
      inner = `<rect width="${r2(w)}" height="${r2(h)}" rx="6" fill="${safeColor(o.fill, '#FEF08A')}" filter="url(#mirro-shadow)"/>${label('top')}`;
      break;
    case 'rect':
      inner = `<rect width="${r2(w)}" height="${r2(h)}" rx="4" fill="${safeColor(o.fill, '#FFFFFF')}" stroke="${stroke}" stroke-width="${sw}"/>${label('middle')}`;
      break;
    case 'ellipse':
      inner = `<ellipse cx="${r2(w / 2)}" cy="${r2(h / 2)}" rx="${r2(w / 2)}" ry="${r2(h / 2)}" fill="${safeColor(o.fill, '#FFFFFF')}" stroke="${stroke}" stroke-width="${sw}"/>${label('middle')}`;
      break;
    case 'text': {
      if (!text) return '';
      const maxLines = Math.max(1, Math.floor(h / (fontSize * LINE_HEIGHT)));
      inner = textBlock({ lines: wrapText(text, w, fontSize, measure, Math.max(maxLines, 1) * 100), left: 0, top: 0, width: w, height: h, fontSize, color, align, vAlign: 'top' });
      break;
    }
    case 'frame': {
      const title = text ? ellipsize(text.replace(/\s+/g, ' '), Math.max(w, 40), 15, measure, true) : '';
      inner = `<rect width="${r2(w)}" height="${r2(h)}" rx="8" fill="${safeColor(o.fill, 'rgba(99,102,241,0.05)')}"/><rect width="${r2(w)}" height="${r2(h)}" rx="8" fill="none" stroke="${safeColor(o.stroke, '#94A3B8')}" stroke-width="${num(o.strokeWidth, 1.5)}" stroke-dasharray="8 5"/>${title ? `<text x="2" y="${-FRAME_TITLE_RISE + 11 + 5}" font-family="${escapeXml(FONT_FAMILY)}" font-size="15" font-weight="700" fill="#475569">${escapeXml(title)}</text>` : ''}`;
      break;
    }
    case 'connector': {
      const c = safeColor(o.stroke, '#475569');
      const dx = num(o.w); const dy = num(o.h);
      const len = Math.hypot(dx, dy);
      const swc = num(o.strokeWidth, 2);
      const head = 10 + swc * 1.5; const half = (9 + swc * 1.5) / 2;
      let arrow = '';
      if (len > 0.5) {
        const ux = dx / len; const uy = dy / len;
        const bx = dx - ux * head; const by = dy - uy * head;
        arrow = `<polygon points="${r2(dx)},${r2(dy)} ${r2(bx - uy * half)},${r2(by + ux * half)} ${r2(bx + uy * half)},${r2(by - ux * half)}" fill="${c}" stroke="${c}" stroke-width="1" stroke-linejoin="round"/>`;
      }
      inner = `<line x1="0" y1="0" x2="${r2(dx)}" y2="${r2(dy)}" stroke="${c}" stroke-width="${swc}" stroke-linecap="round"/>${arrow}`;
      break;
    }
    default:
      return '';
  }
  return `<g transform="translate(${r2(x)} ${r2(y)})">${inner}</g>`;
}

/**
 * @param {object[]} objects  render data in drawing order (frames first, then z order), as BoardView.get(id) returns it
 * @param {object} [o]
 * @param {number} [o.padding]   world units around the content
 * @param {number} [o.scale]     output pixels per world unit (only sets the width and height attributes; the drawing is vector)
 * @param {string|null} [o.background]  CSS colour or null for transparent
 * @param {string} [o.title]
 * @returns {{ svg: string, width: number, height: number, bounds: object }}
 */
export function buildSvg(objects, { padding = EXPORT_PADDING, scale = 1, background = '#FFFFFF', title = '', measure = defaultMeasure } = {}) {
  const drawn = objects.filter((o) => ['sticky', 'rect', 'ellipse', 'text', 'frame', 'connector'].includes(o?.type));
  const content = contentBounds(drawn);
  if (!content) throw new ExportError('empty', 'There is nothing to export.');
  const bounds = { x: content.x - padding, y: content.y - padding, w: content.w + padding * 2, h: content.h + padding * 2 };
  const width = Math.max(1, Math.round(bounds.w * scale)); const height = Math.max(1, Math.round(bounds.h * scale));
  const body = drawn.map((o) => drawObject(o, measure)).join('');
  const svg = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${r2(bounds.x)} ${r2(bounds.y)} ${r2(bounds.w)} ${r2(bounds.h)}">`
    + `${title ? `<title>${escapeXml(title)}</title>` : ''}`
    + '<defs><filter id="mirro-shadow" x="-10%" y="-10%" width="125%" height="135%"><feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#0f172a" flood-opacity="0.16"/></filter></defs>'
    + `${background ? `<rect x="${r2(bounds.x)}" y="${r2(bounds.y)}" width="${r2(bounds.w)}" height="${r2(bounds.h)}" fill="${safeColor(background, '#FFFFFF')}"/>` : ''}`
    + `${body}</svg>\n`;
  return { svg, width, height, bounds, objects: drawn.length };
}
