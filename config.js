"use strict";

/**
 * Costco receipt rules. Pure text + arithmetic: no network, no DOM.
 *
 * extractFields(input, { fileName })
 *   input: plain text, or ocr.js's { text, rows: [{ readings: [{ text }] }] }.
 *
 * OCR input carries several readings of each printed line. Every reading is
 * parsed, and where they disagree the receipt's own sums decide:
 *   qty x unit price = line total, and items + fees - coupons = SUBTOTAL.
 *
 * Money is handled in whole cents internally.
 */

// Wrapped so its names can't clash with browser globals such as window.top.
(function () {
// ---- Small helpers --------------------------------------------------------

const toCents = (s) => parseInt(String(s).replace(/\D/g, ""), 10);
const dollars = (c) => (c === null || c === undefined ? null : Math.round(c) / 100);
const fmt = (c) => (c / 100).toFixed(2);

// Parses anything a person might type or a receipt might print as money:
// "1,299.99", "$10.00", "15,00", "-5.00". Returns dollars or null.
function parseMoney(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  let s = String(value === null || value === undefined ? "" : value).replace(/[$\s]/g, "");
  const neg = /^[-−–]|[-−–]$/.test(s);
  s = s.replace(/[-−–]/g, "");
  if (!/\d/.test(s) || /[^\d.,]/.test(s)) return null;
  const dec = s.match(/^(.*)[.,](\d{1,2})$/); // last separator + 1-2 digits = cents
  const n = dec ? parseFloat(`${dec[1].replace(/[.,]/g, "") || "0"}.${dec[2]}`) : parseFloat(s.replace(/[.,]/g, ""));
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}

// Letters OCR confuses with digits. Only applied inside numbers.
const DIGIT_FIX = { O: "0", o: "0", D: "0", Q: "0", I: "1", l: "1", "|": "1", "!": "1", S: "5", s: "5", B: "8" };

function numericToken(tok) {
  const t = tok.replace(/^[^A-Za-z0-9|!]+|[^A-Za-z0-9|!]+$/g, "").replace(/^[A-Z]{1,2}(?=\d{4,}$)/, "");
  if (!t) return null;
  const real = (t.match(/\d/g) || []).length;
  if (real * 2 < t.length) return null; // mostly letters: a word, not a number
  let out = "";
  for (const ch of t) {
    const d = /\d/.test(ch) ? ch : DIGIT_FIX[ch];
    if (!d) return null;
    out += d;
  }
  return out;
}

function digitDiff(a, b) {
  const x = String(a), y = String(b);
  if (x.length !== y.length) return 3 + Math.abs(x.length - y.length);
  let n = 0;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) n++;
  return n;
}

// Weighted vote: Map value -> weight.
const vote = (map, value, w) => map.set(value, (map.get(value) || 0) + w);
const ranked = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]);
const top = (map) => (map.size ? ranked(map)[0][0] : null);

// ---- Line patterns --------------------------------------------------------

// 1,299.99 | 1299.99 | 15,00 | 1.299,99
const MONEY = "\\d{1,3}(?:[.,]\\d{3})+[.,]\\d{2}|\\d{1,6}[.,]\\d{2}";
// A price at the end of the line, an optional "-", then at most a little junk.
const PRICE_END = new RegExp(`(?:^|[^\\d.,])(${MONEY})(?!\\d)\\s*([-–—~])?\\s*(\\S{0,3}(?:\\s+\\S{1,3}){0,2})\\s*$`);

const PAYMENT = /\bAID\b|APPROV|X{5,}|\bAMEX\b|\bVISA\b|MASTERCARD|\bTEND\b|\bAMOUNT\b|A?RID:/i;
const SUBTOTAL = /s[uo][bs8]\W?\s*t[o0]|\bs\w{1,3}t[o0]ta[l1i]/i;
const TOTAL = /\bt[o0]t[ao][l1i]\b/i;
const TAX = /^\W*T[RH]?[AR]X\b/i;
const OTHER_META = /^\W*(?:CASH|CHANGE)\b|\bBOB\b|BASKET|SCANNED|INSTANT\s+SAV|ITEMS\s+SOLD|SELF.?CHECK/i;
const FEE = /CA\s*RE[DO0]E|REDEMP|\bCRV\b/i;
const MEMBER = /\b1{3}\d{9}\b|\bmem\w{0,3}ber\b/i;

function priceAtEnd(line) {
  const m = line.match(PRICE_END);
  if (!m) return null;
  return {
    cents: toCents(m[1]),
    negative: !!m[2],
    letter: (m[3].match(/^([A-Z])(?![A-Za-z0-9])/) || [])[1] || "", // "24.99 A", "5.00-A": the tax code
    left: line.slice(0, m.index + m[0].indexOf(m[1])).trim(),
  };
}

// "E  2083594 MASON PARKER" -> { number, description }
function splitNumberAndName(left) {
  const toks = left.split(/[\s,;]+/).filter(Boolean);
  let i = 0;
  while (i < toks.length) {
    let num = "", j = i;
    while (j < toks.length) {
      const n = numericToken(toks[j]);
      if (!n || (num && num.length + n.length > 7)) break;
      num += n;
      j++;
    }
    if (num.length >= 3) return { number: num.slice(-7), description: cleanName(toks.slice(j).join(" ")) };
    if (/[A-Za-z]{3,}/.test(toks[i])) break; // the name has started
    i = Math.max(j, i + 1);
  }
  return { number: null, description: cleanName(toks.slice(i).join(" ")) };
}

