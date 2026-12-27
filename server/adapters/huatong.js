'use strict';

const { fetchText } = require('../lib/http');
const { extractTables, toNumber, normalizeDate } = require('../lib/html');

const SILVER_URL = 'https://www.ebaiyin.com/hangqing/list_ht.html';
const PM_URL = 'https://www.ebaiyin.com/hangqing/list_htgjs.html';

function findRows(html, headers, rowMatch) {
  for (const t of extractTables(html)) {
    for (let i = 0; i < Math.min(t.rows.length, 8); i++) {
      const h = t.rows[i];
      if (!headers.every(x => h.some(c => c.includes(x)))) continue;
      const col = (name) => h.findIndex(c => c.includes(name));
      const idx = { name: col('名称'), spec: col('规格'), time: col('更新时间') };
      const out = [];
      for (const row of t.rows.slice(i + 1)) {
        if (!rowMatch(row, idx, col)) continue;
        out.push({ row, col });
      }
      if (out.length) return out;
    }
  }
  return null;
}

async function fetchForDate(date) {
  const [silverHtml, pmHtml] = await Promise.all([
    fetchText(SILVER_URL, { headers: { Referer: 'https://www.ebaiyin.com/' } }),
    fetchText(PM_URL, { headers: { Referer: 'https://www.ebaiyin.com/' } })
  ]);

  const values = {}, details = [];
  let asOfDate = null;

  // 华通白银：白银 国标三号 -> 结算价
  const silverRows = findRows(silverHtml, ['定盘价', '结算价', '名称', '规格'], (row, idx) => {
    const spec = String(row[idx.spec] || '');
    return String(row[idx.name] || '').includes('白银') && /三号|3#|3号/.test(spec);
  });
  if (silverRows) {
    for (const { row, col } of silverRows) {
      const settle = toNumber(row[col('结算价')]);
      const fix = toNumber(row[col('定盘价')]);
      const d = normalizeDate(row[col('更新时间')]);
      if (d) asOfDate = d;
      if (Number.isFinite(settle) && settle > 0) {
        values.ht_ag3 = settle;
        details.push(`华通白银 国标三号 结算价 ${settle}（定盘价 ${fix}）`);
      }
    }
  }

  // 华通贵金属：钯粉 99.95% -> 今日均价
  const pmRows = findRows(pmHtml, ['今日均价', '名称', '规格'], (row, idx) => {
    return String(row[idx.name] || '').includes('钯粉');
  });
  if (pmRows) {
    for (const { row, col } of pmRows) {
      const name = row[col('名称')], spec = String(row[col('规格')] || '');
      const avg = toNumber(row[col('今日均价')]);
      const low = toNumber(row[col('最低价')]);
      const high = toNumber(row[col('最高价')]);
      const d = normalizeDate(row[col('更新时间')]);
      if (d && !asOfDate) asOfDate = d;
      if (!/99\.95/.test(spec)) continue;
      if (![avg, low, high].every(Number.isFinite) || !(low <= avg && avg <= high)) continue;
      values.ht_pd_powder = avg;
      if (d && d !== asOfDate) {
        const err = new Error(`华通贵金属日期 ${d} 与华通白银日期 ${asOfDate} 不一致`);
        err.dateMismatch = true;
        err.asOfDate = d;
        throw err;
      }
      details.push(`华通贵金属 ${name} ${spec} 今日均价 ${avg}（${low}-${high}）`);
    }
  }

  if (asOfDate && asOfDate !== date) {
    const err = new Error(`华通页面仅展示最新交易日 ${asOfDate} 的报价，无 ${date} 历史数据`);
    err.asOfDate = asOfDate;
    err.dateMismatch = true;
    throw err;
  }
  if (!Object.keys(values).length) throw new Error('华通页面未解析到 国标三号白银 / 钯粉 报价');
  return { asOfDate: date, values, details: details.join('；') };
}

module.exports = { id: 'huatong', fetchForDate };
