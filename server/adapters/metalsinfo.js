'use strict';

const { fetchText } = require('../lib/http');
const { extractTables, textOf, toNumber } = require('../lib/html');

const ORIGIN = 'https://www.metalsinfo.com';
const LIST_URL = `${ORIGIN}/news/list2_pid_42.html`; // 现货行情列表，?page=N 翻页
const MAX_PAGES = 4;

const TARGETS = [
  { key: 'base', label: '上海有色基本金属现货报价', fields: ['smm_cu', 'smm_ni', 'smm_zn', 'smm_sn'] },
  { key: 'pm', label: '上海有色贵金属现货报价', fields: ['smm_pt', 'smm_pd_imp'] }
];

function normName(s) { return String(s || '').replace(/[\s（）()]/g, ''); }

function findTableByHeaders(html, required) {
  for (const t of extractTables(html)) {
    for (let i = 0; i < Math.min(t.rows.length, 6); i++) {
      const r = t.rows[i];
      if (required.every(h => r.some(c => c.includes(h)))) return { header: r, headerIndex: i, rows: t.rows };
    }
  }
  return null;
}

/** 解析报价表：返回 { values, notes }；只接受 最低价 ≤ 均价 ≤ 最高价 的行 */
function extractQuote(html, matchers) {
  const t = findTableByHeaders(html, ['品名', '均价']);
  if (!t) return null;
  const h = t.header;
  const colName = h.findIndex(c => c.includes('品名'));
  const colLow = h.findIndex(c => c.includes('最低价'));
  const colHigh = h.findIndex(c => c.includes('最高价'));
  const colAvg = h.findIndex(c => c.includes('均价'));
  const out = {}, notes = [];
  const lookup = {};
  for (const [k, v] of Object.entries(matchers)) lookup[normName(k)] = v;
  for (const row of t.rows.slice(t.headerIndex + 1)) {
    const rawName = row[colName];
    const key = lookup[normName(rawName)];
    if (!key) continue;
    const low = toNumber(row[colLow]), high = toNumber(row[colHigh]), avg = toNumber(row[colAvg]);
    if (![low, high, avg].every(Number.isFinite) || avg <= 0) continue;
    if (!(low <= avg && avg <= high)) continue;
    out[key] = avg;
    notes.push(`${rawName} 均价 ${avg}`);
  }
  return Object.keys(out).length ? { values: out, notes } : null;
}

function parseList(html) {
  const items = [];
  const re = /href=['"](\/news\/display_pid_42-news_id_\d+\.html)['"][^>]*?title\s*=\s*['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(html))) {
    items.push({ url: ORIGIN + m[1], title: m[2].replace(/\s+/g, ' ').trim() });
  }
  return items;
}

async function fetchForDate(date) {
  const found = {};      // key -> { url, title }
  let newestDate = null; // 列表中最新的日期，用于日期不符时给出可读提示

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = page === 1 ? LIST_URL : `${LIST_URL}?page=${page}`;
    const html = await fetchText(url, { headers: { Referer: ORIGIN + '/' } });
    const items = parseList(html);
    if (!items.length) break;
    for (const it of items) {
      const dm = it.title.match(/(\d{4}-\d{2}-\d{2})/);
      if (!dm) continue;
      if (!newestDate || dm[1] > newestDate) newestDate = dm[1];
      for (const t of TARGETS) {
        if (found[t.key]) continue;
        if (it.title.includes(t.label) && dm[1] === date && !it.title.includes('最新')) found[t.key] = it;
      }
    }
    if (found.base && found.pm) break;
  }

  if (!found.base && !found.pm) {
    const err = new Error(`中金网现货行情列表（前 ${MAX_PAGES} 页）未找到 ${date} 的上海有色基本金属/贵金属报价文章`);
    err.asOfDate = newestDate;
    if (newestDate && newestDate !== date) err.dateMismatch = true;
    throw err;
  }

  const values = {}, details = [], missing = [];
  for (const t of TARGETS) {
    const link = found[t.key];
    if (!link) { missing.push(`${t.label}（列表前 ${MAX_PAGES} 页未收录）`); continue; }
    const html = await fetchText(link.url, { headers: { Referer: LIST_URL } });
    const plain = textOf(html);
    const titleMatch = plain.match(new RegExp(t.label + '（(\\d{4}-\\d{2}-\\d{2})'));
    if (!titleMatch || titleMatch[1] !== date) {
      throw new Error(`文章《${link.title}》日期与目标 ${date} 不一致`);
    }
    if (t.key === 'base') {
      const r = extractQuote(html, { '1#电解铜': 'smm_cu', '1#电解镍': 'smm_ni', '1#锌锭': 'smm_zn', '1#锡': 'smm_sn' });
      if (!r) { missing.push('基本金属报价表未解析出字段'); continue; }
      Object.assign(values, r.values);
      details.push(`基本金属：${r.notes.join('，')}`);
    } else {
      const r = extractQuote(html, { '铂99.95%(元/克)': 'smm_pt', '钯99.95%(元/克)': 'smm_pd_imp' });
      if (!r) { missing.push('贵金属报价表未解析出字段'); continue; }
      Object.assign(values, r.values);
      details.push(`贵金属：${r.notes.join('，')}`);
    }
  }

  return {
    asOfDate: date,
    values,
    details: details.join('；') + (missing.length ? `；未取到：${missing.join('、')}` : ''),
    partialNote: missing.length ? missing.join('、') : ''
  };
}

module.exports = { id: 'metalsinfo', fetchForDate };
