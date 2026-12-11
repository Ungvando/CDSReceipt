"use strict";

/**
 * Turns the receipt's lines into the rows that go in the form: the same item
 * scanned three times becomes one row of three. The lines themselves are left
 * alone, so the item count and money checks still see the original receipt.
 */
(function (root) {
  const cents = (n) => Math.round(n * 100);
  const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);

  /**
   * lines: panel rows ({ id, kind, itemNumber, qty, price, total, taxable, taxLetter, filled, ... })
   * opts:  { on, perLb: { [itemNumber]: { notWeighed } } }
   * Returns groups in form order:
   *   { gid, kind, itemNumber, description, qty, price, total, perLb, tax, taxConflict, filled, members }
   */
  function combineRows(lines, opts) {
    const on = !opts || opts.on !== false;
    const perLb = (opts && opts.perLb) || {};
    const combinable = (r) => on && r.itemNumber && r.total >= 0;

    // An item number sold at different prices was weighed.
    const prices = new Map();
    for (const r of lines) if (r.kind === "item" && combinable(r)) {
      if (!prices.has(r.itemNumber)) prices.set(r.itemNumber, new Set());
      prices.get(r.itemNumber).add(cents(r.price));
    }
    const weighed = (n) => prices.has(n) && prices.get(n).size > 1 && !(perLb[n] && perLb[n].notWeighed);

    const groups = new Map();
    for (const r of lines) {
      let gid = `line:${r.id}`;
      if (combinable(r)) {
        gid = r.kind === "item" ? `item:${r.itemNumber}:${weighed(r.itemNumber) ? "lb" : cents(r.price)}` : `${r.kind}:${r.itemNumber}`;
        if (r.filled) gid += ":filled"; // what's in the form stays as it is
      }
      if (!groups.has(gid)) groups.set(gid, { gid, kind: r.kind, itemNumber: r.itemNumber, members: [] });
      groups.get(gid).members.push(r);
    }

    const list = [...groups.values()];
    for (const g of list) {
      const m = g.members;
      g.description = (m.find((r) => r.description) || {}).description || "";
      g.perLb = g.kind === "item" && on && m[0].total >= 0 && weighed(g.itemNumber);
      g.filled = !!m[0].filled;
      g.total = sum(m, (r) => cents(r.total)) / 100;
      const same = m.every((r) => cents(r.price) === cents(m[0].price));
      if (same || g.perLb) {
        g.qty = sum(m, (r) => r.qty);
        g.price = g.perLb ? null : m[0].price;
      } else { // coupons or fees of different amounts
        g.qty = 1;
        g.price = g.total;
      }
      const taxed = m.filter((r) => r.taxable);
      g.tax = taxed.length ? taxed[0].taxLetter || "A" : "";
      g.taxConflict = taxed.length > 0 && (taxed.length < m.length || taxed.some((r) => (r.taxLetter || "A") !== g.tax));
    }
    if (!on) return list;

    // Each item where it first appears, then its coupons, then its fees.
    const out = [], placed = new Set();
    const place = (g) => { if (!placed.has(g)) { placed.add(g); out.push(g); } };
    const hasItem = new Set(list.filter((g) => g.kind === "item").map((g) => g.itemNumber));
    for (const g of list) {
      if (g.kind !== "item" && g.itemNumber && hasItem.has(g.itemNumber)) continue; // comes with its item
      place(g);
      if (g.kind !== "item" || !g.itemNumber) continue;
      for (const kind of ["coupon", "fee"]) list.filter((x) => x.kind === kind && x.itemNumber === g.itemNumber).forEach(place);
    }
    return out;
  }

  const api = { combineRows };
  if (typeof window !== "undefined") Object.assign(root, api);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
