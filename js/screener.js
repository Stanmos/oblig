import {
  fetchBondUniverse,
  fetchBondMarketdata,
  fetchBondization,
  fetchSecurityDescription,
} from './moex.js';
import {
  computeAccruedInterest,
  buildCashflows,
  computeYield,
  daysBetween,
  addDaysIso,
  todayIso,
} from './calc.js';

/** Классификация MOEX по полю BONDTYPE — единственный честный источник типа купона. */
export const COUPON_TYPES = {
  fixed: { id: 'fixed', moex: 'Фикс с известным купоном', label: 'Постоянный' },
  amort: { id: 'amort', moex: 'Амортизируемые облигации', label: 'С амортизацией' },
  floater: { id: 'floater', moex: 'Флоатер', label: 'Плавающий' },
  unknown: { id: 'unknown', moex: 'Фикс с неизвестным купоном', label: 'Фикс, не объявлен' },
};

const MOEX_TYPE_TO_ID = new Map(Object.values(COUPON_TYPES).map((t) => [t.moex, t.id]));

/** Режим торгов для бумаг в дефолте — сигнал доступен ещё до карточки выпуска. */
const DEFAULT_BOARD = 'TQRD';

/** Ниже этой ставки «постоянный купон» на рублёвом рынке не бывает — это структурная нота. */
const MIN_REAL_COUPON_PCT = 1;

/** Остаток номинала меньше этой суммы — выпуск догашен и торгуется копейками. */
const MIN_FACE_VALUE = 10;

const FACTS_CACHE_KEY = 'oblig:bond-facts:v1';
const FACTS_TTL_MS = 24 * 3600 * 1000;

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isValidIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && s !== '0000-00-00';
}

/**
 * Цена берётся в порядке убывания свежести: сделка сегодня → средневзвешенная
 * сегодня → последняя сессия. Все значения — % от номинала.
 */
function pickPrice(row) {
  const candidates = [
    [row.md.LAST, 'сделка сегодня'],
    [row.md.WAPRICE, 'средневзвеш. сегодня'],
    [row.PREVWAPRICE, 'средневзвеш. вчера'],
    [row.PREVPRICE, 'закрытие вчера'],
    [row.PREVLEGALCLOSEPRICE, 'закрытие вчера'],
  ];
  for (const [v, source] of candidates) {
    const n = num(v);
    if (n !== null && n > 0) return { price: n, source };
  }
  return null;
}

/** Покупка сегодня исполняется с расчётами T+1 — доходность считаем от даты поставки. */
function settleDate(row) {
  const today = todayIso();
  return isValidIsoDate(row.SETTLEDATE) && row.SETTLEDATE >= today ? row.SETTLEDATE : today;
}

/**
 * Быстрая оценка доходности из полей списка рынка: график купонов достраивается
 * шагом COUPONPERIOD от ближайшего купона. Точна для регулярных фиксов и заведомо
 * приблизительна для амортизируемых — нужна только чтобы отранжировать список
 * мгновенно, до поштучной загрузки настоящих графиков выплат.
 */
function approximateYield(row) {
  const picked = pickPrice(row);
  if (!picked) return null;
  const face = num(row.FACEVALUEONSETTLEDATE) ?? num(row.FACEVALUE);
  if (!face) return null;

  const purchase = settleDate(row);
  const days = daysBetween(purchase, row.MATDATE);
  if (days <= 0) return null;

  const cost = (face * picked.price) / 100 + (num(row.ACCRUEDINT) || 0);
  if (cost <= 0) return null;

  let received = face;
  const coupon = num(row.COUPONVALUE);
  const period = num(row.COUPONPERIOD);
  if (coupon > 0 && period > 0 && isValidIsoDate(row.NEXTCOUPON)) {
    let date = row.NEXTCOUPON;
    for (let i = 0; i < 60 && date <= row.MATDATE; i += 1) {
      if (date > purchase) received += coupon;
      date = addDaysIso(date, period);
    }
  }
  return ((received / cost - 1) * 365 * 100) / days;
}

let universeCache = null;

export async function loadUniverse({ force = false } = {}) {
  if (universeCache && !force) return universeCache;
  universeCache = await fetchBondUniverse();
  return universeCache;
}

/**
 * Подменяет котировки в уже загруженном списке рынка. Описания выпусков (номиналы,
 * даты, типы купонов) остаются прежними — за торговый день они не меняются.
 */
export async function refreshMarketdata() {
  if (!universeCache) return loadUniverse();
  const fresh = await fetchBondMarketdata();
  for (const row of universeCache) {
    const md = fresh.get(`${row.SECID}|${row.BOARDID}`);
    if (md) row.md = md;
  }
  return universeCache;
}

