"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { extractFields, normalizeDate } = require("../config.js");

const fixture = fs.readFileSync(path.join(__dirname, "costco-sample.txt"), "utf8");

test("Costco sample receipt parses correctly", () => {
  const result = extractFields(fixture);

  assert.equal(Number(result.subtotal), 760.28);
  assert.equal(Number(result.tax), 10.49);
  assert.equal(result.appNumber, "91660G");

  assert.equal(result.items.length, 12);
  const totalQty = result.items.reduce((sum, item) => sum + item.quantity, 0);
  assert.equal(totalQty, 62);
  assert.equal(result.itemsSoldCount, 62);
  assert.equal(result.itemCountCheck.matches, true);

  const byNumber = Object.fromEntries(result.items.map((item) => [item.itemNumber, item]));

  const expectedItems = [
    ["2037470", 3, 26.49, 79.47],
    ["1780981", 4, 19.99, 79.96],
    ["2027490", 4, 27.99, 111.96],
    ["1116038", 2, 12.69, 25.38],
    ["26584", 2, 9.49, 18.98],
    ["2024274", 8, 5.69, 45.52],
    ["1578129", 6, 15.29, 91.74],
    ["2041812", 12, 5.89, 70.68],
    ["2070434", 6, 4.79, 28.74],
    ["1927215", 1, 19.99, 19.99],
    ["2102368", 10, 9.99, 99.90],
    ["1403469", 4, 34.99, 139.96],
  ];

  for (const [itemNumber, quantity, costPer, totalPrice] of expectedItems) {
    const item = byNumber[itemNumber];
    assert.ok(item, `missing item ${itemNumber}`);
    assert.equal(item.quantity, quantity, `qty for ${itemNumber}`);
    assert.equal(item.costPer, costPer, `unit price for ${itemNumber}`);
    assert.equal(item.totalPrice, totalPrice, `total for ${itemNumber}`);
  }

  assert.equal(byNumber["2027490"].coupons.length, 1);
  assert.equal(byNumber["2027490"].coupons[0].totalPrice, 24.0);
  assert.equal(byNumber["2027490"].coupons[0].itemNumber, "2027490");

  assert.equal(byNumber["1403469"].coupons.length, 1);
  assert.equal(byNumber["1403469"].coupons[0].totalPrice, 28.0);
  assert.equal(byNumber["1403469"].coupons[0].itemNumber, "1403469");

  assert.equal(result.orphanCoupons.length, 0);

  assert.equal(result.moneyCheck.itemsTotal, 812.28);
  assert.equal(result.moneyCheck.couponsTotal, 52.0);
  assert.equal(result.moneyCheck.expected, 760.28);
  assert.equal(result.moneyCheck.matches, true);
});

// ---- Clean-text cases -------------------------------------------------------

const num = (r) => r.items.map((i) => [i.itemNumber, i.quantity, i.costPer, i.totalPrice]);

test("VOID on the same line removes only that item", () => {
  const r = extractFields("E 1111111 AAA 10.00\nE 2222222 BBB 5.00\nVOID 2222222 BBB 5.00-\nE 3333333 CCC 7.00");
  assert.deepEqual(num(r), [["1111111", 1, 10, 10], ["3333333", 1, 7, 7]]);
  assert.equal(r.voidCount, 1);
});

test("VOID on its own line, and VOID after a fee", () => {
  assert.deepEqual(num(extractFields("E 1111111 AAA 10.00\nVOID\nE 1111111 AAA 10.00-\nE 2222222 BBB 5.00")), [["2222222", 1, 5, 5]]);
  const r = extractFields("E 1111111 AAA 10.00\nE 2500000000 CA REDEMP VAL 0.50\nVOID\nE 1111111 AAA 10.00-\nE 3333333 CCC 7.00");
  assert.deepEqual(r.items.map((i) => [i.isFee, i.totalPrice]), [[true, 0.5], [false, 7]]);
});

test("coupons are found without '-', with O000 or 000, or no slash, and are negative", () => {
  for (const line of ["E 0000392110 /2027490 4.00", "E O000392110 /2027490 4.00-", "E 000392110 /2027490 4.00", "348759 /2027490 4.00-", "E 0000392110 72027490 4.00-", "E 000039211072027490 4.00-"]) {
    const r = extractFields(`E 2027490 TISSUE 27.99\n${line}`);
    assert.equal(r.items.length, 1, line);
    assert.equal(r.items[0].coupons.length, 1, line);
    assert.equal(r.items[0].coupons[0].amount, -4, line);
  }
});

test("orphan coupons count in the money check", () => {
  const r = extractFields("E 2027490 TISSUE 27.99\nE 0000392110 /7777777 4.00-\nSUBTOTAL 23.99");
  assert.equal(r.orphanCoupons.length, 1);
  assert.equal(r.moneyCheck.matches, true);
});

