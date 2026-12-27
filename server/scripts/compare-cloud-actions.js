'use strict';

/**
 * 把模拟器里采集到的云端 metals 返回（阶段 1 实测文件 docs/phase1/cloud-actions-*.json）
 * 与本机 server/lib/stats.js（读取 data/*.json）的结果逐项深比较。
 *
 * 用法：node server/scripts/compare-cloud-actions.js [cloud-actions.json]
 * 退出码 0 表示全部一致；任一不一致打印 FAIL 并以 1 退出。
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..');
const localStats = require('../lib/stats');
const localStore = require('../lib/store');
const { FIELDS, GROUPS } = require('../config/fields');

const file = process.argv[2] || path.join(ROOT, 'docs', 'phase1', 'cloud-actions-2026-12-18.json');
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const out = raw.out || raw;
const calls = out.calls || {};
const adminsFile = path.join(ROOT, 'server', 'cloud', 'admins.json');
const admins = fs.existsSync(adminsFile) ? (JSON.parse(fs.readFileSync(adminsFile, 'utf8')).adminOpenids || []) : [];

let failed = 0;
let passed = 0;
function ok(name, detail) {
  passed++;
  console.log(`PASS  ${name}${detail ? ' · ' + detail : ''}`);
}
function fail(name, err) {
  failed++;
  console.log(`FAIL  ${name} · ${String((err && err.message) || err).slice(0, 500)}`);
}
function check(name, fn) {
  try { const detail = fn(); ok(name, detail); } catch (e) { fail(name, e); }
}
function dataOf(tag) {
  const c = calls[tag];
  assert.ok(c, `缺少调用记录 ${tag}`);
  assert.ok(c.result, `${tag} 没有返回信封：${JSON.stringify(c.callError || c).slice(0, 200)}`);
  return c.result;
}
function expectOk(tag) {
  const r = dataOf(tag);
  assert.strictEqual(r.ok, true, `${tag} 应成功：${JSON.stringify(r).slice(0, 300)}`);
  return r.data;
}
function expectFail(tag, code) {
  const r = dataOf(tag);
  assert.strictEqual(r.ok, false, `${tag} 应失败但返回成功`);
  assert.strictEqual(r.code, code, `${tag} 错误码应为 ${code}，实际 ${r.code}`);
  return r;
}

console.log(`比对文件：${path.relative(ROOT, file)}（tag=${raw.tag || out.tag || '-'}，开始 ${out.startedAt || '-'}，结束 ${out.finishedAt || '-'}）`);

/* 0. 基础信息 */
check('whoami', () => {
  const d = expectOk('whoami');
  assert.strictEqual(d.env, 'extreme-tahr-d0gi3zxn28431bef2');
  assert.ok(admins.includes(d.openid), `openid ${d.openid} 不在管理员名单`);
  assert.strictEqual(d.isAdmin, true);
  return `openid=${d.openid} isAdmin=true`;
});
check('health', () => {
  const d = expectOk('health');
  assert.strictEqual(d.db, 'ok');
  assert.strictEqual(d.env, 'extreme-tahr-d0gi3zxn28431bef2');
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(d.today));
  return `db=ok today=${d.today}`;
});
check('setup 幂等（云表 metals_docs）', () => {
  const a = expectOk('setup');
  const b = expectOk('setupAgain');
  assert.deepStrictEqual(a.failed, []);
  assert.deepStrictEqual(b.failed, []);
  assert.deepStrictEqual(a.collections, ['snapshots', 'logs', 'status', 'locks']);
  return `第一次 created=[${a.created}] existing=[${a.existing}]；第二次 created=[${b.created}] existing=[${b.existing}]`;
});
check('migrate 幂等', () => {
  const m1 = expectOk('migrate');
  const m2 = expectOk('migrateAgain');
  const snapCount = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'snapshots.json'), 'utf8'))).length;
  const logCount = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'logs.json'), 'utf8')).length;
  // 二次调用必须全部 skipped（首次可能因重复触发已导入）
  assert.strictEqual(m2.snapshots.added, 0);
  assert.strictEqual(m2.snapshots.skipped, snapCount);
  assert.strictEqual(m2.logs.added, 0);
  assert.strictEqual(m2.logs.skipped, Math.min(logCount, 200));
  assert.strictEqual(m2.status, 'skipped');
  return `首次 ${JSON.stringify({ snaps: m1.snapshots.added, logs: m1.logs.added, status: m1.status })}；二次全部 skipped（快照 ${m2.snapshots.skipped}、日志 ${m2.logs.skipped}）`;
});

