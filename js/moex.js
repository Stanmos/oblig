const ISS_BASE = 'https://iss.moex.com/iss';

function blockToObjects(block) {
  if (!block || !block.columns || !block.data) return [];
  const cols = block.columns;
  return block.data.map((row) => {
    const obj = {};
    cols.forEach((c, i) => { obj[c] = row[i]; });
    return obj;
  });
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`MOEX ответил ${res.status}`);
  return res.json();
}

const BOND_TYPES = new Set([
  'exchange_bond', 'ofz_bond', 'corporate_bond', 'municipal_bond',
  'subfederal_bond', 'exchange_ppif_bond', 'cb_bond',
]);

export async function searchBonds(query) {
  const q = query.trim();
  if (!q) return [];
  const url = `${ISS_BASE}/securities.json?iss.meta=off&limit=20&q=${encodeURIComponent(q)}`;
  const json = await fetchJson(url);
  const rows = blockToObjects(json.securities);
  return rows.filter((r) => BOND_TYPES.has(r.type) || r.group === 'stock_bonds');
}

export async function fetchBondSecurity(secid) {
  const url = `${ISS_BASE}/engines/stock/markets/bonds/securities/${encodeURIComponent(secid)}.json?iss.meta=off`;
  const json = await fetchJson(url);
  const secRows = blockToObjects(json.securities);
  const mdRows = blockToObjects(json.marketdata);
  if (secRows.length === 0) return null;
  const security = secRows.find((r) => r.STATUS === 'A') || secRows[0];
  const marketdata = mdRows.find((r) => r.BOARDID === security.BOARDID) || mdRows[0] || {};
  return { security, marketdata };
}

/**
 * Весь торгуемый рынок облигаций одним запросом. `marketprice_board=1` оставляет
 * по одной строке на бумагу — с основного режима торгов, а не по каждой доске.
 */
export async function fetchBondUniverse() {
  const url = `${ISS_BASE}/engines/stock/markets/bonds/securities.json?iss.meta=off&iss.only=securities,marketdata&marketprice_board=1`;
  const json = await fetchJson(url);
  const marketdata = new Map();
  for (const r of blockToObjects(json.marketdata)) {
    marketdata.set(`${r.SECID}|${r.BOARDID}`, r);
  }
  return blockToObjects(json.securities).map((s) => ({
    ...s,
    md: marketdata.get(`${s.SECID}|${s.BOARDID}`) || {},
  }));
}

/**
 * Только котировки, без описаний выпусков и с обрезанными колонками: 0,2 МБ против
 * 3 МБ полного списка. Этого хватает, чтобы пересчитать доходности по свежим ценам.
 */
export async function fetchBondMarketdata() {
  const columns = 'SECID,BOARDID,LAST,WAPRICE,NUMTRADES,VALTODAY,UPDATETIME';
  const url = `${ISS_BASE}/engines/stock/markets/bonds/securities.json?iss.meta=off&iss.only=marketdata&marketprice_board=1&marketdata.columns=${columns}`;
  const json = await fetchJson(url);
  const byKey = new Map();
  for (const r of blockToObjects(json.marketdata)) {
    byKey.set(`${r.SECID}|${r.BOARDID}`, r);
  }
  return byKey;
}

/**
 * Карточка выпуска: здесь живут флаги, которых нет в списке рынка —
 * доступность для неквалифицированных инвесторов, дефолт, тип эмитента.
 */
export async function fetchSecurityDescription(secid) {
  const url = `${ISS_BASE}/securities/${encodeURIComponent(secid)}.json?iss.meta=off&iss.only=description`;
  const json = await fetchJson(url);
  const out = {};
  for (const row of blockToObjects(json.description)) out[row.name] = row.value;
  return out;
}

export async function fetchBondization(secid) {
  const url = `${ISS_BASE}/securities/${encodeURIComponent(secid)}/bondization.json?iss.meta=off&limit=unlimited`;
  const json = await fetchJson(url);
  const coupons = blockToObjects(json.coupons)
    .map((c) => ({
      date: c.coupondate,
      startdate: c.startdate,
      value: c.value === null || c.value === undefined ? null : Number(c.value),
    }))
    .filter((c) => c.date)
    .sort((a, b) => a.date.localeCompare(b.date));
  const amortizations = blockToObjects(json.amortizations)
    .map((a) => ({
      date: a.amortdate,
      value: a.value === null || a.value === undefined ? null : Number(a.value),
      source: a.data_source,
    }))
    .filter((a) => a.date)
    .sort((a, b) => a.date.localeCompare(b.date));
  const offers = blockToObjects(json.offers)
    .map((o) => ({
      date: o.offerdate,
      price: o.price === null || o.price === undefined ? null : Number(o.price),
      type: o.offertype,
    }))
    .filter((o) => o.date)
    .sort((a, b) => a.date.localeCompare(b.date));
  return { coupons, amortizations, offers };
}
