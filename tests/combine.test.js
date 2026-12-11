"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { combineRows } = require("../combine.js");

let id = 0;
const line = (kind, itemNumber, qty, price, more) => ({ id: id++, kind, itemNumber, qty, price, total: +(qty * price).toFixed(2), taxable: false, taxLetter: "", description: "", ...more });
const item = (...a) => line("item", ...a), coupon = (...a) => line("coupon", ...a), fee = (...a) => line("fee", ...a);
const short = (g) => `${g.kind} ${g.itemNumber} ${g.perLb ? `per-lb ${g.total}` : `${g.qty}@${g.price.toFixed(2)}`}${g.tax ? ` ${g.tax}` : ""}`;
const rows = (lines, opts) => combineRows(lines, opts).map(short);
const A = { taxable: true, taxLetter: "A" };

test("85491: same items, coupons and fees become one row each, in receipt order", () => {
  const tide = () => item("3792599", 1, 24.99, A), off = () => coupon("3792599", 1, 5, A), cran = () => item("1481450", 1, 15.99, A), crv = () => fee("1481450", 1, 1.2, A);
  assert.deepEqual(rows([tide(), off(), tide(), off(), tide(), cran(), crv(), cran(), crv(), cran(), crv(), cran(), crv(), item("2037327", 4, 22.59, A), fee("2037327", 4, 0.9, A), item("1344044", 8, 9.59), item("409627", 4, 8.89), item("2061020", 5, 5.79)]), [
    "item 3792599 3@24.99 A", "coupon 3792599 2@5.00 A", "item 1481450 4@15.99 A", "fee 1481450 4@1.20 A", "item 2037327 4@22.59 A", "fee 2037327 4@0.90 A", "item 1344044 8@9.59", "item 409627 4@8.89", "item 2061020 5@5.79",
  ]);
});

test("different prices mean a weighed item: one per-lb row; its coupons stay normal", () => {
  const lines = [12.8, 13.96, 15.27, 12.93, 13.6, 13.38].flatMap((p) => [item("19028", 1, p), coupon("19028", 1, 5)]);
  assert.deepEqual(rows(lines), ["item 19028 per-lb 81.94", "coupon 19028 6@5.00"]);
  assert.equal(combineRows(lines)[0].qty, 6);
  assert.equal(rows(lines, { perLb: { 19028: { notWeighed: true } } }).length, 7, "unless the user says it wasn't weighed");
});

test("different coupon amounts: one row with their sum", () => {
  assert.deepEqual(rows([item("1", 2, 9), coupon("1", 1, 3), coupon("1", 1, 2.5)]), ["item 1 2@9.00", "coupon 1 1@5.50"]);
});

test("a later repeat joins the first; order follows first appearance", () => {
  assert.deepEqual(rows([item("1", 1, 5), item("2", 1, 7), item("1", 2, 5), coupon("1", 1, 1), fee("2", 1, 0.5), coupon("9", 1, 2)]), ["item 1 3@5.00", "coupon 1 1@1.00", "item 2 1@7.00", "fee 2 1@0.50", "coupon 9 1@2.00"]);
});

test("never combined: lines with no item number, refunds, or what's already in the form", () => {
  assert.equal(rows([item("", 1, 5), item("", 1, 5)]).length, 2);
  assert.equal(rows([item("1", 1, 5), item("1", 1, 5, { price: -5, total: -5 })]).length, 2);
  assert.equal(rows([item("1", 1, 5, { filled: true }), item("1", 1, 5)]).length, 2);
});

test("setting off: one row per line, untouched", () => {
  assert.deepEqual(rows([item("1", 1, 5), coupon("1", 1, 1), item("1", 1, 6)], { on: false }), ["item 1 1@5.00", "coupon 1 1@1.00", "item 1 1@6.00"]);
});

test("lines that disagree about tax are flagged", () => {
  assert.equal(combineRows([item("1", 1, 5, A), item("1", 1, 5)])[0].taxConflict, true);
  assert.equal(combineRows([item("1", 1, 5, A), item("1", 1, 5, { taxable: true, taxLetter: "B" })])[0].taxConflict, true);
  assert.equal(combineRows([item("1", 1, 5, A), item("1", 1, 5, A)])[0].taxConflict, false);
});
