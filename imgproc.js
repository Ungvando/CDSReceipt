"use strict";

/**
 * Image cleanup before OCR. Pure array maths (no DOM, no libraries) except
 * cleanImageForOcr(), which wraps it with a canvas.
 *
 * Steps: scale -> grayscale -> adaptive threshold -> remove blobs that cannot
 * be text (specks, smears, logo, barcode, dark edges) -> crop to the text.
 */
(function (root) {
  // Receipts are read best when a character is roughly 35-45px tall, which
  // for a Costco receipt means a page about 1250px wide. Small scans are
  // enlarged 2x; big phone photos are brought down.
  function pickScale(width) {
    if (width <= 1000) return 2;
    if (width > 1800) return 1400 / width;
    return 1;
  }

  function toGray(rgba, n) {
    const gray = new Uint8Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const a = rgba[p + 3] / 255;
      const y = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      gray[i] = Math.round(y * a + 255 * (1 - a)); // transparent = white paper
    }
    return gray;
  }

  // A pixel is ink if it is clearly darker than the average of the window
  // around it. Solid black areas bigger than the window (shadows, dark
  // scanner edges) average to black and so drop out on their own.
  function adaptiveThreshold(gray, w, h, win) {
    const sum = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += gray[y * w + x];
        sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
      }
    }
    const bin = new Uint8Array(w * h);
    const r = win >> 1;
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        const total = sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0];
        const mean = total / ((x1 - x0) * (y1 - y0));
        const g = gray[y * w + x];
        bin[y * w + x] = g < mean - 12 && g < 170 ? 1 : 0;
      }
    }
    return bin;
  }

  // 8-connected components, iterative flood fill.
  function findBlobs(bin, w, h) {
    const label = new Int32Array(w * h);
    const stack = new Int32Array(w * h);
    const blobs = [null];
    for (let s = 0; s < bin.length; s++) {
      if (!bin[s] || label[s]) continue;
      const id = blobs.length;
      const b = { x0: w, y0: h, x1: 0, y1: 0, area: 0 };
      let top = 0;
      stack[top++] = s;
      label[s] = id;
      while (top) {
        const p = stack[--top];
        const x = p % w, y = (p - x) / w;
        b.area++;
        if (x < b.x0) b.x0 = x;
        if (x > b.x1) b.x1 = x;
        if (y < b.y0) b.y0 = y;
        if (y > b.y1) b.y1 = y;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const q = ny * w + nx;
            if (bin[q] && !label[q]) { label[q] = id; stack[top++] = q; }
          }
        }
      }
      b.w = b.x1 - b.x0 + 1;
      b.h = b.y1 - b.y0 + 1;
      blobs.push(b);
    }
    return { label, blobs };
  }

  function median(nums) {
    if (!nums.length) return 0;
    const s = [...nums].sort((a, b) => a - b);
    return s[s.length >> 1];
  }

  // Keep letters; keep dots/dashes only next to a letter; drop the rest.
  function classifyBlobs(blobs, w, h) {
    const th = median(blobs.filter((b) => b && b.h >= w * 0.02 && b.h <= w * 0.06 && b.w <= w * 0.06).map((b) => b.h)) || w * 0.035;
    const keep = new Uint8Array(blobs.length);
    const cell = Math.max(8, Math.round(th * 2));
    const grid = new Map();
    for (let i = 1; i < blobs.length; i++) {
      const b = blobs[i];
      const letter = b.h >= th * 0.55 && b.h <= th * 2.3 && b.w <= th * 9 && b.w >= 2 && b.area >= b.w * b.h * 0.12;
      if (!letter) continue;
      keep[i] = 1;
      for (let gy = Math.floor(b.y0 / cell); gy <= Math.floor(b.y1 / cell); gy++)
        for (let gx = Math.floor(b.x0 / cell); gx <= Math.floor(b.x1 / cell); gx++) {
          const k = gy * 100000 + gx;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push(b);
        }
    }
    const minDot = (th * 0.11) ** 2;
    for (let i = 1; i < blobs.length; i++) {
      const b = blobs[i];
      if (keep[i] || b.h > th * 0.6 || b.w > th * 1.2 || b.area < minDot) continue;
      const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
      let near = false;
      for (let gy = Math.floor(cy / cell) - 1; gy <= Math.floor(cy / cell) + 1 && !near; gy++)
        for (let gx = Math.floor(cx / cell) - 1; gx <= Math.floor(cx / cell) + 1 && !near; gx++)
          for (const n of grid.get(gy * 100000 + gx) || []) {
            const gap = Math.max(n.x0 - b.x1, b.x0 - n.x1, 0);
            if (gap <= th * 0.8 && cy >= n.y0 - th * 0.25 && cy <= n.y1 + th * 0.25) { near = true; break; }
          }
      if (near) keep[i] = 2;
    }
    return { keep, th };
  }

  // A stroke is several pixels thick; speckle is not. Dropping pixels with few
  // inked neighbours cuts the hair-thin bridges that tie speckle to letters.
  function despeckle(bin, w, h) {
    const out = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const p = y * w + x;
        if (!bin[p]) continue;
        const n = bin[p - w - 1] + bin[p - w] + bin[p - w + 1] + bin[p - 1] + bin[p + 1] + bin[p + w - 1] + bin[p + w] + bin[p + w + 1];
        if (n >= 4) out[p] = 1;
      }
    return out;
  }

  // Letters swallowed by a smear form one oversized blob. Erase only its
  // solid parts so any letters sticking out of it survive.
  function eraseSolidParts(bin, w, h, label, blobs, th) {
    const big = blobs.map((b) => !!b && (b.h > th * 2.3 || b.w > th * 9));
    if (!big.some(Boolean)) return;
    const r = Math.round(th * 0.3);
    const sum = new Uint32Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += bin[y * w + x];
        sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
      }
    }
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (!bin[p] || !big[label[p]]) continue;
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1), y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
        const n = sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0];
        if (n > (x1 - x0) * (y1 - y0) * 0.72) bin[p] = 0;
      }
  }

  // Cleans a grayscale page. Returns { data, width, height } (0 = ink).
  function cleanGray(gray, w, h) {
    let bin = despeckle(adaptiveThreshold(gray, w, h, Math.round(w * 0.1) | 1), w, h);
    const first = findBlobs(bin, w, h);
    eraseSolidParts(bin, w, h, first.label, first.blobs, classifyBlobs(first.blobs, w, h).th);
    bin = despeckle(bin, w, h);
    const { label, blobs } = findBlobs(bin, w, h);
    const { keep, th } = classifyBlobs(blobs, w, h);

    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    for (let i = 1; i < blobs.length; i++) {
      if (keep[i] !== 1) continue;
      const b = blobs[i];
      x0 = Math.min(x0, b.x0); x1 = Math.max(x1, b.x1);
      y0 = Math.min(y0, b.y0); y1 = Math.max(y1, b.y1);
    }
    if (x1 <= x0 || y1 <= y0) { x0 = 0; y0 = 0; x1 = w - 1; y1 = h - 1; }
    const pad = Math.round(th);
    const cw = x1 - x0 + 1 + pad * 2, ch = y1 - y0 + 1 + pad * 2;
    const out = new Uint8Array(cw * ch).fill(255);
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++)
        if (keep[label[y * w + x]]) out[(y - y0 + pad) * cw + x - x0 + pad] = 0;
    return { data: out, width: cw, height: ch, textHeight: th, offsetX: x0 - pad, offsetY: y0 - pad,
      // Character-sized shapes, in plain-image coordinates, for glyphs.js.
      blobs: blobs.map((b, i) => (b && keep[i] ? { x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, w: b.w, h: b.h, dot: keep[i] === 2 } : null)).filter(Boolean) };
  }

  // <img>/<canvas>/ImageBitmap -> { plain, clean, textHeight, offsetX, offsetY }.
  // "plain" is only rescaled; "clean" is tidied and cropped, and its (0,0) sits
  // at (offsetX, offsetY) on "plain".
  function cleanImageForOcr(source) {
    const sw = source.naturalWidth || source.width, sh = source.naturalHeight || source.height;
    const k = pickScale(sw);
    const w = Math.round(sw * k), h = Math.round(sh * k);
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, w, h);
    const out = cleanGray(toGray(ctx.getImageData(0, 0, w, h).data, w * h), w, h);
    const oc = document.createElement("canvas");
    oc.width = out.width; oc.height = out.height;
    const octx = oc.getContext("2d");
    const img = octx.createImageData(out.width, out.height);
    for (let i = 0, p = 0; i < out.data.length; i++, p += 4) {
      img.data[p] = img.data[p + 1] = img.data[p + 2] = out.data[i];
      img.data[p + 3] = 255;
    }
    octx.putImageData(img, 0, 0);
    return { plain: c, clean: oc, scale: k, textHeight: out.textHeight, offsetX: out.offsetX, offsetY: out.offsetY, blobs: out.blobs, bits: out };
  }

  const api = { pickScale, toGray, adaptiveThreshold, findBlobs, classifyBlobs, cleanGray, cleanImageForOcr };
  if (typeof window !== "undefined") root.ImgProc = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