test("an unreadable item keeps its quantity to itself", () => {
  for (const junk of ["#~~%^", "E ~~## X~ zz", "4 @ 2.25"]) {
    const r = extractFields(`3 @ 5.00\n${junk}\nE 7654321 YOGURT 9.00`);
    const [bad, good] = r.items;
    assert.deepEqual([bad.itemNumber, bad.quantity, bad.costPer, bad.totalPrice, bad.status, bad.unreadable], ["", 3, 5, 15, "review", true], junk);
    assert.equal(good.itemNumber, "7654321");
    assert.equal(good.quantity, junk.startsWith("4") ? 4 : 1, junk);
  }
});

test("prices over $999", () => {
  const r = extractFields("E 1234567 TV SET $1,299.99 A\n2 @ 1,000.00\nE 7654321 SOFA 2000.00\nSUBTOTAL 3299.99\nTAX 1,143.00");
  assert.deepEqual(num(r), [["1234567", 1, 1299.99, 1299.99], ["7654321", 2, 1000, 2000]]);
  assert.equal(r.items[0].taxable, true);
  assert.equal(r.subtotal, "3299.99");
  assert.equal(r.tax, "1143.00");
});

test("two subtotals: last one wins, all items kept", () => {
  const r = extractFields("MEMBER 111222333444\nE 1111111 AAA 10.00\nSUBTOTAL 10.00\nTAX 0.00\n**** TOTAL 10.00\nCASH 0.00\nE 2222222 BBB 20.00\nSUBTOTAL 30.00\nTAX 1.50\n**** TOTAL 31.50\nAMEX TEND 31.50");
  assert.deepEqual([r.subtotal, r.tax, r.items.length, r.moneyCheck.matches], ["30.00", "1.50", 2, true]);
});

test("header and footer numbers never become items", () => {
  const r = extractFields("E 9999999 BEFORE MEMBER 1.00\nMEMBER 111222333444\nE 1234567 BREAD 15.00\nSUBTOTAL 15.00\nTAX 0.00\nREF# 123456 15.00\nAMEX TEND 15.00\nE 8888888 COUPON BOOK 3.00");
  assert.deepEqual(num(r), [["1234567", 1, 15, 15]]);
});

test("OCR slips", () => {
  for (const at of ["@", "©", "8", "B", "e", "Q", "€"]) assert.equal(extractFields(`3 ${at} 5.00\nE 1234567 BREAD 15.00`).items[0].quantity, 3, at);
  for (const end of [".", " a", " B", " A", ". A"]) assert.equal(extractFields(`E 1234567 BREAD 15.00${end}`).items.length, 1, end);
  assert.equal(extractFields("E 1234567 BREAD 15,00").items[0].totalPrice, 15);
  assert.equal(extractFields("SUB TOTAL $10.00").subtotal, "10.00");
  assert.equal(extractFields("TOTAL NUMBER OF ITEMS SOLD - 62").itemsSoldCount, 62);
  for (const app of ["App#:", "Arr#", "Aep#", "App$", "Rpp#"]) assert.equal(extractFields(`${app} 91660G  SEQ#: 000123`).appNumber, "91660G", app);
  assert.deepEqual(num(extractFields("E 2O37470 A B C 5.00\nE 12 34567 BREAD 15.00\nE 1I34S6B MILK 2.00")).map((i) => i[0]), ["2037470", "1234567", "1134568"]);
});

test("fees count as money, not items; weighed items are qty 1", () => {
  const r = extractFields("E 19028 CHKN THIGH 12.80\n2 @ 0.60\nE 2500000000 CA REDEMP VAL 1.20\nCRV 0.50\nSUBTOTAL 14.50\nITEMS SOLD 1");
  assert.equal(r.itemCountCheck.matches, true);
  assert.equal(r.moneyCheck.matches, true);
});

test("math repairs a misread price and says so", () => {
  const a = extractFields("2 @ 12.89\nE 2083594 MASON PARKER 26.78").items[0];
  assert.deepEqual([a.totalPrice, a.status, a.notes[0]], [25.78, "fixed", "fixed by math: 2 × 12.89"]);
  const r = extractFields("E 1234567 BREAD 18.99\nE 7654321 MILK 5.00\nSUBTOTAL 41.20");
  assert.equal(r.moneyCheck.matches, false, "several digits are off: leave it red, don't guess");
});

test("App# is confirmed or fixed by the file name", () => {
  const app = (text, fileName) => extractFields(text, { fileName }).appNumber;
  assert.equal(app("App#: 68661G", "68681_00001"), "68681G");
  assert.equal(app("", "68681_00001"), "68681G");
  assert.equal(app("App#: 68661G", "IMG_1234"), "68661G");
});

test("the parser loads as a browser script (no clashes with window.top etc.)", () => {
  const vm = require("node:vm");
  const window = {};
  vm.runInNewContext("var top, name, status, parent, self;" + fs.readFileSync(path.join(__dirname, "..", "config.js"), "utf8"), { window });
  assert.equal(typeof window.extractFields, "function");
});

