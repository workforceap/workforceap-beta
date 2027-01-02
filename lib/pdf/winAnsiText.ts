/**
 * pdf-lib's StandardFonts (Helvetica family) only support WinAnsi encoding.
 * Any character outside Windows-1252 (e.g. arrows, checkmarks, most math
 * symbols, Asian/Arabic text) makes `drawText` / `widthOfTextAtSize` throw,
 * which crashes the whole export. The Skill Mapper's comparison export, for
 * example, builds lines like "Service: 65% \u2192 80% (+15 needed)" \u2014 the
 * U+2192 arrow is not WinAnsi-encodable and used to silently break the
 * download.
 *
 * WinAnsi covers ISO-8859-1 (U+0000\u2013U+00FF) plus 27 extras in the 0x80\u20130x9F
 * range (smart quotes, em/en dash, bullet, ellipsis, euro, ...). Anything
 * outside that set needs an ASCII fallback or we'll get an encoding error.
 */
const WINANSI_EXTRA = new Set([
  0x20ac, // \u20AC
  0x201a, // \u201A
  0x0192, // \u0192
  0x201e, // \u201E
  0x2026, // \u2026
  0x2020, // \u2020
  0x2021, // \u2021
  0x02c6, // \u02C6
  0x2030, // \u2030
  0x0160, // \u0160
  0x2039, // \u2039
  0x0152, // \u0152
  0x017d, // \u017D
  0x2018, // \u2018
  0x2019, // \u2019
  0x201c, // \u201C
  0x201d, // \u201D
  0x2022, // \u2022
  0x2013, // \u2013
  0x2014, // \u2014
  0x02dc, // \u02DC
  0x2122, // \u2122
  0x0161, // \u0161
  0x203a, // \u203A
  0x0153, // \u0153
  0x017e, // \u017E
  0x0178, // \u0178
]);

/** Map common non-WinAnsi codepoints to safe ASCII so PDFs render rather than crash. */
const UNICODE_FALLBACKS: Record<string, string> = {
  '\u2192': '->', '\u2190': '<-', '\u2191': '^', '\u2193': 'v',
  '\u2194': '<->', '\u21D2': '=>', '\u21D0': '<=',
  '\u2713': 'OK', '\u2714': 'OK', '\u2717': 'X', '\u2718': 'X',
  '\u00D7': 'x', '\u00F7': '/',
  '\u2264': '<=', '\u2265': '>=', '\u2260': '!=', '\u2248': '~',
  '\u00B1': '+/-', '\u221E': 'inf',
  '\u25CF': '- ', '\u25A0': '- ', '\u25A1': '- ', '\u25CB': '- ', '\u25B6': '> ',
  '\u00A0': ' ', '\u202F': ' ', '\u2009': ' ', '\u200A': ' ',
  '\u200B': '', '\u200C': '', '\u200D': '', '\uFEFF': '',
};

/** Normalize pasted/markdown content so Helvetica renders reliably and PDFs look intentional. */
export function normalizePdfExportText(raw: string): string {
  let t = raw.replace(/\r\n/g, '\n').replace(/\*\*/g, '');
  // Tabs and other C0/C1 control chars are NOT WinAnsi-encodable and make
  // drawText / widthOfTextAtSize throw (e.g. `WinAnsi cannot encode "\t"`).
  // Expand tabs to spaces, then strip the remaining control chars (keeping the
  // newline, which the body wrapper splits on) before any drawing happens.
  t = t.replace(/[\t\v\f]/g, ' ');
  t = t.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '');
  t = t.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
  t = t.replace(/\u2022|\u25CF/g, '- ');
  for (const [src, repl] of Object.entries(UNICODE_FALLBACKS)) {
    if (t.includes(src)) t = t.split(src).join(repl);
  }
  // Final pass: any remaining codepoint outside WinAnsi gets replaced with '?'
  // rather than crashing the whole export. This is the safety net for content
  // we didn't explicitly map above (emoji, CJK, exotic math symbols, etc.).
  let out = '';
  for (const ch of t) {
    const cp = ch.codePointAt(0)!;
    // Control chars (incl. tab) were already expanded/stripped above, so the
    // only sub-0x20 char we deliberately keep is the newline. We must NOT
    // re-admit '\t' here — WinAnsi cannot encode it and drawText would throw.
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff) || WINANSI_EXTRA.has(cp) || ch === '\n') {
      out += ch;
    } else {
      out += '?';
    }
  }
  out = out.replace(/\n{4,}/g, '\n\n\n');
  return out.trim();
}

/** Sanitize a single line of text (titles, labels) — same safety as body normalization. */
export function sanitizeLine(s: string): string {
  return normalizePdfExportText(s).replace(/\n+/g, ' ');
}
