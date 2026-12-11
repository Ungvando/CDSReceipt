"use strict";

/**
 * Side panel: receipt in -> OCR -> review -> fill the page's form.
 * The OCR and PDF engines are only loaded when first needed.
 */

const $ = (id) => document.getElementById(id);
const fileInput = $("file-input");
const fillBtn = $("fill-btn");

let pages = []; // one <img> or <canvas> per receipt page
let fileName = null; // without extension; null for a pasted image
let fileTitle = ""; // what the panel shows
let tesseractWorker = null;
let lastEventDate = null; // the last event date used, offered again next time
let ocrRun = 0; // goes up whenever a reading in progress becomes out of date

// What's on screen:
// { fields: [{ key, label, value, include, status, note }],
//   rows:   [{ kind, itemNumber, description, qty, price, total, taxable, taxLetter, include, status, notes }],
//           one per receipt line; groups() combines them into form rows
//   perLb: { [itemNumber]: { price, skip, confirmed, notWeighed } },   // answers about weighed items
//   sections: [{ line, subtotal, readings }],   // running subtotals printed part-way
//   lineInfo: [{ page, box }],   // each OCR line's place on the original image
//   formCheck: { variance, taxVariance }, // the form's own boxes, after filling
//   soldCount, soldFound, voidCount, linesParsed, taxRate, rawText, fileName, fileTitle }
// Rows and fields also carry: id, lines (indexes into lineInfo), review (reasons
// a person should look), reviewed / dismissed (they did), filled (it's in the form),
// removed (left out with the x).
let state = null;

// The form's "Item Type" choices.
const ITEM_TYPES = ["Sample", "Enhancement", "Coupon", "Substitute Item", "Supply", "Equipment", "Container Fee", "Unbillable Product"];
let settings = { couponMode: "row", itemType: "Sample", couponType: "coupon", feeType: "Container Fee", combine: true, minLine: 70, minWord: 50 };

init();

async function init() {
  fileInput.addEventListener("change", () => {
    if (fileInput.files[0]) handleFile(fileInput.files[0]);
    fileInput.value = ""; // so the same file can be picked again
  });
  for (const id of ["drop-zone", "change-btn"]) $(id).addEventListener("click", () => fileInput.click());

  // Accept a drop anywhere: a near miss would otherwise navigate the panel away.
  document.addEventListener("dragover", (e) => { e.preventDefault(); document.body.classList.add("drag-over"); });
  document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("drag-over"); });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    document.body.classList.remove("drag-over");
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleFile(file);
  });
  document.addEventListener("paste", (e) => {
    const item = [...((e.clipboardData && e.clipboardData.items) || [])].find((i) => i.kind === "file");
    const file = item && item.getAsFile();
    if (file) handleFile(file, true);
  });

  $("thumb").addEventListener("click", () => {
    $("preview-details").open = !$("preview-details").open;
    if ($("preview-details").open) $("preview-details").scrollIntoView({ block: "start" });
  });
  $("clear-btn").addEventListener("click", resetAll);
  fillBtn.addEventListener("click", handleFillClick);
  $("refill-btn").addEventListener("click", handleRefillClick);
  $("gear-btn").addEventListener("click", () => openSettings(true));
  $("settings-close").addEventListener("click", () => openSettings(false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("settings").classList.contains("open")) openSettings(false); });

  const stored = await chrome.storage.local.get(["settings", "lastState", "lastEventDate"]);
  lastEventDate = stored.lastEventDate || null;
  settings = { ...settings, ...stored.settings };
  initSettings();
  if (stored.lastState && stored.lastState.lineInfo && !state && !ocrRun) {
    const restored = await restorePages();
    if (!state && !ocrRun) {
      state = stored.lastState;
      // Lines unticked in the old checkbox layout are "left out" in this one.
      for (const r of state.rows) if (!r.include && !r.unknown && !r.dismissed) r.removed = true;
      if (!state.fields.some((f) => f.key === "eventDate")) state.fields.push(eventDateField(Math.max(...[...state.rows, ...state.fields].map((t) => t.id)) + 1));
      fileName = state.fileName;
      fileTitle = state.fileTitle || fileName || "Receipt";
      showPages(restored);
      renderAll();
    }
  }
  chrome.storage.local.remove(["lastRawText", "lastFields", "lastItemCountState"]); // pre-1.1 format
}

function initSettings() {
  $("set-combine").checked = settings.combine;
  $("set-combine").onchange = () => {
    settings.combine = $("set-combine").checked;
    chrome.storage.local.set({ settings });
    if (state) renderAll();
  };
  $("set-itemType").replaceChildren(...ITEM_TYPES.map((t) => new Option(t, t)));
  for (const key of ["couponMode", "itemType", "couponType", "feeType", "minLine", "minWord"]) {
    const input = $(`set-${key}`);
    input.value = settings[key];
    input.onchange = () => {
      const v = input.value.trim();
      settings[key] = /^min/.test(key) ? Math.min(100, Math.max(1, parseInt(v, 10) || settings[key])) : v || settings[key];
      input.value = settings[key];
      chrome.storage.local.set({ settings });
      if (state) updateFillButton(); // the coupon mode changes what is left to fill
    };
  }
}

