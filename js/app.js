import { searchBonds, fetchBondSecurity, fetchBondization } from './moex.js';
import { initRank } from './rank.js';
import {
  computeAccruedInterest,
  buildCashflows,
  buildOfferRedemptionCashflow,
  computeYield,
  todayIso,
} from './calc.js';

const $ = (id) => document.getElementById(id);

const searchForm = $('search-form');
const searchInput = $('search-input');
const searchClear = $('search-clear');
const searchStatus = $('search-status');
const searchResults = $('search-results');
const bondPanel = $('bond-panel');
const bondName = $('bond-name');
const bondMeta = $('bond-meta');
const bondWarning = $('bond-warning');

const inputDate = $('input-date');
const inputHorizon = $('input-horizon');
const inputPrice = $('input-price');
const inputNkd = $('input-nkd');
const offerPriceLabel = $('offer-price-label');
const inputOfferPrice = $('input-offer-price');
const inputCommission = $('input-commission');

const resultSimple = $('result-simple');
const resultEffective = $('result-effective');
const resultPeriod = $('result-period');
const resultDays = $('result-days');
const resultProfit = $('result-profit');
const resultCost = $('result-cost');
const resultReceived = $('result-received');
const cashflowBody = $('cashflow-body');
const calcQuoteTime = $('calc-quote-time');
const calcRefresh = $('calc-refresh');

const fmtMoney = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtPct = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });

function isValidIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && s !== '0000-00-00';
}

function ruDate(iso) {
  if (!isValidIsoDate(iso)) return '—';
  return fmtDate.format(new Date(iso + 'T00:00:00Z'));
}

/** state for the currently loaded bond */
let state = null;

function setStatus(msg, isError = false) {
  searchStatus.textContent = msg;
  searchStatus.classList.toggle('error', isError);
}

function toggleClearButton() {
  searchClear.classList.toggle('hidden', searchInput.value === '');
}

function clearSearch() {
  searchInput.value = '';
  toggleClearButton();
  searchResults.classList.add('hidden');
  searchResults.innerHTML = '';
  setStatus('');
  searchInput.focus();
}

searchInput.addEventListener('input', toggleClearButton);
searchClear.addEventListener('click', clearSearch);
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && searchInput.value !== '') {
    e.preventDefault();
    clearSearch();
  }
});
toggleClearButton();

searchForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = searchInput.value.trim();
  if (!q) return;
  searchResults.classList.add('hidden');
  searchResults.innerHTML = '';
  setStatus('Ищу…');
  try {
    const matches = await searchBonds(q);
    if (matches.length === 0) {
      setStatus('Ничего не нашлось. Проверьте код или название.', true);
      return;
    }
    const exact = matches.find(
      (m) => m.secid.toLowerCase() === q.toLowerCase() || m.isin.toLowerCase() === q.toLowerCase()
    );
    if (exact || matches.length === 1) {
      setStatus('');
      await loadBond((exact || matches[0]).secid);
      return;
    }
    setStatus(`Найдено ${matches.length}. Выберите бумагу:`);
    renderResults(matches);
  } catch (err) {
    setStatus(`Ошибка запроса к MOEX: ${err.message}`, true);
  }
});

function renderResults(matches) {
  searchResults.innerHTML = '';
  for (const m of matches) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.innerHTML = `${m.name}<small>${m.secid} · ${m.isin}</small>`;
    btn.addEventListener('click', () => {
      searchResults.classList.add('hidden');
      setStatus('');
      loadBond(m.secid);
    });
    li.appendChild(btn);
    searchResults.appendChild(li);
  }
  searchResults.classList.remove('hidden');
}

async function loadBond(secid) {
  setStatus('Загружаю данные бумаги…');
  bondPanel.classList.add('hidden');
  try {
    const [secData, bondization] = await Promise.all([
      fetchBondSecurity(secid),
      fetchBondization(secid),
    ]);
    if (!secData) {
      setStatus('Бумага не найдена в реестре MOEX.', true);
      return;
    }
    setStatus('');
    buildState(secData, bondization);
    renderBondHeader();
    populateDefaultInputs();
    populateHorizonOptions();
    recompute();
    bondPanel.classList.remove('hidden');
  } catch (err) {
    setStatus(`Ошибка запроса к MOEX: ${err.message}`, true);
  }
}

function buildState(secData, bondization) {
  const { security, marketdata } = secData;
  state = { security, marketdata, ...bondization, horizons: [] };
}

function renderBondHeader() {
  const { security } = state;
  bondName.textContent = `${security.SHORTNAME} (${security.SECID})`;
  bondMeta.textContent = `ISIN ${security.ISIN} · номинал ${fmtMoney.format(security.FACEVALUE)} ${security.FACEUNIT || ''} · купон ${security.COUPONPERCENT ?? '—'}% · погашение ${ruDate(security.MATDATE)}`;

  const warnings = [];
  if (isValidIsoDate(security.CALLOPTIONDATE)) {
    warnings.push(`у эмитента есть право досрочного погашения (call) с ${ruDate(security.CALLOPTIONDATE)} — фактический срок может оказаться короче`);
  }
  if (state.coupons.some((c) => c.value === null)) {
    warnings.push('часть купонов ещё не зафиксирована (плавающая ставка) — расчёт по неизвестным выплатам невозможен, реальная доходность может отличаться');
  }
  if (warnings.length) {
    bondWarning.textContent = warnings.join('; ') + '.';
    bondWarning.classList.remove('hidden');
  } else {
    bondWarning.classList.add('hidden');
  }
}

