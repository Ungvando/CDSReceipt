"use strict";
// Fills real pages through the real extension: the mock form, and a page
// built like the Angular modal (custom dropdowns, rows added late).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { launch, serve, ROOT } = require("./browser.js");

const FORM = fs.readFileSync(path.join(ROOT, "test-receipt-form.html"), "utf8");
// Item Type options turn up `lateMs` after the row; `stubborn` undoes the first
// choices; `rate` is the tax rate the form offers; `deaf` ignores Per lbs.
const realForm = ({ lateMs = 250, stubborn = 0, rate = "11.00", deaf = false } = {}) => FORM
  .replace("fillTypes(sel), 250)", `${lateMs} < 1e6 && fillTypes(sel), ${Math.min(lateMs, 1e6)})`)
  .replace("A - 11.00%", `A - ${rate}%`)
  .replace("lbs.addEventListener('change', () =>", deaf ? "lbs.addEventListener('click', (e) => e.preventDefault()); (() =>" : "lbs.addEventListener('change', () =>")
  .replace("rowsEl.appendChild(node);", `
    window.typeLog = window.typeLog || [];
    window.order = window.order || [];
    let undo = ${stubborn};
    sel.addEventListener('change', () => { if (undo-- > 0) { sel.value = ''; return; } typeLog.push([i, sel.value, node.querySelector('[data-f="itemNumber"]').value, 'change']); });
    for (const ev of ['input', 'blur']) sel.addEventListener(ev, () => { if (sel.value) typeLog.push([i, sel.value, '', ev]); });
    for (const el of node.querySelectorAll('[data-f]')) el.addEventListener('change', () => order.push(i + ':' + el.dataset.f));
    rowsEl.appendChild(node);`);
const MOCK = realForm();

// A stand-in for Angular Material: mat-select opens a panel of mat-options,
// changing type wipes the row's numbers, and rows appear after a delay.
const ANGULAR = `<!doctype html><body><div class="cdk-overlay-container" style="position:fixed;inset:0;pointer-events:none"></div>
<input name="subtotal" id="outside"><div role="dialog" style="position:relative;width:900px">
<label><input type="radio" name="t" value="return" checked>Return</label><label><input type="radio" name="t" value="Purchase">Purchase</label>
<mat-form-field><mat-label>Receipt Sub Total</mat-label><input formcontrolname="a1"></mat-form-field>
<mat-form-field><mat-label>Receipt Tax</mat-label><input formcontrolname="a2"></mat-form-field>
<mat-form-field><mat-label>Receipt Number</mat-label><input formcontrolname="a3"></mat-form-field>
<mat-form-field><mat-label>Event Date</mat-label><input formcontrolname="a5"></mat-form-field>
<mat-form-field><mat-label>Receipt Date</mat-label><input formcontrolname="a4"></mat-form-field>
<div>Variance <span>$ 0.00</span></div><div><label>Tax Variance</label><span>-$1.25</span></div>
<div id="rows"></div><button id="add">Add another item</button><button id="save">SAVE</button></div>
<script>
const TYPES = TYPES_HERE, TAX = ["No Tax - 0%", "9.5%", "11%"];
window.saved = 0; save.onclick = () => saved++;
function select(name, opts, text) { return '<mat-select formcontrolname="' + name + '" data-o="' + opts.join('|') + '" style="display:inline-block;width:90px"><div class="mat-mdc-select-trigger">' + text + '</div></mat-select>'; }
function row() { const d = document.createElement('div'); d.className = 'line';
  d.innerHTML = '<span><input formcontrolname="itemNumber"></span><input formcontrolname="description">' + select('itemType', TYPES, '&nbsp;') + '<input formcontrolname="units"><input formcontrolname="cost"><input formcontrolname="lineSubtotal" disabled>' + select('taxRate', TAX, 'No Tax - 0%');
  document.getElementById('rows').append(d); }
row(); ADD_HERE
document.addEventListener('click', (e) => {
  const opt = e.target.closest('mat-option'), sel = e.target.closest('mat-select'), box = document.querySelector('.cdk-overlay-container');
  if (opt) { const s = window.openSel; s.querySelector('div').textContent = opt.textContent;
    if (s.getAttribute('formcontrolname') === 'itemType') s.parentElement.querySelectorAll('[formcontrolname=units],[formcontrolname=cost]').forEach((i) => i.value = '');
    setTimeout(() => box.replaceChildren(), 120); }
  else if (sel) { window.openSel = sel; setTimeout(() => { box.innerHTML = sel.dataset.o.split('|').map((o) => '<mat-option style="display:block;pointer-events:auto">' + o + '</mat-option>').join(''); }, 150); }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelector('.cdk-overlay-container').replaceChildren(); });
</script></body>`;
const angular = (types, canAdd) => ANGULAR.replace("TYPES_HERE", JSON.stringify(types)).replace("ADD_HERE", canAdd ? "add.onclick = () => setTimeout(row, 300);" : "add.remove();");
const SEVEN = ["Grocery", "Sample", "Coupon", "Container Fee"];