function openSettings(open) {
  $("settings").classList.toggle("open", open);
  $("settings").inert = !open;
  $("app").inert = open;
  (open ? $("settings-close") : $("gear-btn")).focus();
}

// ---- Small helpers -----------------------------------------------------------

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const dollars = (n) => `${n < 0 ? "−" : ""}$${Math.abs(n).toFixed(2)}`;

// Short message at the bottom. kind: ok | warn | bad.
function toast(text, { kind, action, onAction, ms } = {}) {
  const node = el("div", { className: "toast" });
  if (kind) node.append(el("span", { className: `dot ${{ ok: "green", warn: "orange", bad: "red" }[kind]}` }));
  node.append(el("span", { textContent: text }));
  const close = () => node.remove();
  if (action) {
    const button = el("button", { type: "button", textContent: action });
    button.addEventListener("click", () => { close(); onAction(); });
    node.append(button);
  }
  $("toasts").append(node);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(close, ms || (action || kind === "bad" ? 8000 : 4500));
}

// ---- Receipt intake ---------------------------------------------------------

async function handleFile(file, pasted) {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
  if (!isPdf && !file.type.startsWith("image/")) {
    toast("That file isn't an image or PDF", { kind: "bad" });
    return;
  }
  const run = ++ocrRun;
  try {
    let list;
    if (isPdf) list = await renderPdf(await file.arrayBuffer());
    else {
      const img = new Image();
      img.src = await readAsDataUrl(file);
      await img.decode();
      list = [img];
    }
    if (run !== ocrRun) return;
    // The results on screen belong to the previous receipt.
    clearResults();
    // A pasted screenshot is always called "image.png", which is no receipt number.
    fileName = pasted ? null : file.name.replace(/\.[^.]+$/, "");
    fileTitle = (pasted ? "Pasted image" : file.name) + (list.length > 1 ? ` (${list.length} pages)` : "");
    showPages(list);
  } catch (err) {
    console.error(err);
    if (run === ocrRun) toast(`Could not read that file: ${err.message || err}`, { kind: "bad" });
    return;
  }
  await readPages(run);
}

// Shrinks the drop zone to one line: thumbnail, name, Change.
function showPages(list) {
  pages = list;
  $("drop-zone").hidden = true;
  $("file-line").hidden = false;
  $("bottom-bar").hidden = false;
  $("file-name").textContent = fileTitle;
  $("file-name").title = fileTitle;
  $("thumb").hidden = !pages.length;
  if (pages.length) $("thumb").src = pages[0].src || pages[0].toDataURL("image/jpeg", 0.5);
}

// The picture is kept in memory only (never on disk: it shows card numbers),
// so closing and reopening the panel doesn't lose the review cards.
function rememberPages() {
  const urls = pages.map((p) => p.src || p.toDataURL("image/jpeg", 0.9));
  chrome.storage.session.set({ pages: urls }).catch(() => chrome.storage.session.remove("pages")); // too big: do without
}

async function restorePages() {
  const { pages: urls } = await chrome.storage.session.get("pages");
  return Promise.all((urls || []).map(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    return img;
  }));
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function loadScript(path, global) {
  if (window[global]) return Promise.resolve(window[global]);
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = chrome.runtime.getURL(path);
    script.onload = () => resolve(window[global]);
    script.onerror = () => reject(new Error(`Failed to load ${path}`));
    document.head.appendChild(script);
  });
}

