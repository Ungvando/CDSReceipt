"use strict";

/**
 * Injected into the page when "Fill Form" is clicked. Fills the receipt form
 * (an open modal if there is one) in a way Angular/React notice. It never
 * clicks SAVE: the user reviews and saves. It also leaves Description empty.
 *
 * It is re-injected on every click, so everything lives inside this guard.
 */
if (!window.__receiptFillerV5) {
  window.__receiptFillerV5 = true;

  // Words in an input's name/id/formcontrolname/placeholder/label/column
  // heading that identify each field. Edit/extend freely.
  const FIELD_INPUT_MAP = {
    subtotal: ["receiptsubtotal", "subtotal", "sub_total", "sub-total"],
    tax: ["receipttax", "tax"],
    fileNameId: ["receipt_number", "receiptnumber", "receipt#", "receiptno"],
    receiptDate: ["purchasedate", "receiptdate", "receipt_date", "transactiondate"],
    eventDate: ["eventdate", "event_date"],
    appNumber: ["appnumber", "app", "approval", "approvalcode", "authcode", "auth"],
    itemNumber: ["item_number", "itemnumber", "sku"],
    quantity: ["units", "unitslbs", "units_lbs", "qty", "quantity"],
    costPer: ["cost", "costper", "cost_per", "price_per", "unitcost"], // "cost" = the real form's formcontrolname
  };

  const LOG_PREFIX = "[OCR Form Filler]";
  const TEXT_INPUTS =
    'input:not(.dp-picker-input):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="image"]):not([type="reset"]):not([type="file"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]), textarea';
  const DROPDOWNS = 'select, mat-select, ng-select, p-dropdown, p-select, [role="combobox"]:not(input), [aria-haspopup="listbox"]:not(input)';
  const OPTIONS = 'mat-option, [role="option"], .ng-option, .p-dropdown-item, .p-select-option';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const normalize = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const tidy = (s) => (s || "").replace(/\s+/g, " ").trim();

  async function waitFor(test, ms) {
    for (let t = 0; t < ms; t += 50) {
      const r = test();
      if (r) return r;
      await sleep(50);
    }
    return test();
  }

  let busy = false;
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "RECEIPT_FILL") return;
    if (busy) {
      sendResponse({ error: "still filling — wait a moment" });
      return;
    }
    busy = true;
    fillForm(message)
      .then(sendResponse, (err) => { console.error(LOG_PREFIX, err); sendResponse({ error: String(err.message || err) }); })
      .finally(() => { busy = false; });
    return true; // answering later
  });

  async function fillForm({ fields, rows, taxRates, types }) {
    const root = findFormRoot();
    const warnings = [];
    let rowsFilled = 0;

    // Rows first: the header's "Tax" must not land in a row's tax box.
    // Only blank rows are used, so nothing already in the form is overwritten.
    const filledIds = [];
    if (rows.length) {
      const taken = itemInputs(root).length - blankRows(root).length;
      await addRows(root, taken + rows.length);
      const blanks = blankRows(root);
      for (let n = 0; n < Math.min(blanks.length, rows.length); n++) {
        if (await fillRow(root, blanks[n], rows[n], { taxRates, types, warnings })) rowsFilled++;
        // Even if a box was missing, the row is taken: never type it twice.
        filledIds.push(...rows[n].ids);
      }
    }

    const purchase = [...root.querySelectorAll('input[type="radio"]')].find((r) => /purchase/i.test(`${r.value} ${labelText(r)}`));
    if (purchase && !purchase.checked) purchase.click();

    const filledFieldIds = [];
    let fieldsFilled = 0, fieldsTotal = fields.length;
    const inRow = new Set(itemInputs(root).flatMap((el) => [...rowOf(root, el).querySelectorAll("input, textarea, select")]));
    const used = new Set();
    for (const field of fields) {
      if (DATE_CONTROL[field.key]) {
        const el = dateInput(root, field.key);
        if (el && (await fillDate(el, field.value))) fieldsFilled++;
        else {
          if (el) Object.assign(el.style, { outline: "2px solid #f5c400", backgroundColor: "#fff9c4" });
          warnings.push(`Enter ${field.label.toLowerCase()} by hand`);
        }
        if (el) { used.add(el); filledFieldIds.push(field.id); }
        continue;
      }
      const free = textInputs(root).filter((el) => !inRow.has(el) && !used.has(el));
      const best = scored(field.key, free, field.label)[0];
      if (!best) {
        // App # has no box on the current form, so its absence isn't news.
        if (field.key === "appNumber") { fieldsTotal--; filledFieldIds.push(field.id); }
        else warnings.push(`No box found for ${field.label} — fill it in by hand`);
        continue;
      }
      fillText(best.el, field.value);
      used.add(best.el);
      fieldsFilled++;
      filledFieldIds.push(field.id);
    }

    await sleep(400); // let the site recalculate
    return {
      rowsFilled, rowsTotal: rows.length, filledIds, filledFieldIds,
      fieldsFilled, fieldsTotal,
      warnings,
      variance: readAmount(root, /^variance$/),
      taxVariance: readAmount(root, /^taxvariance$/),
    };
  }

  // ---- Dates --------------------------------------------------------------------

  const DATE_CONTROL = { receiptDate: "purchaseDate", eventDate: "eventDate" }; // formcontrolname on the real form

  function dateInput(root, key) {
    const name = DATE_CONTROL[key];
    const usable = (el) => el && !el.classList.contains("dp-picker-input") && isVisible(el) && !el.disabled;
    for (const selector of [`input[formcontrolname="${name}"]`, `input[name="${name}"]`]) {
      const hit = [...root.querySelectorAll(selector)].find(usable);
      if (hit) return hit;
    }
    const label = key === "eventDate" ? /^event\s*date\b/i : /^receipt\s*date\b/i;
    const free = textInputs(root).filter((el) => !/event/i.test(identifiers(el).join(" ")) || key === "eventDate");
    const scoredHit = scored(key, free)[0];
    if (scoredHit) return scoredHit.el;
    // The first box after the words "Receipt Date".
    const text = [...root.querySelectorAll("label, span, div, mat-label")].find((el) => !el.children.length && label.test(tidy(el.textContent)));
    return (text && textInputs(root).find((el) => text.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) || null;
  }

  const calendarOpen = () => [...document.querySelectorAll(".dp-popup")].some(isVisible);

  // Date pickers keep their own copy of the date, and only believe a value
  // that arrives the way typing does.
  async function fillDate(el, value) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const typed = el.type === "date" ? value.replace(/^(\d\d)\/(\d\d)\/(\d{4})$/, "$3-$1-$2") : value;
      el.focus();
      fire(el, "focus", "focusin"); // focus() alone does nothing while the side panel has focus
      setNativeValue(el, typed);
      fire(el, "input");
      el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: typed.slice(-1) }));
      fire(el, "change");
      await sleep(50);
      if (calendarOpen()) await closeCalendar(el);
      el.blur();
      fire(el, "blur", "focusout");
      await sleep(200);
      if (el.value === typed && !el.classList.contains("ng-invalid")) return true;
    }
    return false;
  }

  // Escape would also close the whole receipt window if it got that far up
  // the page, so it is stopped just above the date box.
  async function closeCalendar(el) {
    const wall = el.parentElement;
    const stop = (e) => e.stopPropagation();
    wall.addEventListener("keydown", stop);
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true }));
    wall.removeEventListener("keydown", stop);
    await sleep(50);
    if (!calendarOpen()) return;
    // Some calendars only close on a click elsewhere: a heading is harmless.
    const heading = [...document.querySelectorAll("h1, h2, h3, h4, h5, .modal-title")].find(isVisible);
    if (heading) heading.click();
    await sleep(50);
  }

  // ---- Finding the form ---------------------------------------------------------

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  // The open modal if there is one. Angular leaves empty overlay containers
  // lying around, so only one that actually holds inputs counts.
  function findFormRoot() {
    const selectors = [".modal.show", '[role="dialog"]', ".modal-content", ".p-dialog", ".cdk-overlay-container"];
    const found = selectors.flatMap((s) => [...document.querySelectorAll(s)]).filter((el) => isVisible(el) && textInputs(el).length);
    return found.find((el) => itemInputs(el).length) || found[0] || document.body;
  }

  function textInputs(root) {
    return [...root.querySelectorAll(TEXT_INPUTS)].filter((el) => isVisible(el) && !el.disabled && !el.readOnly);
  }

  function labelText(el) {
    const labels = [...(el.labels || [])];
    const wrapper = el.closest("mat-form-field, .field, .form-group, .form-field, .p-field");
    if (!labels.length && wrapper) labels.push(...wrapper.querySelectorAll("label, mat-label"));
    if (!labels.length && el.previousElementSibling && el.previousElementSibling.tagName === "LABEL") labels.push(el.previousElementSibling);
    return tidy(labels.map((l) => l.textContent).join(" "));
  }

  function columnHeading(el) {
    const cell = el.closest("td");
    const table = cell && cell.closest("table");
    const head = table && table.querySelector("thead tr, tr");
    const th = head && head.children[cell.cellIndex];
    return th && th.tagName === "TH" ? tidy(th.textContent) : "";
  }

  function identifiers(el) {
    const attr = (n) => el.getAttribute(n) || "";
    return [el.id, attr("name"), attr("formcontrolname"), attr("ng-reflect-name"), attr("placeholder"), attr("aria-label"), labelText(el), columnHeading(el)].filter(Boolean);
  }

  // Exact name match beats "contains"; longer terms beat shorter ones.
  function scored(key, candidates, label) {
    const terms = [...FIELD_INPUT_MAP[key], label || ""].map(normalize).filter((t) => t.length >= 2);
    const out = [];
    for (const el of candidates) {
      const ids = identifiers(el).map(normalize);
      let score = 0;
      for (const t of terms) {
        if (ids.includes(t)) score = Math.max(score, 100 + t.length);
        else if (ids.some((id) => id.includes(t))) score = Math.max(score, 50 + t.length);
      }
      if (score) out.push({ el, score });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  // One per form row, top to bottom.
  function itemInputs(root) {
    const hits = scored("itemNumber", textInputs(root)).map((m) => m.el);
    return hits.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  }

  // Positions of form rows nobody has filled in yet.
  function blankRows(root) {
    return itemInputs(root).map((el, i) => ({ el, i })).filter(({ el }) => {
      if (el.value.trim()) return false;
      const row = rowOf(root, el);
      return ["quantity", "costPer"].every((key) => {
        const box = scored(key, textInputs(row))[0];
        return !box || !parseFloat(box.el.value);
      });
    }).map(({ i }) => i);
  }

  // The element around one item-number box that holds just that row.
  function rowOf(root, input) {
    const tr = input.closest('tr, mat-row, [role="row"]');
    if (tr && root.contains(tr)) return tr;
    const others = itemInputs(root).filter((el) => el !== input);
    const header = [...root.querySelectorAll("input")].find((el) => identifiers(el).some((id) => /^receipt/.test(normalize(id))));
    let row = input.parentElement;
    while (row.parentElement && row.parentElement !== root) {
      const up = row.parentElement;
      if (others.some((el) => up.contains(el)) || (header && up.contains(header)) || findAddButton(up)) break;
      row = up;
    }
    return row;
  }

  // ---- Adding rows ------------------------------------------------------------------

  function findAddButton(root) {
    const found = [...root.querySelectorAll('button, a, [role="button"], span, div, input[type="button"]')].filter((el) => {
      const text = tidy(el.textContent || el.value || el.getAttribute("aria-label")).replace(/^[^A-Za-z+]+|^add(?=add)/gi, "");
      return text.length < 40 && (/\badd\s+(another\s+|new\s+|an?\s+)?(item|row|line)\b/i.test(text) || /^\+$/.test(text)) && isVisible(el) && !el.disabled;
    });
    // Innermost match; a real "Add item" beats a bare "+".
    const inner = found.filter((el) => !found.some((o) => o !== el && el.contains(o)));
    return inner.find((el) => /add/i.test(el.textContent)) || inner[0] || null;
  }

  async function addRows(root, needed) {
    for (let have = itemInputs(root).length; have < needed; ) {
      const button = findAddButton(root);
      if (!button) return;
      button.click();
      const grew = await waitFor(() => itemInputs(root).length > have, 2500);
      if (!grew) return;
      have = itemInputs(root).length;
    }
  }

  // ---- Filling one row ------------------------------------------------------------------

  const inputsIn = (row) => [...row.querySelectorAll(TEXT_INPUTS)];

  // Item Type -> Item Number -> Per lbs. -> Tax -> Units/lbs. -> Cost Per -> Subtotal
  async function fillRow(root, i, data, { taxRates, types, warnings }) {
    const currentRow = () => currentRowOf(root, i);
    const flag = (el) => { el.style.outline = "2px solid #f5c400"; el.style.backgroundColor = "#fff9c4"; };
    const warn = (msg) => { warnings.push(`${msg} on row ${i + 1}`); flag(currentRow()); };
    currentRow().style.outline = currentRow().style.backgroundColor = "";
    const box = (key) => (scored(key, textInputs(currentRow()))[0] || {}).el;

    // Type first: some forms reset the other boxes when it changes.
    if (!(await setType(root, i, types[data.kind]))) warn("Set type");
    await sleep(100);
    if (data.itemNumber) fillText(itemInputs(root)[i], data.itemNumber);

    const before = new Set(textInputs(currentRow()));
    const ticked = data.perLb && (await tickPerLb(root, i));
    if (data.perLb && !ticked) warn("Tick Per lbs.");

    if (!(await setTax(root, i, data.tax, taxRates, warnings))) warn("Set tax");

    let units = true;
    if (!data.perLb) { // the site works out the weight of a per-lb row itself
      const el = box("quantity");
      if (el) fillText(el, String(data.qty));
      units = !!el;
    }

    const cost = await waitFor(() => box("costPer"), data.perLb ? 2000 : 0);
    if (cost && data.cost !== null && data.cost !== undefined) fillText(cost, data.cost.toFixed(2));
    else if (cost) {
      flag(cost);
      warnings.push(`Type the price per lb on row ${i + 1}`);
    }

    let subtotal = true;
    if (data.perLb) {
      // The Subtotal box opens up once Per lbs. is ticked: find it by name,
      // or failing that as the box that wasn't there before.
      const el = await waitFor(() => {
        const now = textInputs(currentRow());
        return (scored("subtotal", now)[0] || {}).el || (ticked && now.find((x) => !before.has(x) && x !== cost && x !== box("quantity")));
      }, 2000);
      if (el) fillText(el, data.subtotal.toFixed(2));
      else warn("Type the subtotal");
      subtotal = !!el;
    }
    if (!units || !cost) warnings.push(`Units or Cost box not found on row ${i + 1}`);
    return !!(units && cost && subtotal);
  }

  // Angular Material checkbox: click the real <input>, and let the form react.
  async function tickPerLb(root, i) {
    const find = () => {
      const row = currentRowOf(root, i);
      const all = [...row.querySelectorAll('input[type="checkbox"]')];
      return row.querySelector("input.mdc-checkbox__native-control") || all.find((el) => /lbs?\b/i.test(identifiers(el).join(" "))) || (all.length === 1 ? all[0] : null);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const box = find();
      if (!box) return false;
      if (!box.checked) box.click();
      await sleep(150);
      if (find() && find().checked) break;
    }
    if (!find() || !find().checked) return false;
    for (let t = 0; t < 2000; t += 100) { // until Units/lbs. locks
      const units = (scored("quantity", inputsIn(currentRowOf(root, i)))[0] || {}).el;
      if (!units || units.disabled || units.readOnly) break;
      await sleep(100);
    }
    return true;
  }

  function dropdownText(el) {
    if (el.tagName === "SELECT") return el.selectedIndex >= 0 ? tidy(el.options[el.selectedIndex].textContent) : "";
    if (el.querySelector(".mat-select-placeholder, .mat-mdc-select-placeholder, .ng-placeholder")) return "";
    return tidy(el.textContent);
  }

  // ---- Item Type ---------------------------------------------------------------------
  //
  // The real form's dropdown is a plain <select formcontrolname="type"> whose
  // values look like "3: COUPON_CHARGE" and whose options arrive a moment
  // after the row does. It is found by that name alone, never by the fuzzy
  // field matcher.

  function isTypeSelect(el) {
    if (el.tagName !== "SELECT") return false;
    if (el.getAttribute("formcontrolname") === "type") return true;
    return !!el.options[0] && /^-*\s*select item type\s*-*$/i.test(tidy(el.options[0].textContent));
  }

  function typeSelect(root, i) {
    const pick = (within) => {
      const all = [...within.querySelectorAll("select")].filter(isTypeSelect);
      const named = all.filter((el) => el.getAttribute("formcontrolname") === "type");
      return named.length ? named : all;
    };
    const inRow = pick(rowOf(root, itemInputs(root)[i]));
    if (inRow.length === 1) return inRow[0];
    // Couldn't tell from the row's markup: one per row, so count down.
    const all = pick(root);
    return all.length === itemInputs(root).length ? all[i] : inRow[0] || null;
  }

  async function setType(root, i, wanted) {
    const find = () => typeSelect(root, i);
    // Not there yet, and no other kind of dropdown either? Give the row a moment.
    for (let t = 0; t < 3000 && !find() && !findDropdowns(currentRowOf(root, i)).type; t += 100) await sleep(100);
    if (!find()) {
      const { type } = findDropdowns(currentRowOf(root, i));
      return !!type && choose(type, (text) => matchScore(text, wanted));
    }
    const want = tidy(wanted).toLowerCase();
    return !!(await pickOption(find, (options) => {
      const text = (o) => tidy(o.textContent).toLowerCase();
      const real = options.filter((o) => o.value); // not "-Select Item Type-"
      return real.find((o) => text(o) === want) || (want && real.find((o) => text(o).includes(want)));
    }));
  }

  // Sets a <select> the way the site's own code expects: wait for its options
  // (they load late), use the option's exact value, and check that it stuck.
  // `find` is called afresh each time in case the site redraws the row.
  // Returns the chosen option's text, or null.
  async function pickOption(find, which) {
    for (let t = 0; t < 3000; t += 100) {
      const el = find();
      if (el && !el.disabled && el.options.length > 1) break;
      await sleep(100);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(150);
      const el = find();
      const option = el && which([...el.options]);
      if (!option) continue;
      const value = option.value, text = tidy(option.textContent); // value is e.g. "3: COUPON_CHARGE", never the text
      el.value = value;
      option.selected = true;
      el.dispatchEvent(new Event("change", { bubbles: true }));
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("blur"));
      await sleep(0); // let the page react, in case it puts the old value back
      const after = find();
      if (after && after.value === value) return text;
    }
    return null;
  }

  // ---- Tax -------------------------------------------------------------------------------

  function taxSelect(root, i) {
    const pick = (within) => {
      const all = [...within.querySelectorAll("select")].filter((el) => !isTypeSelect(el));
      const named = all.filter((el) => el.getAttribute("formcontrolname") === "locationTaxRate");
      return named.length ? named : all.filter((el) => [...el.options].some((o) => /^no tax/i.test(tidy(o.textContent))));
    };
    const inRow = pick(currentRowOf(root, i));
    if (inRow.length === 1) return inRow[0];
    const all = pick(root);
    return all.length === itemInputs(root).length ? all[i] : inRow[0] || null;
  }

  const percent = (text) => { const m = text.match(/(\d+(?:\.\d+)?)\s*%/); return m ? parseFloat(m[1]) : null; };

  // letter: the tax code printed on the receipt line ("A"), or "" for no tax.
  // Options are chosen by text ("A - 11.00%"): their values are just positions.
  async function setTax(root, i, letter, taxRates, warnings) {
    const rate = (taxRates || {})[letter];
    const sameRate = (text) => rate && percent(text) !== null && Math.abs(percent(text) - rate) < 0.005;
    const starts = (text) => (letter ? new RegExp(`^${letter}\\s*-`, "i").test(text) : /^no tax/i.test(text));

    if (!taxSelect(root, i)) {
      if (!letter) return true; // nothing to set
      const { tax } = findDropdowns(currentRowOf(root, i));
      return !!tax && choose(tax, (text) => (starts(text) ? 2 : sameRate(text) ? 1 : 0));
    }
    const text = await pickOption(() => taxSelect(root, i), (options) => {
      const t = (o) => tidy(o.textContent);
      return options.find((o) => starts(t(o))) || options.find((o) => letter && sameRate(t(o)));
    });
    if (text && letter && rate && percent(text) !== null && !sameRate(text)) {
      const msg = `Receipt says ${rate.toFixed(2)}%, form says ${percent(text).toFixed(2)}%`;
      if (!warnings.includes(msg)) warnings.push(msg);
    }
    return !!text;
  }

  function currentRowOf(root, i) {
    return rowOf(root, itemInputs(root)[i]);
  }

  // The row's custom (click-to-open) tax and type dropdowns, if it has any.
  function findDropdowns(row) {
    const all = [...row.querySelectorAll(DROPDOWNS)].filter((el) => el.tagName !== "SELECT" && isVisible(el) && !el.disabled && !(el.parentElement.closest(DROPDOWNS) && row.contains(el.parentElement.closest(DROPDOWNS))));
    const about = (el) => identifiers(el).join(" ");
    const tax = all.find((el) => /\btax|tax(rate|type|id)?\b/i.test(about(el))) || all.find((el) => /%|no tax/i.test(el.textContent));
    const rest = all.filter((el) => el !== tax);
    const type = rest.find((el) => /type/i.test(about(el))) || rest.find((el) => /coupon|sample/i.test(el.textContent)) || rest[0];
    return { type: type || null, tax: tax || null };
  }

  function matchScore(text, wanted) {
    const a = normalize(text), b = normalize(wanted);
    return !a || !b ? 0 : a === b ? 2 : a.includes(b) ? 1 : 0;
  }

  // Picks the option that scores highest (> 0) in a click-to-open dropdown
  // (Angular Material, PrimeNG, ...). Plain <select>s go through pickOption.
  async function choose(el, score) {
    const bestOf = (options) => options.map((o) => ({ o, s: score(tidy(o.textContent)) || 0 })).filter((x) => x.s).sort((a, b) => b.s - a.s)[0];

    if (score(dropdownText(el))) return true; // already chosen
    const before = new Set(visibleOptions());
    const trigger = el.querySelector(".mat-select-trigger, .mat-mdc-select-trigger, .ng-select-container, .p-dropdown-trigger, .p-select-dropdown") || el;
    press(trigger);
    const opened = () => { const list = visibleOptions().filter((o) => !before.has(o)); return list.length ? list : null; };
    let options = await waitFor(opened, 1200);
    if (!options) {
      el.focus();
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
      options = await waitFor(opened, 800);
    }
    if (!options) return false;
    const best = bestOf(options);
    if (best) press(best.o);
    const closed = () => !options.some((o) => o.isConnected && isVisible(o));
    if (!(await waitFor(closed, best ? 800 : 100))) {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
      const backdrop = document.querySelector(".cdk-overlay-transparent-backdrop");
      if (backdrop) backdrop.click();
      await waitFor(closed, 800);
    }
    return !!best;
  }

  function visibleOptions() {
    return [...document.querySelectorAll(OPTIONS)].filter(isVisible);
  }

  function press(el) {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, button: 0 }));
    }
    el.click();
  }

  // ---- Typing ------------------------------------------------------------------------------

  function fillText(el, value) {
    const date = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    const v = date && el.type === "date" ? `${date[3]}-${date[1]}-${date[2]}` : value;
    el.focus();
    fire(el, "focus", "focusin");
    setNativeValue(el, v);
    const key = { bubbles: true, cancelable: true, key: v.slice(-1) };
    el.dispatchEvent(new KeyboardEvent("keydown", key));
    fire(el, "input");
    el.dispatchEvent(new KeyboardEvent("keyup", key));
    fire(el, "change");
    el.blur();
    // With the side panel focused the page gets no real blur event, and
    // Angular validates on blur, so send one.
    fire(el, "blur", "focusout");
  }

  // Goes through the native setter so React/Vue notice the change.
  function setNativeValue(el, value) {
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value");
    if (d && d.set) d.set.call(el, value);
    else el.value = value;
  }

  function fire(el, ...names) {
    for (const name of names) {
      const Ctor = /focus|blur/.test(name) ? FocusEvent : Event;
      el.dispatchEvent(new Ctor(name, { bubbles: name !== "focus" && name !== "blur" }));
    }
  }

  // ---- Reading the result ---------------------------------------------------------------------

  // A box (usually disabled) or plain text labelled e.g. "Variance".
  function readAmount(root, name) {
    const number = (s) => {
      const m = String(s || "").match(/\(?-?\s*\$?\s*-?[\d,]*\.?\d+\)?/);
      if (!m) return null;
      const n = parseFloat(m[0].replace(/[^\d.]/g, ""));
      return Number.isNaN(n) ? null : /[-(]/.test(m[0]) ? -n : n;
    };
    const box = [...root.querySelectorAll("input")].find((el) => identifiers(el).some((id) => name.test(normalize(id))));
    if (box) return number(box.value);
    const label = [...root.querySelectorAll("label, span, div, strong, b, p, td, th, mat-label")].find((el) => name.test(normalize([...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(""))));
    if (!label) return null;
    if (label.children.length) return number(label.textContent.replace(/[A-Za-z]/g, ""));
    if (label.nextElementSibling) return number(label.nextElementSibling.textContent);
    return number(tidy(label.parentElement.textContent).replace(tidy(label.textContent), ""));
  }
}
