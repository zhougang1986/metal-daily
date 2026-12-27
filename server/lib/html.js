'use strict';

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

function cellText(html) {
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

/** 提取页面中所有 <table> 为二维数组（每个单元格已去标签） */
function extractTables(html) {
  const tables = [];
  const tableRe = /<table[\s\S]*?<\/table>/gi;
  let tm;
  while ((tm = tableRe.exec(html))) {
    const rows = [];
    const trRe = /<tr[\s\S]*?<\/tr>/gi;
    let rm;
    while ((rm = trRe.exec(tm[0]))) {
      const cells = [];
      const tdRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let cm;
      while ((cm = tdRe.exec(rm[0]))) cells.push(cellText(cm[1]));
      if (cells.length) rows.push(cells);
    }
    if (rows.length) tables.push({ rows });
  }
  return tables;
}

function textOf(html) {
  return cellText(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  );
}

/** "95,610" / "9.552" / "+1.00" / "b3000" -> number（b/c 升贴水不在此处理） */
function toNumber(s) {
  if (typeof s === 'number') return s;
  const t = String(s == null ? '' : s).replace(/,/g, '').replace(/\s+/g, '').replace(/^\+/, '');
  if (!/^-?\d+(\.\d+)?$/.test(t)) return NaN;
  return Number(t);
}

function ymd(date) { return date.replace(/-/g, ''); }

function normalizeDate(s) {
  const m = String(s || '').match(/(\d{4})[-/年.]?(\d{1,2})[-/月.]?(\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}

module.exports = { cellText, textOf, extractTables, toNumber, ymd, normalizeDate, decodeEntities };