async function renderPdf(data) {
  const pdfjsLib = await loadScript("lib/pdfjs/pdf.min.js", "pdfjsLib");
  pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("lib/pdfjs/pdf.worker.min.js");
  const pdf = await pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
  const out = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const viewport = page.getViewport({ scale: 3 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    out.push(canvas);
  }
  return out;
}

// ---- OCR ----------------------------------------------------------------------

async function getWorker() {
  if (tesseractWorker) return tesseractWorker;
  const Tesseract = await loadScript("lib/tesseract/tesseract.min.js", "Tesseract");
  tesseractWorker = await Tesseract.createWorker("eng", 1, {
    workerPath: chrome.runtime.getURL("lib/tesseract/worker.min.js"),
    corePath: chrome.runtime.getURL("lib/tesseract/tesseract-core-simd-lstm.wasm.js"),
    langPath: chrome.runtime.getURL("lib/tesseract"), // bundled eng.traineddata.gz
    cacheMethod: "none",
    workerBlobURL: false,
  });
  return tesseractWorker;
}

function showProgress(pct) {
  $("progress").hidden = pct === null;
  $("progress").setAttribute("aria-valuenow", pct || 0);
  $("progress").firstElementChild.style.width = `${pct || 0}%`;
}

async function readPages(run) {
  document.body.dataset.ocr = "busy";
  showProgress(1);
  try {
    const worker = await getWorker();
    const result = { text: "", rows: [] };
    for (let i = 0; i < pages.length; i++) {
      const page = await window.ReceiptOcr.readReceipt(worker, pages[i], (p) => {
        if (run === ocrRun) showProgress(Math.round(((i + p) / pages.length) * 100));
      });
      if (run !== ocrRun) return; // another receipt was added, or Clear was clicked
      result.rows.push(...page.rows.map((r) => ({ ...r, page: i })));
      result.text += (i ? "\n" : "") + page.text;
    }
    state = buildState(window.extractFields(result, { fileName, minLineConfidence: settings.minLine, minWordConfidence: settings.minWord }), result);
    rememberPages();
    renderAll();
    save();
    document.body.dataset.ocr = "done";
  } catch (err) {
    console.error(err);
    if (run !== ocrRun) return;
    document.body.dataset.ocr = "failed";
    toast(`Could not read the receipt: ${err.message || err}`, { kind: "bad", action: "Try again", onAction: () => { if (pages.length) readPages(++ocrRun); } });
  } finally {
    if (run === ocrRun) showProgress(null);
  }
}

// ---- State ----------------------------------------------------------------------

// Never read off the receipt: the user is asked for it.
function eventDateField(id) {
  return { id, key: "eventDate", label: "Event Date", value: "", include: true, status: "ok", note: "", lines: [], review: [] };
}

function buildState(result, ocr) {
  const fields = [];
  fields.push({ key: "fileNameId", label: "Receipt Number", value: fileName || "", include: true, status: "ok", note: "", lines: [], review: [] });
  for (const { key, label, isItemsTable } of window.FIELD_DESCRIPTORS) {
    if (isItemsTable) continue;
    const note = result.fieldNotes[key], why = result.fieldReview[key];
    const found = result[key] !== null && result[key] !== undefined;
    fields.push({ key, label, value: found ? result[key] : "", include: true, lines: result.fieldLines[key], review: why ? [why] : [], status: note ? note.status : why ? "review" : "ok", note: note ? note.note : why || "" });
  }

  fields.push(eventDateField());

  const rows = [];
  const add = (kind, x) => rows.push({
    kind, itemNumber: x.itemNumber, description: x.description, qty: x.quantity, price: x.costPer, total: x.totalPrice,
    taxable: !!x.taxable, taxLetter: x.taxLetter || "", include: true, status: x.review.length ? "review" : x.status, notes: x.notes, unreadable: !!x.unreadable,
    lines: x.lines, review: x.review,
  });
  const orphansAfter = (i) => result.orphanCoupons.filter((c) => c.afterIndex === i).forEach((c) => add("coupon", c));
  orphansAfter(-1);
  result.items.forEach((item, i) => {
    add(item.isFee ? "fee" : "item", item);
    item.coupons.forEach((c) => add("coupon", c));
    orphansAfter(i);
  });

  // Lines nothing could be made of, slotted in where they were printed.
  for (const u of result.unknownLines) {
    const row = {
      kind: "item", unknown: true, itemNumber: "", description: "", qty: 1, price: u.price || 0, total: u.price || 0, taxable: false,
      include: false, status: "review", notes: [], lines: [u.line], review: [u.text ? `could not make sense of: "${u.text.slice(0, 40)}"` : "a line is printed here but could not be read"],
    };
    const before = rows.findIndex((r) => Math.max(...r.lines) > u.line);
    rows.splice(before < 0 ? rows.length : before, 0, row);
  }
  [...rows, ...fields].forEach((t, i) => { t.id = i; });

  return {
    fields, rows, fileName, fileTitle, rawText: ocr.text,
    lineInfo: ocr.rows.map(({ page, box }) => ({ page, box })),
    soldCount: result.itemsSoldCount, soldFound: result.itemsSoldCount !== null,
    voidCount: result.voidCount, linesParsed: result.linesParsed, taxRate: result.taxRate, taxRates: result.taxRates, sections: result.sections, perLb: {},
  };
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => chrome.storage.local.set({ lastState: state }), 200);
}

// Rows in use, in the shape config.js's checks expect.
function checkedRows() {
  const on = state.rows.filter((r) => r.include);
  return {
    items: on.filter((r) => r.kind !== "coupon").map((r) => ({ isFee: r.kind === "fee", quantity: r.qty, totalPrice: r.total, coupons: [] })),
    coupons: on.filter((r) => r.kind === "coupon").map((r) => ({ totalPrice: r.total })),
  };
}

