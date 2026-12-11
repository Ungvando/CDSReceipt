"use strict";
// Real receipts, real OCR: drops each image on the side panel, exactly as a
// user would, with the network cut off. The images are not in git (they show
// member and card numbers), so a missing one is skipped.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { launch, serve, ROOT } = require("./browser.js");

const item = (n, name, qty, price, more) => ({ kind: "item", itemNumber: n, description: name, qty, price, ...more });
const coupon = (n, qty, price) => ({ kind: "coupon", itemNumber: n, qty, price });

// Expected values were read off the receipts by eye.
const RECEIPTS = {
  "68681.jpg": {
    cards: ["Item"], // MASON PARKER, next to the smear
    subtotal: "358.06", tax: "3.08", appNumber: "68681G", receiptDate: "12/08/2026", sold: 24,
    rows: [
      item("937348", "PALMIER 3202", 5, 8.69), item("8051", "MADELEINES", 5, 8.99), coupon("8051", 5, 2),
      item("2083594", "MASON PARKER", 2, 12.89, { status: "review" }), item("2114316", "CLIF VARIETY", 4, 22.99),
      item("2756704", "CHBNIPROTEIN", 1, 19.99), item("817965", "CHKN TAMALE", 3, 18.99),
      item("1697529", "CHSE TAMALE", 3, 18.99, { exact: true }), item("1763447", "EMCIMMUNE", 1, 27.99, { taxable: true }),
    ],
  },
  "68801.jpg": {
    subtotal: "159.90", tax: "0.00", appNumber: "68801G", receiptDate: "12/08/2026", sold: 10,
    rows: [item("1668206", "CHKN STRIPS", 10, 15.99)],
  },
  "47646.jpg": {
    subtotal: "909.27", tax: "0.00", appNumber: "47646G", receiptDate: "", cards: ["19028 CHKN THIGH · 6 packs · $81.94", "Receipt Date"], sold: 63, // its date line is blacked out
    rows: [
      ...[12.8, 13.96, 15.27, 12.93, 13.6, 13.38].flatMap((p) => [item("19028", "CHKN THIGH", 1, p), coupon("19028", 1, 5)]),
      item("662124", "SLC CHEDDAR", 4, 10.99), item("41114", "KS BUTER", 1, 8.89), item("729441", "COOL PLUS", 6, 7.99),
      { kind: "fee", qty: 6, price: 2.5 },
      item("451297", "TORT TILAPIA", 8, 16.99), item("464292", "YAKISOBA", 8, 16.79),
      item("1143205", "ORANGE CHKN", 6, 17.59, { status: "fixed" }), item("817974", "PORK TAMALES", 2, 18.99),
      item("1697529", "CHSE TAMALE", 2, 18.99), item("817965", "CHKN TAMALE", 2, 18.99),
      item("1380296", "AMYLU SAUSGE", 8, 13.99), item("2113253", "RANCHERO CKN", 10, 13.99),
    ],
  },
  // Spot checks on the rest: totals and item counts.
  "10187.jpg": { subtotal: "136.88", tax: "0.00", appNumber: "10187G", sold: 12 },
  "19925.jpg": { subtotal: "71.94", tax: "0.00", appNumber: "19925G", sold: 6, rows: [item("2118039", "DONUT HOLE", 6, 11.99)] },
  "21352.jpg": { subtotal: "151.08", tax: "0.00", appNumber: "21352G", sold: 12 },
  "33468G.jpg": { subtotal: "199.46", tax: "0.00", appNumber: "33468G", sold: 14 },
  "41063.jpg": { subtotal: "502.08", tax: "0.00", appNumber: "41063G", sold: 31 },
  "44557.jpg": { subtotal: "813.26", appNumber: "44557G" },
  "50047.jpg": { subtotal: "223.99", appNumber: "50047G", sold: 21 },
  "85491.jpg": { subtotal: "368.92", appNumber: "85491G", sold: 28 },
};