/** Время последней сделки по бумаге, как его отдаёт биржа (ЧЧ:ММ:СС). */
export function quoteTime(universe) {
  let latest = null;
  for (const row of universe) {
    const t = row.md.UPDATETIME;
    if (t && (latest === null || t > latest)) latest = t;
  }
  return latest;
}

export const DEFAULT_FILTERS = {
  minYield: 14,
  maxDays: 365,
  minPrice: 80,
  couponTypes: ['fixed', 'amort'],
  onlyRub: true,
  onlyNonQualified: true,
  hideTechnicalDefault: true,
  liquidity: 'traded',
  listLevels: [1, 2, 3],
};

/**
 * Грубый отбор по данным, которые уже есть в списке рынка. Возвращает кандидатов
 * с приблизительной доходностью; настоящий процент считается позже, построчно.
 */
export function screen(universe, filters) {
  const today = todayIso();
  const horizon = addDaysIso(today, filters.maxDays);
  const wanted = new Set(filters.couponTypes);

  const rows = [];
  for (const row of universe) {
    if (row.STATUS && row.STATUS !== 'A') continue;
    if (filters.onlyRub && row.FACEUNIT !== 'SUR') continue;
    if (!isValidIsoDate(row.MATDATE)) continue;
    if (row.MATDATE <= today || row.MATDATE > horizon) continue;

    const typeId = MOEX_TYPE_TO_ID.get(row.BONDTYPE);
    if (!typeId || !wanted.has(typeId)) continue;

    // Дефолтные выпуски торгуются в отдельном режиме и дают фантомные сотни процентов.
    if (row.BOARDID === DEFAULT_BOARD) continue;

    // Купон в сотые доли процента (СберИОС и прочие «инвестиционные облигации») —
    // структурная нота, замаскированная под фикс: выплата зависит от базового актива,
    // а не от графика, поэтому расчёт по номиналу даёт фантомные сотни процентов.
    const couponPercent = num(row.COUPONPERCENT);
    if ((typeId === 'fixed' || typeId === 'amort') && !(couponPercent >= MIN_REAL_COUPON_PCT)) continue;

    // Почти полностью погашенные амортизируемые выпуски (остаток в копейках)
    // дают бесконечную доходность на пустом месте.
    const faceValue = num(row.FACEVALUEONSETTLEDATE) ?? num(row.FACEVALUE);
    if (!faceValue || faceValue < MIN_FACE_VALUE) continue;

    const listLevel = num(row.LISTLEVEL);
    if (listLevel && !filters.listLevels.includes(listLevel)) continue;

    const trades = num(row.md.NUMTRADES) || 0;
    const tradedLastSession = num(row.PREVWAPRICE) !== null;
    if (filters.liquidity === 'traded' && !tradedLastSession && trades === 0) continue;
    if (filters.liquidity === 'active' && trades < 10) continue;

    const picked = pickPrice(row);
    if (!picked) continue;
    if (picked.price < filters.minPrice) continue;

    const approx = approximateYield(row);
    if (approx === null) continue;

    rows.push({
      secid: row.SECID,
      isin: row.ISIN || row.SECID,
      name: row.SHORTNAME,
      fullName: row.SECNAME,
      matdate: row.MATDATE,
      purchaseDate: settleDate(row),
      days: daysBetween(settleDate(row), row.MATDATE),
      price: picked.price,
      priceSource: picked.source,
      faceValue,
      faceUnit: row.FACEUNIT,
      couponPercent,
      couponPeriod: num(row.COUPONPERIOD),
      typeId,
      listLevel,
      numTrades: trades,
      valToday: num(row.md.VALTODAY) || 0,
      approxYield: approx,
      precise: null,
      raw: row,
    });
  }

  rows.sort((a, b) => b.approxYield - a.approxYield);
  return rows;
}

function readFactsCache() {
  try {
    return JSON.parse(localStorage.getItem(FACTS_CACHE_KEY) || '{}');
  } catch {
    return {};
  }
}

function writeFactsCache(store) {
  try {
    localStorage.setItem(FACTS_CACHE_KEY, JSON.stringify(store));
  } catch {
    /* приватный режим или переполнение — кеш не критичен */
  }
}

function cacheGet(secid) {
  const entry = readFactsCache()[secid];
  if (!entry || Date.now() - entry.ts > FACTS_TTL_MS) return null;
  return entry.data;
}

