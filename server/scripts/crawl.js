'use strict';

/** 手动抓取： node server/scripts/crawl.js [YYYY-MM-DD] [--json] */
const { runCrawl, targetDateNow } = require('../crawler');
const store = require('../lib/store');

(async () => {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const dateArg = args.find(a => /^\d{4}-\d{2}-\d{2}$/.test(a));
  const date = dateArg || targetDateNow();
  store.load();
  const log = await runCrawl({ date, trigger: 'cli' });
  if (asJson) {
    console.log(JSON.stringify(log, null, 2));
  } else {
    console.log(`抓取日期：${date}    结果：${log.outcome}`);
    console.log(log.note);
    console.log('--- 来源状态 ---');
    for (const s of log.sources) {
      console.log(`${s.name.padEnd(18, ' ')} ${s.status.padEnd(14, ' ')} ${s.fieldsFetched}/${s.expected}  ${s.message}`);
    }
    console.log('--- 仍缺失字段 ---');
    if (!log.missing.length) console.log('（无）');
    for (const m of log.missing) console.log(`- ${m.key}: ${m.reason}`);
  }
})().catch(e => { console.error('抓取失败：', e.message); process.exit(1); });
