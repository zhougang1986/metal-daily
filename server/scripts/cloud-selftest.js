'use strict';

/**
 * 阶段 1+2 本地自测（内存假库，不触碰 data/ 与云数据库；抓取用假适配器，不访问网络）：
 *   1) 云数据库存储层（store-cloud）：建集合、迁移幂等、失败保护、日志/状态、互斥锁
 *   2) 云函数 handler 的 action 分派、权限校验与错误信封；读取接口与本地 server/lib/stats.js 逐项一致
 *   3) 阶段 2：手动抓取 crawl（合并/日志/状态/幂等/锁）、失败保护（全失败/日期不符不改历史）、
 *      定时触发（主/补偿、当日已成功跳过、锁占用跳过、异常记录 scheduler.lastOutcome=error）
 *
 * 用法：node server/scripts/cloud-selftest.js
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const localStats = require('../lib/stats');
const localStore = require('../lib/store');
const { createStoreCloud, isNotFoundError, isDuplicateError } = require('../lib/store-cloud');
const { createHandler } = require('../cloud/handler');
const { SOURCES, SOURCE_ORDER } = require('../config/sources');
const { todayShanghai, targetDateNow } = require('../lib/crawl-core');

const results = [];
const ok = (name, detail) => results.push('PASS  ' + name + (detail ? ' · ' + detail : ''));

function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/** 假抓取适配器：为 5 个可用来源返回有效正数（可选抛错 / 日期不符 / 指定数值），不访问网络 */
function makeFakeAdapters(opts = {}) {
  const out = {};
  const base = opts.base != null ? opts.base : 880000;
  for (const id of SOURCE_ORDER) {
    const src = SOURCES[id];
    if (src.access === 'unavailable') continue;
    out[src.adapter] = {
      async fetchForDate(date) {
        if (opts.fail && opts.fail.all) throw new Error('模拟来源异常');
        const asOf = (opts.asOf && opts.asOf[id]) || date;
        const values = {};
        src.fields.forEach((key, i) => {
          values[key] = (opts.values && opts.values[key] != null) ? opts.values[key] : base + i * 10 + (SOURCE_ORDER.indexOf(id) * 3);
        });
        return { asOfDate: asOf, values, details: 'fake:' + id };
      }
    };
  }
  return out;
}