function cacheSet(secid, data) {
  const store = readFactsCache();
  store[secid] = { ts: Date.now(), data };
  // Кеш обрезается по возрасту, чтобы localStorage не рос бесконечно.
  const entries = Object.entries(store).sort((a, b) => b[1].ts - a[1].ts).slice(0, 800);
  writeFactsCache(Object.fromEntries(entries));
}

/**
 * Статика выпуска: график выплат и флаги эмитента. От цены не зависит и меняется
 * раз в жизни, поэтому кешируется. Хранить здесь саму доходность нельзя — она
 * зависит от текущей цены, и закешированный процент врал бы при каждом движении рынка.
 */
export async function loadBondFacts(secid) {
  const cached = cacheGet(secid);
  if (cached) return cached;

  const [bondization, description] = await Promise.all([
    fetchBondization(secid),
    fetchSecurityDescription(secid),
  ]);

  const facts = {
    coupons: bondization.coupons,
    amortizations: bondization.amortizations,
    qualifiedOnly: num(description.ISQUALIFIEDINVESTORS) === 1,
    // Реальный дефолт и технический (просрочка, которую потом закрыли) — разные вещи:
    // второй встречается и у эмитентов первого уровня листинга.
    hasDefault: num(description.HASDEFAULT) === 1,
    hasTechnicalDefault: num(description.HASTECHNICALDEFAULT) === 1,
    issuerType: description.TYPENAME || null,
    issueName: description.ISSUENAME || null,
    amortizing: bondization.amortizations.filter((a) => a.source !== 'maturity').length > 0,
  };

  cacheSet(secid, facts);
  return facts;
}

/**
 * Настоящий расчёт по той же формуле, что и на экране калькулятора. Чистая
 * арифметика над статикой и текущей ценой — без сети, поэтому пересчёт всего
 * списка после обновления цен стоит доли миллисекунды.
 */
export function computeFromFacts(candidate, facts) {
  const purchase = candidate.purchaseDate;
  const redemption = candidate.matdate;
  const face = candidate.faceValue;

  const accrued = computeAccruedInterest(facts.coupons, purchase);
  const rawNkd = accrued.value === null ? num(candidate.raw.ACCRUEDINT) || 0 : accrued.value;
  // До копеек — так же, как НКД показывается и вводится на экране калькулятора,
  // иначе две страницы расходились бы в сотых долях процента на одной и той же бумаге.
  const nkd = Math.round(rawNkd * 100) / 100;

  let cashflows = buildCashflows(facts.coupons, facts.amortizations, purchase, redemption);
  // У части выпусков блок амортизаций пуст — тогда возврат номинала добавляем сами.
  if (!cashflows.some((cf) => cf.type === 'amortization')) {
    cashflows = cashflows.concat({ date: redemption, type: 'amortization', amount: face });
  }

  const result = computeYield({
    facevalueAtPurchase: face,
    cleanPricePct: candidate.price,
    accruedInterest: nkd,
    commissionPct: 0,
    purchaseDateIso: purchase,
    redemptionDateIso: redemption,
    cashflows,
  });

  return {
    simpleAnnualPct: result.simpleAnnualPct,
    effectiveAnnualPct: result.effectiveAnnualPct,
    days: result.days,
    totalCost: result.totalCost,
    totalReceived: result.totalReceived,
    profit: result.profit,
    hasUnknownCoupon: result.hasUnknown,
    accruedInterest: nkd,
    qualifiedOnly: facts.qualifiedOnly,
    hasDefault: facts.hasDefault,
    hasTechnicalDefault: facts.hasTechnicalDefault,
    issuerType: facts.issuerType,
    issueName: facts.issueName,
    amortizing: facts.amortizing,
  };
}

/**
 * Причина, по которой уточнённая бумага больше не подходит под фильтры,
 * или null, если она в отборе осталась.
 */
export function rejectionReason(candidate, filters) {
  const p = candidate.precise;
  if (!p) return null;
  if (p.hasDefault) return 'дефолт';
  if (p.hasTechnicalDefault && filters.hideTechnicalDefault) return 'был техдефолт';
  if (filters.onlyNonQualified && p.qualifiedOnly) return 'только для квалов';
  if (p.hasUnknownCoupon) return 'купон не объявлен';
  if (p.simpleAnnualPct === null || p.simpleAnnualPct < filters.minYield) {
    return `доходность ${p.simpleAnnualPct === null ? '—' : p.simpleAnnualPct.toFixed(1)}%`;
  }
  return null;
}

/** Итоговая доходность строки: точная, если посчитана, иначе оценка. */
export function displayYield(candidate) {
  return candidate.precise?.simpleAnnualPct ?? candidate.approxYield;
}