// ---- Screen -----------------------------------------------------------------------

function renderAll() {
  $("results").hidden = false;
  $("bottom-bar").hidden = false;
  $("raw-text").value = state.rawText;
  renderSummary();
  renderCards();
  renderItems();
  renderPreview();
  renderChips();
  updateFillButton();
}

function onEdit() {
  renderChips();
  updateFillButton();
  save();
}

function dotColor(t) {
  return needsReview(t) ? "red" : t.status === "fixed" ? "orange" : t.status === "review" ? "red" : "green";
}

const SUMMARY = [["subtotal", "Subtotal"], ["tax", "Tax"], ["appNumber", "App #"], ["receiptDate", "Receipt date"], ["eventDate", "Event date"], ["fileNameId", "Receipt #"]];

function renderSummary() {
  const grid = $("summary");
  grid.replaceChildren();
  for (const [key, label] of SUMMARY) {
    const field = state.fields.find((f) => f.key === key);
    if (!field) continue;
    const dt = el("dt", {}, label);
    const color = dotColor(field);
    if (color !== "green") dt.append(el("span", { className: `dot ${color}`, title: field.note || field.review.join("\n") }));
    const money = (key === "subtotal" || key === "tax") && window.parseMoney(field.value) !== null;
    const value = el("button", { type: "button", className: `value ${field.include ? "" : "off"}`, textContent: money ? dollars(window.parseMoney(field.value)) : field.value || "—", title: field.note || "Click to edit" });
    value.dataset.key = key;
    const dd = el("dd", {}, value);
    value.addEventListener("click", () => editSummary(field, label, dd));
    grid.append(el("div", {}, dt, dd));
  }
}

function editSummary(field, label, dd) {
  const input = el("input", { type: "text", value: field.value, autocomplete: "off" });
  input.setAttribute("aria-label", label);
  dd.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    let v = input.value.trim();
    if (keep && v && isDate(field)) {
      v = window.normalizeDate(v);
      if (!v) {
        toast("Type the date as MM/DD/YYYY", { kind: "bad" });
        keep = false;
      } else if (field.key === "eventDate") rememberEventDate(v);
    }
    if (keep && v !== field.value) Object.assign(field, { value: v, status: "ok", note: "", include: true, dismissed: false, reviewed: !!v });
    renderAll();
    save();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") { e.stopPropagation(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
}

const isDate = (field) => field.key === "receiptDate" || field.key === "eventDate";

function rememberEventDate(date) {
  lastEventDate = date;
  chrome.storage.local.set({ lastEventDate });
}

// ---- Check chips ---------------------------------------------------------------

function chip(kind, text, title, onClick) {
  const node = el(onClick ? "button" : "span", { className: `chip ${kind}`, textContent: text, title: title || "" });
  if (onClick) { node.type = "button"; node.addEventListener("click", onClick); }
  return node;
}

function renderChips() {
  const { items, coupons } = checkedRows();
  const out = [];

  const count = window.validateItemCount(items, state.soldCount);
  // The receipt's own "Items Sold" wasn't readable: let the user type it.
  const ask = state.soldFound ? null : askCount;
  if (count.matches === null) out.push(chip("warn", `${plural(count.countedQty, "item")} · add count`, "Items Sold was not found on the receipt. Click to type it in.", ask));
  else if (count.matches) out.push(chip("ok", `${count.countedQty} / ${state.soldCount} items ✓`, "", ask));
  else out.push(chip("bad", `${count.countedQty} / ${state.soldCount} items`, `Items Sold says ${state.soldCount}, but ${count.countedQty} were counted`, ask));

  const subtotal = state.fields.find((f) => f.key === "subtotal");
  const m = window.validateMoneyCheck(items, subtotal ? subtotal.value : null, coupons);
  const sum = `Items ${dollars(m.itemsTotal)} − coupons ${dollars(m.couponsTotal)} = ${dollars(m.expected)}`;
  if (m.matches === null) out.push(chip("warn", `${dollars(m.expected)} · no subtotal`, sum));
  else if (m.matches) out.push(chip("ok", `${dollars(m.subtotal)} ✓`, sum));
  else out.push(chip("bad", `${dollars(m.expected)} / ${dollars(m.subtotal)}`, `${sum}, but the subtotal says ${dollars(m.subtotal)} (difference ${dollars(m.difference)})`));

  if (state.voidCount) out.push(chip("", plural(state.voidCount, "void"), "Voided items were taken out"));
  if (state.formCheck) out.push(formChip());
  $("chips").replaceChildren(...out);
}

