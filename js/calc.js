function toUtcDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

export function daysBetween(isoStart, isoEnd) {
  return Math.round((toUtcDate(isoEnd) - toUtcDate(isoStart)) / 86400000);
}

export function addDaysIso(iso, days) {
  const t = toUtcDate(iso) + days * 86400000;
  const d = new Date(t);
  return d.toISOString().slice(0, 10);
}

export function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * НКД на дату покупки считается сами по графику купонов, а не берётся из
 * API MOEX напрямую — так расчёт остаётся верным для любой даты покупки,
 * которую задаст пользователь, а не только "на сегодня".
 */
export function computeAccruedInterest(coupons, purchaseDateIso) {
  const period = coupons.find(
    (c) => c.startdate && c.startdate <= purchaseDateIso && purchaseDateIso < c.date
  );
  if (!period) return { value: 0, period: null };
  if (period.value === null) return { value: null, period };
  const periodDays = daysBetween(period.startdate, period.date);
  const elapsedDays = daysBetween(period.startdate, purchaseDateIso);
  if (periodDays <= 0) return { value: 0, period };
  const value = (period.value * elapsedDays) / periodDays;
  return { value, period, periodDays, elapsedDays };
}

export function buildCashflows(coupons, amortizations, purchaseDateIso, redemptionDateIso) {
  const events = [];
  for (const c of coupons) {
    if (c.date > purchaseDateIso && c.date <= redemptionDateIso) {
      events.push({ date: c.date, type: 'coupon', amount: c.value });
    }
  }
  for (const a of amortizations) {
    if (a.date > purchaseDateIso && a.date <= redemptionDateIso) {
      events.push({ date: a.date, type: 'amortization', amount: a.value });
    }
  }
  events.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1));
  return events;
}

/**
 * Оферта (put) не входит в график амортизаций — это право инвестора
 * досрочно предъявить бумагу к выкупу. Если выбран горизонт "оферта",
 * добавляем синтетический денежный поток погашения по цене оферты.
 */
export function buildOfferRedemptionCashflow(facevalueAtPurchase, offerPricePct, offerDateIso) {
  const amount = (facevalueAtPurchase * offerPricePct) / 100;
  return { date: offerDateIso, type: 'offer_redemption', amount };
}

export function computeYield({
  facevalueAtPurchase,
  cleanPricePct,
  accruedInterest,
  commissionPct,
  purchaseDateIso,
  redemptionDateIso,
  cashflows,
}) {
  const basePaid = (facevalueAtPurchase * cleanPricePct) / 100 + accruedInterest;
  const totalCost = basePaid * (1 + (commissionPct || 0) / 100);

  const hasUnknown = cashflows.some((cf) => cf.amount === null);
  const totalReceived = cashflows.reduce((sum, cf) => sum + (cf.amount || 0), 0);

  const days = daysBetween(purchaseDateIso, redemptionDateIso);
  const growth = totalReceived / totalCost;

  const periodReturnPct = (growth - 1) * 100;
  const simpleAnnualPct = days > 0 ? (growth - 1) * (365 / days) * 100 : null;
  const effectiveAnnualPct = days > 0 ? (Math.pow(growth, 365 / days) - 1) * 100 : null;

  return {
    totalCost,
    totalReceived,
    profit: totalReceived - totalCost,
    days,
    periodReturnPct,
    simpleAnnualPct,
    effectiveAnnualPct,
    hasUnknown,
  };
}
