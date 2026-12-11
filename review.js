"use strict";

/**
 * Review cards and the marked-up receipt preview for the side panel.
 * Shares popup.js's globals (state, pages, el, $, ...), which loads after it.
 *
 * A "target" is a row or a header field from `state`. It needs a card while
 * target.review has reasons and nobody has dealt with it yet.
 */

const CROP_PAD = 12;
const needsReview = (t) => !!(t.review && t.review.length && !t.reviewed && !t.dismissed);
// Whole form rows (groups) come first, then single lines, then header fields.
const reviewTargets = () => [...groups().filter((g) => g.review.length || needsPrice(g)), ...[...state.rows, ...state.fields].filter(needsReview)];

// ---- Where a target is on the receipt ------------------------------------------

// Union of a target's line boxes, in original-image pixels. withContext adds
// one printed line above and below.
function targetBox(target, withContext) {
  const lines = (target.lines || []).filter((i) => state.lineInfo[i]);
  if (!lines.length) return null;
  const page = state.lineInfo[lines[0]].page;
  const on = (i) => state.lineInfo[i] && state.lineInfo[i].page === page;
  let first = Math.min(...lines.filter(on)), last = Math.max(...lines.filter(on));
  if (withContext) {
    if (on(first - 1)) first--;
    if (on(last + 1)) last++;
  }
  const box = { page, x0: Infinity, y0: Infinity, x1: 0, y1: 0 };
  for (let i = first; i <= last; i++) {
    if (!on(i)) continue;
    const b = state.lineInfo[i].box;
    box.x0 = Math.min(box.x0, b.x0);
    box.y0 = Math.min(box.y0, b.y0);
    box.x1 = Math.max(box.x1, b.x1);
    box.y1 = Math.max(box.y1, b.y1);
  }
  return box;
}

const pageSize = (p) => ({ w: p.naturalWidth || p.width, h: p.naturalHeight || p.height });

// The piece of the original receipt a card is about, at 2x.
function cropCanvas(target) {
  const box = targetBox(target, true);
  const page = box && pages[box.page];
  if (!page) return null;
  const { w, h } = pageSize(page);
  const x = Math.max(0, box.x0 - CROP_PAD), y = Math.max(0, box.y0 - CROP_PAD);
  const cw = Math.min(w, box.x1 + CROP_PAD) - x, ch = Math.min(h, box.y1 + CROP_PAD) - y;
  if (cw < 1 || ch < 1) return null;
  const canvas = el("canvas", { className: "crop", width: cw * 2, height: ch * 2, title: "Click to enlarge" });
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(page, x, y, cw, ch, 0, 0, cw * 2, ch * 2);
  // Bracket the line in question, since its neighbours are shown too.
  const own = targetBox(target, false);
  ctx.strokeStyle = "#e03131";
  ctx.lineWidth = 3;
  ctx.strokeRect(2, (own.y0 - y) * 2, cw * 2 - 4, (own.y1 - own.y0) * 2);
  canvas.addEventListener("click", () => enlarge(canvas));
  return canvas;
}