const R = (kind, itemNumber, description, qty, price, more) => ({ kind, itemNumber, description, qty, price, total: +(qty * price).toFixed(2), include: true, status: "ok", notes: [], taxable: false, lines: [], review: [], ...more });
const STATE = {
  fields: [["fileNameId", "Receipt Number", "68681_00001"], ["subtotal", "Subtotal", "1,060.94"], ["tax", "Tax", "3.08"], ["appNumber", "App #", "68681G"], ["receiptDate", "Receipt Date", "12/08/2026"]]
    .map(([key, label, value]) => ({ key, label, value, include: true, status: "ok", note: "", lines: [], review: [] })),
  rows: [
    R("item", "8051", "MADELEINES", 5, 208.99), R("coupon", "8051", "MADELEINES", 5, 2),
    R("fee", "8051", "CA REDEMP", 2, 2.5), R("item", "1763447", "EMCIMMUNE", 1, 27.99, { taxable: true }),
    R("item", "999", "UNTICKED", 1, 1, { include: false }),
  ],
  soldCount: 6, soldFound: true, voidCount: 0, linesParsed: 9, taxRate: 11, taxRates: { A: 11 }, sections: [], perLb: {}, eventAsked: true, rawText: "", fileName: "68681_00001", lineInfo: [],
};
[...STATE.rows, ...STATE.fields].forEach((t, i) => { t.id = i; });

