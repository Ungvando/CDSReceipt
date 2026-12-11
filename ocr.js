"use strict";

/**
 * Reads a receipt image with Tesseract, all local.
 *
 * One pass over a smudged receipt misreads something different every time, so
 * each printed line is read three ways: Tesseract on the cleaned image,
 * Tesseract on the untouched image, and the Costco font matcher (glyphs.js).
 * Every reading is kept; config.js picks between them using the receipt's own
 * arithmetic.
 *
 * Result: { text, rows: [{ readings: [{ text, weight }] }] }, best first.
 */
(function (root) {
  const PSM_BLOCK = "6";
  // "=" "%" and lowercase are included on purpose: limiting the set to
  // capitals makes Tesseract turn "Items Sold: 24" into "I S: 24".
  const PAGE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789@.,/-#:$=%&* ";
  const PRICE_WORD = /^\$?\d{1,3}(?:[.,]?\d{3})*[.,]\d{2}-?$/;

  function median(nums) {
    const s = [...nums].sort((a, b) => a - b);
    return s.length ? s[s.length >> 1] : 0;
  }

  function linesFrom(data, dx, dy) {
    const out = [];
    for (const block of data.blocks || [])
      for (const par of block.paragraphs || [])
        for (const line of par.lines || []) {
          const words = (line.words || []).map((w) => ({
            text: w.text, conf: w.confidence,
            x0: w.bbox.x0 + dx, x1: w.bbox.x1 + dx, y0: w.bbox.y0 + dy, y1: w.bbox.y1 + dy,
          }));
          if (words.length) out.push({ text: line.text.trim(), conf: line.confidence, words });
        }
    return out;
  }

  async function read(worker, canvas) {
    await worker.setParameters({ tessedit_pageseg_mode: PSM_BLOCK, tessedit_char_whitelist: PAGE_CHARS, preserve_interword_spaces: "1" });
    return (await worker.recognize(canvas, {}, { text: false, blocks: true })).data;
  }

  // Groups the lines of both page passes into physical rows by height on the page.
  function buildRows(passes, th) {
    const rows = [];
    passes.forEach((lines, pass) => {
      for (const line of lines) {
        // Word boxes of real text are about one character tall; noise is not.
        const solid = line.words.filter((w) => w.y1 - w.y0 > th * 0.5 && w.y1 - w.y0 < th * 2 && /[A-Za-z0-9]/.test(w.text));
        if (!solid.length) continue;
        const y = median(solid.map((w) => (w.y0 + w.y1) / 2));
        let row = rows.find((r) => Math.abs(r.y - y) < th * 0.5);
        if (!row) { row = { y, readings: [], words: [] }; rows.push(row); }
        row.readings.push({ text: line.text, conf: line.conf, words: line.words });
        row.words.push(...solid);
      }
    });
    rows.sort((a, b) => a.y - b.y);
    return rows;
  }

  // Tesseract sometimes skips a smudged line altogether. Rows are printed at
  // an even pitch, so a double-height gap means one is missing: add it back.
  function addSkippedRows(rows, th) {
    const gaps = rows.slice(1).map((r, i) => r.y - rows[i].y).filter((g) => g > th && g < th * 2);
    const pitch = median(gaps) || th * 1.4;
    const out = [];
    rows.forEach((row, i) => {
      out.push(row);
      const next = rows[i + 1];
      if (!next) return;
      const n = Math.round((next.y - row.y) / pitch);
      for (let k = 1; k < n && n <= 4; k++) out.push({ y: row.y + ((next.y - row.y) * k) / n, readings: [], words: [], skipped: true });
    });
    return out;
  }

  // "?" marks a character the font matcher couldn't tell. A number with one in
  // it is worse than no number, so drop the word (a finished price survives).
  function tidyGlyphs(line) {
    return line.replace(/\S+/g, (tok) => {
      if (!tok.includes("?")) return tok;
      const price = tok.match(/^(\d+\.\d\d-?)\?+$/);
      if (price) return price[1];
      return /\d/.test(tok) ? "" : tok.replace(/\?+/g, "");
    }).trim();
  }

  // Runs the font matcher (glyphs.js) over the same rows.
  function readGlyphs(canvas, rows) {
    const spans = rows.flatMap((r) => r.words)
      .filter((w) => /^[A-Z0-9]{4,}$/.test(w.text) && !/^1|1$/.test(w.text))
      .map((w) => (w.x1 - w.x0) / (w.text.length - 0.1));
    const pitch = median(spans);
    if (!pitch) return { x0: 0, x1: canvas.width, lines: rows.map(() => ({ sure: "", guess: "", conf: 0, words: [], tilt: 0, ink: 0 })) };
    const k = root.Glyphs.PITCH / pitch;
    const w = Math.round(canvas.width * k), h = Math.round(canvas.height * k);
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, 0, 0, w, h);
    const gray = root.ImgProc.toGray(ctx.getImageData(0, 0, w, h).data, w * h);
    const bin = root.ImgProc.adaptiveThreshold(gray, w, h, Math.round(w * 0.12) | 1);

    // The text block's left and right edges, ignoring margin noise.
    const starts = rows.filter((r) => r.words.length >= 4).map((r) => Math.min(...r.words.map((q) => q.x0))).sort((a, b) => a - b);
    const prices = rows.flatMap((r) => r.words.filter((q) => PRICE_WORD.test(q.text))).map((q) => q.x1).sort((a, b) => a - b);
    const x0 = Math.max(0, (starts[Math.floor(starts.length * 0.15)] || 0) - pitch * 1.5);
    const x1 = Math.min(canvas.width, prices.length >= 3 ? prices[Math.floor(prices.length * 0.8)] + pitch * 2.8 : canvas.width);

    // Scans are slightly tilted, and not evenly, so measure it per row.
    const tilt = rows.map((r) => {
      const a = [...r.words].sort((p, q) => p.x0 - q.x0);
      const f = a[0], l = a[a.length - 1];
      return f && l.x0 - f.x0 > pitch * 12 ? ((l.y0 + l.y1) - (f.y0 + f.y1)) / 2 / (l.x0 - f.x0) : null;
    });
    const lines = rows.map((r, i) => {
      const near = tilt.map((t, j) => [t, Math.abs(i - j)]).filter(([t]) => t !== null).sort((a, b) => a[1] - b[1]).slice(0, 7).map(([t]) => t);
      const slope = median(near);
      const mid = r.words.length ? median(r.words.map((q) => (q.x0 + q.x1) / 2)) : (x0 + x1) / 2;
      return { y: (r.y - (mid - x0) * slope) * k, slope, x0: x0 * k, x1: x1 * k };
    });
    const read = root.Glyphs.readLines(bin, w, h, lines);
    return {
      x0, x1,
      lines: read.map((r, i) => ({
        sure: tidyGlyphs(r.sure), guess: tidyGlyphs(r.guess), conf: r.conf, words: r.words,
        // How far this line climbs or drops across the page.
        tilt: Math.abs(lines[i].slope) * (x1 - x0),
      })),
    };
  }

  async function readReceipt(worker, source, onProgress) {
    const img = root.ImgProc.cleanImageForOcr(source);
    const th = img.textHeight;
    const step = (p) => onProgress && onProgress(p);

    step(0.02);
    const a = linesFrom(await read(worker, img.clean), img.offsetX, img.offsetY);
    step(0.45);
    const b = linesFrom(await read(worker, img.plain), 0, 0);
    step(0.85);
    const rows = addSkippedRows(buildRows([a, b], th), th);

    // The font matcher outvotes Tesseract's two passes even when they agree:
    // they tend to make the same mistake.
    const glyphs = readGlyphs(img.plain, rows);
    glyphs.lines.forEach(({ sure, guess, conf, words }, i) => {
      if (guess && guess !== sure) rows[i].readings.push({ text: guess, weight: 0.5, conf: 0, words: [] });
      if (sure) rows[i].readings.unshift({ text: sure, weight: 2.1, conf, words, glyph: true });
    });
    step(1);
    // An unreadable row is kept: config.js needs to know a line was there.
    for (const r of rows) if (!r.readings.length) r.readings.push({ text: "", conf: 0, words: [] });
    const toPage = (n) => Math.round(n / img.scale); // back to the original image
    return {
      text: rows.map((r) => r.readings.map((x) => x.text).join("   |   ")).join("\n"),
      rows: rows.map((r, i) => {
        const half = th * 0.65 + glyphs.lines[i].tilt / 2;
        return {
          // Where the line is on the original image: the full width of the text.
          box: { x0: toPage(glyphs.x0), x1: toPage(glyphs.x1), y0: toPage(r.y - half), y1: toPage(r.y + half) },
          readings: r.readings.map(({ text, weight, conf, words, glyph }) => ({
            text, weight: weight || 1, conf: Math.round(conf), glyph: !!glyph,
            words: (words || []).map((q) => ({ text: q.text, conf: Math.round(q.conf) })),
          })),
        };
      }),
    };
  }

  const api = { readReceipt };
  if (typeof window !== "undefined") root.ReceiptOcr = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