function enlarge(canvas) {
  const view = el("div", { className: "lightbox" }, el("img", { src: canvas.toDataURL("image/png"), alt: "Enlarged receipt line" }));
  const close = () => { view.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  view.addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  document.body.append(view);
}

// ---- Cards ------------------------------------------------------------------------

function renderCards() {
  const box = $("review-cards");
  box.replaceChildren();
  const targets = reviewTargets();
  if (!targets.length) return;
  box.append(el("h2", { className: "review-count", textContent: `${targets.length} to review` }));
  for (const t of targets) box.append(t.key ? fieldCard(t) : t.members ? groupCard(t) : rowCard(t));
}

function cardShell(target, title, name) {
  const card = el("section", { className: "review-card" });
  card.dataset.id = target.id;
  card.append(
    el("div", { className: "card-head" }, el("span", { className: "dot red" }), el("span", { className: "card-title", textContent: title }), el("span", { className: "card-name muted", textContent: name || "" })),
    el("div", { className: "card-why", textContent: target.review.join(" · ") }),
    cropCanvas(target) || el("div", { className: "muted", textContent: "No picture of this line — add the receipt again to see it." }));
  return card;
}

function cardInput(labelText, value, className) {
  const input = el("input", { type: "text", value, className, autocomplete: "off" });
  const paint = () => input.classList.toggle("blank", !input.value.trim());
  input.addEventListener("input", paint);
  paint();
  return { input, label: el("label", { className: "card-field" }, el("span", { textContent: labelText }), input) };
}

// A question about a whole form row: its price per lb, or whether it is taxed.
function groupCard(g) {
  const name = `${g.itemNumber} ${g.description}`.trim();
  const card = el("section", { className: "review-card" });
  card.dataset.id = g.id;
  const about = g.perLb ? `${name} · ${plural(g.qty, "pack")} · ${dollars(g.total)}` : `${name} · ×${g.members.length} · ${dollars(g.total)}`;
  card.append(el("div", { className: "card-head" }, el("span", { className: `dot ${g.review.length ? "red" : "orange"}` }), el("span", { className: "card-title card-name", textContent: about, title: about })));
  if (g.review.length) {
    card.append(el("div", { className: "card-why", textContent: g.review.join(" · ") }));
    const crop = cropCanvas(g);
    if (crop) card.append(crop);
  }
  const button = (text, className, onClick) => {
    const b = el("button", { type: "button", className, textContent: text });
    b.addEventListener("click", onClick);
    return b;
  };

  if (g.taxConflict) {
    const set = (taxable) => {
      for (const r of g.members) Object.assign(r, { taxable, taxLetter: r.taxLetter || g.tax || "A" });
      settled(card);
    };
    card.append(el("div", { className: "card-actions" }, button("Taxable", "primary", () => set(true)), button("Not taxable", "link quiet", () => set(false))));
    return card;
  }

  const price = cardInput("Price per lb", perLbInfo(g).price ? perLbInfo(g).price.toFixed(2) : "", "c-lb");
  const answer = (a) => {
    state.perLb = { ...state.perLb, [g.itemNumber]: { ...perLbInfo(g), confirmed: true, ...a } };
    settled(card);
  };
  const save = () => {
    const p = window.parseMoney(price.input.value);
    if (!(p > 0)) { price.input.classList.add("blank"); price.input.focus(); return; }
    answer({ price: p });
  };
  price.input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
  card.append(
    el("div", { className: "card-fields single" }, price.label),
    el("div", { className: "card-actions" }, button("Save", "primary", save), button("Leave blank", "link quiet", () => answer({ skip: true })), button("Not weighed", "link quiet", () => answer({ notWeighed: true }))));
  return card;
}

function rowCard(row) {
  const name = row.unknown ? "Unknown line" : row.kind === "coupon" ? "Coupon" : row.kind === "fee" ? "Fee" : "Item";
  const card = cardShell(row, name, row.description);
  // 0 means "unknown" here: show it blank and red rather than as a number.
  const number = cardInput("Item #", row.itemNumber || "", "c-number");
  const qty = cardInput("Qty", row.qty ? String(row.qty) : "", "c-qty");
  const price = cardInput("Cost", row.price ? Math.abs(row.price).toFixed(2) : "", "c-price");
  const type = el("select", { className: "c-type" }, ...[["item", "Item"], ["coupon", "Coupon"], ["fee", "Container Fee"]].map(([v, t]) => new Option(t, v, false, v === row.kind)));
  const fields = el("div", { className: "card-fields" }, number.label, qty.label, price.label, el("label", { className: "card-field" }, el("span", { textContent: "Type" }), type));

  const save = () => {
    const q = window.parseMoney(qty.input.value), p = window.parseMoney(price.input.value);
    const bad = [
      [number.input, type.value !== "fee" && !number.input.value.trim()],
      [qty.input, !(q > 0)],
      [price.input, !(p > 0)],
    ].filter(([, isBad]) => isBad).map(([i]) => i);
    bad.forEach((i) => i.classList.add("blank"));
    if (bad.length) { bad[0].focus(); return; }
    const refund = !row.unknown && row.total < 0 && type.value === "item"; // keep a refund a refund
    Object.assign(row, {
      kind: type.value, itemNumber: number.input.value.trim(),
      qty: q, price: refund ? -p : p, total: +((refund ? -1 : 1) * q * p).toFixed(2),
      include: true, reviewed: true, unknown: false, unreadable: false, status: "ok",
    });
    settled(card);
  };
  finishCard(card, fields, [number.input, qty.input, price.input, type], save, () => dismissCard(card, row));
  return card;
}

function fieldCard(field) {
  const card = cardShell(field, field.label);
  const value = cardInput(field.label, field.value, "c-value");
  const save = () => {
    let text = value.input.value.trim();
    if (isDate(field)) text = window.normalizeDate(text); // MM/DD/YYYY, or not a date
    if (!text) { value.input.classList.add("blank"); value.input.focus(); return; }
    Object.assign(field, { value: text, include: true, reviewed: true, status: "ok" });
    settled(card);
  };
  finishCard(card, el("div", { className: "card-fields single" }, value.label), [value.input], save, () => dismissCard(card, field), "Skip");
  return card;
}

function dismissCard(card, target) {
  const was = target.include, owner = state;
  Object.assign(target, { dismissed: true, include: false });
  settled(card);
  toast(target.key ? `Skipped ${target.label}` : "Line ignored", { action: "Undo", onAction: () => {
    if (state !== owner) return;
    Object.assign(target, { dismissed: false, include: was });
    renderAll();
    save();
    jumpToCard(target);
  } });
}

function finishCard(card, fields, inputs, save, dismiss, dismissText = "Not an item") {
  const saveBtn = el("button", { type: "button", className: "primary", textContent: "Save" });
  const noBtn = el("button", { type: "button", className: "link quiet", textContent: dismissText });
  saveBtn.addEventListener("click", save);
  noBtn.addEventListener("click", dismiss);
  // Enter: next field; from the last field, save and go to the next card.
  inputs.forEach((input, i) => input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (inputs[i + 1]) {
      inputs[i + 1].focus();
      if (inputs[i + 1].select) inputs[i + 1].select();
    } else save();
  }));
  card.append(fields, el("div", { className: "card-actions" }, saveBtn, noBtn));
}

