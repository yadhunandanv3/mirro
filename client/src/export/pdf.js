/**
 * A small PDF writer for ONE page that shows ONE JPEG image (Phase 11A). The board is rasterised first (see raster.js), so the PDF is the board as
 * a picture on a page: no external library, no fonts to embed. Text in the PDF is therefore not selectable (the SVG export is the vector format).
 */
export const PAGE = Object.freeze({ a4: [595.28, 841.89] });
export const MARGIN = 36;

/** Page size and image placement for a picture of `imgW` by `imgH` (any unit): landscape when it is wider than tall, fitted inside the margins, centred, never enlarged beyond `maxUpscale` pt per px. */
export function layoutPage(imgW, imgH, { margin = MARGIN, maxUpscale = 1 } = {}) {
  const [short, long] = PAGE.a4;
  const landscape = imgW >= imgH;
  const pageW = landscape ? long : short; const pageH = landscape ? short : long;
  const boxW = pageW - margin * 2; const boxH = pageH - margin * 2;
  const fit = Math.min(boxW / imgW, boxH / imgH, maxUpscale);
  const w = imgW * fit; const h = imgH * fit;
  return { pageW, pageH, x: (pageW - w) / 2, y: (pageH - h) / 2, w, h, fit, landscape };
}

const enc = new TextEncoder();
const f = (n) => (Math.round(n * 100) / 100).toString();
const pdfString = (s) => {
  if (/^[\x20-\x7E]*$/.test(s)) return `(${s.replace(/[\\()]/g, '\\$&')})`;
  let hex = 'FEFF'; for (const unit of s) for (let i = 0; i < unit.length; i++) hex += unit.charCodeAt(i).toString(16).padStart(4, '0');
  return `<${hex}>`;
};

/** @param {{ jpeg: Uint8Array, imgW: number, imgH: number, place: {pageW:number,pageH:number,x:number,y:number,w:number,h:number}, title?: string }} o */
export function buildPdf({ jpeg, imgW, imgH, place, title = '' }) {
  const parts = []; const offsets = []; let length = 0;
  const push = (data) => { const b = typeof data === 'string' ? enc.encode(data) : data; parts.push(b); length += b.length; };
  const obj = (n, body, stream) => {
    offsets[n] = length;
    push(`${n} 0 obj\n${body}\n`);
    if (stream) { push('stream\n'); push(stream); push('\nendstream\n'); }
    push('endobj\n');
  };
  push('%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n');
  const content = `q ${f(place.w)} 0 0 ${f(place.h)} ${f(place.x)} ${f(place.y)} cm /Im0 Do Q`;
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(place.pageW)} ${f(place.pageH)}] /Resources << /XObject << /Im0 4 0 R >> /ProcSet [/PDF /ImageC] >> /Contents 5 0 R >>`);
  obj(4, `<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`, jpeg);
  obj(5, `<< /Length ${content.length} >>`, content);
  obj(6, `<< /Producer (Mirro) ${title ? `/Title ${pdfString(title)}` : ''} >>`);
  const xref = length;
  let table = `xref\n0 7\n0000000000 65535 f \n`;
  for (let n = 1; n <= 6; n++) table += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  push(`${table}trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(length); let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
