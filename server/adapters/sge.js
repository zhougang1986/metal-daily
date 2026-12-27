'use strict';

const { fetchText } = require('../lib/http');
const { extractTables, toNumber, normalizeDate } = require('../lib/html');

const BASE = 'https://www.sge.com.cn/sjzx/quotation_daily_new';

function findHeader(table) {
  for (let r = 0; r < table.rows.length; r++) {
    const row = table.rows[r];
    if (!row.some(c => c.includes('日期'))) continue;
    const col = (name) => row.findIndex(c => c.includes(name));
    return {
      rowIndex: r,
      date: col('日期'),
      inst: col('合约'),
      close: col('收盘价'),
      weighted: col('加权平均价'),
      high: col('最高价'),
      low: col('最低价')
    };
  }
  return null;
}

async function fetchForDate(date) {
  const url = `${BASE}?start_date=${date}&end_date=${date}&inst_ids=Au99.99%2CAu99.95`;
  const html = await fetchText(url, { headers: { Referer: 'https://www.sge.com.cn/sjzx/mrhq_data' } });
  const tables = extractTables(html);
  if (!tables.length) throw new Error('上金所页面未包含行情表格');

  const out = {};
  const seen = [];
  for (const table of tables) {
    const h = findHeader(table);
    if (!h || h.weighted < 0) continue;
    for (let i = h.rowIndex + 1; i < table.rows.length; i++) {
      const row = table.rows[i];
      const d = normalizeDate(row[h.date]);
      if (!d) continue;
      seen.push(d);
      if (d !== date) continue;
      const inst = row[h.inst];
      const w = toNumber(row[h.weighted]);
      if (!Number.isFinite(w) || w <= 0) continue;
      if (inst === 'Au99.95') out.sge_au9995 = w;
      if (inst === 'Au99.99') out.sge_au9999 = w;
    }
  }
  if (!Object.keys(out).length) {
    if (seen.length && !seen.includes(date)) throw new Error(`上金所页面返回日期为 ${seen[0]}，与目标 ${date} 不一致`);
    throw new Error('上金所页面未返回 Au99.95 / Au99.99 加权平均价（可能非交易日或尚未发布）');
  }
  return {
    asOfDate: date,
    values: out,
    details: `Au99.95 加权平均价 ${out.sge_au9995 ?? '—'}，Au99.99 加权平均价 ${out.sge_au9999 ?? '—'}`
  };
}

module.exports = { id: 'sge', fetchForDate };