// After a card is dealt with: refresh everything and move to the next card.
function settled(card) {
  const cards = [...document.querySelectorAll(".review-card")];
  const index = cards.indexOf(card);
  renderAll();
  save();
  const left = document.querySelectorAll(".review-card");
  const next = left[Math.min(index, left.length - 1)];
  if (next) focusCard(next);
}

function focusCard(card) {
  card.scrollIntoView({ block: "center" });
  const input = card.querySelector("input.blank") || card.querySelector("input");
  if (input) input.focus({ preventScroll: true });
}

function jumpToCard(target) {
  const card = document.querySelector(`.review-card[data-id="${target.id}"]`);
  if (card) focusCard(card);
}

// ---- Receipt preview with boxes -----------------------------------------------------

function targetColor(t) {
  if (t.dismissed) return null;
  if (needsReview(t)) return "red";
  return t.status === "fixed" && !t.reviewed ? "orange" : "green";
}

function renderPreview() {
  const box = $("preview-pages");
  box.replaceChildren();
  $("preview-details").hidden = !pages.length;
  pages.forEach((page, n) => {
    const { w, h } = pageSize(page);
    const sheet = el("div", { className: "sheet" });
    if (!page.previewUrl) page.previewUrl = page.src || page.toDataURL("image/jpeg", 0.85);
    sheet.append(el("img", { src: page.previewUrl, alt: `Receipt page ${n + 1}` }));
    for (const t of [...state.fields, ...state.rows]) {
      // A field that was not read has only a rough area to look in, so no box.
      const b = t.key && (!t.value || t.lines.length > 1) ? null : targetBox(t, false);
      const color = targetColor(t);
      if (!b || b.page !== n || !color || !t.lines.length) continue;
      const mark = el("button", { type: "button", className: `mark ${color}`, title: [t.label || t.description || t.itemNumber || "Unknown line", ...(t.review || []), ...(t.notes || [])].join("\n") });
      Object.assign(mark.style, { left: `${(b.x0 / w) * 100}%`, top: `${(b.y0 / h) * 100}%`, width: `${((b.x1 - b.x0) / w) * 100}%`, height: `${((b.y1 - b.y0) / h) * 100}%` });
      if (color === "red") mark.addEventListener("click", () => jumpToCard(t));
      sheet.append(mark);
    }
    box.append(sheet);
  });
}