/* ---------------- 内存假云数据库（只实现 store-cloud 用到的 API 子集） ---------------- */
function createFakeDb() {
  const colls = new Map();
  const createdLog = [];

  function must(name) {
    if (!colls.has(name)) {
      const e = new Error(`database collection not exists: ${name}`);
      e.errCode = -502005; e.errMsg = e.message;
      throw e;
    }
    return colls.get(name);
  }

  function sortDocs(arr, order) {
    if (!order) return arr;
    const { field, dir } = order;
    const mul = dir === 'desc' ? -1 : 1;
    return arr.sort((a, b) => {
      const av = a[field], bv = b[field];
      if (av === bv) return 0;
      return (av < bv ? -1 : 1) * mul;
    });
  }

  class Query {
    constructor(name) { this.name = name; this._order = null; this._limit = null; this._skip = 0; }
    orderBy(field, dir) { this._order = { field, dir: dir || 'asc' }; return this; }
    limit(n) { this._limit = n; return this; }
    skip(n) { this._skip = n; return this; }
    async get() {
      const c = must(this.name);
      let arr = Array.from(c.values()).map(clone);
      arr = sortDocs(arr, this._order);
      const start = this._skip || 0;
      const end = this._limit == null ? undefined : start + this._limit;
      return { data: arr.slice(start, end) };
    }
  }

  function makeCollection(name) {
    return {
      doc(id) {
        return {
          async get() {
            const c = must(name);
            if (!c.has(id)) {
              const e = new Error(`document.get:fail document with _id ${id} does not exist`);
              e.errCode = -1; e.errMsg = e.message;
              throw e;
            }
            return { data: clone(c.get(id)) };
          },
          async set({ data }) {
            const c = must(name);
            c.set(id, clone(Object.assign({}, data, { _id: id })));
            return { _id: id };
          },
          async remove() {
            const c = must(name);
            const had = c.delete(id);
            return { stats: { removed: had ? 1 : 0 } };
          }
        };
      },
      async add({ data }) {
        const c = must(name);
        const id = (data && data._id) || `auto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        if (c.has(id)) {
          const e = new Error('E11000 duplicate key error collection: ' + name);
          e.errCode = -11000; e.errMsg = e.message;
          throw e;
        }
        c.set(id, clone(Object.assign({}, data, { _id: id })));
        return { _id: id };
      },
      orderBy(field, dir) { return new Query(name).orderBy(field, dir); },
      limit(n) { return new Query(name).limit(n); },
      skip(n) { return new Query(name).skip(n); },
      async get() { return new Query(name).get(); }
    };
  }

  return {
    createdLog,
    async createCollection(name) {
      if (colls.has(name)) {
        const e = new Error(`collection ${name} already exists`);
        e.errCode = -501001; e.errMsg = e.message;
        throw e;
      }
      colls.set(name, new Map());
      createdLog.push(name);
      return { errMsg: 'createCollection:ok' };
    },
    collection(name) { return makeCollection(name); },
    _dump(name) {
      return Array.from((colls.get(name) || new Map()).values()).map(clone);
    },
    _has(name) { return colls.has(name); }
  };
}

(async () => {
  const seed = {
    generatedAt: new Date().toISOString(),
    snapshots: require(path.join(ROOT, 'data', 'snapshots.json')),
    logs: require(path.join(ROOT, 'data', 'logs.json')),
    status: require(path.join(ROOT, 'data', 'status.json'))
  };

  const db = createFakeDb();
  const store = createStoreCloud(db);
  const ADMIN = 'o_admin_unit';
  const handler = createHandler({ store, env: 'fake-env', admins: [ADMIN], seed });

  /* 1. 建集合（setup 幂等） */
  const setup1 = await handler.handle({ action: 'setup' }, { openid: '' });
  assert.strictEqual(setup1.ok, true, JSON.stringify(setup1));
  assert.deepStrictEqual(setup1.data.created, ['snapshots', 'logs', 'status', 'locks']);
  const setup2 = await handler.handle({ action: 'setup' }, { openid: '' });
  assert.strictEqual(setup2.ok, true, JSON.stringify(setup2));
  assert.strictEqual(setup2.data.created.length, 0);
  assert.deepStrictEqual(setup2.data.existing, ['snapshots', 'logs', 'status', 'locks']);
  ok('setup 建集合幂等', '首次创建 4 个集合，第二次全部识别为已存在');

  /* 2. 迁移：首次导入全部，重复执行全部跳过 */
  const mig1 = await handler.handle({ action: 'migrate' }, { openid: '' });
  assert.strictEqual(mig1.ok, true, JSON.stringify(mig1));
  const seedDates = Object.keys(seed.snapshots).sort();
  assert.deepStrictEqual(mig1.data.snapshots.dates.slice().sort(), seedDates);
  assert.strictEqual(mig1.data.logs.added, seed.logs.length);
  assert.strictEqual(mig1.data.status, 'created');
  const mig2 = await handler.handle({ action: 'migrate' }, { openid: '' });
  assert.strictEqual(mig2.ok, true);
  assert.strictEqual(mig2.data.snapshots.added, 0);
  assert.strictEqual(mig2.data.snapshots.skipped, seedDates.length);
  assert.strictEqual(mig2.data.logs.added, 0);
  assert.strictEqual(mig2.data.status, 'skipped');
  ok('migrate 幂等', `首次导入快照 ${seedDates.join('、')} / 日志 ${seed.logs.length} 条 / 状态创建；二次全部 skipped`);

  /* 3. 云端读接口与本地统计结果逐项一致 */
  const eq = (label, a, b) => assert.deepStrictEqual(clone(a), clone(b), label + ' 与本地不一致');
  const localSnaps = localStats.listSnapshots();
  const cloudSnaps = await handler.handle({ action: 'snapshots' }, {});
  assert.strictEqual(cloudSnaps.ok, true, JSON.stringify(cloudSnaps));
  eq('snapshots', localSnaps, cloudSnaps.data);
  ok('快照列表一致', `${localSnaps.total} 条：${localSnaps.list.map(s => s.date + '(' + s.filled + '/' + s.total + ',' + s.status + ',' + s.origin + ')').join(' ')}`);

  for (const date of [...seedDates, undefined]) {
    const localOv = localStats.overview(date);
    const cloudOv = await handler.handle({ action: 'overview', ...(date ? { date } : {}) }, {});
    assert.strictEqual(cloudOv.ok, true, JSON.stringify(cloudOv).slice(0, 300));
    eq('overview ' + (date || 'latest'), localOv, cloudOv.data);
  }
  const latestOv = await handler.handle({ action: 'overview' }, {});
  ok('日报 overview 一致', `${latestOv.data.summary.date} ${latestOv.data.summary.filled}/${latestOv.data.summary.total} 涨${latestOv.data.summary.up}跌${latestOv.data.summary.down}平${latestOv.data.summary.flat}（含各日期与缺省最新）`);

  const a = seedDates[0], b = seedDates[seedDates.length - 1];
  const localCmp = localStats.compare(a, b);
  const cloudCmp = await handler.handle({ action: 'compare', a, b }, {});
  assert.strictEqual(cloudCmp.ok, true, JSON.stringify(cloudCmp).slice(0, 300));
  eq('compare', localCmp, cloudCmp.data);
  ok('对比 compare 一致', `${a} → ${b}：可比 ${localCmp.summary.both}，涨 ${localCmp.summary.up} / 跌 ${localCmp.summary.down} / 平 ${localCmp.summary.flat}`);

  const FIELDS = require('../config/fields').FIELDS;
  for (const f of FIELDS) {
    const l = localStats.fieldStats(f.key);
    const c = await handler.handle({ action: 'fieldStats', key: f.key }, {});
    assert.strictEqual(c.ok, true, f.key + ' ' + JSON.stringify(c).slice(0, 200));
    eq('fieldStats ' + f.key, l, c.data);
  }
  ok('单字段统计一致', `25 个字段逐项一致（含样例 9.552 三位小数、缺失日期列表、极值/均值）`);

  const localMeta = {
    fields: require('../config/fields').FIELDS,
    groups: require('../config/fields').GROUPS,
    sources: localStats.sourceList(),
    scheduler: localStore.getStatus().scheduler
  };
  const cloudMeta = await handler.handle({ action: 'meta' }, {});
  assert.strictEqual(cloudMeta.ok, true);
  eq('meta.fields', localMeta.fields, cloudMeta.data.fields);
  eq('meta.groups', localMeta.groups, cloudMeta.data.groups);
  eq('meta.sources', localMeta.sources, cloudMeta.data.sources);
  eq('meta.scheduler', localMeta.scheduler, cloudMeta.data.scheduler);
  ok('元数据 meta 一致', '字段 25 / 来源 7 / 分组 6 / scheduler 与本地一致');

  const localStatus = {
    sources: localStats.sourceList(),
    lastRunAt: localStore.getStatus().lastRunAt,
    scheduler: localStore.getStatus().scheduler,
    logs: localStore.getLogs(10)
  };
  const cloudStatus = await handler.handle({ action: 'status' }, {});
  assert.strictEqual(cloudStatus.ok, true, JSON.stringify(cloudStatus).slice(0, 300));
  eq('status.sources', localStatus.sources, cloudStatus.data.sources);
  eq('status.lastRunAt', localStatus.lastRunAt, cloudStatus.data.lastRunAt);
  eq('status.scheduler', localStatus.scheduler, cloudStatus.data.scheduler);
  assert.strictEqual(cloudStatus.data.logs.length, localStatus.logs.length, '日志条数不一致');
  assert.deepStrictEqual(cloudStatus.data.logs.map(l => l.id), localStatus.logs.map(l => l.id), '日志顺序/ID 不一致');
  assert.strictEqual(cloudStatus.data.canCrawl, true, '无 OPENID（控制台）调用应允许抓取');
  ok('状态 status 一致', `来源 7 个 / 日志 ${cloudStatus.data.logs.length} 条倒序 / 无 OPENID 时 canCrawl=true`);

  /* 4. 失败保护（存储层）：只合并有效新值，不建空快照、不删旧字段 */
  const targetDate = b;
  const before = await store.getSnapshot(targetDate);
  const beforeItems = clone(before.items);
  const emptyMerge = await store.mergeIntoDate('2099-01-01', {}, {});
  assert.deepStrictEqual(emptyMerge, { snapshot: null, changed: false, added: 0, updated: 0 });
  assert.strictEqual(await store.getSnapshot('2099-01-01'), null, '无有效值不应创建快照');
  const invalidMerge = await store.mergeIntoDate('2099-01-02', { foo: { v: '123', src: 'shfe' }, bar: { v: NaN, src: 'shfe' } }, {});
  assert.deepStrictEqual(invalidMerge, { snapshot: null, changed: false, added: 0, updated: 0 });
  assert.strictEqual(await store.getSnapshot('2099-01-02'), null, '非法数值不应创建快照');

  const firstKey = Object.keys(beforeItems)[0];
  const newVal = beforeItems[firstKey].v + 123.45;
  const atIso = new Date().toISOString();
  const partial = await store.mergeIntoDate(targetDate, { [firstKey]: { v: newVal, src: beforeItems[firstKey].src, at: atIso, from: 'crawl', runId: 'r1' } }, { runId: 'r1' });
  assert.strictEqual(partial.changed, true);
  assert.strictEqual(partial.added, 0);
  assert.strictEqual(partial.updated, 1);
  assert.strictEqual(partial.snapshot.items[firstKey].v, newVal);
  assert.strictEqual(partial.snapshot.filled, before.filled, '合并单项不应改变已填字段数');
  for (const k of Object.keys(beforeItems)) {
    if (k === firstKey) continue;
    assert.deepStrictEqual(partial.snapshot.items[k], beforeItems[k], `字段 ${k} 不应被改动`);
  }
  const noChange = await store.mergeIntoDate(targetDate, { [firstKey]: { v: newVal, src: beforeItems[firstKey].src, at: atIso, from: 'crawl', runId: 'r2' } }, { runId: 'r2' });
  assert.strictEqual(noChange.changed, false);
  assert.strictEqual(noChange.snapshot.updatedAt, partial.snapshot.updatedAt, '值无变化时不应写库');
  ok('失败保护（存储层）', `空结果不建快照；仅更新 1 字段、其余 ${Object.keys(beforeItems).length - 1} 项原样保留；重复同值不改写`);

  /* 5. 权限：非管理员不能 setup / migrate / crawl */
  const stranger = { openid: 'o_stranger_not_admin' };
  for (const action of ['setup', 'migrate', 'crawl', 'logs']) {
    const r = await handler.handle({ action }, stranger);
    assert.strictEqual(r.ok, false, action + ' 应被拒绝');
    assert.strictEqual(r.code, 'FORBIDDEN', action + ' 错误码应为 FORBIDDEN');
  }
  const whoStranger = await handler.handle({ action: 'whoami' }, stranger);
  assert.strictEqual(whoStranger.data.isAdmin, false);
  assert.strictEqual(whoStranger.data.openid, stranger.openid);
  const stStranger = await handler.handle({ action: 'status' }, stranger);
  assert.strictEqual(stStranger.ok, true);
  assert.strictEqual(stStranger.data.canCrawl, false);
  const readStranger = await handler.handle({ action: 'overview' }, stranger);
  assert.strictEqual(readStranger.ok, true, '普通用户读接口应可用');
  const whoAdmin = await handler.handle({ action: 'whoami' }, { openid: ADMIN });
  assert.strictEqual(whoAdmin.data.isAdmin, true);
  const migAdmin = await handler.handle({ action: 'migrate' }, { openid: ADMIN });
  assert.strictEqual(migAdmin.ok, true, '管理员可调用 migrate');
  const stAdmin = await handler.handle({ action: 'status' }, { openid: ADMIN });
  assert.strictEqual(stAdmin.data.canCrawl, true);
  const logsAdmin = await handler.handle({ action: 'logs' }, { openid: ADMIN });
  assert.strictEqual(logsAdmin.ok, true, '管理员可调用 logs');
  assert.strictEqual(logsAdmin.data.total, logsAdmin.data.list.length);
  assert.deepStrictEqual(logsAdmin.data.list.map(l => l.id), localStore.getLogs(500).map(l => l.id), '全量日志 ID/顺序应与本地一致');
  ok('权限控制', '非管理员 setup/migrate/crawl/logs 返回 FORBIDDEN、canCrawl=false；读接口可用；管理员 logs 全量导出与本地一致');

  /* 6. 错误信封与参数校验 */
  const unknown = await handler.handle({ action: 'nope' }, {});
  assert.strictEqual(unknown.ok, false);
  assert.strictEqual(unknown.code, 'UNKNOWN_ACTION');
  const noAction = await handler.handle({}, {});
  assert.strictEqual(noAction.ok, false);
  assert.strictEqual(noAction.code, 'BAD_REQUEST');
  const badDate = await handler.handle({ action: 'overview', date: '2026-13-40' }, {});
  assert.strictEqual(badDate.ok, false);
  assert.strictEqual(badDate.code, 'BAD_REQUEST');
  const missing = await handler.handle({ action: 'overview', date: '1999-01-01' }, {});
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.code, 'NOT_FOUND');
  const badField = await handler.handle({ action: 'fieldStats', key: 'not_a_field' }, {});
  assert.strictEqual(badField.ok, false);
  assert.strictEqual(badField.code, 'NOT_FOUND');
  const cmpMissing = await handler.handle({ action: 'compare', a, b: '1999-01-01' }, {});
  assert.strictEqual(cmpMissing.code, 'NOT_FOUND');
  const cmpNoArgs = await handler.handle({ action: 'compare' }, {});
  assert.strictEqual(cmpNoArgs.code, 'BAD_REQUEST');
  // 带 OPENID 的 Timer 事件不是平台触发：拒绝，避免客户端伪造定时事件
  const forgedTimer = await handler.handle({ Type: 'Timer', TriggerName: 'dailyCrawl' }, { openid: ADMIN });
  assert.strictEqual(forgedTimer.ok, false);
  assert.strictEqual(forgedTimer.code, 'FORBIDDEN');
  // 手动抓取入参校验（不触发真实抓取：非法日期在加锁前即被拒绝）
  const crawlBadType = await handler.handle({ action: 'crawl', date: 20261218 }, { openid: ADMIN });
  assert.strictEqual(crawlBadType.ok, false);
  assert.strictEqual(crawlBadType.code, 'BAD_REQUEST');
  const crawlBadDate = await handler.handle({ action: 'crawl', date: '2026-13-40' }, { openid: ADMIN });
  assert.strictEqual(crawlBadDate.ok, false);
  assert.strictEqual(crawlBadDate.code, 'BAD_REQUEST');
  const health = await handler.handle({ action: 'health' }, { openid: ADMIN });
  assert.strictEqual(health.ok, true);
  assert.strictEqual(health.data.db, 'ok');
  const healthGetter = await handler.handle({ action: 'health' }, { openid: ADMIN, env: 'fake-env' });
  assert.strictEqual(healthGetter.data.env, 'fake-env');
  ok('错误信封与参数校验', '未知 action 400 / 非法日期 400 / 缺快照 404 / 未知字段 404 / 伪造 Timer 403 / crawl 非法日期 400 / health 正常');

  /* 7. 阶段 2：手动抓取 crawl（管理员 + 假适配器） */
  const crawlHandler = createHandler({ store, env: 'fake-env', admins: [ADMIN], seed, adapters: makeFakeAdapters({ base: 880000 }) });
  const schedBeforeManual = clone((await store.getStatus()).scheduler);
  const crawlDate = '2026-12-29';
  const c1 = await crawlHandler.handle({ action: 'crawl', date: crawlDate }, { openid: ADMIN });
  assert.strictEqual(c1.ok, true, JSON.stringify(c1).slice(0, 300));
  const log1 = c1.data;
  assert.strictEqual(log1.id, `${crawlDate}-${Date.parse(log1.startedAt)}`);
  assert.strictEqual(log1.date, crawlDate);
  assert.strictEqual(log1.trigger, 'manual');
  assert.ok(log1.fetchedCount >= 14, 'fetchedCount=' + log1.fetchedCount);
  assert.strictEqual(log1.outcome, 'saved');
  assert.strictEqual(log1.saved.added, log1.fetchedCount);
  assert.strictEqual(log1.saved.updated, 0);
  assert.strictEqual(log1.kept.length, 0);
  const snapAfter1 = await store.getSnapshot(crawlDate);
  assert.ok(snapAfter1, '新日期应生成快照');
  assert.strictEqual(snapAfter1.filled, log1.fetchedCount);
  assert.strictEqual(snapAfter1.status, log1.fetchedCount === 25 ? 'complete' : 'partial');
  assert.strictEqual(snapAfter1.runId, log1.id);
  assert.deepStrictEqual(log1.snapshot, { status: snapAfter1.status, filled: snapAfter1.filled, total: 25, origin: 'crawl' });
  const stAfter1 = await store.getStatus();
  assert.strictEqual(stAfter1.lastRunAt, log1.startedAt);
  for (const id of ['shfe', 'sge', 'ccmn', 'smm', 'huatong']) {
    assert.strictEqual(stAfter1.sources[id].lastStatus, 'ok', id + ' 应为 ok');
    assert.strictEqual(stAfter1.sources[id].lastSuccessAt, log1.startedAt);
  }
  assert.strictEqual(stAfter1.sources.rtj.lastStatus, 'unavailable');
  assert.deepStrictEqual(stAfter1.scheduler, schedBeforeManual, '手动抓取不应改动 scheduler');
  const statusAction = await crawlHandler.handle({ action: 'status' }, { openid: ADMIN });
  assert.strictEqual(statusAction.data.logs[0].id, log1.id, '最新日志应为本次抓取');
  assert.deepStrictEqual(statusAction.data.scheduler, schedBeforeManual);
  const lockFree = await store.acquireLock('unit-after-crawl');
  assert.strictEqual(lockFree.ok, true, '抓取结束后锁应已释放');
  await store.releaseLock('unit-after-crawl');

  // 同日再抓：值相同 → no_change，不写快照，但仍追加一条日志
  const snapUpdatedAt1 = snapAfter1.updatedAt;
  const logCountAfter1 = (await store.getLogs(500)).length;
  const c2 = await crawlHandler.handle({ action: 'crawl', date: crawlDate }, { openid: ADMIN });
  assert.strictEqual(c2.ok, true);
  assert.strictEqual(c2.data.outcome, 'no_change');
  assert.strictEqual(c2.data.saved.changed, false);
  assert.strictEqual(c2.data.saved.added + c2.data.saved.updated, 0);
  assert.strictEqual((await store.getSnapshot(crawlDate)).updatedAt, snapUpdatedAt1, '无变化不应改写快照');
  assert.strictEqual((await store.getLogs(500)).length, logCountAfter1 + 1, '每次抓取都应留一条日志');

  // 抓取互斥：锁被占用时手动抓取返回 BUSY，不写日志不改状态
  const held = await store.acquireLock('unit-holder');
  assert.strictEqual(held.ok, true);
  const lastRunBeforeBusy = (await store.getStatus()).lastRunAt;
  const busyManual = await crawlHandler.handle({ action: 'crawl', date: crawlDate }, { openid: ADMIN });
  assert.strictEqual(busyManual.ok, false);
  assert.strictEqual(busyManual.code, 'BUSY');
  assert.strictEqual((await store.getLogs(500)).length, logCountAfter1 + 1, 'BUSY 时不应写日志');
  assert.strictEqual((await store.getStatus()).lastRunAt, lastRunBeforeBusy, 'BUSY 时不应改状态');
  await store.releaseLock('unit-holder');
  ok('手动抓取 crawl', `新增 ${crawlDate} 快照 ${snapAfter1.filled}/25、日志 2 条（saved → no_change）、来源状态/锁释放/BUSY 正常`);

  /* 8. 阶段 2：抓取失败保护（假适配器全失败 / 来源日期不符） */
  const failHandler = createHandler({ store, env: 'fake-env', admins: [ADMIN], seed, adapters: makeFakeAdapters({ fail: { all: true } }) });
  // 8a 无快照日期：不生成空快照，outcome=no_data
  const noDataRes = await failHandler.handle({ action: 'crawl', date: '2026-12-30' }, { openid: ADMIN });
  assert.strictEqual(noDataRes.ok, true, JSON.stringify(noDataRes).slice(0, 300));
  assert.strictEqual(noDataRes.data.outcome, 'no_data');
  assert.strictEqual(noDataRes.data.fetchedCount, 0);
  assert.strictEqual(noDataRes.data.snapshot, null);
  assert.strictEqual(await store.getSnapshot('2026-12-30'), null, '全部失败不应生成空快照');
  assert.ok(/未生成新记录/.test(noDataRes.data.note), noDataRes.data.note);
  assert.ok(noDataRes.data.sources.every(s => s.status === 'failed' || s.status === 'unavailable'));
  // 8b 已有快照日期：原记录逐字段保留
  const beforeFail = clone(await store.getSnapshot(crawlDate));
  const failExisting = await failHandler.handle({ action: 'crawl', date: crawlDate }, { openid: ADMIN });
  assert.strictEqual(failExisting.ok, true);
  assert.strictEqual(failExisting.data.outcome, 'no_data');
  assert.ok(/已保留原有历史记录/.test(failExisting.data.note), failExisting.data.note);
  assert.deepStrictEqual(await store.getSnapshot(crawlDate), beforeFail, '抓取失败不得改动已有快照任何字段');
  ok('失败保护：全部来源失败', '无快照日不新建；已有快照逐字段原样保留（outcome=no_data，note 说明已保留）');

  // 8c 部分来源日期不符：只丢弃不符来源，其余正常并入
  const mismatchHandler = createHandler({ store, env: 'fake-env', admins: [ADMIN], seed, adapters: makeFakeAdapters({ base: 990000, asOf: { ccmn: '2099-01-01' } }) });
  const mm = await mismatchHandler.handle({ action: 'crawl', date: '2026-12-31' }, { openid: ADMIN });
  assert.strictEqual(mm.ok, true, JSON.stringify(mm).slice(0, 300));
  const mmSrc = Object.fromEntries(mm.data.sources.map(s => [s.id, s.status]));
  assert.strictEqual(mmSrc.ccmn, 'date_mismatch');
  assert.strictEqual(mmSrc.shfe, 'ok');
  const mmSnap = await store.getSnapshot('2026-12-31');
  assert.ok(mmSnap && !mmSnap.items.ccmn_cu, '日期不符来源的字段不应写入');
  assert.ok(mmSnap.items.shfe_cu && mmSnap.items.shfe_cu.v === 990000, '有效来源应正常并入');
  assert.ok(mm.data.missing.some(m => m.key === 'ccmn_cu' && m.status === 'date_mismatch'));
  ok('失败保护：来源日期不符', 'ccmn 日期不符被丢弃（不写入 ccmn_cu），其余来源正常并入 2026-12-31');

  /* 9. 阶段 2：定时触发（Timer 事件：主触发器 / 补偿触发器 / 幂等 / 忙碌 / 异常） */
  const dbT = createFakeDb();
  const storeT = createStoreCloud(dbT);
  const timerAdapters = makeFakeAdapters({ base: 660000 });
  const timerHandler = createHandler({ store: storeT, env: 'fake-env', admins: [ADMIN], seed, adapters: timerAdapters });
  assert.strictEqual((await timerHandler.handle({ action: 'setup' }, {})).ok, true, '独立假库应能建集合');
  assert.strictEqual((await timerHandler.handle({ action: 'migrate' }, {})).ok, true, '独立假库应能迁移种子');
  const today = todayShanghai();
  const expectDate = targetDateNow();
  // 设为「2026-12-01 成功过」：今天尚未跑
  const baseSch = Object.assign({}, (await storeT.getStatus()).scheduler || {}, {
    lastAutoRunDate: '2026-12-01', lastOutcome: 'saved', lastLogId: 'seed-log'
  });
  await storeT.setSchedulerInfo(baseSch);
  const logsBeforeT = (await storeT.getLogs(500)).length;

  // 9a 主触发器（平台 Timer 事件无 OPENID）：执行抓取并更新 scheduler
  const t1 = await timerHandler.handle({ Type: 'Timer', TriggerName: 'dailyCrawl', Time: new Date().toISOString() }, {});
  assert.strictEqual(t1.ok, true, JSON.stringify(t1).slice(0, 300));
  assert.ok(!t1.data.skipped, '首次定时触发应执行而不是跳过');
  assert.strictEqual(t1.data.trigger, 'schedule');
  assert.strictEqual(t1.data.date, expectDate);
  assert.strictEqual(t1.data.outcome, 'saved');
  const schAfterT1 = (await storeT.getStatus()).scheduler;
  assert.strictEqual(schAfterT1.lastAutoRunDate, today);
  assert.strictEqual(schAfterT1.lastOutcome, 'saved');
  assert.strictEqual(schAfterT1.lastLogId, t1.data.id);
  assert.strictEqual(schAfterT1.time, '16:10');
  assert.strictEqual(schAfterT1.timezone, 'Asia/Shanghai');
  assert.strictEqual((await storeT.getLogs(500)).length, logsBeforeT + 1);

  // 9b 同日重复触发（主触发器重入）与 16:40 补偿触发器（当日已成功）都跳过，不写日志
  const t2 = await timerHandler.handle({ Type: 'Timer', TriggerName: 'dailyCrawl' }, {});
  assert.strictEqual(t2.ok, true);
  assert.strictEqual(t2.data.skipped, true);
  assert.strictEqual(t2.data.reason, 'already-run');
  assert.strictEqual(t2.data.trigger, 'main');
  const t3 = await timerHandler.handle({ Type: 'Timer', TriggerName: 'dailyCrawlBackup' }, {});
  assert.strictEqual(t3.ok, true);
  assert.strictEqual(t3.data.skipped, true);
  assert.strictEqual(t3.data.reason, 'already-run');
  assert.strictEqual(t3.data.trigger, 'backup');
  assert.strictEqual((await storeT.getLogs(500)).length, logsBeforeT + 1, '跳过时不应写日志');

  // 9c 补偿触发器：当日尚无成功记录（如 16:10 为 no_data / 异常 / 未执行）→ 执行
  await storeT.setSchedulerInfo(Object.assign({}, (await storeT.getStatus()).scheduler, {
    lastAutoRunDate: today, lastOutcome: 'no_data', lastLogId: 'failed-run'
  }));
  const t4 = await timerHandler.handle({ Type: 'Timer', TriggerName: 'dailyCrawlBackup' }, {});
  assert.strictEqual(t4.ok, true, JSON.stringify(t4).slice(0, 300));
  assert.ok(!t4.data.skipped, '补偿触发器在当日未成功时应执行');
  assert.strictEqual(t4.data.trigger, 'schedule');
  assert.strictEqual(t4.data.date, expectDate);
  assert.ok(['saved', 'no_change'].includes(t4.data.outcome), t4.data.outcome);
  const schAfterT4 = (await storeT.getStatus()).scheduler;
  assert.strictEqual(schAfterT4.lastAutoRunDate, today);
  assert.strictEqual(schAfterT4.lastOutcome, t4.data.outcome);
  assert.strictEqual(schAfterT4.lastLogId, t4.data.id);

  // 9d 定时触发遇锁被占用：跳过 busy，不写日志，不改 scheduler
  await storeT.setSchedulerInfo(Object.assign({}, schAfterT4, { lastAutoRunDate: '2026-12-01', lastOutcome: 'saved' }));
  const heldT = await storeT.acquireLock('unit-holder-timer');
  assert.strictEqual(heldT.ok, true);
  const logsBeforeBusyT = (await storeT.getLogs(500)).length;
  const t5 = await timerHandler.handle({ Type: 'Timer', TriggerName: 'dailyCrawl' }, {});
  assert.strictEqual(t5.ok, true);
  assert.strictEqual(t5.data.skipped, true);
  assert.strictEqual(t5.data.reason, 'busy');
  assert.strictEqual(t5.data.owner, 'unit-holder-timer');
  assert.strictEqual((await storeT.getLogs(500)).length, logsBeforeBusyT);
  assert.strictEqual((await storeT.getStatus()).scheduler.lastOutcome, 'saved', '忙碌跳过不应改 scheduler');
  await storeT.releaseLock('unit-holder-timer');

  // 9e 定时抓取中途异常：尽力记录 lastOutcome=error，锁释放，错误包成 INTERNAL 信封
  const brokenStore = Object.assign({}, storeT, { appendLog: async () => { throw new Error('simulated db failure'); } });
  const brokenHandler = createHandler({ store: brokenStore, env: 'fake-env', admins: [ADMIN], seed, adapters: timerAdapters });
  const t6 = await brokenHandler.handle({ Type: 'Timer', TriggerName: 'dailyCrawl' }, {});
  assert.strictEqual(t6.ok, false);
  assert.strictEqual(t6.code, 'INTERNAL');
  const schAfterErr = (await storeT.getStatus()).scheduler;
  assert.strictEqual(schAfterErr.lastOutcome, 'error');
  assert.ok(/simulated db failure/.test(schAfterErr.lastError || ''), schAfterErr.lastError);
  const lockAfterErr = await storeT.acquireLock('unit-after-error');
  assert.strictEqual(lockAfterErr.ok, true, '异常后锁应已释放');
  await storeT.releaseLock('unit-after-error');
  ok('定时触发（主/补偿/幂等/忙碌/异常）', `主触发执行并更新 scheduler（outcome=${t1.data.outcome}）；同日重复与补偿已成功均 skipped already-run；no_data 后补偿重抓 ${t4.data.outcome}；锁占用 skipped busy；异常记录 lastOutcome=error 且锁释放`);

  /* 10. 日志与互斥锁 */
  const dupLog = { id: 'unit-dup-log', date: '2026-12-18', trigger: 'manual', startedAt: new Date().toISOString(), outcome: 'no_change', note: 'dup' };
  await store.appendLog(dupLog);
  const logCount1 = db._dump('logs').length;
  await store.appendLog(dupLog);
  assert.strictEqual(db._dump('logs').length, logCount1, '同一日志 ID 重复写入应幂等');
  assert.strictEqual(await store.hasLog('unit-dup-log'), true);

  const lock1 = await store.acquireLock('run-A');
  assert.strictEqual(lock1.ok, true);
  const lock2 = await store.acquireLock('run-B');
  assert.strictEqual(lock2.ok, false);
  assert.strictEqual(lock2.owner, 'run-A');
  assert.strictEqual(await store.refreshLock('run-B'), false);
  assert.strictEqual(await store.refreshLock('run-A'), true);
  assert.strictEqual(await store.releaseLock('run-B'), false);
  assert.strictEqual(await store.releaseLock('run-A'), true);
  await store.acquireLock('run-C');
  await db.collection('locks').doc('crawl').set({ data: { owner: 'run-old', at: new Date(Date.now() - 6 * 60 * 1000).toISOString() } });
  const lockExpired = await store.acquireLock('run-D');
  assert.strictEqual(lockExpired.ok, true, '过期锁应可被接管');
  assert.strictEqual(lockExpired.tookOver, true);
  await store.releaseLock('run-D');
  ok('日志幂等与互斥锁', '同 ID 日志不重复写入；未过期锁拒绝并发、过期 5 分钟可接管、仅持有者可释放');

  /* 11. 工具函数 */
  assert.strictEqual(isNotFoundError(new Error('document with _id x does not exist')), true);
  assert.strictEqual(isNotFoundError(new Error('network timeout')), false);
  assert.strictEqual(isDuplicateError(new Error('E11000 duplicate key error')), true);
  assert.strictEqual(isDuplicateError(new Error('boom')), false);
  await sleep(1);
  ok('错误识别辅助函数', 'not found / duplicate key 判定正常');

  console.log(results.join('\n'));
  console.log(`\n阶段 1+2 本地自测全部 ${results.length} 项通过（内存假库，未改动 data/ 与云数据库，未访问网络）`);
})().catch(e => {
  console.error('\nCLOUD SELFTEST FAIL:', (e && e.stack) || e);
  process.exit(1);
});
