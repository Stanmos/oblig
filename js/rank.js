import {
  loadUniverse,
  refreshMarketdata,
  quoteTime,
  screen,
  loadBondFacts,
  computeFromFacts,
  rejectionReason,
  displayYield,
  DEFAULT_FILTERS,
  COUPON_TYPES,
} from './screener.js';

const $ = (id) => document.getElementById(id);

const fmtPct = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtPct1 = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtShortDate = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' });

/** Точный расчёт — два запроса к MOEX на бумагу, поэтому очередь узкая. */
const REFINE_CONCURRENCY = 6;

/** Насколько ниже экрана бумаги считаются заранее, чтобы цифра успела появиться до прокрутки. */
const PREFETCH_PX = 900;

/** Верхние строки уточняются всегда — это то, ради чего рейтинг открывают. */
const MIN_REFINED_ROWS = 12;

/** Выше этой доходности на сроке до года бумага почти всегда стоит дёшево не просто так. */
const RISKY_YIELD_PCT = 40;

/** Запас на погрешность быстрой оценки при первичном отборе, в процентных пунктах. */
const APPROXIMATION_SLACK_PCT = 3;

/** Как часто подтягивать свежие котировки, пока вкладка рейтинга открыта и видна. */
const PRICE_REFRESH_MS = 60000;

function shortDate(iso) {
  return fmtShortDate.format(new Date(`${iso}T00:00:00Z`));
}

function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