function cleanName(s) {
  return s.replace(/[^A-Za-z0-9 .&/%'-]/g, " ").replace(/^[\s.\-'/]+|[\s.\-'/]+$/g, "").replace(/\s+/g, " ").trim();
}

// "2 @ 12.89", and what OCR makes of it: "2 8 12.89", "2812.89", "212.89".
// Returns possible { q, u } readings, or null. u is null if only "2 @" survived.
function parseQty(line) {
  const s = line.replace(/^[\W_]*(?:[A-Z]{1,2}\W\s*)?/, "");
  if (/\d[-–—]\s*$/.test(s)) return null; // "10.00-" is the tail of a coupon
  let m = s.match(new RegExp(`^([\\dOIl]{1,3})\\s*[@©®€¢]\\s*\\$?\\s*(${MONEY})(?!\\d)`));
  if (m) {
    const q = +numericToken(m[1]);
    return q ? { sure: true, options: [{ q, u: toCents(m[2]) }] } : null;
  }
  m = s.match(/^(\d{1,3})\s*[@©®€¢]/);
  if (m && +m[1]) return { sure: true, options: [{ q: +m[1], u: null }] };
  m = s.match(new RegExp(`^(\\d{1,3})\\s+[8BeEQ6aGgCo&*-]\\s+\\$?(${MONEY})(?!\\d)`)) || s.match(new RegExp(`^(\\d{1,3})\\s*[BeQ&]\\s*\\$?(${MONEY})(?!\\d)`));
  if (m && +m[1]) return { sure: true, options: [{ q: +m[1], u: toCents(m[2]) }] };

  m = s.match(new RegExp(`^[@©®€]\\s*(${MONEY})(?!\\d)`));
  if (m) return { sure: true, options: [{ q: null, u: toCents(m[1]) }] };

  // All digits: the "@" has become a digit, or vanished.
  m = s.match(/^(\d{1,2})\s*[.:]?\s*(\d{0,2})\s*(\d{1,3}[.,]\d{2})(?!\d)(?:\s+[-–—])?(?:\s*\S{1,3}){0,3}$/);
  if (!m) return null;
  const all = (m[1] + m[2] + m[3]).replace(/[.,]/g, "");
  if (all.length < 4) return null;
  // It may also be a bare "11.99" whose "6 @" is gone.
  const options = [{ q: null, u: toCents(m[1] + m[2] + m[3]) }];
  for (const n of [1, 2]) {
    const q = +all.slice(0, n), rest = all.slice(n);
    if (!q) continue;
    if (rest.length >= 4 && /[8260]/.test(rest[0]) && rest[1] !== "0") options.push({ q, u: +rest.slice(1) });
    if (rest.length >= 3 && rest[0] !== "0") options.push({ q, u: +rest });
  }
  // "38 26.49" -> the spaces say where the qty ends.
  return { sure: /^\d{1,2}8?\s+\d/.test(s), options };
}

// A coupon is "E 0000402783 /19028   5.00-". Any one of these is enough:
// a "/ITEMNUMBER", or a code starting 0000, so a lost "-" or "/" can't hide it.
function parseCoupon(line) {
  const price = priceAtEnd(line) || { cents: null, negative: false, left: line };
  const left = price.left.replace(/^\W*(?:[A-Za-z]{1,2}\W?\s+)?/, "");
  const tail = price.left.match(/\/\s*([\dOISB|l]{4,8})$/);
  if (tail && /\d{4,}/.test(left) && !/[A-Za-z]{4,}/.test(left)) {
    const target = numericToken(tail[1]);
    if (target) return { target: target.slice(-7), cents: price.cents };
  }
  const slash = left.match(/^([\dOoISB|l. ]*)\s*\/\s*([\dOISB|l ]{3,9})$/);
  if (slash) {
    const target = numericToken(slash[2].replace(/\s/g, ""));
    if (target) return { target: target.slice(-7), cents: price.cents };
  }
  // "/" read as 7 and the zeros garbled: a 10-digit code, a number, no name.
  const pair = left.match(/^\D{0,2}\d{6,11}\s+7?(\d{5,7})$/);
  if (pair && price.cents !== null) return { target: pair[1], cents: price.cents };
  const code = left.match(/^([O0o]{3,}[\dOoISB]*)(.*)$/);
  if (code) {
    // Codes are 10 digits, so anything past that is a glued-on item number.
    const digits = [...code[1]].map((c) => DIGIT_FIX[c] || c).join("");
    const runs = `${digits.slice(10)} ${code[2]}`.match(/\d{3,}/g) || [];
    return { target: runs.length ? runs[runs.length - 1].slice(-7) : null, cents: price.cents };
  }
  // Only "... 10.00-" survived: no name, so not a returned product.
  if (price.negative && price.left && !/[A-Za-z]{3,}/.test(left)) {
    const runs = left.match(/\d{3,}/g) || [];
    return { target: runs.length ? runs[runs.length - 1].slice(-7) : null, cents: price.cents, weak: true };
  }
  return null;
}

// One reading of one line -> { kind, ... }
function parseLine(raw) {
  const parsed = parseKind(raw);
  const price = ["item", "coupon", "fee"].includes(parsed.kind) && priceAtEnd(raw.trim());
  return price && price.letter ? { ...parsed, letter: price.letter } : parsed;
}

function parseKind(raw) {
  const line = raw.trim();
  const price = priceAtEnd(line);
  const split = splitNumberAndName(price ? price.left : line);
  const hasItem = !!(price && split.number && /[A-Za-z]{2,}/.test(split.description));

  if (/\bVOID\b/i.test(line)) {
    const rest = line.replace(/\W*\bVOID\b\W*/i, " ").trim();
    const p = priceAtEnd(rest);
    const s = p ? splitNumberAndName(p.left) : null;
    return { kind: "void", number: s && s.number, cents: p ? p.cents : null };
  }
  if (!hasItem) {
    if (PAYMENT.test(line)) return { kind: "payment" };
    if (SUBTOTAL.test(line)) return { kind: "subtotal", cents: price ? price.cents : null };
    if (TAX.test(line)) return { kind: "tax", cents: price ? price.cents : null };
    if (TOTAL.test(line) || OTHER_META.test(line)) return { kind: "meta" };
    if (MEMBER.test(line)) return { kind: "member" };
  }
  if (FEE.test(line) || (price && /[1-9]0{6,}\b/.test(price.left)))
    return { kind: "fee", cents: price ? price.cents : null };
  const coupon = !PAYMENT.test(line) && parseCoupon(line);
  if (coupon) return { kind: "coupon", ...coupon };
  const item = () => ({
    kind: "item", number: split.number, description: split.description,
    cents: price ? price.cents : null, negative: !!(price && price.negative),
  });
  if (hasItem) return item();
  const qty = parseQty(line);
  if (qty) return { kind: "qty", ...qty };
  if (price) return split.number || /[A-Za-z]{3,}/.test(split.description) ? item() : { kind: "price", cents: price.cents };
  if (split.number && split.number.length >= 4 && /[A-Za-z]{3,}/.test(split.description)) return item();
  return { kind: "junk" };
}

// ---- Rows: combine the readings of each line -------------------------------

function toRows(input) {
  if (input && Array.isArray(input.rows)) {
    return input.rows.map((r) => ({ ocr: true, readings: r.readings.map((x) => ({ text: x.text, w: x.weight || 1, conf: x.conf, words: x.words })) }));
  }
  return String(input || "").split(/\r?\n/).filter((l) => l.trim()).map((text) => ({ ocr: false, readings: [{ text, w: 1 }] }));
}

// Kinds that win over a same-or-slightly-better vote, most telling first.
const KIND_BONUS = { void: 1, subtotal: 1, payment: 0.8, tax: 1.2, meta: 1.2, fee: 0.6, coupon: 0.4, qty: 0.2, junk: -0.3, price: -0.3 };
const PRICED = ["item", "fee", "coupon", "price", "subtotal", "tax"];

function readRow(row) {
  const parsed = row.readings.map((r) => ({ ...parseLine(r.text), w: r.w, text: r.text }));
  const kinds = new Map();
  for (const p of parsed) vote(kinds, p.kind, p.w * (p.kind === "junk" ? 0.15 : p.weak ? 0.5 : 1));
  for (const k of kinds.keys()) kinds.set(k, kinds.get(k) + (KIND_BONUS[k] || 0));
  const kind = top(kinds);
  const same = parsed.filter((p) => p.kind === kind);
  const out = { kind, ocr: row.ocr, text: parsed.length ? parsed[0].text : "", numbers: new Map(), cents: new Map(), targets: new Map(), qty: [] };
  for (const p of parsed) {
    // Item, fee, coupon and bare-price readings all show the same printed price.
    const usable = p.kind === kind || (PRICED.includes(kind) && PRICED.includes(p.kind));
    if (usable && p.cents !== null && p.cents !== undefined) vote(out.cents, p.cents, p.w);
  }
  for (const p of same) {
    if (p.number) vote(out.numbers, p.number, p.w * (p.number.length >= 4 ? 1 : 0.5));
    if (p.target) vote(out.targets, p.target, p.w);
    for (const o of p.options || []) out.qty.push({ ...o, w: p.sure ? p.w : p.w * 0.4 });
    if (p.kind === "void" && (!out.voided || p.number)) out.voided = p;
  }
  // Names: two readings that agree beat one that doesn't. If a smear cut the
  // winner short, take the reading that carries on from it.
  const names = new Map();
  for (const p of same) {
    const name = (p.description || "").replace(/\s+\S{0,3}\.\d\S*(\s.*)?$/, "").replace(/\s+\d{1,3}\.\s.*$/, "").replace(/\s+\S$/, "");
    if (name) vote(names, name, Math.min(p.w, 1.5));
  }
  const name = top(names) || "";
  out.description = [...names.keys()].find((n) => n.length > name.length + 1 && n.startsWith(name)) || name;
  // "A" is trusted from any reading; other letters need to win the vote, and
  // extractFields drops them unless the receipt lists a rate for them.
  const letters = new Map();
  for (const p of same) if (p.letter) vote(letters, p.letter, p.w);
  out.letter = letters.has("A") ? "A" : top(letters) || "";
  out.negative = same.filter((p) => p.negative).length * 2 > same.length;
  return out;
}

// ---- Item rows --------------------------------------------------------------

const NO_PRICE = "price unreadable — type it in";
const UNREADABLE = "unreadable item — type in the item number";

function newEntry(kind, row, pending) {
  return {
    kind, // item | fee | coupon
    row,
    lines: [...(pending ? pending.lines : []), ...(row ? [row.idx] : [])], // where on the receipt it came from
    number: (row && top(row.numbers)) || "",
    description: row ? row.description : "",
    letter: (row && row.letter) || "",
    taxable: !!(row && row.letter),
    negative: !!(row && row.negative),
    totals: row ? row.cents : new Map(),
    qtyOptions: pending ? pending.qty : null,
    target: row ? top(row.targets) : null,
    status: "ok",
    notes: [],
  };
}

function mark(entry, status, note) {
  if (status === "review" || entry.status === "ok") entry.status = status;
  if (note && !entry.notes.includes(note)) entry.notes.push(note);
}

// Settles qty, unit price and total for one entry; leaves other plausible
// answers in entry.alts for the receipt-wide money check to try.
function settle(entry) {
  const totals = ranked(entry.totals);
  entry.alts = [];
  if (!entry.qtyOptions || !entry.qtyOptions.length) {
    const t = totals.length ? totals[0][0] : 0;
    Object.assign(entry, { q: 1, u: t, t });
    if (!totals.length) { entry.noPrice = true; mark(entry, "review", NO_PRICE); }
    const sum = totals.reduce((n, [, w]) => n + w, 0) || 1;
    entry.conf = totals.length ? (totals[0][1] / sum) * Math.min(1, totals[0][1] / 2) : 0;
    entry.alts = totals.slice(1).map(([c, w]) => ({ q: 1, u: c, t: c, w }));
    return;
  }

  const pairs = new Map();
  for (const o of entry.qtyOptions) vote(pairs, `${o.q || ""}|${o.u === null ? "" : o.u}`, o.w);
  const qs = ranked(pairs).map(([k, w]) => {
    const [q, u] = k.split("|");
    return { q: +q || null, u: u === "" ? null : +u, w };
  });

  // "? @ 22.99": the quantity is however many times 22.99 goes into the total.
  for (const o of [...qs]) {
    if (o.q) continue;
    qs.splice(qs.indexOf(o), 1);
    for (const [t] of totals) if (t % o.u === 0 && t / o.u < 200) qs.push({ q: t / o.u, u: o.u, w: o.w, worked: true });
  }
  if (!qs.length) {
    const had = entry.qtyOptions;
    entry.qtyOptions = null;
    settle(entry);
    entry.qtyOptions = had;
    mark(entry, "review", "quantity unreadable — check it");
    return;
  }

  const exact = [];
  for (const { q, u, w } of qs) for (const [t, tw] of totals) if (u !== null && q * u === t) exact.push({ q, u, t, w: w + tw, worked: qs.some((o) => o.worked && o.q === q && o.u === u) });
  if (exact.length) {
    exact.sort((a, b) => b.w - a.w);
    Object.assign(entry, exact[0]);
    entry.conf = 1;
    entry.proven = true; // qty x price agrees with the printed total
    if (entry.worked) mark(entry, "fixed", `fixed by math: ${fmt(entry.t)} ÷ ${fmt(entry.u)}`);
    else if (entry.t !== totals[0][0]) mark(entry, "fixed", `fixed by math: ${entry.q} × ${fmt(entry.u)}`);
    entry.alts = exact.slice(1);
    return;
  }

  // Nothing multiplies out: work one value out from the other two, changing
  // as few printed digits as possible.
  const cand = [];
  for (const { q, u, w } of qs) {
    if (u !== null) cand.push({ q, u, t: q * u, diff: totals.length ? Math.min(...totals.map(([t]) => digitDiff(t, q * u))) : 0, w, what: "total" });
    for (const [t, tw] of totals) {
      if (t % q === 0 && t > 0) cand.push({ q, u: t / q, t, diff: u === null ? 0 : digitDiff(u, t / q), w: w + tw, what: "unit price" });
      if (u && t % u === 0 && t / u >= 1 && t / u < 200) cand.push({ q: t / u, u, t, diff: digitDiff(q, t / u), w: w + tw, what: "quantity" });
    }
  }
  if (!cand.length) { // only a quantity, and nothing that divides
    const t = totals.length ? totals[0][0] : 0;
    Object.assign(entry, { q: qs[0].q, u: 0, t, conf: 0 });
    if (!totals.length) entry.noPrice = true;
    mark(entry, "review", NO_PRICE);
    return;
  }
  cand.sort((a, b) => a.diff - b.diff || b.w - a.w);
  const best = cand[0];
  Object.assign(entry, { q: best.q, u: best.u, t: best.t, conf: 0.3 });
  entry.alts = cand.slice(1).filter((c) => c.diff <= 2);
  const how = best.what === "total" ? `${best.q} × ${fmt(best.u)}` : best.what === "unit price" ? `${fmt(best.t)} ÷ ${best.q}` : `${fmt(best.t)} ÷ ${fmt(best.u)}`;
  if (best.diff > 2) mark(entry, "review", "quantity × price does not equal the total");
  else mark(entry, "fixed", `fixed by math: ${how}`);
}

// Walks the item region and builds the list of entries in printed order.
function buildEntries(rows) {
  const entries = [];
  let voidCount = 0;
  let pending = null; // a "N @ price" row waiting for its item
  let pendingVoid = false;

  const used = new Set(); // lines that ended up in an entry, or were voided

  const flushUnreadable = (totals, alsoLine) => {
    if (!pending) return;
    const e = newEntry("item", null, pending);
    if (alsoLine !== undefined) e.lines.push(alsoLine);
    if (totals) e.totals = totals;
    e.unreadable = true;
    entries.push(e);
    pending = null;
  };

  const sameNumber = (a, b) => a === b || (a && b && a.length === b.length && digitDiff(a, b) <= 1);

  // Removes the newest matching product (or, for a voided coupon, coupon).
  // Never anything else.
  const removeEntry = (kind, number, cents) => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.kind !== kind || !cents.some((c) => e.totals.has(c)) || !sameNumber(e.number, number)) continue;
      for (const l of e.lines) used.add(l);
      entries.splice(i, 1);
      if (kind === "item") voidCount++;
      return true;
    }
    return false;
  };

  const multiplies = (p, row) => p.qty.some((o) => o.u !== null && row.cents.has(o.q * o.u));

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const cents = [...row.cents.keys()];
    // A scanned line nobody could read, right above: perhaps a lost "N @ price".
    const lost = !!(row.ocr && i > 0 && ["junk", "price"].includes(rows[i - 1].kind) && !pending);
    const before = entries.length;

    if (["subtotal", "tax", "meta", "member", "payment"].includes(row.kind)) {
      flushUnreadable();
      pendingVoid = false;
    } else if (row.kind === "void") {
      used.add(row.idx);
      flushUnreadable();
      const v = row.voided;
      if (v && v.number && v.cents !== null) removeEntry("item", v.number, [v.cents]);
      else pendingVoid = true; // the reversal is printed on the next line
    } else if (row.kind === "qty") {
      flushUnreadable();
      pending = { qty: row.qty, lines: [row.idx] };
    } else if (row.kind === "junk") {
      if (!pending) continue;
      // A speck between "N @ price" and its item is not a lost item: if the
      // next line's total really is N x price, they belong together.
      const next = rows[i + 1];
      const speck = row.ocr && !/[A-Za-z]{4,}|\d{3,}/.test(row.text);
      if ((next && multiplies(pending, next)) || speck) pending.lines.push(row.idx);
      else flushUnreadable(null, row.idx);
    } else if (row.kind === "price") {
      // A price whose item is unreadable. In a scan, only trust it if it
      // multiplies out; otherwise it may be a fragment of another line.
      // Or it may be all that's left of "6 @ 11.99", if it divides the next total.
      const next = rows[i + 1];
      const asUnit = !pending && row.ocr && next && PRICED.includes(next.kind) && cents.filter((u) => [...next.cents.keys()].some((t) => t > u && t % u === 0));
      if (asUnit && asUnit.length) pending = { qty: asUnit.map((u) => ({ q: null, u, w: row.cents.get(u) })), lines: [row.idx] };
      else if (pending) flushUnreadable(!row.ocr || multiplies(pending, row) ? row.cents : null, row.idx);
      else if (!row.ocr) entries.push({ ...newEntry("item", row, null), unreadable: true });
    } else if (row.kind === "item") {
      const number = top(row.numbers);
      const last = entries[entries.length - 1];
      let reversed = (pendingVoid || row.negative) && removeEntry("item", number, cents);
      if (!reversed && row.negative && last && last.kind === "item" && cents.some((c) => last.totals.has(c))) {
        // Same price straight after, with a "-": a reversal, number misread.
        for (const l of entries.pop().lines) used.add(l);
        voidCount++;
        reversed = true;
      }
      pendingVoid = false;
      if (reversed) { used.add(row.idx); pending = null; continue; }
      const e = newEntry("item", row, pending);
      if (!number) e.unreadable = true;
      entries.push(e);
      pending = null;
    } else if (row.kind === "fee") {
      const e = newEntry("fee", row, pending);
      const owner = [...entries].reverse().find((x) => x.kind === "item");
      e.owner = owner || null;
      e.number = owner ? owner.number : "";
      e.description = "CA REDEMP";
      entries.push(e);
      pending = null;
    } else if (row.kind === "coupon") {
      const e = newEntry("coupon", row, pending);
      pending = null;
      attachCoupon(e, entries, row);
      if (pendingVoid && removeEntry("coupon", e.number, cents)) { used.add(row.idx); pendingVoid = false; continue; }
      pendingVoid = false;
      entries.push(e);
    }
    if (lost) for (const e of entries.slice(before)) e.lostLineAbove = rows[i - 1].idx;
  }
  flushUnreadable();
  for (const e of entries) {
    if (e.owner && !entries.includes(e.owner)) e.owner = null; // its item was voided
    settle(e);
    if (e.unreadable) { e.status = "review"; e.notes = [UNREADABLE]; }
    if (e.kind === "coupon" && e.lostLineAbove !== undefined && !e.qtyOptions && e.owner && e.owner.q > 1 && e.t % e.owner.q === 0) {
      Object.assign(e, { q: e.owner.q, u: e.t / e.owner.q });
      e.lines.unshift(e.lostLineAbove);
      mark(e, "fixed", `quantity line unreadable — assumed ${e.q}, like its item: ${fmt(e.t)} ÷ ${e.q}`);
    }
    if (e.kind === "item" && e.negative) mark(e, "review", "printed as a refund (negative)");
  }
  return { entries, voidCount, used };
}

