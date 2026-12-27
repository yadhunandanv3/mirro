import { ExportError } from './svgBuilder.js';

/**
 * Rasterising (Phase 11A): the exported SVG is drawn into an off-screen canvas, which becomes a PNG or JPEG. Nothing here touches the board canvas.
 *
 * Safeguards (browsers refuse or crash on huge canvases; phones are the tightest): the output is limited to MAX_SIDE pixels on a side and MAX_PIXELS
 * in total (16 million pixels is about 64 MB of memory for the canvas). A larger request is scaled down to fit and the result says so; content that
 * would need to shrink below MIN_SCALE of its real size is refused with advice (export fewer objects, or use SVG, which has no pixel limit).
 */
export const MAX_SIDE = 8192;
export const MAX_PIXELS = 16_000_000;
export const MIN_SCALE = 0.1;

/** Output size for `width` x `height` world units at `requested` pixels per unit, within the limits. */
export function planRaster(width, height, requested = 1) {
  if (!(width > 0 && height > 0)) throw new ExportError('empty', 'There is nothing to export.');
  const scale = Math.min(requested, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / (width * height)));
  if (scale < MIN_SCALE) throw new ExportError('too-large', 'This part of the board is too large for a PNG or PDF. Select fewer objects, or export it as SVG.');
  return { scale, width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), reduced: scale < requested - 1e-9 };
}

const aborted = (signal) => { if (signal?.aborted) throw new ExportError('cancelled', 'Export cancelled.'); };

function loadImage(url, signal) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const onAbort = () => { img.src = ''; reject(new ExportError('cancelled', 'Export cancelled.')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    img.onload = () => { signal?.removeEventListener('abort', onAbort); resolve(img); };
    img.onerror = () => { signal?.removeEventListener('abort', onAbort); reject(new ExportError('render', 'The browser could not draw this board as an image.')); };
    img.src = url;
  });
}

/** Draws an SVG string (whose width and height attributes already equal the wanted pixel size) and returns a canvas. */
export async function svgToCanvas(svg, width, height, { signal } = {}) {
  aborted(signal);
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const img = await loadImage(url, signal);
    aborted(signal);
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new ExportError('render', 'This browser cannot create an image of this size.');
      ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      return canvas;
    } catch (err) {
      releaseCanvas(canvas); // never keep a half-made canvas (and its pixel memory) alive
      throw err instanceof ExportError ? err : new ExportError('render', 'The browser could not draw this board as an image.');
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new ExportError('render', 'The browser could not encode the image.'))), type, quality);
  });
}

/** Frees the pixel memory of a canvas we are done with. */
export function releaseCanvas(canvas) { if (canvas) { canvas.width = 0; canvas.height = 0; } }
