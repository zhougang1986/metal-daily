'use strict';

/**
 * GitHub Actions 定时抓取入口（零外部依赖，复用已实测的 server/crawler.js）。
 *  - 读取 data/ 中既有快照
 *  - 抓取目标交易日 5 个公开来源
 *  - 失败/无数据时只更新状态与日志，绝不覆盖或清空已有快照
 *  - 成功后调用 build.js 重建 web/data/metals.json 与 metals.js
 *
 * 用法：node web/scripts/daily-crawl.js [--date YYYY-MM-DD] [--trigger schedule|manual]
 */

const path = require('path');
const { execFileSync } = require('child_process');
const store = require('../../server/lib/store');
const { runCrawl, targetDateNow } = require('../../server/crawler');

const ROOT = path.resolve(__dirname, '..', '..');
const args = process.argv.slice(2);
const dateIdx = args.indexOf('--date');
const triggerIdx = args.indexOf('--trigger');
const date = dateIdx > -1 ? args[dateIdx + 1] : targetDateNow();
const trigger = triggerIdx > -1 ? args[triggerIdx + 1] : 'schedule';

(async () => {
  store.load();
  const log = await runCrawl({ date, trigger });
  console.log(`[daily-crawl] ${date} / ${trigger} -> ${log.outcome}: ${log.note}`);
  for (const s of log.sources || []) {
    console.log(`  - ${s.name}: ${s.status} ${s.fieldsFetched}/${s.expected} ${s.message || ''}`);
  }
  execFileSync(process.execPath, [path.join(ROOT, 'web/scripts/build.js')], { cwd: ROOT, stdio: 'inherit' });
  console.log('[daily-crawl] 静态数据已重建');
})().catch(e => {
  // 抓取异常不破坏既有快照，也不让每日任务变成红色噪音；用 warning 提示管理员查看
  console.log('::warning::[daily-crawl] ' + (e && e.message ? e.message : String(e)));
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'web/scripts/build.js')], { cwd: ROOT, stdio: 'inherit' });
  } catch (_) { /* 保留上一版数据 */ }
  process.exit(0);
});
