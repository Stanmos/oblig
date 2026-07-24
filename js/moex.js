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