// What the form itself says, read after filling.
function formChip() {
  const { variance: v, taxVariance: t } = state.formCheck;
  if (v === null && t === null) return chip("warn", "Form not checked", "Could not find the form's Variance boxes");
  if (!v && !t) return chip("ok", "Form ✓", "Form matches receipt");
  const parts = [];
  if (v) parts.push(`Variance ${dollars(v)}`);
  if (t) parts.push(`Tax variance ${dollars(t)}`);
  const waiting = reviewTargets().some((x) => !x.key) || rowsToFill().length;
  return chip(waiting ? "warn" : "bad", parts.join(" · "), waiting ? "Not everything is in the form yet" : "The form does not match the receipt");
}

function askCount() {
  const input = el("input", { type: "number", min: "0", className: "chip-input", placeholder: "Items sold", value: state.soldCount === null ? "" : state.soldCount });
  input.setAttribute("aria-label", "Items sold");
  $("chips").firstChild.replaceWith(input);
  input.focus();
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    const v = parseInt(input.value, 10);
    state.soldCount = Number.isNaN(v) ? null : v;
    onEdit();
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") finish(); });
  input.addEventListener("blur", finish);
}

// ---- Item list -------------------------------------------------------------------

let openRow = null; // the row being edited

function renderItems() {
  const list = $("items");
  list.replaceChildren();
  for (const g of groups()) list.append(g.members.length > 1 || g.perLb ? renderGroup(g) : renderLine(g.members[0]));
  for (const r of state.rows) if (r.unknown && needsReview(r)) list.append(renderLine(r));
  const left = state.rows.filter((r) => r.removed);
  if (left.length) {
    const back = el("button", { type: "button", className: "link quiet", textContent: `${left.length} left out · Restore` });
    back.addEventListener("click", () => { for (const r of left) Object.assign(r, { removed: false, include: true }); renderAll(); save(); });
    list.append(back);
  }
}

function renderLine(r) {
  const waiting = needsReview(r);
  const line = el("div", { className: `line ${r.kind === "item" ? "" : "nested"} ${r.filled ? "in-form" : ""}` });
  line.dataset.id = r.id;

  const dot = el("span"), num = el("span", { className: "num" }), qty = el("span"), total = el("span", { className: "total" });
  const show = () => {
    dot.className = `dot ${dotColor(r)}`;
    num.replaceChildren(el("span", { textContent: r.itemNumber || (r.unknown ? "Unknown line" : r.kind === "fee" ? "CA REDEMP" : "No item #") }));
    if (r.kind !== "item") num.append(el("span", { className: "tag", textContent: r.kind === "coupon" ? "Coupon" : "Fee" }));
    if (r.taxable) num.append(el("span", { className: "tag", textContent: "Tax", title: "Taxable" }));
    if (r.filled) num.append(el("span", { className: "tag", textContent: "✓", title: "In the form" }));
    qty.textContent = r.unknown ? "" : `${r.qty} × ${Math.abs(r.price).toFixed(2)}`;
    total.textContent = r.unknown ? "" : `${r.kind === "coupon" || r.total < 0 ? "−" : ""}${Math.abs(r.total).toFixed(2)}`;
  };
  show();
  const main = el("button", {
    type: "button", className: "line-main",
    title: waiting ? `${r.review.join("\n")}\nClick to review` : r.filled ? "Already in the form — change it there" : (r.notes || []).join("\n"),
  }, dot, num, qty, total);
  if (r.description && r.kind !== "coupon") main.append(el("span", { className: "desc", textContent: r.description }));
  line.append(main);

  if (waiting) main.addEventListener("click", () => jumpToCard(r));
  else if (!r.filled) {
    main.setAttribute("aria-expanded", String(openRow === r));
    main.addEventListener("click", () => {
      openRow = openRow === r ? null : r;
      renderItems();
      const next = document.querySelector(`.line[data-id="${r.id}"] ${openRow ? ".line-edit input" : ".line-main"}`);
      if (next) next.focus();
    });
    if (openRow === r) line.append(lineEditor(r, show));
  }

  if (!r.filled && !waiting) {
    const x = el("button", { type: "button", className: "line-x", textContent: "×", title: "Leave out" });
    x.setAttribute("aria-label", `Leave out ${r.description || r.itemNumber}`);
    x.addEventListener("click", () => leaveOut([r]));
    line.append(x);
  }
  return line;
}

