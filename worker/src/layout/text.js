/** Rough text measurement used only to SIZE generated objects so their text fits. (The browser does the real wrapping.) */
export const LINE_HEIGHT = 1.25;
const CHAR_WIDTH = 0.58; // average glyph width as a fraction of the font size, slightly generous for wide letters

export function wrappedLines(text, width, fontSize) {
  const perLine = Math.max(4, Math.floor(width / (fontSize * CHAR_WIDTH)));
  let lines = 0;
  for (const raw of String(text).split('\n')) {
    let len = 0;
    let n = 1;
    for (const word of raw.split(/\s+/).filter(Boolean)) {
      if (word.length > perLine) {
        n += Math.ceil(word.length / perLine) - (len === 0 ? 1 : 0);
        len = word.length % perLine;
      } else if (len === 0) len = word.length;
      else if (len + 1 + word.length <= perLine) len += 1 + word.length;
      else {
        n++;
        len = word.length;
      }
    }
    lines += n;
  }
  return Math.max(1, lines);
}

/** Height (world units) a text of `fontSize` needs when wrapped into `width`, with `pad` units above and below. */
export const textHeight = (text, width, fontSize, pad = 8) => Math.ceil(wrappedLines(text, width, fontSize) * fontSize * LINE_HEIGHT + pad * 2);

export const boxesOverlap = (a, b, margin = 0) => a.x < b.x + b.w + margin && b.x < a.x + a.w + margin && a.y < b.y + b.h + margin && b.y < a.y + a.h + margin;

export function boundsOf(boxes) {
  if (!boxes.length) return null;
  const x1 = Math.min(...boxes.map((b) => b.x));
  const y1 = Math.min(...boxes.map((b) => b.y));
  const x2 = Math.max(...boxes.map((b) => b.x + b.w));
  const y2 = Math.max(...boxes.map((b) => b.y + b.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** Boxes of existing objects that new content must not cover (connectors are thin lines and ignored). */
export const obstaclesOf = (objects, ignoreIds = new Set()) =>
  objects
    .filter((o) => o.type !== 'connector' && !ignoreIds.has(o.id))
    .map((o) => ({ x: o.x, y: o.y - (o.type === 'frame' ? 34 : 0), w: o.w, h: o.h + (o.type === 'frame' ? 34 : 0) }));

/**
 * Where a block of size w x h can go without covering existing content. Tries the preferred spot, then the right of everything,
 * then below everything (always free). Returns the top-left corner.
 */
export function findFreeSpot(preferred, size, obstacles, { margin = 40 } = {}) {
  const fits = (p) => !obstacles.some((o) => boxesOverlap({ x: p.x, y: p.y, w: size.w, h: size.h }, o, margin));
  if (fits(preferred)) return { ...preferred, moved: false };
  const all = boundsOf(obstacles);
  if (!all) return { ...preferred, moved: false };
  const right = { x: all.x + all.w + margin * 2, y: preferred.y };
  if (fits(right)) return { ...right, moved: true };
  return { x: preferred.x, y: all.y + all.h + margin * 2, moved: true };
}