function bestDefaultPrice() {
  const { security, marketdata } = state;
  // PREVWAPRICE приходит в блоке securities, а не marketdata: у бумаги без сделок
  // сегодня это единственная цена, и без неё расчёт остаётся пустым.
  const candidates = [
    [marketdata.LAST, 'последняя сделка', true],
    [marketdata.WAPRICE, 'средневзвешенная сегодня', true],
    [security.PREVWAPRICE, 'средневзвешенная прошлой сессии', false],
    [security.PREVPRICE, 'закрытие прошлой сессии', false],
    [security.PREVLEGALCLOSEPRICE, 'закрытие прошлой сессии', false],
  ];
  for (const [value, source, isToday] of candidates) {
    if (value !== null && value !== undefined && Number(value) > 0) {
      // Время сделок имеет смысл показывать только у сегодняшней цены: рядом
      // с ценой прошлой сессии сегодняшний UPDATETIME вводил бы в заблуждение.
      return { price: Number(value), source, time: isToday ? marketdata.UPDATETIME || null : null };
    }
  }
  return null;
}

function renderQuoteNote(picked) {
  if (!picked) {
    calcQuoteTime.textContent = 'Цена не пришла с биржи — введите вручную';
    return;
  }
  const at = picked.time ? ` на ${picked.time.slice(0, 5)}` : '';
  calcQuoteTime.textContent = `Цена: ${picked.source}${at}`;
}

function defaultPurchaseDate() {
  const { security } = state;
  const today = todayIso();
  if (isValidIsoDate(security.SETTLEDATE) && security.SETTLEDATE >= today) return security.SETTLEDATE;
  return today;
}

function populateDefaultInputs() {
  const picked = bestDefaultPrice();
  inputDate.value = defaultPurchaseDate();
  inputDate.max = state.security.MATDATE;
  inputPrice.value = picked ? picked.price : '';
  inputCommission.value = inputCommission.value || 0;
  renderQuoteNote(picked);
  recomputeNkdDefault();
}

/**
 * Цена подставляется один раз при открытии бумаги и за время работы устаревает,
 * поэтому её можно перезапросить, не перезагружая весь график выплат.
 */
async function refreshCalcPrice() {
  if (!state) return;
  const secid = state.security.SECID;
  const previous = calcQuoteTime.textContent;
  calcQuoteTime.textContent = 'Запрашиваю цену…';
  try {
    const fresh = await fetchBondSecurity(secid);
    if (!fresh) throw new Error('бумага не найдена');
    state.security = fresh.security;
    state.marketdata = fresh.marketdata;
    const picked = bestDefaultPrice();
    if (picked) inputPrice.value = picked.price;
    renderQuoteNote(picked);
    recompute();
  } catch (err) {
    calcQuoteTime.textContent = previous;
    setStatus(`Не удалось обновить цену: ${err.message}`, true);
  }
}

function recomputeNkdDefault() {
  const acc = computeAccruedInterest(state.coupons, inputDate.value);
  inputNkd.value = acc.value === null ? '' : acc.value.toFixed(2);
}

function populateHorizonOptions() {
  const { security, offers, coupons } = state;
  const today = todayIso();
  const horizons = [{ label: `Погашение · ${ruDate(security.MATDATE)}`, date: security.MATDATE, kind: 'maturity' }];

  const offerCandidates = [];
  for (const o of offers) {
    if (isValidIsoDate(o.date) && o.date > today && o.date < security.MATDATE) {
      offerCandidates.push({ date: o.date, price: o.price ?? 100 });
    }
  }
  if (offerCandidates.length === 0 && isValidIsoDate(security.OFFERDATE) && security.OFFERDATE > today && security.OFFERDATE < security.MATDATE) {
    offerCandidates.push({ date: security.OFFERDATE, price: 100 });
  }
  for (const oc of offerCandidates) {
    horizons.push({ label: `Оферта · ${ruDate(oc.date)}`, date: oc.date, kind: 'offer', offerPrice: oc.price });
  }

  state.horizons = horizons;
  inputHorizon.innerHTML = '';
  horizons.forEach((h, idx) => {
    const opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = h.label;
    inputHorizon.appendChild(opt);
  });
  inputHorizon.value = '0';
  toggleOfferPriceField();
}

function currentHorizon() {
  const idx = Number(inputHorizon.value || 0);
  return state.horizons[idx] || state.horizons[0];
}

function toggleOfferPriceField() {
  const h = currentHorizon();
  if (h.kind === 'offer') {
    offerPriceLabel.classList.remove('hidden');
    inputOfferPrice.value = h.offerPrice;
  } else {
    offerPriceLabel.classList.add('hidden');
  }
}