test("OCR of real receipts", { timeout: 300000 }, async (t) => {
  const browser = await launch();
  if (!browser) return t.skip("needs `npm install` and a Playwright Chromium");
  t.after(() => browser.context.close());
  const requests = [];
  browser.context.on("request", (r) => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  await browser.context.setOffline(true);
  const page = await browser.context.newPage();
  page.on("pageerror", (e) => t.diagnostic(`page error: ${e.message}`));

  for (const [name, want] of Object.entries(RECEIPTS)) {
    const file = path.join(__dirname, name);
    await t.test(name, { skip: !fs.existsSync(file) && "image not present" }, async (t) => {
      await page.goto(browser.panelUrl);
      await page.evaluate(() => resetAll());
      await page.locator("#file-input").setInputFiles(file);
      // Reading starts by itself.
      await page.waitForFunction(() => /done|failed/.test(document.body.dataset.ocr), null, { timeout: 60000 });
      assert.equal(await page.evaluate(() => document.body.dataset.ocr), "done");
      assert.equal(await page.locator("#file-name").textContent(), name);
      const { state, chips } = await page.evaluate(() => ({ state, chips: [...document.querySelectorAll(".chip")].map((c) => c.className + ": " + c.textContent) }));

      const field = (k) => state.fields.find((f) => f.key === k).value;
      for (const x of [...state.rows, ...state.fields])
        if (x.status !== "ok") t.diagnostic(`${x.status}: ${x.label || x.description || x.itemNumber || "?"} — ${[].concat(x.notes || x.note || []).join("; ")}`);

      for (const k of ["subtotal", "tax", "appNumber", "receiptDate"]) if (want[k] !== undefined) assert.equal(field(k), want[k], k);
      if (want.sold) {
        assert.equal(state.soldCount, want.sold, "items sold");
        assert.ok(chips.length === 2 && chips.every((c) => c.startsWith("chip ok") && c.endsWith("✓")), chips.join("; "));
      }
      if (want.cards) assert.deepEqual(await page.locator(".review-card .card-title").allTextContents(), want.cards);
      // Every card shows its piece of the receipt.
      assert.equal(await page.locator(".review-card canvas.crop").count(), await page.locator(".review-card:not(:has(.c-lb))").count());
      if (want.rows) {
        assert.deepEqual(state.rows.filter((r) => !r.unknown).map((r) => [r.kind, r.qty, r.price]), want.rows.map((r) => [r.kind, r.qty, r.price]));
        want.rows.forEach((w, i) => {
          const got = state.rows.filter((r) => !r.unknown)[i];
          if (w.itemNumber) assert.equal(got.itemNumber, w.itemNumber, `row ${i + 1} item number`);
          if (w.kind === "item") assert.ok(got.description.startsWith(w.description), `row ${i + 1}: "${got.description}"`);
          if (w.exact) assert.equal(got.description, w.description);
          if (w.status) assert.equal(got.status, w.status, `row ${i + 1} status`);
          if (w.taxable) assert.equal(got.taxable, true, `row ${i + 1} taxable`);
        });
      }
    });
  }
  await t.test("review cards: crop, save, Enter, boxes, not an item", { skip: !fs.existsSync(path.join(__dirname, "10187.jpg")) && "image not present" }, async () => {
    await page.goto(browser.panelUrl);
    await page.evaluate(() => resetAll());
    await page.locator("#file-input").setInputFiles(path.join(__dirname, "10187.jpg"));
    await page.waitForFunction(() => document.body.dataset.ocr === "done", null, { timeout: 60000 });
    const cards = page.locator(".review-card");
    const n = await cards.count();
    assert.ok(n >= 3);
    assert.equal(await page.locator(".review-count").textContent(), `${n} to review`);
    assert.equal(await page.locator(".mark.red").count(), n - 1, "every red line is boxed (the missing date has no line)");
    // The crop is the original picture at 2x, not a blank.
    const crop = await cards.first().locator("canvas").evaluate((c) => { const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let dark = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 100) dark++; return { w: c.width, h: c.height, dark: dark / (d.length / 4) }; });
    assert.ok(crop.w > 800 && crop.h > 150 && crop.dark > 0.03 && crop.dark < 0.6, JSON.stringify(crop));
    await page.locator("#thumb").click(); // shows the marked-up receipt
    await page.locator(".mark.red").last().click();
    assert.ok(await page.evaluate(() => !!document.activeElement.closest(".review-card")), "box jumps to its card");

    await cards.first().locator(".c-number").fill("");
    await cards.first().locator(".primary").click();
    assert.equal(await cards.count(), n, "a blank item number isn't accepted");
    await cards.first().locator(".c-number").fill("724733");
    for (let i = 0; i < 4; i++) await page.keyboard.press("Enter"); // number -> qty -> cost -> type -> save
    assert.equal(await cards.count(), n - 1);
    assert.ok(await page.evaluate(() => document.activeElement.closest(".review-card") === document.querySelector(".review-card")), "moved to the next card");
    assert.ok(await page.evaluate(() => state.rows.some((r) => r.itemNumber === "724733" && r.description && r.reviewed)));
    await cards.first().locator("button", { hasText: "Not an item" }).click();
    assert.equal(await cards.count(), n - 2);
    assert.equal(await page.locator(".chip.bad").count(), 2, "dropping an item re-runs the checks");
    await page.locator(".toast button", { hasText: "Undo" }).click();
    assert.equal(await cards.count(), n - 1, "Undo brings the card back");
    await cards.first().locator("button", { hasText: "Not an item" }).click();
    await cards.first().locator("canvas").click();
    assert.equal(await page.locator(".lightbox").count(), 1);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".lightbox").count(), 0);
    // Cards and pictures survive closing and reopening the panel.
    await page.waitForTimeout(400);
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll(".review-card canvas.crop").length);
    assert.equal(await cards.count(), n - 2);
  });
  await t.test("nothing was fetched from the internet", () => assert.deepEqual(requests, []));

  // The rows each receipt ends up as, and the form they fill.
  const FORM_ROWS = {
    "85491.jpg": { lb: {}, date: "12/09/2026", subtotal: "368.92", tax: "25.05", sold: 28, rows: ["item 3792599 3@24.99 A", "coupon 3792599 2@5 A", "item 1481450 4@15.99 A", "fee 1481450 4@1.2 A", "item 2037327 4@22.59 A", "fee 2037327 4@0.9 A", "item 1344044 8@9.59", "item 409627 4@8.89", "item 2061020 5@5.79"] },
    "68681.jpg": { lb: {}, date: "12/08/2026", subtotal: "358.06", tax: "3.08", sold: 24 },
    "47646.jpg": { lb: { 19028: 81.94 }, date: "", subtotal: "909.27", tax: "0.00", sold: 63, rows: ["item 19028 lb 81.94", "coupon 19028 6@5", "item 662124 4@10.99", "item 41114 1@8.89", "item 729441 6@7.99", "fee 729441 6@2.5", "item 451297 8@16.99", "item 464292 8@16.79", "item 1143205 6@17.59", "item 817974 2@18.99", "item 1697529 2@18.99", "item 817965 2@18.99", "item 1380296 8@13.99", "item 2113253 10@13.99"] },
  };
  await browser.context.setOffline(false); // for the test form on localhost
  const site = await serve({ "/form": fs.readFileSync(path.join(ROOT, "test-receipt-form.html"), "utf8") });
  t.after(() => site.close());
  for (const [name, want] of Object.entries(FORM_ROWS)) {
    const file = path.join(__dirname, name);
    await t.test(`${name} in the form: ${want.rows ? `${want.rows.length} rows, ` : ""}date, both variances 0.00`, { skip: !fs.existsSync(file) && "image not present" }, async () => {
      await page.goto(browser.panelUrl);
      await page.evaluate(() => resetAll());
      await page.locator("#file-input").setInputFiles(file);
      await page.waitForFunction(() => document.body.dataset.ocr === "done", null, { timeout: 60000 });
      const got = await page.evaluate(() => groups().map((g) => `${g.kind} ${g.itemNumber} ${g.perLb ? `lb ${g.total}` : `${g.qty}@${g.price}`}${g.tax ? ` ${g.tax}` : ""}`));
      if (want.rows) assert.deepEqual(got, want.rows);
      // Accept what the cards for single lines suggest.
      while (await page.locator(".review-card .c-number").count()) await page.locator(".review-card", { has: page.locator(".c-number") }).first().locator(".primary").click();
      const field = (k) => page.evaluate((key) => state.fields.find((f) => f.key === key).value, k);
      assert.deepEqual([await field("subtotal"), await field("tax"), await page.evaluate(() => state.soldCount)], [want.subtotal, want.tax, want.sold]);
      for (const n of Object.keys(want.lb)) {
        assert.match(await page.locator(".review-card", { hasText: n }).innerText(), /19028 CHKN THIGH · 6 packs · \$81\.94\s*Price per lb/);
        await page.locator(".c-lb").fill("2.99");
        await page.keyboard.press("Enter");
      }
      const form = await browser.context.newPage();
      await form.goto(site.url + "/form");
      await page.evaluate(async (u) => { const [tab] = await chrome.tabs.query({ url: u }); chrome.tabs.query = async () => [tab]; }, site.url + "/form");
      await page.locator("#fill-btn").click();
      await page.locator("#event-choices button", { hasText: "Skip" }).click();
      await page.waitForFunction(() => state.formCheck, null, { timeout: 60000 });
      const rows = await form.evaluate(() => [...document.querySelectorAll(".item-row")].map((r) => ["itemNumber", "locationTaxRate", "subtotal"].map((f) => { const e = r.querySelector(`[data-f="${f}"]`); return e.tagName === "SELECT" ? e.options[e.selectedIndex].text : e.value; })));
      assert.deepEqual(await form.evaluate(() => [purchaseDate.value, eventDate.value]), [want.date, ""]);
      if (want.rows) assert.deepEqual(rows.map((r) => r[1]), want.rows.map((r) => (r.endsWith(" A") ? "A - 11.00%" : "No Tax - 0%")));
      assert.deepEqual(await form.evaluate(() => [variance.textContent, taxVariance.textContent].map((x) => x.replace("-0.00", "0.00"))), ["0.00", "0.00"]);
      assert.equal(await page.locator(".chip", { hasText: /Form|ariance/ }).textContent(), "Form ✓");
      await form.close();
    });
  }
});