export function initRank({ onOpenBond }) {
  const els = {
    view: $('view-rank'),
    filters: $('filters'),
    summary: $('filters-summary'),
    yield: $('f-yield'),
    days: $('f-days'),
    price: $('f-price'),
    liq: $('f-liq'),
    nonqual: $('f-nonqual'),
    rub: $('f-rub'),
    techdef: $('f-techdef'),
    apply: $('f-apply'),
    reset: $('f-reset'),
    status: $('rank-status'),
    sort: $('rank-sort'),
    progress: $('rank-progress'),
    progressBar: $('rank-progress-bar'),
    dropped: $('rank-dropped'),
    list: $('rank-list'),
    empty: $('rank-empty'),
    quoteTime: $('rank-quote-time'),
    refresh: $('rank-refresh'),
  };

  const state = {
    filters: { ...DEFAULT_FILTERS },
    candidates: [],
    nodes: new Map(),
    facts: new Map(),
    queue: [],
    queued: new Set(),
    inFlight: 0,
    refined: 0,
    refineTotal: 0,
    hideDropped: true,
    loading: false,
    refreshing: false,
    lastRefresh: 0,
    newcomers: 0,
    timer: 0,
  };

  function checked(name) {
    return Array.from(document.querySelectorAll(`input[name="${name}"]:checked`)).map((el) => el.value);
  }

  function readFilters() {
    return {
      minYield: Number(els.yield.value) || 0,
      maxDays: Number(els.days.value) || 365,
      minPrice: Number(els.price.value) || 0,
      couponTypes: checked('coupon-type'),
      listLevels: checked('list-level').map(Number),
      onlyRub: els.rub.checked,
      onlyNonQualified: els.nonqual.checked,
      hideTechnicalDefault: els.techdef.checked,
      liquidity: els.liq.value,
    };
  }

  function writeFilters(filters) {
    els.yield.value = filters.minYield;
    els.days.value = String(filters.maxDays);
    els.price.value = filters.minPrice;
    els.liq.value = filters.liquidity;
    els.rub.checked = filters.onlyRub;
    els.nonqual.checked = filters.onlyNonQualified;
    els.techdef.checked = filters.hideTechnicalDefault;
    for (const el of document.querySelectorAll('input[name="coupon-type"]')) {
      el.checked = filters.couponTypes.includes(el.value);
    }
    for (const el of document.querySelectorAll('input[name="list-level"]')) {
      el.checked = filters.listLevels.includes(Number(el.value));
    }
  }

  function updateFiltersSummary() {
    const f = state.filters;
    const months = Math.round(f.maxDays / 30.4);
    const parts = [`от ${fmtPct1.format(f.minYield)}%`, `до ${months} мес.`];
    if (f.onlyNonQualified) parts.push('неквал');
    els.summary.textContent = parts.join(' · ');
  }

  function sortCandidates() {
    const by = els.sort.value;
    const comparators = {
      yield: (a, b) => displayYield(b) - displayYield(a),
      days: (a, b) => a.days - b.days,
      price: (a, b) => a.price - b.price,
      coupon: (a, b) => (b.couponPercent || 0) - (a.couponPercent || 0),
    };
    state.candidates.sort(comparators[by] || comparators.yield);
  }

  function badge(text, tone) {
    const el = document.createElement('span');
    el.className = `badge${tone ? ` badge--${tone}` : ''}`;
    el.textContent = text;
    return el;
  }

  function badgeNodes(candidate) {
    const nodes = [];
    const p = candidate.precise;

    if (candidate.reason) nodes.push(badge(candidate.reason, 'danger'));
    if (p && !candidate.reason && p.hasTechnicalDefault) nodes.push(badge('был техдефолт', 'danger'));
    // Доходность такого размера на коротком сроке означает цену сильно ниже номинала,
    // то есть рынок сомневается, что эмитент вообще расплатится.
    if (p && p.simpleAnnualPct !== null && p.simpleAnnualPct > RISKY_YIELD_PCT) {
      nodes.push(badge('рынок закладывает риск невыплаты', 'danger'));
    }
    if (p?.issuerType) nodes.push(badge(p.issuerType));
    if (candidate.typeId === COUPON_TYPES.amort.id || p?.amortizing) nodes.push(badge('амортизация', 'warn'));
    if (candidate.typeId === COUPON_TYPES.floater.id) nodes.push(badge('плавающий купон', 'warn'));
    if (candidate.listLevel === 3) nodes.push(badge('3 уровень', 'warn'));
    if (candidate.numTrades === 0) nodes.push(badge('нет сделок сегодня', 'muted'));
    if (!p) nodes.push(badge('оценка, уточняется…', 'muted'));
    return nodes;
  }

  function fact(label) {
    const el = document.createElement('span');
    const caption = document.createElement('i');
    caption.textContent = label;
    const value = document.createElement('b');
    el.append(caption, value);
    return { el, value };
  }

  /**
   * Карточка собирается один раз и дальше только перекрашивается. Пересоздавать её
   * при каждом обновлении цен нельзя: раз в минуту исчезала бы кнопка, по которой
   * пользователь как раз целится, и нажатие пропадало бы в никуда.
   */
  function buildCard(candidate) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'rank-card';

    const head = document.createElement('span');
    head.className = 'rank-head';

    const yieldEl = document.createElement('span');
    yieldEl.className = 'rank-yield';
    const yieldValue = document.createElement('b');
    const yieldCaption = document.createElement('i');
    yieldCaption.textContent = '% годовых';
    yieldEl.append(yieldValue, yieldCaption);

    const id = document.createElement('span');
    id.className = 'rank-id';
    const name = document.createElement('b');
    name.textContent = candidate.name;
    const isin = document.createElement('small');
    isin.textContent = candidate.isin;
    id.append(name, isin);

    head.append(yieldEl, id);

    const facts = document.createElement('span');
    facts.className = 'rank-facts';
    const price = fact('Цена');
    const maturity = fact('Погашение');
    const left = fact('Осталось');
    const coupon = fact('Купон');
    facts.append(price.el, maturity.el, left.el, coupon.el);

    const badges = document.createElement('span');
    badges.className = 'rank-badges';

    card.append(head, facts, badges);
    card.addEventListener('click', () => onOpenBond(candidate.secid));
    card.parts = { yieldEl, yieldValue, price, maturity, left, coupon, badges };
    return card;
  }

  function paintCard(card, candidate) {
    const { yieldEl, yieldValue, price, maturity, left, coupon, badges } = card.parts;
    yieldValue.textContent = fmtPct.format(displayYield(candidate));
    yieldEl.classList.toggle('is-approx', !candidate.precise);
    price.value.textContent = `${fmtPct.format(candidate.price)}%`;
    maturity.value.textContent = shortDate(candidate.matdate);
    left.value.textContent = `${candidate.days} ${plural(candidate.days, 'день', 'дня', 'дней')}`;
    coupon.value.textContent =
      candidate.couponPercent === null ? '—' : `${fmtPct1.format(candidate.couponPercent)}%`;
    badges.replaceChildren(...badgeNodes(candidate));
  }

  function renderRow(candidate) {
    const li = document.createElement('li');
    li.className = 'rank-item';
    li.dataset.secid = candidate.secid;
    if (candidate.reason) li.classList.add('is-dropped');
    const card = buildCard(candidate);
    paintCard(card, candidate);
    li.appendChild(card);
    return li;
  }

  function refreshRow(candidate) {
    const li = state.nodes.get(candidate.secid);
    if (!li) return;
    if (candidate.reason && state.hideDropped) {
      li.remove();
      state.nodes.delete(candidate.secid);
      return;
    }
    li.classList.toggle('is-dropped', Boolean(candidate.reason));
    paintCard(li.firstElementChild, candidate);
  }

  function visibleCandidates() {
    return state.hideDropped ? state.candidates.filter((c) => !c.reason) : state.candidates;
  }

  /**
   * Двигает границу «уже поставленных в очередь» строк вниз по списку, пока строки
   * попадают в экран с запасом. IntersectionObserver здесь ненадёжен — он молчит,
   * когда вкладка отрисована вне экрана, — а getBoundingClientRect честен всегда.
   */
  function scheduleVisible() {
    if (els.view.classList.contains('hidden')) return;
    const rows = visibleCandidates();
    const cutoff = window.innerHeight + PREFETCH_PX;
    let index = 0;
    for (const candidate of rows) {
      const handled = candidate.precise || state.queued.has(candidate.secid);
      const node = state.nodes.get(candidate.secid);
      if (!node) break;
      if (index >= MIN_REFINED_ROWS && !handled && node.getBoundingClientRect().top > cutoff) break;
      if (!handled) enqueue(candidate.secid);
      index += 1;
    }
  }

  // Троттлинг на таймере, а не на requestAnimationFrame: в фоновой или свёрнутой
  // вкладке кадры не рисуются, rAF не вызывается — и дозагрузка встала бы намертво.
  let scheduleTimer = 0;
  function requestSchedule() {
    if (scheduleTimer) return;
    scheduleTimer = setTimeout(() => {
      scheduleTimer = 0;
      scheduleVisible();
    }, 120);
  }

  function renderList() {
    state.nodes.clear();
    const rows = visibleCandidates();
    const frag = document.createDocumentFragment();
    for (const candidate of rows) {
      const li = renderRow(candidate);
      state.nodes.set(candidate.secid, li);
      frag.appendChild(li);
    }
    els.list.replaceChildren(frag);
    els.empty.classList.toggle('hidden', rows.length > 0);
    if (rows.length === 0) {
      els.empty.textContent = 'Под эти условия сейчас не подходит ни одна бумага. Попробуйте снизить порог доходности или увеличить срок.';
    }
    scheduleVisible();
  }

  function updateStatus() {
    const kept = state.candidates.filter((c) => !c.reason).length;
    els.status.textContent = state.loading
      ? 'Загружаю список рынка…'
      : `${kept} ${plural(kept, 'бумага', 'бумаги', 'бумаг')} в отборе`;
  }

  /**
   * Точная доходность заметно расходится с оценкой (особенно у амортизируемых),
   * поэтому порядок в списке устаревает. Пересортировку не делаем сами: список
   * не должен прыгать под пальцем — предлагаем кнопку.
   */
  function orderIsStale() {
    if (els.sort.value !== 'yield') return false;
    const rows = visibleCandidates();
    for (let i = 1; i < rows.length; i += 1) {
      if (displayYield(rows[i]) > displayYield(rows[i - 1]) + 0.01) return true;
    }
    return false;
  }

  function linkButton(text, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'link-btn';
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function updateNotices() {
    const dropped = state.candidates.filter((c) => c.reason).length;
    const stale = orderIsStale();
    if (dropped === 0 && !stale && state.newcomers === 0) {
      els.dropped.classList.add('hidden');
      els.dropped.replaceChildren();
      return;
    }

    els.dropped.classList.remove('hidden');
    els.dropped.replaceChildren();

    if (dropped > 0) {
      const text = document.createElement('span');
      text.textContent = `Отсеялось после проверки: ${dropped}`;
      els.dropped.append(
        text,
        linkButton(state.hideDropped ? 'показать' : 'скрыть', () => {
          state.hideDropped = !state.hideDropped;
          renderList();
          updateNotices();
        })
      );
    }

    if (state.newcomers > 0) {
      const text = document.createElement('span');
      text.textContent = `После новых цен подходит ещё ${state.newcomers}`;
      els.dropped.append(text, linkButton('пересобрать', run));
    }

    if (stale) {
      els.dropped.appendChild(
        linkButton('обновить порядок', () => {
          sortCandidates();
          renderList();
          updateNotices();
        })
      );
    }
  }

  function updateProgress() {
    if (state.refineTotal === 0 || state.refined >= state.refineTotal) {
      els.progress.classList.add('hidden');
      return;
    }
    els.progress.classList.remove('hidden');
    els.progressBar.style.width = `${Math.round((state.refined / state.refineTotal) * 100)}%`;
  }

  function enqueue(secid) {
    if (!secid || state.queued.has(secid)) return;
    const candidate = state.candidates.find((c) => c.secid === secid);
    if (!candidate || candidate.precise) return;
    state.queued.add(secid);
    state.queue.push(candidate);
    state.refineTotal += 1;
    updateProgress();
    pump();
  }

  function pump() {
    while (state.inFlight < REFINE_CONCURRENCY && state.queue.length > 0) {
      const candidate = state.queue.shift();
      state.inFlight += 1;
      loadBondFacts(candidate.secid)
        .then((facts) => {
          state.facts.set(candidate.secid, facts);
          candidate.facts = facts;
          candidate.precise = computeFromFacts(candidate, facts);
          candidate.reason = rejectionReason(candidate, state.filters);
          refreshRow(candidate);
        })
        .catch(() => {
          // Сеть подвела — оставляем оценку и разрешаем повтор при следующем показе.
          state.queued.delete(candidate.secid);
        })
        .finally(() => {
          state.inFlight -= 1;
          state.refined += 1;
          updateProgress();
          updateStatus();
          updateNotices();
          pump();
          requestSchedule();
        });
    }
  }

  let universeRef = null;
  const universeOrEmpty = () => universeRef || [];

  function updateQuoteLabel() {
    if (state.refreshing) {
      els.quoteTime.textContent = 'Обновляю котировки…';
      return;
    }
    const t = quoteTime(universeOrEmpty());
    els.quoteTime.textContent = t ? `Цены на ${t.slice(0, 5)}` : 'Цены последней сессии';
  }

  /**
   * Свежие котировки — и мгновенный пересчёт всех доходностей из уже загруженных
   * графиков выплат. Строки обновляются на месте: список не переставляется и ничего
   * не исчезает под курсором, а про изменения состава сообщает панель уведомлений.
   */
  function applyFreshPrices() {
    const floor = state.filters.minYield - APPROXIMATION_SLACK_PCT;
    const fresh = new Map(
      screen(universeOrEmpty(), state.filters)
        .filter((r) => r.approxYield >= floor)
        .map((r) => [r.secid, r])
    );

    for (const candidate of state.candidates) {
      const next = fresh.get(candidate.secid);
      if (!next) {
        candidate.reason = 'цена вышла из фильтра';
        refreshRow(candidate);
        continue;
      }
      candidate.price = next.price;
      candidate.priceSource = next.priceSource;
      candidate.numTrades = next.numTrades;
      candidate.valToday = next.valToday;
      candidate.approxYield = next.approxYield;
      if (candidate.facts) candidate.precise = computeFromFacts(candidate, candidate.facts);
      candidate.reason = rejectionReason(candidate, state.filters);
      refreshRow(candidate);
    }

    const known = new Set(state.candidates.map((c) => c.secid));
    state.newcomers = [...fresh.keys()].filter((secid) => !known.has(secid)).length;
  }

  async function refreshPrices() {
    if (state.refreshing || state.loading || state.candidates.length === 0) return;
    state.refreshing = true;
    updateQuoteLabel();
    try {
      universeRef = await refreshMarketdata();
      applyFreshPrices();
      state.lastRefresh = Date.now();
    } catch {
      /* сеть отвалилась — на экране остаются последние известные цены */
    } finally {
      state.refreshing = false;
      updateQuoteLabel();
      updateStatus();
      updateNotices();
      requestSchedule();
    }
  }

  function startAutoRefresh() {
    if (state.timer) return;
    state.timer = setInterval(() => {
      // Фоновую вкладку не опрашиваем: смотреть там всё равно некому.
      if (document.visibilityState !== 'visible') return;
      if (els.view.classList.contains('hidden')) return;
      refreshPrices();
    }, PRICE_REFRESH_MS);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (els.view.classList.contains('hidden')) return;
    if (Date.now() - state.lastRefresh >= PRICE_REFRESH_MS) refreshPrices();
  });

  els.refresh.addEventListener('click', refreshPrices);

  async function run() {
    state.filters = readFilters();
    updateFiltersSummary();
    state.loading = true;
    state.queue = [];
    state.queued.clear();
    state.refined = 0;
    state.refineTotal = 0;
    updateProgress();
    updateStatus();
    els.list.replaceChildren();
    els.empty.classList.add('hidden');
    els.dropped.classList.add('hidden');

    try {
      universeRef = await loadUniverse();
      const rows = screen(universeRef, state.filters);
      // Точный процент считается лениво, поэтому в первичный отбор пускаем бумаги
      // чуть ниже порога — иначе уточнение вверх их бы уже не вернуло. Замер по рынку:
      // оценка завышает доходность амортизируемых до 11 п.п., но занижает максимум
      // на 0,9 п.п., так что запаса в 3 п.п. хватает с большим излишком.
      const floor = state.filters.minYield - APPROXIMATION_SLACK_PCT;
      state.candidates = rows.filter((r) => r.approxYield >= floor);
      // Графики выплат, загруженные раньше, дают точную доходность сразу — без сети
      // и без мигания оценкой, которая тут же сменилась бы настоящей цифрой.
      for (const candidate of state.candidates) {
        const facts = state.facts.get(candidate.secid);
        if (facts) {
          candidate.facts = facts;
          candidate.precise = computeFromFacts(candidate, facts);
        }
        candidate.reason = rejectionReason(candidate, state.filters);
      }
      state.newcomers = 0;
      state.loading = false;
      sortCandidates();
      renderList();
      updateStatus();
      updateNotices();
      updateQuoteLabel();
      startAutoRefresh();
    } catch (err) {
      state.loading = false;
      els.status.textContent = `Не удалось загрузить список MOEX: ${err.message}`;
      els.status.classList.add('error');
    }
  }

  els.apply.addEventListener('click', () => {
    els.status.classList.remove('error');
    els.filters.open = false;
    run();
  });

  els.reset.addEventListener('click', () => {
    writeFilters(DEFAULT_FILTERS);
    updateFiltersSummary();
  });

  els.sort.addEventListener('change', () => {
    sortCandidates();
    renderList();
  });

  window.addEventListener('scroll', requestSchedule, { passive: true });
  window.addEventListener('resize', requestSchedule, { passive: true });

  writeFilters(state.filters);
  updateFiltersSummary();

  let started = false;
  return {
    activate() {
      if (started) return;
      started = true;
      els.filters.open = false;
      run();
    },
  };
}
