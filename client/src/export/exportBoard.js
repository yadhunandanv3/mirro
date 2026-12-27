import { PAGE, buildPdf, layoutPage } from './pdf.js';
import { canvasToBlob, planRaster, releaseCanvas, svgToCanvas } from './raster.js';
import { ExportError, buildSvg } from './svgBuilder.js';

export const FORMATS = Object.freeze({
  png: { label: 'PNG image', ext: 'png', mime: 'image/png' },
  svg: { label: 'SVG vector image', ext: 'svg', mime: 'image/svg+xml' },
  pdf: { label: 'PDF document', ext: 'pdf', mime: 'application/pdf' },
});

/** The objects to export, in drawing order. Read-only: it only reads BoardView's plain data. */
export function collectObjects(view, { selectedIds = null } = {}) {
  const ordered = view.getIds();
  if (!selectedIds) return ordered.map((id) => view.get(id)).filter(Boolean);
  const picked = new Set();
  for (const id of selectedIds) {
    const o = view.get(id);
    if (!o) continue;
    picked.add(id);
    if (o.type === 'frame') for (const c of view.childrenOf(id)) picked.add(c); // a selected frame carries its contents
  }
  // a connector is drawn when it is selected, or when both of its ends are in the export (it would otherwise point at nothing)
  for (const id of ordered) {
    const o = view.get(id);
    if (o?.type !== 'connector' || picked.has(id)) continue;
    const ends = [o.from?.id, o.to?.id].filter((v) => typeof v === 'string');
    if (ends.length && ends.every((e) => picked.has(e))) picked.add(id);
  }
  return ordered.filter((id) => picked.has(id)).map((id) => view.get(id));
}

const pad = (n) => String(n).padStart(2, '0');
/** `<board-name>-YYYY-MM-DD.<ext>`: letters and digits of any language kept, everything else becomes a dash. */
export function exportFilename(title, ext, date = new Date()) {
  const slug = String(title ?? '').normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '') || 'mirro-board';
  return `${slug}-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.${ext}`;
}

/**
 * Builds the export file. It reads the board view and nothing else: no Y.Doc write, no undo entry, no viewport change, no network request.
 * @returns {{ blob: Blob, filename: string, width: number, height: number, objects: number, reduced: boolean }}
 */
export async function exportBoard({ view, format, selectedIds = null, scale = 1, title = '', signal, date = new Date() }) {
  const spec = FORMATS[format];
  if (!spec) throw new ExportError('format', 'Unknown export format.');
  const objects = collectObjects(view, { selectedIds });
  if (!objects.length) throw new ExportError('empty', selectedIds ? 'Nothing is selected.' : 'The board is empty: there is nothing to export.');
  const filename = exportFilename(title, spec.ext, date);
  const base = buildSvg(objects, { scale: 1, title });
  if (format === 'svg') return { blob: new Blob([base.svg], { type: spec.mime }), filename, width: base.width, height: base.height, objects: base.objects, reduced: false };

  const [bw, bh] = [base.bounds.w, base.bounds.h];
  let plan;
  let jpegQuality;
  if (format === 'pdf') {
    // about 200 dpi at the size the board occupies on the page
    const place = layoutPage(bw, bh);
    plan = planRaster(bw, bh, Math.max(0.5, place.fit * (200 / 72) * (scale >= 2 ? 1.5 : 1)));
    jpegQuality = 0.92;
    const svg = buildSvg(objects, { scale: plan.scale, title }).svg;
    const canvas = await svgToCanvas(svg, plan.width, plan.height, { signal });
    try {
      if (signal?.aborted) throw new ExportError('cancelled', 'Export cancelled.');
      const jpeg = new Uint8Array(await (await canvasToBlob(canvas, 'image/jpeg', jpegQuality)).arrayBuffer());
      const pdf = buildPdf({ jpeg, imgW: plan.width, imgH: plan.height, place, title: title || 'Mirro board' });
      return { blob: new Blob([pdf], { type: spec.mime }), filename, width: plan.width, height: plan.height, objects: base.objects, reduced: plan.reduced, page: `${place.landscape ? 'landscape' : 'portrait'} A4`, pageSize: PAGE.a4 };
    } finally { releaseCanvas(canvas); }
  }
  plan = planRaster(bw, bh, scale);
  const svg = buildSvg(objects, { scale: plan.scale, title }).svg;
  const canvas = await svgToCanvas(svg, plan.width, plan.height, { signal });
  try {
    if (signal?.aborted) throw new ExportError('cancelled', 'Export cancelled.');
    const blob = await canvasToBlob(canvas, 'image/png');
    return { blob, filename, width: plan.width, height: plan.height, objects: base.objects, reduced: plan.reduced };
  } finally { releaseCanvas(canvas); }
}

/** Hands a file to the browser's download mechanism. */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener'; a.style.display = 'none';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