function recompute() {
  if (!state) return;
  const purchaseDate = inputDate.value;
  const horizon = currentHorizon();
  const redemptionDate = horizon.date;
  const facevalueAtPurchase = Number(state.security.FACEVALUE);
  const cleanPrice = Number(inputPrice.value);
  const nkdRaw = inputNkd.value.trim();
  const nkd = nkdRaw === '' ? NaN : Number(nkdRaw);
  const commission = Number(inputCommission.value) || 0;

  const nkdUnknown = Number.isNaN(nkd);
  if (!purchaseDate || !redemptionDate || !(cleanPrice > 0) || nkdUnknown || redemptionDate <= purchaseDate) {
    resultSimple.textContent = '—';
    resultEffective.textContent = '—';
    resultPeriod.textContent = '—';
    resultDays.textContent = '—';
    resultProfit.textContent = '—';
    resultCost.textContent = '—';
    resultReceived.textContent = '—';
    cashflowBody.innerHTML = '';
    setStatus(
      nkdUnknown
        ? 'НКД неизвестен для этой даты (плавающий купон, ставка ещё не зафиксирована) — введите сумму НКД вручную.'
        : '',
      nkdUnknown
    );
    return;
  }
  setStatus('');

  let cashflows = buildCashflows(state.coupons, state.amortizations, purchaseDate, redemptionDate);
  if (horizon.kind === 'offer') {
    const offerPrice = Number(inputOfferPrice.value) || 100;
    cashflows = cashflows.concat(buildOfferRedemptionCashflow(facevalueAtPurchase, offerPrice, redemptionDate));
  }

  const result = computeYield({
    facevalueAtPurchase,
    cleanPricePct: cleanPrice,
    accruedInterest: nkd,
    commissionPct: commission,
    purchaseDateIso: purchaseDate,
    redemptionDateIso: redemptionDate,
    cashflows,
  });

  resultSimple.textContent = result.simpleAnnualPct === null ? '—' : `${fmtPct.format(result.simpleAnnualPct)}%`;
  resultEffective.textContent = result.effectiveAnnualPct === null ? '—' : `${fmtPct.format(result.effectiveAnnualPct)}%`;
  resultPeriod.textContent = `${fmtPct.format(result.periodReturnPct)}%`;
  resultDays.textContent = String(result.days);
  resultProfit.textContent = `${fmtMoney.format(result.profit)} ₽`;
  resultCost.textContent = `${fmtMoney.format(result.totalCost)} ₽`;
  resultReceived.textContent = `${fmtMoney.format(result.totalReceived)} ₽${result.hasUnknown ? ' (неполно)' : ''}`;

  renderCashflowTable(cashflows);
}

function renderCashflowTable(cashflows) {
  cashflowBody.innerHTML = '';
  const typeLabels = { coupon: 'Купон', amortization: 'Амортизация', offer_redemption: 'Выкуп по оферте' };
  for (const cf of cashflows) {
    const tr = document.createElement('tr');
    const amount = cf.amount === null ? '?' : fmtMoney.format(cf.amount);
    tr.innerHTML = `<td>${ruDate(cf.date)}</td><td>${typeLabels[cf.type] || cf.type}</td><td>${amount}</td>`;
    cashflowBody.appendChild(tr);
  }
}

inputDate.addEventListener('change', () => { recomputeNkdDefault(); recompute(); });
inputHorizon.addEventListener('change', () => { toggleOfferPriceField(); recompute(); });
[inputPrice, inputNkd, inputOfferPrice, inputCommission].forEach((el) =>
  el.addEventListener('input', recompute)
);
calcRefresh.addEventListener('click', refreshCalcPrice);

const backToRank = $('back-to-rank');
const tabCalc = $('tab-calc');
const tabRank = $('tab-rank');
const viewCalc = $('view-calc');
const viewRank = $('view-rank');

function showView(name) {
  const isRank = name === 'rank';
  viewCalc.classList.toggle('hidden', isRank);
  viewRank.classList.toggle('hidden', !isRank);
  tabCalc.classList.toggle('is-active', !isRank);
  tabRank.classList.toggle('is-active', isRank);
  tabCalc.setAttribute('aria-selected', String(!isRank));
  tabRank.setAttribute('aria-selected', String(isRank));
  if (isRank) rank.activate();
}

const rank = initRank({
  onOpenBond: (secid) => {
    showView('calc');
    searchInput.value = secid;
    toggleClearButton();
    backToRank.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'auto' });
    loadBond(secid);
  },
});

tabCalc.addEventListener('click', () => showView('calc'));
tabRank.addEventListener('click', () => showView('rank'));
backToRank.addEventListener('click', () => showView('rank'));

// Возврат в рейтинг предлагаем только тем, кто оттуда и пришёл: при обычном
// поиске по названию эта кнопка вела бы неизвестно куда.
searchForm.addEventListener('submit', () => backToRank.classList.add('hidden'));

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