test("a taxable item's coupon and CRV are taxed with it", () => {
  const r = extractFields("E 3792599 TIDE 24.99 A\nE 0000392110 /3792599 5.00-\nE 2500000000 CA REDEMP VAL 1.20\nE 1111111 BREAD 3.00\nE 0000392111 /1111111 1.00-");
  assert.deepEqual([r.items[0].taxable, r.items[0].coupons[0].taxable, r.items[1].taxable, r.items[2].coupons[0].taxable], [true, true, true, false]);
});

test("an unparseable line after '3 @ 5.00' gets a review card and keeps its quantity", () => {
  const r = extractFields("MEMBER 111222333444\nE 1111111 BREAD 4.00\n3 @ 5.00\n#~~%^ 1~.~\nE 7654321 YOGURT 9.00\nSUBTOTAL 28.00");
  assert.deepEqual(r.items.map((i) => [i.itemNumber, i.quantity, i.review.length > 0]), [["1111111", 1, false], ["", 3, true], ["7654321", 1, false]]);
  assert.deepEqual(r.items[1].lines, [2, 3], "the card shows the @ line and the bad line");
});

test("lines that make no sense are reported, totals and noise are not", () => {
  const r = extractFields("MEMBER 111222333444\nE 1111111 BREAD 4.00\n~~ 4471 %%\nE 2222222 MILK 5.00\nSUBTOTAL 9.00\nTAX 0.00\n**** TOTAL 9.00\nCASH 0.00\n**BOB Count 0 ****\nE 3333333 EGGS 6.00\nSUBTOTAL 15.00\nTAX 0.00\nAMEX TEND 15.00\nREF 55512 1.00");
  assert.deepEqual(r.unknownLines.map((u) => u.line), [2]);
});

test("doubtful item numbers are flagged for review", () => {
  const r = extractFields("E 123 SALT 1.00\nE 2O37470 SOAP 5.00\nE 1234567 BREAD 2.00");
  assert.deepEqual(r.items.map((i) => i.review.length > 0), [true, true, false]);
});

test("low OCR confidence asks for review; confidence in the numbers is enough", () => {
  const row = (text, conf, words) => ({ readings: [{ text, conf, words: text.split(/\s+/).map((t, i) => ({ text: t, conf: words[i] })) }] });
  const review = (conf, words, opts) => extractFields({ rows: [row("E 1234567 BREAD 2.00", conf, words)] }, opts).items[0].review;
  assert.deepEqual(review(90, [90, 90, 90, 90]), []);
  assert.deepEqual(review(40, [40, 40, 40, 40]), ["item number is hard to read", "price is hard to read"]);
  assert.deepEqual(review(90, [90, 40, 90, 90]), ["item number is hard to read"]);
  assert.deepEqual(review(60, [60, 60, 60, 60], { minLineConfidence: 55 }), []);
});

test("tax letters: A, coupons with A after the minus, other letters only with a rate", () => {
  const r = extractFields("E 1111111 TIDE 24.99 A\nE 0000392110 /1111111 5.00-A\nE 2222222 WINE 9.00 B\nE 3333333 BREAD 3.00 C\nSUBTOTAL 31.99\nTAX 3.00\nA 11.00% 2.20\nB 5.00% 0.45");
  assert.deepEqual(r.taxRates, { A: 11, B: 5 });
  assert.deepEqual(r.items.map((i) => i.taxLetter), ["A", "B", ""]);
  assert.equal(r.items[0].coupons[0].taxLetter, "A");
});

test("running subtotals are reported for checking each section", () => {
  const r = extractFields("MEMBER 111222333444\nE 19028 CHKN THIGH 12.80\nSUBTOTAL 12.80\nTAX 0.00\nCASH 0.00\nE 1111111 BREAD 3.00\nSUBTOTAL 15.80");
  assert.deepEqual(r.sections.map((s) => [s.line, s.subtotal]), [[2, 12.8]]);
});

test("receipt date: bottom line first, OCR slips fixed, real and not in the future", () => {
  const date = (text) => extractFields(text, { today: new Date(2026, 11, 10) }).receiptDate;
  assert.equal(date("EA 12/09/2026 12:11"), "12/09/2026");
  assert.equal(date("UJ I2/O8/2O26 13:31"), "12/08/2026");
  assert.equal(date("12/09/2026 12:11 1050 202 181 702"), "12/09/2026");
  assert.equal(date("OFFER ENDS 11/30/2026\nOFFER ENDS 11/30/2026\nEA 12/09/2026 12:11"), "12/09/2026");
  for (const bad of ["EA 13/09/2026 12:11", "EA 02/30/2026 12:11", "EA 12/11/2026 12:11", "EA 12/09/4026 12:11", "no date"]) assert.equal(date(bad), null, bad);
});

test("typed dates are tidied up, or refused", () => {
  assert.equal(normalizeDate("12/9/26"), "12/09/2026");
  assert.equal(normalizeDate("12-09-2026"), "12/09/2026");
  for (const bad of ["", "tomorrow", "2/30/2026", "13/1/2026"]) assert.equal(normalizeDate(bad), null);
});