test("filling forms", { timeout: 340000 }, async (t) => {
  const browser = await launch();
  if (!browser) return t.skip("needs `npm install` and a Playwright Chromium");
  const site = await serve({ "/mock": MOCK, "/rate": realForm({ rate: "10.25" }), "/deaf": realForm({ deaf: true }), "/never": realForm({ lateMs: 1e9 }), "/stubborn": realForm({ stubborn: 1, lateMs: 100 }), "/veryStubborn": realForm({ stubborn: 9, lateMs: 100 }), "/ng": angular(SEVEN, true), "/fixed": angular(SEVEN, false), "/nocoupon": angular(["Grocery", "Sample"], true) });
  t.after(async () => { site.close(); await browser.context.close(); });

  // The panel asks for "the active tab", so drive it from a tab of its own
  // and point that query at the form.
  async function fill(url, settings, form, state = STATE) {
    const panel = await browser.context.newPage();
    await panel.goto(browser.panelUrl);
    await panel.evaluate(async ([s, st]) => { await chrome.storage.local.set({ lastState: s, settings: st }); }, [state, settings || { couponMode: "row" }]);
    await panel.reload();
    await panel.waitForFunction(() => !document.getElementById("fill-btn").disabled);
    if (!form) { form = await browser.context.newPage(); await form.goto(site.url + url); }
    await panel.evaluate(async (u) => { const [tab] = await chrome.tabs.query({ url: u }); chrome.tabs.query = async () => [tab]; }, site.url + url);
    await panel.locator("#fill-btn").click();
    await panel.waitForFunction(() => document.querySelector(".toast"), null, { timeout: 40000 });
    // Toasts, notes, and the chip with the form's own variance.
    const result = await panel.evaluate(() => [
      ...[...document.querySelectorAll(".toast, .notes li")].map((n) => n.querySelector(".dot").classList[1] + ": " + n.textContent),
      ...[...document.querySelectorAll(".chip")].slice(2).map((c) => c.classList[1] + ": " + c.textContent),
    ]);
    const after = await panel.evaluate(() => JSON.parse(JSON.stringify(state)));
    await panel.close();
    return { form, result, after };
  }
  const openPanel = async (state = STATE, size = { width: 360, height: 800 }) => {
    const panel = await browser.context.newPage();
    await panel.setViewportSize(size);
    await panel.goto(browser.panelUrl);
    await panel.evaluate((s) => chrome.storage.local.set({ lastState: s, settings: {} }), state);
    await panel.reload();
    await panel.waitForSelector(".chip");
    return panel;
  };

  const mockRows = (form) => form.evaluate(() => [...document.querySelectorAll(".item-row")].map((r) => ["itemNumber", "description", "type", "units", "costPer", "subtotal", "locationTaxRate", "perLbs"].map((f) => { const e = r.querySelector(`[data-f="${f}"], [data-o="${f}"]`); return e.type === "checkbox" ? e.checked : e.tagName === "SELECT" ? e.options[e.selectedIndex].text : e.value === undefined ? e.textContent : e.value; })));
  const ngRows = (form) => form.evaluate(() => [...document.querySelectorAll(".line")].map((r) => [...r.querySelectorAll("input:not([disabled]), mat-select")].map((e) => e.value === undefined ? e.textContent.trim() : e.value)));

  await t.test("mock form: adds rows, sets types, coupon positive", async () => {
    const { form, result } = await fill("/mock");
    const want = [
      ["8051", "", "Sample", "5.00", "208.99", "1044.95", "No Tax - 0%", false],
      ["8051", "", "Coupon", "5.00", "2.00", "-10.00", "No Tax - 0%", false],
      ["8051", "", "Container Fee", "2.00", "2.50", "5.00", "No Tax - 0%", false],
      ["1763447", "", "Sample", "1.00", "27.99", "27.99", "A - 11.00%", false],
    ];
    assert.deepEqual(await mockRows(form), want);
    const header = await form.evaluate(() => ["receiptSubTotal", "receiptTax", "receiptNumber", "purchaseDate", "eventDate"].map((i) => document.getElementById(i).value));
    // 1044.95 - 10 + 5 + 27.99 = 1067.94, so the 1060.94 above is deliberately wrong
    assert.deepEqual(header, ["1060.94", "3.08", "68681_00001", "12/08/2026", ""]);
    assert.ok(result.some((r) => r === "green: Filled 4 items"), result.join("\n"));
    assert.ok(result.some((r) => r === "bad: Variance −$7.00"), result.join("\n"));

    const again = await fill("/mock", null, form); // rows already in the form are never overwritten
    assert.deepEqual((await mockRows(again.form)).slice(0, 4), want);
    await form.close();

    // With "Reset row when Item Type changes" on, and the right subtotal.
    STATE.fields[1].value = "1,067.94";
    const form2 = await browser.context.newPage();
    await form2.goto(site.url + "/mock");
    await form2.check("#optReset");
    const good = await fill("/mock", null, form2);
    assert.deepEqual(await mockRows(form2), want);
    assert.ok(good.result.includes("ok: Form ✓"), good.result.join("; "));
    assert.equal(await form2.locator("#saved").isVisible(), false, "never saved");
    STATE.fields[1].value = "1,060.94";
    await form2.close();
  });

  await t.test("Item Type: waits for options, sets the exact value, fires change/input/blur before typing", async () => {
    const { form, result } = await fill("/mock");
    assert.deepEqual(await form.evaluate(() => [...document.querySelectorAll('select[formcontrolname="type"]')].map((s) => s.value)), ["1: PRODUCT_CHARGE", "3: COUPON_CHARGE", "7: CRV_CHARGE", "1: PRODUCT_CHARGE"]);
    const log = await form.evaluate(() => typeLog);
    assert.deepEqual(log.slice(0, 3), [[0, "1: PRODUCT_CHARGE", "", "change"], [0, "1: PRODUCT_CHARGE", "", "input"], [0, "1: PRODUCT_CHARGE", "", "blur"]]);
    assert.equal(log.length, 12, "each dropdown is set once and nothing else touches it");
    assert.ok(!result.some((r) => /Set type/.test(r)), result.join("; "));
    await form.close();
  });

  await t.test("Item Type: default type setting, and a retry if the page undoes the choice", async () => {
    const { form, result } = await fill("/stubborn", { couponMode: "row", itemType: "Unbillable Product" });
    assert.deepEqual((await mockRows(form)).map((r) => r[2]), ["Unbillable Product", "Coupon", "Container Fee", "Unbillable Product"]);
    assert.ok(!result.some((r) => /Set type/.test(r)), result.join("; "));
    await form.close();
  });

  await t.test("Item Type: gives up after 3s or two tries, flags the row, fills the rest", async () => {
    for (const url of ["/never", "/veryStubborn"]) {
      const { form, result } = await fill(url);
      assert.deepEqual((await mockRows(form)).map((r) => [r[0], r[4]]), [["8051", "208.99"], ["8051", "2.00"], ["8051", "2.50"], ["1763447", "27.99"]], url);
      for (const n of [1, 2, 3, 4]) assert.ok(result.includes(`orange: Set type on row ${n}`), `${url}: ${result.join("; ")}`);
      assert.ok(await form.evaluate(() => document.querySelector(".item-row").style.outline.includes("solid")));
      await form.close();
    }
  });

  const withRows = (rows, more) => {
    const state = { ...JSON.parse(JSON.stringify(STATE)), rows, ...more };
    [...state.rows, ...state.fields].forEach((t, i) => { t.id = i; });
    return state;
  };
  const tax = { taxable: true, taxLetter: "A" };
  const THIGHS = () => [12.8, 13.96, 15.27].flatMap((p) => [R("item", "19028", "CHKN THIGH", 1, p), R("coupon", "19028", "", 1, 5)]);

  await t.test("combined rows: one form row each, counts still by receipt line", async () => {
    const state = withRows([R("item", "3792599", "TIDE", 1, 24.99, tax), R("coupon", "3792599", "TIDE", 1, 5, tax), R("item", "3792599", "TIDE", 1, 24.99, tax), R("coupon", "3792599", "TIDE", 1, 5, tax), R("item", "41114", "BUTTER", 1, 8.89)], { soldCount: 3 });
    const panel = await openPanel(state);
    assert.equal(await panel.locator(".chip >> nth=0").textContent(), "3 / 3 items ✓");
    assert.match(await panel.locator(".line >> nth=0").innerText(), /3792599\s*×2\s*Tax\s*2 × 24\.99\s*49\.98/);
    assert.equal(await panel.locator(".line").count(), 3);
    await panel.locator(".tag", { hasText: "×2" }).first().click();
    assert.equal(await panel.locator(".members .line").count(), 2, "the tag shows the original lines");
    await panel.close();
    const { form, result } = await fill("/mock", null, null, state);
    assert.deepEqual((await mockRows(form)).map((r) => [r[0], r[2], r[3], r[4], r[6]]), [["3792599", "Sample", "2.00", "24.99", "A - 11.00%"], ["3792599", "Coupon", "2.00", "5.00", "A - 11.00%"], ["41114", "Sample", "1.00", "8.89", "No Tax - 0%"]]);
    assert.ok(result.includes("green: Filled 3 items"), result.join("; "));
    await form.close();
    const off = await fill("/mock", { combine: false }, null, state);
    assert.equal((await mockRows(off.form)).length, 5);
    await off.form.close();
  });

  await t.test("per-lb row: ticks Per lbs., waits, fills Cost Per and Subtotal, never Units", async () => {
    const state = withRows(THIGHS(), { soldCount: 3, perLb: { 19028: { price: 2.99 } } });
    const { form, result } = await fill("/mock", null, null, state);
    assert.deepEqual((await mockRows(form)).map((r) => [r[0], r[2], r[4], r[5], r[7]]), [["19028", "Sample", "2.99", "42.03", true], ["19028", "Coupon", "5.00", "-15.00", false]]);
    const order = await form.evaluate(() => order.filter((x) => x.startsWith("0:")).map((x) => x.slice(2)));
    assert.deepEqual(order, ["type", "itemNumber", "perLbs", "locationTaxRate", "costPer", "subtotal"]);
    assert.ok(await form.evaluate(() => document.querySelector('[data-f="units"]').disabled));
    assert.ok(result.includes("green: Filled 2 items"), result.join("; "));
    await form.close();
  });

  await t.test("per-lb row with no price: fills the rest and highlights Cost Per", async () => {
    const state = withRows(THIGHS(), { soldCount: 3 });
    const { form, result } = await fill("/mock", null, null, state);
    assert.deepEqual((await mockRows(form)).map((r) => [r[4], r[5], r[7]]), [["0.00", "42.03", true], ["5.00", "-15.00", false]]);
    assert.ok(await form.evaluate(() => document.querySelector('[data-f="costPer"]').style.backgroundColor !== ""));
    assert.ok(result.includes("orange: Type the price per lb on row 1"), result.join("; "));
    await form.close();
  });

  await t.test("per-lb row when Per lbs. can't be ticked: flagged, Units still untouched", async () => {
    const { form, result } = await fill("/deaf", null, null, withRows(THIGHS(), { soldCount: 3, perLb: { 19028: { price: 2.99 } } }));
    assert.equal((await mockRows(form))[0][3], "0.00");
    assert.ok(result.includes("orange: Tick Per lbs. on row 1"), result.join("; "));
    await form.close();
  });

  await t.test("price-per-lb card: save, not weighed, and a section that doesn't add up", async () => {
    const lines = THIGHS().map((r, i) => ({ ...r, lines: [i] }));
    let panel = await openPanel(withRows(lines, { soldCount: 3 }));
    assert.match(await panel.locator(".review-card").innerText(), /19028 CHKN THIGH · 3 packs · \$42\.03\s*Price per lb/);
    await panel.locator(".c-lb").fill("2.99");
    await panel.keyboard.press("Enter");
    assert.equal(await panel.locator(".review-card").count(), 0);
    assert.match(await panel.locator(".line >> nth=0").innerText(), /\$2\.99\/lb\s*42\.03/);
    await panel.close();

    panel = await openPanel(withRows(lines, { soldCount: 3 }));
    await panel.locator("button", { hasText: "Not weighed" }).click();
    assert.equal(await panel.locator(".line").count(), 4, "three prices, plus the coupon");
    await panel.close();

    const section = (subtotal) => ({ soldCount: 3, sections: [{ line: 9, subtotal, readings: [subtotal] }] });
    panel = await openPanel(withRows(lines, section(27.03))); // 42.03 - 15
    assert.equal(await panel.locator(".card-why").count(), 0);
    await panel.close();
    panel = await openPanel(withRows(lines, section(28.03)));
    assert.match(await panel.locator(".card-why").textContent(), /adds up to \$27\.03, but its subtotal says \$28\.03/);
    assert.deepEqual(await panel.evaluate(() => rowsToFill().map((r) => r.kind)), ["coupon"], "held back until settled");
    await panel.locator("button", { hasText: "Leave blank" }).click();
    assert.deepEqual(await panel.evaluate(() => rowsToFill().map((r) => r.kind)), ["item", "coupon"]);
    await panel.close();
  });

  await t.test("tax: chosen by letter; a different rate warns once; disagreeing lines get a card", async () => {
    const { form, result } = await fill("/rate", null, null, withRows([R("item", "1", "SOAP", 1, 5, tax), R("item", "2", "BREAD", 1, 5), R("item", "3", "TIDE", 1, 5, tax)]));
    assert.deepEqual((await mockRows(form)).map((r) => r[6]), ["A - 10.25%", "No Tax - 0%", "A - 10.25%"]);
    assert.equal(result.filter((r) => r === "orange: Receipt says 11.00%, form says 10.25%").length, 1, result.join("; "));
    await form.close();

    const other = await fill("/mock", null, null, withRows([R("item", "1", "SOAP", 1, 5, { taxable: true, taxLetter: "C" })]));
    assert.ok(other.result.includes("orange: Set tax on row 1"), other.result.join("; "));
    await other.form.close();

    const panel = await openPanel(withRows([R("item", "1", "SOAP", 1, 5, tax), R("item", "1", "SOAP", 1, 5)]));
    assert.match(await panel.locator(".card-why").textContent(), /marked taxable and some aren't/);
    assert.equal(await panel.locator("#fill-btn").isDisabled(), false); // the header fields can still go in
    assert.equal(await panel.evaluate(() => rowsToFill().length), 0);
    await panel.locator(".card-actions .primary").click();
    assert.deepEqual(await panel.evaluate(() => rowsToFill().map((r) => [r.qty, r.tax])), [[2, "A"]]);
    await panel.close();
  });

  // Escape that gets as far as the page would close the whole receipt window.
  await t.test("dates: fills the picker, closes its calendar, keeps the window open", async () => {
    const form = await browser.context.newPage();
    await form.goto(site.url + "/mock");
    await form.evaluate(() => document.addEventListener("keydown", (e) => { if (e.key === "Escape") document.getElementById("backdrop").style.display = "none"; }));
    const { result } = await fill("/mock", null, form);
    const s = await form.evaluate(() => ({ date: purchaseDate.value, valid: purchaseDate.classList.contains("ng-valid"), event: eventDate.value, hidden: [...document.querySelectorAll(".dp-picker-input")].map((e) => e.value), calendars: [...document.querySelectorAll(".dp-popup")].filter((e) => e.offsetParent).length, open: document.getElementById("backdrop").style.display !== "none" }));
    assert.deepEqual(s, { date: "12/08/2026", valid: true, event: "", hidden: ["", ""], calendars: 0, open: true });
    assert.ok(!result.some((r) => /by hand/.test(r)), result.join("; "));
    await form.close();
  });

  await t.test("dates: a picker that refuses the value is highlighted", async () => {
    const form = await browser.context.newPage();
    await form.goto(site.url + "/mock");
    await form.evaluate(() => purchaseDate.addEventListener("input", () => purchaseDate.classList.add("ng-invalid")));
    const { result } = await fill("/mock", null, form);
    assert.ok(result.includes("orange: Enter receipt date by hand"), result.join("; "));
    assert.ok(await form.evaluate(() => purchaseDate.style.backgroundColor !== ""));
    await form.close();
  });

  await t.test("event date: asked before filling, filled only when chosen, remembered", async () => {
    const state = JSON.parse(JSON.stringify(STATE));
    delete state.eventAsked;
    const open = async (form) => {
      const panel = await openPanel(state);
      await panel.evaluate(async (u) => { const [tab] = await chrome.tabs.query({ url: u }); chrome.tabs.query = async () => [tab]; }, site.url + "/mock");
      await panel.locator("#fill-btn").click();
      assert.equal(await panel.locator("#event-ask").isVisible(), true);
      assert.equal(await form.evaluate(() => purchaseDate.value), "", "nothing is filled until it's answered");
      return panel;
    };
    const run = async (act) => {
      const form = await browser.context.newPage();
      await form.goto(site.url + "/mock");
      const panel = await open(form);
      await act(panel);
      await panel.waitForFunction(() => document.querySelector(".toast"), null, { timeout: 40000 });
      const out = { event: await form.evaluate(() => eventDate.value), receipt: await form.evaluate(() => purchaseDate.value), ask: await panel.locator("#event-ask").isVisible() };
      await panel.close();
      await form.close();
      return out;
    };
    const click = (text) => (panel) => panel.locator("#event-choices button", { hasText: text }).click();
    const first = await run(async (panel) => {
      assert.deepEqual(await panel.locator("#event-choices button").allTextContents(), ["Same as receipt", "Skip"], "nothing used before");
      await click("Skip")(panel);
    });
    assert.deepEqual(first, { event: "", receipt: "12/08/2026", ask: false });
    const picked = await run(async (panel) => {
      assert.equal(await panel.locator("#event-use").isDisabled(), true);
      await panel.locator("#event-input").fill("2026-12-20");
      await panel.locator("#event-use").click();
    });
    assert.equal(picked.event, "12/20/2026");
    assert.equal((await run(click("Last used: 12/20"))).event, "12/20/2026");
    assert.equal((await run(click("Same as receipt"))).event, "12/08/2026");
  });

  await t.test("panel: dates are edited in the summary, and must be real dates", async () => {
    const panel = await openPanel();
    const set = async (key, v) => { await panel.locator(`.value[data-key=${key}]`).click(); await panel.locator("#summary input").fill(v); await panel.keyboard.press("Enter"); return panel.locator(`.value[data-key=${key}]`).textContent(); };
    assert.equal(await set("receiptDate", "12/9/26"), "12/09/2026");
    assert.equal(await set("receiptDate", "13/45/2026"), "12/09/2026");
    assert.match(await panel.locator(".toast").last().textContent(), /MM\/DD\/YYYY/);
    assert.equal(await panel.locator(".value[data-key=eventDate]").textContent(), "—");
    assert.equal(await set("eventDate", "12/20/2026"), "12/20/2026");
    await panel.close();
  });

  await t.test("Angular-style modal: custom dropdowns, late rows, never saves", async () => {
    const { form, result } = await fill("/ng");
    assert.deepEqual(await ngRows(form), [
      ["8051", "", "Sample", "5", "208.99", "No Tax - 0%"],
      ["8051", "", "Coupon", "5", "2.00", "No Tax - 0%"],
      ["8051", "", "Container Fee", "2", "2.50", "No Tax - 0%"],
      ["1763447", "", "Sample", "1", "27.99", "11%"],
    ]);
    const s = await form.evaluate(() => ({ saved, outside: outside.value, open: document.querySelectorAll("mat-option").length, purchase: document.querySelector("[value=Purchase]").checked, head: ["a1", "a2", "a3", "a4", "a5"].map((n) => document.querySelector(`[formcontrolname=${n}]`).value) }));
    assert.deepEqual(s, { saved: 0, outside: "", open: 0, purchase: true, head: ["1060.94", "3.08", "68681_00001", "12/08/2026", ""] });
    assert.ok(result.some((r) => r === "bad: Tax variance −$1.25"), result.join("\n"));
    await form.close();
  });

  await t.test("no Add button: says how many fit, fills the rest next time", async () => {
    const first = await fill("/fixed");
    assert.ok(first.result.some((r) => r === "red: Filled 1 of 4 items — add rows and click Fill again"), first.result.join("\n"));
    await first.form.evaluate(() => { row(); row(); row(); });
    const second = await fill("/fixed", null, first.form, first.after);
    assert.deepEqual((await ngRows(second.form)).map((r) => r[4]), ["208.99", "2.00", "2.50", "27.99"]);
    await first.form.close();
  });

  await t.test("no Coupon option: number still filled, row flagged", async () => {
    const { form, result } = await fill("/nocoupon");
    assert.equal((await ngRows(form))[1][4], "2.00");
    assert.ok(result.includes("orange: Set type on row 2"), result.join("\n"));
    assert.ok(await form.evaluate(() => document.querySelectorAll(".line")[1].style.outline.includes("solid")));
    assert.equal(await form.evaluate(() => document.querySelectorAll("mat-option").length), 0, "panel closed");
    await form.close();
  });

  await t.test("coupon settings: subtract and skip", async () => {
    const a = await fill("/mock", { couponMode: "subtract" });
    assert.deepEqual((await mockRows(a.form)).map((r) => r[4]).slice(0, 3), ["206.99", "2.50", "27.99"]);
    await a.form.close();
    const b = await fill("/mock", { couponMode: "skip" });
    assert.deepEqual((await mockRows(b.form)).map((r) => r[4]).slice(0, 3), ["208.99", "2.50", "27.99"]);
    await b.form.close();
  });

  await t.test("unreviewed rows wait, then are added once, at the end", async () => {
    const state = JSON.parse(JSON.stringify(STATE));
    Object.assign(state.rows[1], { review: ["price is hard to read"], status: "review" });
    const one = await fill("/mock", null, null, state);
    assert.deepEqual((await mockRows(one.form)).map((r) => r[2]), ["Sample", "Container Fee", "Sample"]);
    assert.ok(one.result.includes("orange: Filled 3 items · 1 needs review"), one.result.join("; "));
    const panel = await browser.context.newPage();
    await panel.goto(browser.panelUrl);
    await panel.evaluate((s) => chrome.storage.local.set({ lastState: s }), one.after);
    await panel.reload();
    await panel.locator(".review-card .c-price").fill("2.00");
    await panel.locator(".review-card .primary").click();
    assert.equal(await panel.locator("#fill-btn").textContent(), "Fill remaining (1)");
    const reviewed = await panel.evaluate(() => JSON.parse(JSON.stringify(state)));
    await panel.close();
    const two = await fill("/mock", null, one.form, reviewed);
    assert.deepEqual((await mockRows(two.form)).map((r) => [r[2], r[4]]), [["Sample", "208.99"], ["Container Fee", "2.50"], ["Sample", "27.99"], ["Coupon", "2.00"]]);
    assert.ok(two.result.includes("green: Filled 1 item"), two.result.join("; "));
    assert.ok(two.result.some((r) => /Added at the end of the form.*MADELEINES/.test(r)), two.result.join("; "));
    await two.form.close();
  });

  await t.test("panel: × leaves a line out, Undo and Restore bring it back", async () => {
    const panel = await openPanel();
    const chips = panel.locator(".chip");
    assert.deepEqual(await chips.allTextContents(), ["6 / 6 items ✓", "$1067.94 / $1060.94"]);
    assert.match(await panel.locator(".line.nested >> nth=0").innerText(), /8051\s*Coupon\s*5 × 2\.00\s*−10\.00/);
    assert.match(await panel.locator(".line >> nth=0").innerText(), /8051\s*5 × 208\.99\s*1044\.95\s*MADELEINES/);

    const x = panel.locator(".line >> nth=0").locator(".line-x");
    await panel.mouse.move(0, 0);
    assert.equal(await x.evaluate((n) => getComputedStyle(n).opacity), "0");
    await panel.locator(".line >> nth=0").hover();
    assert.equal(await x.evaluate((n) => getComputedStyle(n).opacity), "1");
    await x.click();
    assert.equal(await panel.locator(".line").count(), 3);
    assert.deepEqual(await chips.allTextContents(), ["1 / 6 items", "$22.99 / $1060.94"]);
    await panel.locator(".toast button", { hasText: "Undo" }).click();
    assert.equal(await panel.locator(".line").count(), 4);
    assert.equal(await chips.first().textContent(), "6 / 6 items ✓");
    await panel.locator("button", { hasText: "1 left out · Restore" }).click();
    assert.equal(await panel.locator(".line").count(), 5);
    await panel.close();
  });

  await t.test("panel: clicking a line or a summary value edits it and re-runs the checks", async () => {
    const panel = await openPanel();
    await panel.locator(".line >> nth=3").locator(".line-main").click();
    await panel.locator(".line-edit [data-key=qty]").fill("2");
    assert.deepEqual(await panel.locator(".chip").allTextContents(), ["7 / 6 items", "$1095.93 / $1060.94"]);
    await panel.keyboard.press("Enter");
    assert.equal(await panel.locator(".line-edit").count(), 0);
    await panel.locator(".value[data-key=subtotal]").click();
    await panel.locator("#summary input").fill("1,095.93");
    await panel.keyboard.press("Enter");
    assert.equal(await panel.locator(".chip >> nth=1").textContent(), "$1095.93 ✓");
    await panel.locator(".value[data-key=tax]").click();
    await panel.locator("#summary input").fill("99");
    await panel.keyboard.press("Escape");
    assert.equal(await panel.locator(".value[data-key=tax]").textContent(), "$3.08");
    await panel.close();
  });

  await t.test("panel: a missing item count can be typed in", async () => {
    const panel = await openPanel({ ...STATE, soldCount: null, soldFound: false });
    await panel.locator(".chip", { hasText: "add count" }).click();
    await panel.locator(".chip-input").fill("6");
    await panel.keyboard.press("Enter");
    assert.equal(await panel.locator(".chip >> nth=0").textContent(), "6 / 6 items ✓");
    await panel.close();
  });

  await t.test("panel: settings slide over, save, and close", async () => {
    const panel = await openPanel();
    await panel.locator("#gear-btn").click();
    await panel.locator("#set-itemType").selectOption("Supply");
    await panel.locator("#set-minLine").fill("80");
    await panel.keyboard.press("Tab");
    await panel.locator("#settings-close").click();
    assert.equal(await panel.locator("#settings").evaluate((n) => n.inert), true);
    const saved = await panel.evaluate(async () => (await chrome.storage.local.get("settings")).settings);
    assert.deepEqual([saved.itemType, saved.minLine], ["Supply", 80]);
    await panel.close();
  });

  await t.test("panel fits at 360 and 500px, light and dark", async () => {
    const state = JSON.parse(JSON.stringify(STATE));
    Object.assign(state.rows[0], { review: ["price is hard to read"], status: "review", description: "A VERY LONG DESCRIPTION THAT MUST NOT STRETCH THE PANEL SIDEWAYS" });
    state.fields[0].value = "a_very_long_file_name_for_a_receipt_photo_2026_12_08_0001";
    for (const width of [360, 500])
      for (const colorScheme of ["light", "dark"]) {
        const panel = await openPanel(state, { width, height: 700 });
        await panel.emulateMedia({ colorScheme });
        await panel.locator(".line >> nth=3").locator(".line-main").click();
        const r = await panel.evaluate(() => {
          const main = document.querySelector("main");
          const bar = document.querySelector("footer").getBoundingClientRect();
          const out = [...document.querySelectorAll("#app *")].filter((n) => n.getClientRects().length && n.getBoundingClientRect().right > innerWidth + 0.5).map((n) => n.className || n.tagName);
          return { sideways: main.scrollWidth > main.clientWidth, out, bar: Math.round(bar.bottom) === innerHeight, bg: getComputedStyle(document.body).backgroundColor };
        });
        assert.deepEqual(r, { sideways: false, out: [], bar: true, bg: colorScheme === "dark" ? "rgb(24, 24, 27)" : "rgb(255, 255, 255)" }, `${width}px ${colorScheme}`);
        await panel.close();
      }
  });
});
