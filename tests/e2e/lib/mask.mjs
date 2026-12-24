/* global document, NodeFilter */
// A screenshot must never show a join link or any other secret-looking value. Before EVERY capture, every long token-like run
// (20 or more URL-safe characters, which covers join tokens, JWTs' segments and ids) in visible text and input values is replaced
// by bullets, and the capture is refused if one is still visible afterwards. No manual masking is needed.
const TOKEN_RUN = '[A-Za-z0-9_\\-]{20,}';
export async function maskSecrets(page) {
  await page.evaluate((src) => {
    const re = new RegExp(src, 'g');
    const has = new RegExp(src);
    const mask = (v) => v.replace(re, (m) => '\u2022'.repeat(Math.min(m.length, 24)));
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (has.test(n.nodeValue)) n.nodeValue = mask(n.nodeValue);
    for (const el of document.querySelectorAll('input, textarea')) if (el.value && has.test(el.value)) { el.value = mask(el.value); }
  }, TOKEN_RUN);
  const leaked = await page.evaluate((src) => {
    const re = new RegExp(src);
    const text = document.body.innerText + ' ' + [...document.querySelectorAll('input, textarea')].map((e) => e.value).join(' ');
    return re.test(text);
  }, TOKEN_RUN);
  if (leaked) throw new Error('a token-like value is still visible; refusing to capture this screenshot');
}
