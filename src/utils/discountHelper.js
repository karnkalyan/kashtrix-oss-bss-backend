const round2 = (val) => Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;

/**
 * Allocate a tax-inclusive discount proportionally across discountable items
 * so that reducing pre-tax amounts by d_i = k * W_i reduces the final
 * tax-inclusive bill by totalDiscountWithTax.
 *
 * Formula per discountable item i:
 *   M_i = (1 + tscRate_i) * (1 + vatRate_i)
 *   k   = totalDiscountWithTax / sum_{j in D}(W_j * M_j)
 *   d_i = k * W_i
 */
function allocateTaxAwareDiscount(items, totalDiscountWithTax = 0, tscRate = 0.10, mode = 'PROPORTIONAL_AMOUNT') {
  const safeItems = Array.isArray(items) ? items : [];
  const targetDisc = Math.max(0, Number(totalDiscountWithTax || 0));

  let discountables = safeItems.filter((it) => it && Number(it.itemPrice || 0) > 0 && it.allowDiscount === true);
  if (discountables.length === 0) {
    discountables = safeItems.filter((it) =>
      it && Number(it.itemPrice || 0) > 0 &&
      (it.isTscApplicable === true || /internet|support|maintenance/i.test(String(it.itemName || '')))
    );
  }
  if (discountables.length === 0) {
    discountables = safeItems.filter((it) => it && Number(it.itemPrice || 0) > 0);
  }

  const discountableSet = new Set(discountables);
  const normMode = String(mode || 'PROPORTIONAL_AMOUNT').toUpperCase();

  // Determine relative weight per discountable item:
  // - PROPORTIONAL_AMOUNT (default): weight = pre-tax amount W_i
  // - EQUAL_SPLIT: equal weight = 1 for every discountable item
  // - HIGHEST_FIRST: 100% weight on the highest-priced discountable item
  const weightMap = new Map();
  if (normMode === 'HIGHEST_FIRST' && discountables.length > 0) {
    const top = discountables.reduce((best, cur) => (Number(cur.itemPrice || 0) > Number(best.itemPrice || 0) ? cur : best), discountables[0]);
    for (const it of discountables) weightMap.set(it, it === top ? Math.max(0, Number(it.itemPrice || 0)) : 0);
  } else if (normMode === 'EQUAL_SPLIT') {
    for (const it of discountables) weightMap.set(it, 1);
  } else {
    for (const it of discountables) weightMap.set(it, Math.max(0, Number(it.itemPrice || 0)));
  }

  let denom = 0;
  for (const it of discountables) {
    const w = weightMap.get(it) || 0;
    const t = it.isTscApplicable === true ? Number(tscRate || 0) : 0;
    const v = it.isTaxable !== false ? 0.13 : 0;
    const m = (1 + t) * (1 + v);
    denom += w * m;
  }

  const k = denom > 0 && targetDisc > 0 ? targetDisc / denom : 0;

  let subTotal = 0;
  let totalPreTaxDiscount = 0;
  let netSubTotal = 0;
  let tscTotal = 0;
  let taxableAmount = 0;
  let vatAmount = 0;
  let netTotal = 0;

  const lines = safeItems.map((it) => {
    const basic = Math.max(0, Number(it.itemPrice || 0));
    const isDisc = discountableSet.has(it) && k > 0;
    const rawPreTaxDisc = isDisc ? (weightMap.get(it) || 0) * k : 0;
    const preTaxDisc = isDisc ? Math.min(round2(basic), round2(rawPreTaxDisc)) : 0;
    const newBasic = Math.max(0, round2(basic - preTaxDisc));
    const t = it.isTscApplicable === true && newBasic > 0 ? Number(tscRate || 0) : 0;
    const isTaxable = it.isTaxable !== false;
    const itemTsc = t > 0 ? round2(newBasic * t) : 0;
    const itemTaxable = isTaxable ? round2(newBasic + itemTsc) : 0;
    const itemVat = isTaxable && newBasic > 0 ? round2(itemTaxable * 0.13) : 0;
    const itemNet = round2(newBasic + itemTsc + itemVat);

    subTotal = round2(subTotal + round2(basic));
    totalPreTaxDiscount = round2(totalPreTaxDiscount + preTaxDisc);
    netSubTotal = round2(netSubTotal + newBasic);
    tscTotal = round2(tscTotal + itemTsc);
    taxableAmount = round2(taxableAmount + itemTaxable);
    vatAmount = round2(vatAmount + itemVat);
    netTotal = round2(netTotal + itemNet);

    return {
      ...it,
      rate: round2(basic),
      basicAmount: round2(basic),
      discountAmount: preTaxDisc,
      newAmount: newBasic,
      tscAmount: itemTsc,
      taxableAmount: itemTaxable,
      vatAmount: itemVat,
      netAmount: itemNet,
      isDiscountable: discountableSet.has(it)
    };
  });

  return {
    lines,
    subTotal,
    totalPreTaxDiscount,
    netSubTotal,
    tscTotal,
    taxableAmount,
    vatAmount,
    netTotal
  };
}

module.exports = { allocateTaxAwareDiscount, round2 };