// ---- What a person should look at --------------------------------------------

// Does at least one reader vouch for this value? Either it was sure of the
// whole line (and at least fairly sure of the word), or sure of the word.
function vouched(raw, test, limits) {
  return raw.readings.some((r) => {
    if (r.conf === undefined) return true; // plain text: nothing to doubt
    return (r.words || []).some((w) => test(w.text) && ((r.conf >= limits.line && w.conf >= limits.word) || w.conf >= limits.line));
  });
}
const showsNumber = (number) => (t) => numericToken(t.replace(/^.*\//, "")) === number;
const showsCents = (cents) => (t) => /\d[.,]\d{2}/.test(t) && toCents((t.match(/[\d.,]*\d[.,]\d{2}/) || [""])[0]) === cents;

// Reasons an entry needs a person, [] if none.
function reviewReasons(e, raw, limits) {
  const why = e.status === "review" ? [...e.notes] : [];
  const line = e.row && raw[e.row.idx];
  if (e.kind === "item" && e.number) {
    if (e.number.length < 4) why.push("item number has fewer than 4 digits");
    if (line) {
      const plain = line.readings.some((r) => r.text.split(/[\s,;/]+/).some((t) => t.replace(/\D/g, "") === e.number && !/[OoIlSBDQ|!]/.test(t.replace(/^[A-Z]{1,2}(?=\d{4,})/, ""))));
      if (!plain) why.push("item number had letters in it — check the digits");
      else if (!vouched(line, showsNumber(e.number), limits)) why.push("item number is hard to read");
    }
  }
  // A total that multiplies out, or that the math repaired, needs no vouching.
  if (line && !e.proven && e.status !== "fixed" && e.t && !vouched(line, showsCents(e.t), limits)) why.push("price is hard to read");
  return [...new Set(why)];
}

// Lines among the items that nothing was made of.
function findUnknownLines(rows, raw, entries, used) {
  const taken = new Set([...used, ...entries.flatMap((e) => e.lines)]);
  const at = entries.flatMap((e) => e.lines);
  const first = Math.min(...at), last = Math.max(...at);
  const out = [];
  let totals = false; // inside a SUBTOTAL / TAX / TOTAL / CASH block
  for (const row of rows) {
    if (row.kind === "subtotal") totals = true;
    else if (["item", "coupon", "fee", "qty"].includes(row.kind)) totals = false;
    if (totals || taken.has(row.idx) || !["junk", "price", "qty", "item", "coupon", "fee"].includes(row.kind)) continue;
    const texts = raw[row.idx].readings.map((r) => r.text);
    if (texts.some((t) => /BASKET|\bW*BOB\b|W{6,}|SCANNED/i.test(t))) continue; // a heading, not an item
    const price = row.cents.size > 0;
    // Between two items even a wordless smudge may have been a line.
    const digits = texts.some((t) => /\d{3,}|\d[.,]\d|\d\s*@/.test(t));
    const smudge = row.ocr && row.idx > first && row.idx < last && texts.some((t) => (t.match(/[A-Za-z0-9]/g) || []).length >= 4);
    if (!price && !digits && !smudge) continue;
    out.push({ line: row.idx, text: texts.find(Boolean) || "", price: price ? dollars(top(row.cents)) : null });
  }
  return out;
}

// Coupons are printed right under the item they discount, so a scanned target
// that is a digit or two off the item above is that item, misread.
function attachCoupon(coupon, entries, row) {
  const items = entries.filter((e) => e.kind === "item" && e.number);
  const readings = [...row.targets.keys()];
  coupon.owner = [...items].reverse().find((e) => readings.includes(e.number)) || null;
  if (!coupon.owner && items.length && row.ocr) {
    const last = items[items.length - 1];
    if (readings.some((t) => digitDiff(t, last.number) <= 2)) coupon.owner = last;
    else if (!readings.length && entries[entries.length - 1] === last) {
      coupon.owner = last;
      mark(coupon, "fixed", "item number unreadable — assumed to be the item above");
    }
  }
  coupon.number = coupon.owner ? coupon.owner.number : coupon.target || "";
  if (!coupon.owner) mark(coupon, "review", "coupon's item was not found on this receipt");
}

// ---- Receipt-wide math ------------------------------------------------------

const isMinus = (e) => e.kind === "coupon" || e.negative;
const signed = (e) => (isMinus(e) ? -e.t : e.t);
const SWAP_DIGITS = ["8", "6", "0", "9", "3", "5"];

// If the rows don't add up to the subtotal, first try the other readings OCR
// gave, then single-digit misreadings, least-confident number first.
// Returns the subtotal the rows now add up to, or null.
function reconcile(entries, subtotals, soldCount) {
  // The printed item count can restore a quantity whose "N @" line is lost.
  const short = soldCount === null ? 0 : soldCount - entries.reduce((n, e) => n + (e.kind === "item" ? e.q : 0), 0);
  if (short > 0) {
    const now = entries.reduce((n, e) => n + signed(e), 0);
    const could = entries.filter((e) => e.kind === "item" && e.q === 1 && !e.qtyOptions && e.t > 0 && e.lostLineAbove !== undefined);
    const tens = [];
    for (const e of could) {
      // The total may be misread too; the subtotal says what it should be.
      const wanted = subtotals.length ? e.t + subtotals[0][0] - now : e.t;
      if (wanted > 0 && wanted % (short + 1) === 0 && (wanted === e.t || [...e.totals.keys()].some((t) => digitDiff(t, wanted) <= 1))) tens.push({ e, t: wanted });
    }
    if (tens.length === 1) {
      const { e, t } = tens[0];
      Object.assign(e, { q: short + 1, u: t / (short + 1), t, conf: 0.5, alts: [] });
      e.lines.unshift(e.lostLineAbove);
      mark(e, "fixed", `fixed by math: item count is ${short} short, and ${fmt(t)} ÷ ${e.q} = ${fmt(e.u)}`);
    }
  }

  if (!subtotals.length) return null;

  // An unreadable price: the same item (or coupon) may appear elsewhere.
  for (const e of entries.filter((x) => x.noPrice && x.q === 1)) {
    const twin = entries.find((x) => x !== e && x.kind === e.kind && x.number === e.number && !x.noPrice && x.q === 1);
    if (!twin || !e.number) continue;
    Object.assign(e, { t: twin.t, u: twin.t, status: "ok", notes: [], noPrice: false, conf: 0.1 });
    mark(e, "fixed", "price unreadable — copied from the same item on this receipt");
  }
  // One unreadable price left: it is whatever the others leave over.
  const blanks = entries.filter((e) => e.noPrice && e.kind !== "coupon" && !e.negative);
  if (blanks.length === 1) {
    const e = blanks[0], gap = subtotals[0][0] - entries.reduce((n, x) => n + signed(x), 0);
    if (gap > 0 && gap % e.q === 0) {
      Object.assign(e, { t: gap, u: gap / e.q, status: "ok", notes: [], noPrice: false });
      mark(e, "fixed", `fixed by math: ${fmt(gap)} is what is missing from the subtotal`);
    }
  }
  const now = entries.reduce((n, e) => n + signed(e), 0);
  // A subtotal reading with little support must not be adopted just because
  // misread items happen to add up to it: that would be a false "OK".
  const credible = subtotals.filter(([, w]) => w >= subtotals[0][1] * 0.85);
  if (credible.some(([s]) => s === now)) return now;

  const count = entries.reduce((n, e) => n + (e.kind === "item" ? e.q : 0), 0);
  const order = [...entries].sort((a, b) => a.conf - b.conf);
  const pick = (e, alt) => ({ e, alt, delta: (isMinus(e) ? -1 : 1) * (alt.t - e.t), dq: e.kind === "item" ? alt.q - e.q : 0 });
  const countOk = (...ps) => {
    if (soldCount === null) return true;
    return Math.abs(count + ps.reduce((n, p) => n + p.dq, 0) - soldCount) <= Math.abs(count - soldCount);
  };
  const apply = (s, ...ps) => {
    for (const { e, alt } of ps) {
      mark(e, "fixed", `fixed by math: ${fmt(e.t)} → ${fmt(alt.t)} makes the receipt add up to ${fmt(s)}`);
      Object.assign(e, { q: alt.q, u: alt.u, t: alt.t });
    }
    return s;
  };

  const others = order.flatMap((e) => e.alts.map((alt) => pick(e, alt)));
  const swaps = [];
  for (const e of order) {
    if (e.proven) continue;
    const digits = String(e.u);
    for (let i = 0; i < digits.length; i++) {
      const doubtful = e.conf < 0.75; // barely read at all: any digit could be wrong
      if (!doubtful && !SWAP_DIGITS.includes(digits[i])) continue;
      for (const d of doubtful ? "0123456789" : SWAP_DIGITS) {
        if (d === digits[i] || (i === 0 && d === "0")) continue;
        const u = +(digits.slice(0, i) + d + digits.slice(i + 1));
        swaps.push(pick(e, { q: e.q, u, t: e.q * u }));
      }
    }
  }

  for (const [s] of credible) {
    const one = others.find((p) => p.delta === s - now && countOk(p));
    if (one) return apply(s, one);
    for (let i = 0; i < others.length; i++)
      for (let j = i + 1; j < others.length; j++) {
        const a = others[i], b = others[j];
        if (a.e !== b.e && a.delta + b.delta === s - now && countOk(a, b)) return apply(s, a, b);
      }
  }
  // Only change printed digits to suit the most trusted subtotal.
  const s = subtotals[0][0];
  const swap = swaps.find((p) => p.delta === s - now);
  return swap ? apply(s, swap) : null;
}

// ---- Header / footer fields -------------------------------------------------

// "App#: 68681G", and "Arr#", "Aep#", "App$", "Rpp#", "feed:" ...
function findAppNumber(texts) {
  const found = new Map();
  for (const t of texts) {
    for (const m of t.matchAll(/\b[ARFarf][A-Za-z]{0,3}\s*([#$%*]?)\s*([:;.]{0,2})\s*(\d{5}[0-9A-Z]?|[A-Z0-9]{4,10})\b/g)) {
      if (!m[1] && !m[2]) continue; // "ARIZONA 12345" is not an App#
      if (!/\d{3}/.test(m[3])) continue; // "Resp: APPROVED"
      if (/^(A?R?ID|REF|ACCT|ADDR)/i.test(m[0])) continue;
      vote(found, m[3].toUpperCase(), /pp|rr|ep/i.test(m[0]) ? 2 : 1);
    }
  }
  return top(found);
}

// "68681_00001.jpg": receipts are filed under the digits of their App#.
function fixAppNumber(ocr, fileName) {
  const m = String(fileName || "").match(/^(\d{5})([A-Z])?(?=[\s_.()-]|$)/i);
  if (!m) return { value: ocr, note: null };
  const letter = (m[2] || (ocr && (ocr.match(/[A-Z]$/) || [])[0]) || "G").toUpperCase();
  const value = m[1] + letter;
  if (ocr === value) return { value, note: null, confirmed: true };
  if (ocr && ocr.slice(0, 5) === m[1]) return { value, note: null, confirmed: true }; // "G" read as 6
  return { value, note: ocr ? `fixed from file name (scan read ${ocr})` : "taken from file name" };
}

function findSoldCount(texts) {
  const found = new Map();
  for (const t of texts) {
    const m = t.match(/ITEMS?\s+SOLD\s*[:=\-–~.]*\s*(\d{1,4})(?!\d)/i);
    if (m) vote(found, +m[1], 2);
    const pre = t.match(/SCANNED\s+ITEMS?\s*[:=\-–~.]+\s*(\d{1,4})(?!\d)/i);
    if (pre) vote(found, +pre[1], 1);
  }
  return top(found);
}

// A real calendar date -> "MM/DD/YYYY", else null. Takes "12/9/26" too.
function normalizeDate(text) {
  const m = String(text || "").trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/);
  if (!m) return null;
  const mm = +m[1], dd = +m[2], yyyy = m[3].length === 2 ? 2000 + +m[3] : +m[3];
  const d = new Date(yyyy, mm - 1, dd);
  if (d.getFullYear() !== yyyy || d.getMonth() !== mm - 1 || d.getDate() !== dd) return null;
  return `${String(mm).padStart(2, "0")}/${String(dd).padStart(2, "0")}/${yyyy}`;
}

// The receipt's own date: "EA 12/09/2026 12:11" at the very bottom, or the
// footer's "12/09/2026 12:11 1050 ...". Never a date that hasn't come yet.
function findDate(texts, today) {
  const now = today || new Date();
  const real = (text) => {
    const date = normalizeDate(text);
    if (!date || +date.slice(6) < 2000) return null;
    return new Date(+date.slice(6), +date.slice(0, 2) - 1, +date.slice(3, 5)) <= now ? date : null;
  };
  const found = new Map();
  for (const t of texts)
    for (const m of t.matchAll(/(?:\b([A-Z0-9]{2})\s+)?(?<![\dOIl|/])([\dOIl|]{1,2})\/([\dOIl|]{1,3})\/([\dOIl|]{4}|[\dOIl|]{2})(?![\dOIl|])(\s+\d{1,2}\s*[:.]\s*\d{2})?/g)) {
      const digits = (x) => x.replace(/O/g, "0").replace(/[Il|]/g, "1");
      const date = real(`${digits(m[2])}/${digits(m[3]).slice(-2)}/${digits(m[4])}`);
      if (date) vote(found, date, m[5] ? (m[1] ? 3 : 2) : 1);
    }
  if (found.size) return top(found);
  // The number under the barcode ends YYMMDDHHMM.
  for (const t of texts)
    for (const m of t.matchAll(/\d{8,}?(2\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])([01]\d|2[0-3])[0-5]\d\b/g)) {
      const date = real(`${m[2]}/${m[3]}/20${m[1]}`);
      if (date) vote(found, date, 1);
    }
  return top(found);
}

// "A 11.00%   3.08" -> { A: 11 }. Scans read "A" as "R"; any other letter has
// to show its "%" to count.
function findTaxRates(texts) {
  const found = {};
  for (const t of texts) {
    const m = t.match(/^\W*([A-Z])\s+(\d{1,2})[.,](\d{2,3})\s*(%?)/);
    if (!m || +m[2] > 15) continue;
    const letter = m[1] === "R" ? "A" : m[1];
    if (letter === "A" ? +m[2] < 5 : !m[4]) continue;
    vote((found[letter] = found[letter] || new Map()), parseFloat(`${m[2]}.${m[3].slice(0, 2)}`), m[4] ? 2 : 1);
  }
  return Object.fromEntries(Object.entries(found).map(([l, votes]) => [l, top(votes)]));
}

// The subtotal is printed once but can be cross-examined: the card amount,
// the TOTAL line and the tax all have to agree with it.
function settleTotals(rows, raw, lastSub, untaxed) {
  const subs = new Map(), taxes = new Map(), grands = new Map();
  if (lastSub < 0) return { subtotal: null, tax: null, subtotals: [], taxes, grands };
  for (const [c, w] of rows[lastSub].cents) vote(subs, c, w);
  for (const r of rows.slice(lastSub + 1, lastSub + 4)) if (r.kind === "tax" || (r.kind === "price" && r === rows[lastSub + 1])) for (const [c, w] of r.cents) vote(taxes, c, w);
  for (const row of raw.slice(lastSub + 1))
    for (const r of row.readings) {
      const p = priceAtEnd(r.text);
      if (!p || /ITEMS|SAVING|CHANGE/i.test(r.text)) continue;
      if (/T[O0]TA[L1]\s+T[AR]X|^\W*A\s+\d/i.test(r.text)) vote(taxes, p.cents, r.w * 0.5);
      else if (/AMOUNT|VISA|V1WW|AMEX|MASTER|DEBIT|TEND|\bT[O0]TAL\b/i.test(r.text)) vote(grands, p.cents, r.w);
      else if (!SUBTOTAL.test(r.text) && !TAX.test(r.text) && p.cents > 1000) vote(grands, p.cents, r.w * 0.5);
    }
  // Card amount - tax is a second opinion on the subtotal.
  const printed = [...subs.keys()];
  for (const [g, gw] of grands) for (const t of taxes.size ? taxes.keys() : [0]) if (g - t > 0 && t <= g * 0.12) vote(subs, g - t, gw * (printed.length ? 0.2 : 0.5));
  // No "A" items and no tax-rate line: there was no tax to misread.
  if (untaxed) vote(taxes, 0, 2);
  // Tax unreadable: it is whatever separates SUBTOTAL from the card amount.
  if (!taxes.size) for (const [s, sw] of subs) for (const [g, gw] of grands) if (g >= s && g - s <= s * 0.12) vote(taxes, g - s, Math.min(sw, gw) * 0.1);

  const pairs = [];
  for (const [s, sw] of subs) for (const [t, tw] of taxes.size ? taxes : [[null, 0]]) pairs.push({ s, t, w: sw + tw + 2 * (grands.get(s + (t || 0)) || 0) });
  pairs.sort((a, b) => b.w - a.w);
  const score = new Map();
  for (const p of pairs) if (!score.has(p.s)) score.set(p.s, p.w);
  const best = pairs[0] || { s: null, t: top(taxes) };
  return { subtotal: best.s, tax: best.t, subtotals: ranked(score), taxes, grands };
}

// If tax was charged but no "A" was readable, find the one item it is for.
function settleTaxable(entries, taxCents, rate) {
  // An item's coupon and its CRV are taxed along with it.
  const inherit = () => {
    for (const e of entries) if (e.kind !== "item" && e.owner) { e.taxable = e.owner.taxable; e.letter = e.owner.letter; }
  };
  inherit();
  if (!rate || !taxCents) return;
  const withExtras = (item) => entries.reduce((n, e) => (e === item || e.owner === item ? n + signed(e) : n), 0);
  const items = entries.filter((e) => e.kind === "item");
  const off = (list) => Math.abs(Math.round(list.reduce((n, e) => n + withExtras(e), 0) * rate / 100) - taxCents);
  const flagged = items.filter((e) => e.taxable);
  if (flagged.length && off(flagged) <= 1) return;

  // The same item can't be taxed on one line and not on another: if some of
  // its lines lost their "A", see whether all or none fits the tax charged.
  const numbers = [...new Set(items.map((e) => e.number).filter(Boolean))];
  const split = numbers.filter((n) => new Set(items.filter((e) => e.number === n).map((e) => e.taxable)).size > 1).slice(0, 5);
  for (let bits = 0; split.length && bits < 2 ** split.length; bits++) {
    const wants = (e) => (split.includes(e.number) ? !(bits & (1 << split.indexOf(e.number))) : e.taxable);
    if (off(items.filter(wants)) > 1) continue;
    for (const e of items) if (e.taxable !== wants(e)) {
      e.taxable = wants(e);
      mark(e, "fixed", `${e.taxable ? "taxable" : "not taxable"} by math: it fits the tax charged`);
    }
    inherit();
    return;
  }
  const extra = items.filter((e) => !e.taxable && off([...flagged, e]) <= 1);
  if (extra.length === 1) {
    extra[0].taxable = true;
    mark(extra[0], "fixed", `taxable by math: ${fmt(extra[0].t)} × ${rate}% is the tax charged`);
    inherit();
  }
}

// ---- Public API -------------------------------------------------------------

function extractFields(input, opts) {
  const raw = toRows(input);
  const rows = raw.map((r, idx) => Object.assign(readRow(r), { idx }));
  const limits = { line: (opts && opts.minLineConfidence) || 70, word: (opts && opts.minWordConfidence) || 50 };
  const texts = raw.flatMap((r) => r.readings.map((x) => x.text));

  // Items sit between the member line and the last SUBTOTAL before payment.
  const start = raw.findIndex((r, i) => rows[i].kind === "member" || r.readings.some((x) => /\b1{3}\d{9}\b/.test(x.text))) + 1;
  const firstSub = rows.findIndex((r, i) => i >= start && r.kind === "subtotal");
  const payment = rows.findIndex((r, i) => i >= start && i > firstSub && r.kind === "payment");
  const limit = payment < 0 ? rows.length : payment;
  let lastSub = -1;
  for (let i = start; i < limit; i++) if (rows[i].kind === "subtotal") lastSub = i;
  const end = lastSub >= 0 ? lastSub : limit;

  const { entries, voidCount, used } = buildEntries(rows.slice(start, end));
  const sold = findSoldCount(texts);
  const taxRates = findTaxRates(texts);
  const taxRate = taxRates.A === undefined ? null : taxRates.A;
  for (const e of entries) if (e.letter && e.letter !== "A" && !taxRates[e.letter]) { e.letter = ""; e.taxable = false; } // a stray mark
  const untaxed = taxRate === null && !entries.some((e) => e.taxable) && !texts.some((t) => /T[O0]TA[L1]\s+T[AR]X/i.test(t));
  const money = settleTotals(rows, raw, lastSub, untaxed && lastSub >= 0 && raw[0].ocr);
  const fieldNotes = {};

  const agreed = reconcile(entries, money.subtotals, sold);
  if (agreed !== null && agreed !== money.subtotal) {
    fieldNotes.subtotal = { status: "fixed", note: `fixed by math: the items add up to ${fmt(agreed)}` };
    const t = [...money.grands.keys()].map((g) => g - agreed).find((x) => x >= 0 && x <= agreed * 0.12);
    money.subtotal = agreed;
    if (t !== undefined) money.tax = t;
  } else if (money.subtotal !== null && money.subtotal !== top(rows[lastSub].cents)) {
    fieldNotes.subtotal = { status: "fixed", note: "fixed by math: card amount − tax" };
  }
  if (money.tax !== null && lastSub >= 0 && !rows.slice(lastSub + 1, lastSub + 4).some((r) => ["tax", "price"].includes(r.kind) && top(r.cents) === money.tax)) {
    fieldNotes.tax = { status: "fixed", note: "fixed by math: worked out from the card amount and tax lines" };
  }

  settleTaxable(entries, money.tax, taxRate);

  // Running subtotals printed part-way ("SUBTOTAL 51.94 ... CASH 0.00").
  const sections = [];
  for (let i = start; i < lastSub; i++)
    if (rows[i].kind === "subtotal" && rows[i].cents.size) sections.push({ line: i, subtotal: dollars(top(rows[i].cents)), readings: [...rows[i].cents.keys()].map(dollars) });

  // Entries -> the public item list, coupons nested under their item.
  const items = [], orphanCoupons = [], byEntry = new Map();
  for (const e of entries) {
    const pub = {
      itemNumber: e.number,
      description: e.description,
      taxable: !!e.taxable,
      taxLetter: e.taxable ? e.letter || "A" : "",
      quantity: e.q,
      costPer: dollars(e.u),
      totalPrice: dollars(e.t),
      status: e.status,
      notes: e.notes,
      lines: [...new Set(e.lines)].sort((a, b) => a - b),
      review: reviewReasons(e, raw, limits),
    };
    if (e.kind === "coupon") {
      pub.amount = -pub.totalPrice; // always negative; totalPrice is its size
      pub.description = e.owner ? e.owner.description : "";
      const owner = byEntry.get(e.owner);
      if (owner) owner.coupons.push(pub);
      else orphanCoupons.push({ ...pub, afterIndex: items.length - 1 });
      continue;
    }
    if (e.negative) { pub.costPer = -pub.costPer; pub.totalPrice = -pub.totalPrice; }
    Object.assign(pub, { isFee: e.kind === "fee", unreadable: !!e.unreadable, coupons: [] });
    items.push(pub);
    byEntry.set(e, pub);
  }

  const app = fixAppNumber(findAppNumber(texts), opts && opts.fileName);
  if (app.note) fieldNotes.appNumber = { status: "fixed", note: app.note };
  const subtotal = money.subtotal === null ? null : fmt(money.subtotal);
  const tax = money.tax === null ? null : fmt(money.tax);
  const dateIn = (list) => findDate(list, opts && opts.today);
  const receiptDate = dateIn(texts);

  // Where each field is printed, and whether it is safe to use as read.
  const lineOf = (test) => raw.findIndex((r) => r.readings.some((x) => test([x.text])));
  const taxLine = lastSub >= 0 && lastSub + 1 < rows.length ? lastSub + 1 : -1;
  const appLine = lineOf((t) => findAppNumber(t));
  const dateLine = lineOf((t) => receiptDate && /\d\/\d/.test(t[0]) && dateIn(t) === receiptDate);
  const payLines = payment >= 0 ? [payment, Math.min(rows.length - 1, payment + 5)] : [];
  const fieldLines = {
    subtotal: lastSub >= 0 ? [lastSub] : [],
    tax: taxLine >= 0 ? [taxLine] : [],
    appNumber: appLine >= 0 ? [appLine] : payLines,
    receiptDate: dateLine >= 0 ? [dateLine] : rows.length ? [Math.max(0, rows.length - 5), rows.length - 1] : [],
  };
  const fieldReview = {};
  const checkField = (key, value, ok) => {
    if (value === null) fieldReview[key] = "not found on the receipt";
    else if (!fieldNotes[key] && !ok()) fieldReview[key] = "hard to read";
  };
  const has = (lines, test) => lines.some((i) => vouched(raw[i], test, limits));
  const adds = money.subtotal !== null && money.grands.has(money.subtotal + (money.tax || 0)); // agrees with the card amount
  checkField("subtotal", subtotal, () => adds || has(fieldLines.subtotal, showsCents(money.subtotal)));
  checkField("tax", tax, () => adds || has(fieldLines.tax, showsCents(money.tax)));
  checkField("appNumber", app.value, () => app.confirmed || has(fieldLines.appNumber, (t) => t.toUpperCase().includes(app.value)));
  checkField("receiptDate", receiptDate, () => has(raw.map((_, i) => i).filter((i) => dateIn(raw[i].readings.map((x) => x.text)) === receiptDate), () => true));

  return {
    subtotal,
    tax,
    appNumber: app.value,
    receiptDate,
    fieldLines,
    fieldReview,
    unknownLines: findUnknownLines(rows.slice(start, end), raw, entries, used),
    taxRate,
    taxRates,
    sections,
    items,
    orphanCoupons,
    itemsSoldCount: sold,
    itemCountCheck: validateItemCount(items, sold),
    moneyCheck: validateMoneyCheck(items, subtotal, orphanCoupons),
    voidCount,
    linesParsed: rows.length,
    fieldNotes,
  };
}

function validateItemCount(items, ocrItemsSoldCount) {
  const countedQty = items.filter((item) => !item.isFee).reduce((sum, item) => sum + (item.totalPrice < 0 ? -1 : 1) * item.quantity, 0);
  return {
    countedQty,
    ocrItemsSoldCount,
    matches: ocrItemsSoldCount !== null ? countedQty === ocrItemsSoldCount : null,
    needsManualInput: ocrItemsSoldCount === null,
  };
}

// items + fees - coupons (including coupons with no matching item) = SUBTOTAL
function validateMoneyCheck(items, subtotal, orphanCoupons) {
  const subtotalNum = parseMoney(subtotal);
  let itemsTotal = 0, couponsTotal = 0;
  for (const item of items) {
    itemsTotal += item.totalPrice;
    for (const coupon of item.coupons || []) couponsTotal += Math.abs(coupon.totalPrice);
  }
  for (const coupon of orphanCoupons || []) couponsTotal += Math.abs(coupon.totalPrice);
  itemsTotal = +itemsTotal.toFixed(2);
  couponsTotal = +couponsTotal.toFixed(2);
  const expected = +(itemsTotal - couponsTotal).toFixed(2);
  if (subtotalNum === null) return { itemsTotal, couponsTotal, expected, subtotal: null, difference: null, matches: null };
  const difference = +(expected - subtotalNum).toFixed(2);
  return { itemsTotal, couponsTotal, expected, subtotal: subtotalNum, difference, matches: Math.abs(difference) < 0.005 };
}

// Drives popup.js's preview: order and labels.
const FIELD_DESCRIPTORS = [
  { key: "subtotal", label: "Subtotal" },
  { key: "tax", label: "Tax" },
  { key: "appNumber", label: "App #" },
  { key: "receiptDate", label: "Receipt Date" },
  { key: "items", label: "Items", isItemsTable: true },
];

if (typeof window !== "undefined") {
  Object.assign(window, { extractFields, FIELD_DESCRIPTORS, validateItemCount, validateMoneyCheck, parseMoney, normalizeDate });
}
// Node (tests) has no `window`.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { extractFields, FIELD_DESCRIPTORS, validateItemCount, validateMoneyCheck, parseMoney, normalizeDate };
}
})();
