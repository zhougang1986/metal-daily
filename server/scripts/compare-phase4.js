'use strict';

/**
 * 阶段 4 跨端一致性核对：把模拟器采集的云端 metals 返回（docs/phase4/01-cloud-actions.json）
 * 与本地 server/lib/stats.js + lib/store.js（读取 data/*.json）的结果逐项深比较。
 *
 * 用法：node server/scripts/compare-phase4.js [cloud-actions.json]
 * 退出码 0 表示全部一致；任一不一致打印 FAIL 并以 1 退出。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..');
const localStats = require('../lib/stats');
const localStore = require('../lib/store');
const { FIELDS, GROUPS } = require('../config/fields');

const file = process.argv[2] || path.join(ROOT, 'docs', 'phase4', '01-cloud-actions.json');
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const out = raw.out || raw;
const calls = out.calls || {};
const adminsFile = path.join(ROOT, 'server', 'cloud', 'admins.json');
const admins = fs.existsSync(adminsFile)
  ? (JSON.parse(fs.readFileSync(adminsFile, 'utf8')).adminOpenids || []) : [];

let failed = 0;
let passed = 0;
function ok(name, detail) { passed++; console.log(`PASS  ${name}${detail ? ' · ' + detail : ''}`); }
function fail(name, err) { failed++; console.log(`FAIL  ${name} · ${String((err && err.message) || err).slice(0, 500)}`); }
function check(name, fn) { try { ok(name, fn()); } catch (e) { fail(name, e); } }
function envelope(tag) {
  const c = calls[tag];
  assert.ok(c, `缺少调用记录 ${tag}`);
  assert.ok(c.result, `${tag} 没有返回信封：${JSON.stringify(c.callError || c).slice(0, 200)}`);
  return c.result;
}
function expectOk(tag) {
  const r = envelope(tag);
  assert.strictEqual(r.ok, true, `${tag} 应成功：${JSON.stringify(r).slice(0, 300)}`);
  return r.data;
}
function expectFail(tag, code) {
  const r = envelope(tag);
  assert.strictEqual(r.ok, false, `${tag} 应失败但返回成功`);
  assert.strictEqual(r.code, code, `${tag} 错误码应为 ${code}，实际 ${r.code}`);
  assert.ok(r.error, `${tag} 缺少 error 文案`);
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
check('meta 一致', () => {
  const d = expectOk('meta');
  assert.deepStrictEqual(d.fields, FIELDS);
  assert.deepStrictEqual(d.groups, GROUPS);
  assert.deepStrictEqual(d.sources, localStats.sourceList());
  assert.deepStrictEqual(d.scheduler, localStore.getStatus().scheduler || null);
  return `字段 ${FIELDS.length} / 分组 ${GROUPS.length} / 来源 ${d.sources.length} / scheduler 与本地一致`;
});

/* 1. 读接口与本地逐项深比较 */
check('snapshots 一致', () => {
  const cloud = expectOk('snapshots');
  assert.deepStrictEqual(cloud, localStats.listSnapshots());
  return `${cloud.list.length} 条快照：${cloud.list.map(s => `${s.date}(${s.filled}/${s.total},${s.status},${s.origin})`).join(' ')}`;
});
for (const [tag, date] of [
  ['overviewLatest', undefined], ['overview1201', '2026-12-01'],
  ['overview1217', '2026-12-17'], ['overview1218', '2026-12-18']
]) {
  check(`overview ${date || '缺省最新'} 一致`, () => {
    const d = expectOk(tag);
    assert.deepStrictEqual(d, localStats.overview(date));
    const m = d.summary || {};
    return `${d.date} 星期${m.weekday || '-'} ${m.filled}/${m.total} 涨${m.up} 跌${m.down} 平${m.flat}（缺失 ${m.missing}，可比 ${m.compared}，共 ${m.snapshotCount} 期）`;
  });
}
check('compare 2026-12-01 → 2026-12-17 一致', () => {
  const d = expectOk('compare');
  assert.deepStrictEqual(d, localStats.compare('2026-12-01', '2026-12-17'));
  return `a=${d.a && (d.a.date || d.a)} b=${d.b && (d.b.date || d.b)} 与本地逐项一致`;
});
check('compare 2026-12-17 → 2026-12-18 一致', () => {
  const d = expectOk('compareLatest');
  assert.deepStrictEqual(d, localStats.compare('2026-12-17', '2026-12-18'));
  return `a=${d.a && (d.a.date || d.a)} b=${d.b && (d.b.date || d.b)} 与本地逐项一致`;
});
const fieldKeys = Array.isArray(FIELDS) ? FIELDS.map(f => f.key) : Object.keys(FIELDS);
let fsp = 0;
for (const key of fieldKeys) {
  try { assert.deepStrictEqual(expectOk('fieldStats_' + key), localStats.fieldStats(key)); fsp++; }
  catch (e) { fail('fieldStats ' + key, e); }
}
if (fsp === fieldKeys.length) ok('25 个字段 fieldStats 逐项一致', `${fsp}/${fieldKeys.length}（含极值/均值/缺失日期/三位小数）`);

/* 2. 状态与全量日志（阶段 4 以云端为准对齐后的核对） */
check('status 一致', () => {
  const d = expectOk('status');
  const localStatus = localStore.getStatus();
  assert.deepStrictEqual(d.sources, localStats.sourceList());
  assert.strictEqual(d.lastRunAt, localStatus.lastRunAt);
  assert.deepStrictEqual(d.scheduler, localStatus.scheduler);
  assert.strictEqual(d.canCrawl, true, '管理员调用 canCrawl 应为 true');
  const localLogs = localStore.getLogs(10);
  assert.strictEqual(d.logs.length, localLogs.length, `日志条数 云端 ${d.logs.length} / 本地 ${localLogs.length}`);
  assert.deepStrictEqual(d.logs, localLogs, '最近 10 条日志内容不一致');
  return `来源 ${d.sources.length} / 日志 ${d.logs.length} 条倒序 / canCrawl=true / lastRunAt=${d.lastRunAt}`;
});
check('logs 全量导出一致', () => {
  const d = expectOk('logs');
  assert.strictEqual(d.total, d.list.length, 'total 与 list 长度不一致');
  const local = localStore.getLogs(500);
  assert.strictEqual(d.total, local.length, `全量日志条数 云端 ${d.total} / 本地 ${local.length}`);
  assert.deepStrictEqual(d.list, local, '全量日志内容/顺序不一致');
  return `云端 ${d.total} 条 = 本地 ${local.length} 条（按 startedAt 倒序，逐项一致）`;
});

/* 3. 错误用例 */
check('错误用例（参数校验 / 不存在 / 权限）', () => {
  expectFail('overviewBadDate', 'BAD_REQUEST');
  expectFail('overviewMissing', 'NOT_FOUND');
  expectFail('compareMissing', 'NOT_FOUND');
  expectFail('fieldStatsBad', 'NOT_FOUND');
  expectFail('unknown', 'UNKNOWN_ACTION');
  expectFail('forgedTimer', 'FORBIDDEN');
  return 'BAD_REQUEST / NOT_FOUND ×3 / UNKNOWN_ACTION / FORBIDDEN 均符合预期';
});

const times = Object.values(calls).map(c => c.ms || 0).filter(Boolean);
console.log('');
console.log(`汇总：通过 ${passed} 项，失败 ${failed} 项；共 ${Object.keys(calls).length} 次调用，耗时 平均 ${Math.round(times.reduce((a, b) => a + b, 0) / Math.max(times.length, 1))}ms / 最大 ${Math.max(...times)}ms`);
process.exit(failed ? 1 : 0);