function lineEditor(r, show) {
  const box = el("div", { className: "line-edit" });
  const add = (key, label, value, parse) => {
    const input = el("input", { type: "text", value, autocomplete: "off" });
    input.dataset.key = key;
    input.addEventListener("input", () => {
      r[key] = parse(input.value);
      if (key !== "itemNumber") r.total = +(r.qty * r.price).toFixed(2);
      if (!r.unreadable || r.itemNumber) r.status = "ok"; // a person has corrected it
      show();
      onEdit();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== "Escape") return;
      openRow = null;
      renderItems();
    });
    box.append(el("label", {}, label, input));
  };
  add("itemNumber", "Item #", r.itemNumber || "", (v) => v.trim());
  add("qty", "Qty", String(r.qty), (v) => window.parseMoney(v) || 0);
  add("price", "Cost", r.price.toFixed(2), (v) => window.parseMoney(v) || 0);
  const tax = el("input", { type: "checkbox", checked: r.taxable });
  tax.addEventListener("change", () => {
    r.taxable = tax.checked;
    r.taxLetter = r.taxLetter || "A";
    openRow = null;
    renderAll(); // its group's tax may have changed
    save();
  });
  box.append(el("label", { className: "check" }, tax, "Tax"));
  return box;
}

function leaveOut(rows) {
  const owner = state;
  for (const r of rows) Object.assign(r, { removed: true, include: false });
  renderAll();
  save();
  toast(`Left out ${rows[0].description || rows[0].itemNumber || "line"}`, { action: "Undo", onAction: () => {
    if (state !== owner) return;
    for (const r of rows) Object.assign(r, { removed: false, include: true });
    renderAll();
    save();
  } });
}

// Several receipt lines that make one form row. The "x3" tag shows them.
let openGroups = new Set();

function renderGroup(g) {
  const open = openGroups.has(g.gid);
  const box = el("div");
  const line = el("div", { className: `line ${g.kind === "item" ? "" : "nested"} ${g.filled ? "in-form" : ""}` });
  line.dataset.gid = g.gid;
  const waiting = isBlocked(g);
  const color = waiting ? "red" : g.members.some((r) => r.status === "fixed") || needsPrice(g) ? "orange" : "green";

  const num = el("span", { className: "num" }, el("span", { textContent: g.itemNumber }));
  const tag = (textContent, title) => num.append(el("span", { className: "tag", textContent, title: title || "" }));
  if (g.kind !== "item") tag(g.kind === "coupon" ? "Coupon" : "Fee");
  if (g.members.length > 1) tag(`×${g.members.length}`, "Combined from these receipt lines");
  if (g.perLb) tag("per lb", `${g.qty} packs`);
  if (g.tax) tag("Tax", "Taxable");
  if (g.filled) tag("✓", "In the form");

  const price = g.perLb ? perLbInfo(g).price : null;
  const main = el("button", { type: "button", className: "line-main", title: g.filled ? "Already in the form — change it there" : "Show the receipt lines" },
    el("span", { className: `dot ${color}` }), num,
    el("span", { textContent: g.perLb ? (price ? `$${price.toFixed(2)}/lb` : plural(g.qty, "pack")) : `${g.qty} × ${Math.abs(g.price).toFixed(2)}` }),
    el("span", { className: "total", textContent: `${g.kind === "coupon" ? "−" : ""}${g.total.toFixed(2)}` }));
  if (g.description && g.kind !== "coupon") main.append(el("span", { className: "desc", textContent: g.description }));
  main.setAttribute("aria-expanded", String(open));
  main.addEventListener("click", () => {
    if (open) openGroups.delete(g.gid);
    else openGroups.add(g.gid);
    renderItems();
    const again = document.querySelector(`.line[data-gid="${CSS.escape(g.gid)}"] .line-main`);
    if (again) again.focus();
  });
  line.append(main);
  if (!g.filled && !waiting) {
    const x = el("button", { type: "button", className: "line-x", textContent: "×", title: "Leave out" });
    x.setAttribute("aria-label", `Leave out ${g.description || g.itemNumber}`);
    x.addEventListener("click", () => leaveOut(g.members));
    line.append(x);
  }
  box.append(line);
  if (open) {
    if (g.perLb && !g.filled) {
      const input = el("input", { type: "text", value: price ? price.toFixed(2) : "", autocomplete: "off" });
      input.addEventListener("change", () => {
        const p = window.parseMoney(input.value);
        answerPerLb(g, p > 0 ? { price: p } : { price: null, skip: true });
      });
      box.append(el("label", { className: "lb-edit" }, "Price per lb", input));
    }
    box.append(el("div", { className: "members" }, ...g.members.map(renderLine)));
  }
  return box;
}

// ---- Fill the page's form -------------------------------------------------------------

// The form rows, each made of one or more receipt lines. Also works out what,
// if anything, a person has to settle first (g.review).
function groups() {
  const rows = state.rows.filter((r) => r.include && !r.dismissed);
  const list = window.combineRows(rows, { on: settings.combine, perLb: state.perLb || {} });
  for (const g of list) {
    g.id = `g:${g.gid}`;
    g.lines = g.members.flatMap((r) => r.lines || []);
    g.review = [];
    if (g.filled) continue;
    if (g.taxConflict) g.review.push("some of its lines are marked taxable and some aren't");
    const why = g.perLb && !perLbInfo(g).confirmed && sectionProblem(g);
    if (why) g.review.push(why);
  }
  return list;
}