/* 1. 读接口与本地逐项深比较 */
check('snapshots 一致', () => {
  const cloud = expectOk('snapshots');
  const local = localStats.listSnapshots();
  assert.deepStrictEqual(cloud, local);
  return `${cloud.list.length} 条快照：${cloud.list.map(s => `${s.date}(${s.filled}/${s.total},${s.status})`).join(' ')}`;
});
check('overview（缺省最新）一致', () => {
  const d = expectOk('overviewLatest');
  assert.deepStrictEqual(d, localStats.overview());
  const m = d.summary || {};
  return `${d.date} 星期${m.weekday || '-'} ${m.filled}/${m.total} 涨${m.up} 跌${m.down} 平${m.flat}（缺失 ${m.missing}，可比 ${m.compared}，共 ${m.snapshotCount} 期快照）`;
});
check('overview 2026-12-01 一致', () => {
  const d = expectOk('overview1201');
  assert.deepStrictEqual(d, localStats.overview('2026-12-01'));
  const m = d.summary || {};
  return `${d.date} 星期${m.weekday || '-'} ${m.filled}/${m.total} status=${m.status}（样例基准日，与本地一致）`;
});
check('overview 2026-12-17 一致', () => {
  const d = expectOk('overview1217');
  assert.deepStrictEqual(d, localStats.overview('2026-12-17'));
  const m = d.summary || {};
  return `${d.date} 星期${m.weekday || '-'} ${m.filled}/${m.total}（partial）与本地一致`;
});
check('compare 2026-12-01 → 2026-12-17 一致', () => {
  const d = expectOk('compare');
  const local = localStats.compare('2026-12-01', '2026-12-17');
  assert.deepStrictEqual(d, local);
  return `a=${d.a && (d.a.date || d.a)} b=${d.b && (d.b.date || d.b)}，与本地 ${Object.keys(local).length} 个顶层字段完全一致`;
});
let fsp = 0;
const fieldKeys = Array.isArray(FIELDS) ? FIELDS.map(f => f.key) : Object.keys(FIELDS);
fieldKeys.forEach((key) => {
  try {
    assert.deepStrictEqual(expectOk('fieldStats_' + key), localStats.fieldStats(key));
    fsp++;
  } catch (e) {
    fail('fieldStats ' + key, e);
  }
});
if (fsp === fieldKeys.length) ok('25 个字段 fieldStats 逐项一致', `${fsp}/${fieldKeys.length}（含极值/均值/缺失日期/三位小数）`);

check('meta 一致', () => {
  const d = expectOk('meta');
  assert.deepStrictEqual(d.fields, FIELDS);
  assert.deepStrictEqual(d.groups, GROUPS);
  assert.deepStrictEqual(d.sources, localStats.sourceList());
  assert.deepStrictEqual(d.scheduler, localStore.getStatus().scheduler || null);
  return `字段 ${FIELDS.length} / 分组 ${GROUPS.length} / 来源 ${d.sources.length}`;
});
check('status 一致', () => {
  const d = expectOk('status');
  const localStatus = localStore.getStatus();
  assert.deepStrictEqual(d.sources, localStats.sourceList());
  assert.strictEqual(d.lastRunAt, localStatus.lastRunAt);
  assert.deepStrictEqual(d.scheduler, localStatus.scheduler);
  assert.strictEqual(d.canCrawl, true, '管理员调用 canCrawl 应为 true');
  const localLogs = localStore.getLogs(10);
  assert.strictEqual(d.logs.length, localLogs.length, `日志条数 云端 ${d.logs.length} / 本地 ${localLogs.length}`);
  assert.deepStrictEqual(d.logs.map(l => l.id), localLogs.map(l => l.id), '日志顺序/ID 不一致');
  assert.deepStrictEqual(d.logs, localLogs, '日志内容不一致');
  return `来源 ${d.sources.length} / 日志 ${d.logs.length} 条倒序 / canCrawl=true`;
});

/* 2. 错误用例 */
check('错误用例（参数校验 / 不存在 / 未启用动作）', () => {
  expectFail('overviewBadDate', 'BAD_REQUEST');
  expectFail('overviewMissing', 'NOT_FOUND');
  expectFail('compareMissing', 'NOT_FOUND');
  expectFail('fieldStatsBad', 'NOT_FOUND');
  expectFail('unknown', 'UNKNOWN_ACTION');
  expectFail('crawl', 'NOT_IMPLEMENTED');
  expectFail('timerEvent', 'NOT_IMPLEMENTED');
  return 'BAD_REQUEST / NOT_FOUND / UNKNOWN_ACTION / NOT_IMPLEMENTED 均符合预期';
});

const times = Object.values(calls).map(c => c.ms || 0).filter(Boolean);
console.log('');
console.log(`汇总：通过 ${passed} 项，失败 ${failed} 项；共 ${Object.keys(calls).length} 次调用，耗时 平均 ${Math.round(times.reduce((a, b) => a + b, 0) / Math.max(times.length, 1))}ms / 最大 ${Math.max(...times)}ms`);
process.exit(failed ? 1 : 0);
