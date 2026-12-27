'use strict';

const { fetchText } = require('../lib/http');
const { extractTables, toNumber, normalizeDate } = require('../lib/html');

const URL = 'https://www.ccmn.cn/history_data/cjxh.html';

async function fetchForDate(date) {
  const html = await fetchText(URL, { headers: { Referer: 'https://www.ccmn.cn/' } });
  if (!html || !html.includes('1#铜')) throw new Error('长江有色页面结构异常，未找到 1#铜');

  const pageDateMatch = html.match(/日期[：:]\s*(\d{4}-\d{2}-\d{2})/);
  const asOfDate = pageDateMatch ? pageDateMatch[1] : null;
  if (!asOfDate) throw new Error('长江有色页面未识别到报价日期');
  if (asOfDate !== date) {
    const err = new Error(`长江有色页面仅展示最新交易日 ${asOfDate}，无 ${date} 历史查询`);
    err.asOfDate = asOfDate;
    err.dateMismatch = true;
    throw err;
  }

  const tables = extractTables(html);
  for (const t of tables) {
    for (const row of t.rows) {
      // 表格列：序号 | 品名 | 最低价 | 最高价 | 均价 | 涨跌 | 日期 | 备注
      const name = row.find(c => c.replace(/\s/g, '') === '1#铜');
      if (!name) continue;
      const at = row.indexOf(name);
      const low = toNumber(row[at + 1]);
      const high = toNumber(row[at + 2]);
      const avg = toNumber(row[at + 3]);
      if (!Number.isFinite(avg) || avg <= 0) continue;
      if (!(low < high && avg >= low && avg <= high)) continue;
      return {
        asOfDate,
        values: { ccmn_cu: avg },
        details: `长江现货 1#铜 最低 ${low} / 最高 ${high} / 均价 ${avg}`
      };
    }
  }
  throw new Error('长江有色页面未解析到 1#铜 报价行');
}

module.exports = { id: 'ccmn', fetchForDate };