const perLbInfo = (g) => (state.perLb && state.perLb[g.itemNumber]) || {};
const isBlocked = (g) => g.review.length > 0 || (!g.filled && g.members.some(needsReview));
// A weighed item's price per lb isn't printed. Asking doesn't hold up filling.
const needsPrice = (g) => g.perLb && !g.filled && !perLbInfo(g).price && !perLbInfo(g).skip;

function answerPerLb(g, answer) {
  state.perLb = { ...state.perLb, [g.itemNumber]: { ...perLbInfo(g), ...answer } };
  renderAll();
  save();
}

// Weighed items come in a section with a running subtotal: does it add up?
function sectionProblem(g) {
  const last = Math.max(...g.lines);
  const section = (state.sections || []).find((s) => s.line > last);
  if (!section) return null;
  const cents = state.rows
    .filter((r) => r.include && !r.dismissed && r.lines.length && Math.min(...r.lines) < section.line)
    .reduce((n, r) => n + Math.round((r.kind === "coupon" ? -Math.abs(r.total) : r.total) * 100), 0);
  if (section.readings.some((x) => Math.round(x * 100) === cents)) return null;
  return `this part of the receipt adds up to ${dollars(cents / 100)}, but its subtotal says ${dollars(section.subtotal)}`;
}

// The rows to send to the form now, with the coupon setting applied.
function rowsToFill() {
  const out = [], all = groups();
  const subtract = settings.couponMode === "subtract", taken = new Set();
  for (const g of all) {
    if (g.filled || isBlocked(g)) continue;
    const row = { ids: g.members.map((r) => r.id), kind: g.kind, itemNumber: g.itemNumber, qty: g.qty, cost: g.price, tax: g.tax };
    if (g.perLb) Object.assign(row, { perLb: true, subtotal: g.total, cost: perLbInfo(g).price || null });
    if (g.kind === "coupon") {
      if (settings.couponMode !== "row") continue;
      row.cost = Math.abs(g.price); // positive: the site adds the minus for type "Coupon"
    }
    if (g.kind === "item" && subtract && g.itemNumber && !taken.has(g.itemNumber)) {
      // When coupons come off the item's price, the item has to wait for them.
      const coupons = all.filter((c) => c.kind === "coupon" && c.itemNumber === g.itemNumber);
      if (coupons.some(isBlocked)) continue;
      taken.add(g.itemNumber);
      const off = coupons.reduce((n, c) => n + Math.abs(c.total), 0);
      if (off && g.perLb) row.subtotal -= off;
      else if (off) row.cost = (g.qty * g.price - off) / g.qty;
    }
    out.push(row);
  }
  return out;
}

function fieldsToFill() {
  return state.fields.filter((f) => f.include && !needsReview(f) && f.value.trim() && f.filledValue !== f.value).map(({ id, key, label, value }) => {
    const money = key === "subtotal" || key === "tax" ? window.parseMoney(value) : null;
    return { id, key, label, value: money === null ? value.trim() : money.toFixed(2) };
  });
}

function updateFillButton() {
  const started = [...state.rows, ...state.fields].some((t) => t.filled || t.filledValue);
  const ready = rowsToFill().length + fieldsToFill().length;
  const waiting = reviewTargets().filter((t) => t.review.length).length; // not price-per-lb questions
  fillBtn.textContent = !started ? "Fill form" : ready + waiting ? `Fill remaining (${ready + waiting})` : "All filled";
  fillBtn.disabled = !ready;
  fillBtn.title = !ready && waiting ? "Review the cards first" : "";
  $("refill-btn").hidden = !started;
}

// For a new or cleared form: forget what was filled.
function handleRefillClick() {
  for (const t of [...state.rows, ...state.fields]) { delete t.filled; delete t.filledValue; }
  delete state.formCheck;
  delete state.eventAsked;
  $("fill-notes").replaceChildren();
  renderAll();
  save();
}

function handleFillClick() {
  const event = state.fields.find((f) => f.key === "eventDate");
  if (event && !event.value && !state.eventAsked) askEventDate(event);
  else fillNow();
}

// The event date isn't on the receipt, and is never guessed.
function askEventDate(event) {
  const answer = (date) => {
    state.eventAsked = true;
    event.value = date;
    if (date) rememberEventDate(date);
    $("event-ask").hidden = true;
    renderAll();
    save();
    fillNow();
  };
  const input = $("event-input"), use = $("event-use");
  // <input type="date"> holds YYYY-MM-DD; a half-typed year is not a date yet.
  const picked = () => (/^20/.test(input.value) ? window.normalizeDate(input.value.replace(/^(\d{4})-(\d\d)-(\d\d)$/, "$2/$3/$1")) : null);
  input.value = "";
  use.disabled = true;
  input.oninput = () => { use.disabled = !picked(); };
  input.onkeydown = (e) => { if (e.key === "Enter" && picked()) answer(picked()); };
  use.onclick = () => answer(picked());

  const choice = (text, date, title) => {
    const b = el("button", { type: "button", className: "link", textContent: text, title: title || "" });
    b.addEventListener("click", () => answer(date));
    return b;
  };
  const receipt = state.fields.find((f) => f.key === "receiptDate");
  const receiptDate = receipt && !needsReview(receipt) && window.normalizeDate(receipt.value);
  const choices = [];
  if (receiptDate) choices.push(choice("Same as receipt", receiptDate, receiptDate));
  if (lastEventDate) choices.push(choice(`Last used: ${lastEventDate.slice(0, 5)}`, lastEventDate, lastEventDate));
  choices.push(choice("Skip", "", "Leave it empty and fill it in on the form"));
  $("event-choices").replaceChildren(...choices);
  $("event-ask").hidden = false;
  input.focus();
}

async function fillNow() {
  const fields = fieldsToFill();
  const rows = rowsToFill();
  const filling = state; // a new receipt could be loaded while we wait
  fillBtn.disabled = true;
  fillBtn.textContent = "Filling…";
  $("fill-notes").replaceChildren();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) throw new Error("no active tab found");
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
    const r = await chrome.tabs.sendMessage(tab.id, {
      type: "RECEIPT_FILL", fields, rows, taxRates: state.taxRates || { A: state.taxRate },
      types: { item: settings.itemType, coupon: settings.couponType, fee: settings.feeType },
    });
    if (!r || r.error) throw new Error(r ? r.error : "the page did not answer");
    if (filling !== state) return;

    // Anything that belongs above a row that was already there went in late.
    const inOrder = window.combineRows(state.rows.filter((x) => x.include).map((x) => ({ ...x, filled: false })), { on: settings.combine, perLb: state.perLb || {} });
    const lastBefore = inOrder.findLastIndex((g) => g.members.some((m) => state.rows.find((x) => x.id === m.id).filled));
    const late = inOrder.filter((g, i) => i < lastBefore && g.members.some((m) => r.filledIds.includes(m.id)));
    for (const x of state.rows) if (r.filledIds.includes(x.id)) x.filled = true;
    for (const f of state.fields) if (r.filledFieldIds.includes(f.id)) f.filledValue = f.value;
    state.formCheck = { variance: r.variance, taxVariance: r.taxVariance };
    renderAll();
    save();
    showFillResult(r, late);
  } catch (err) {
    console.error(err);
    toast(`Could not fill the form: ${err.message || err}`, { kind: "bad" });
  } finally {
    if (state) updateFillButton();
  }
}

function showFillResult(r, late) {
  const waiting = reviewTargets().length;
  const review = waiting ? ` · ${waiting} need${waiting === 1 ? "s" : ""} review` : "";
  if (r.rowsFilled < r.rowsTotal) toast(`Filled ${r.rowsFilled} of ${r.rowsTotal} items — add rows and click Fill again${review}`, { kind: "bad" });
  else toast(`Filled ${r.rowsTotal ? plural(r.rowsFilled, "item") : plural(r.fieldsFilled, "field")}${review}`, { kind: waiting ? "warn" : "ok" });

  // Things to act on stay listed after the toast has gone.
  const notes = [...r.warnings];
  if (late.length) notes.unshift(`Added at the end of the form, out of receipt order: ${late.map((x) => x.description || x.itemNumber || x.kind).join(", ")}`);
  $("fill-notes").replaceChildren(...notes.map((text) => el("li", {}, el("span", { className: "dot orange" }), el("span", { textContent: text }))));
}

// ---- Reset ----------------------------------------------------------------------------

function clearResults() {
  clearTimeout(saveTimer);
  state = null;
  openRow = null;
  openGroups = new Set();
  $("results").hidden = true;
  $("event-ask").hidden = true;
  $("fill-notes").replaceChildren();
  for (const id of ["raw-text-details", "preview-details"]) $(id).open = false;
  fillBtn.disabled = true;
  fillBtn.textContent = "Fill form";
  $("refill-btn").hidden = true;
}

function resetAll() {
  ocrRun++;
  clearResults();
  pages = [];
  fileName = null;
  fileTitle = "";
  delete document.body.dataset.ocr;
  $("thumb").removeAttribute("src");
  $("file-line").hidden = true;
  $("drop-zone").hidden = false;
  $("bottom-bar").hidden = true;
  $("toasts").replaceChildren();
  showProgress(null);
  chrome.storage.local.remove("lastState");
  chrome.storage.session.remove("pages");
}
