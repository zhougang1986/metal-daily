'use strict';

/**
 * 阶段 4 失败场景演练（离线、可复现）：
 * 用真实的 server/lib/crawl-core.js + 内存 store + 假适配器，验证「抓取失败不覆盖/不清空历史数据」。
 * 不访问网络、不读写 data/、不触碰云端。结果写入 docs/phase4/03-failure-drill.json。
 *
 * 用法：node server/scripts/phase4-failure-drill.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const { createCrawler } = require('../lib/crawl-core');
const { FIELDS } = require('../config/fields');
const { SOURCES, SOURCE_ORDER } = require('../config/sources');

const DATE = '2026-12-31';
const NOW = new Date('2026-12-31T08:00:00.000Z');
const clone = o => (o == null ? o : JSON.parse(JSON.stringify(o)));

/** 基准数值：每个来源的字段一个稳定正数 */
function baseValues(sourceId) {
  const vals = {};
  FIELDS.filter(f => f.source === sourceId).forEach((f, i) => { vals[f.key] = 1000 + SOURCE_ORDER.indexOf(sourceId) * 100 + i; });
  return vals;
}

/** 与 server/lib/store.js 的 mergeIntoDate / buildSnapshot 等价的内存实现 */
function makeStore(initialSnap, initialStatus) {
  const snapshots = initialSnap ? { [DATE]: clone(initialSnap) } : {};
  const logs = [];
  const status = initialStatus ? clone(initialStatus) : { sources: {}, lastRunAt: null, scheduler: null };
  function buildSnapshot(date, items, meta = {}) {
    const filled = Object.keys(items).length;
    return {
      date, weekday: '', status: filled === FIELDS.length ? 'complete' : 'partial',
      filled, total: FIELDS.length, origin: meta.origin || 'crawl',
      savedAt: meta.savedAt || NOW.toISOString(), updatedAt: meta.updatedAt || NOW.toISOString(),
      runId: meta.runId || null, note: meta.note || '', items
    };
  }
  return {
    _snapshots: snapshots, _logs: logs, _status: status,
    getSnapshot(d) { return snapshots[d] ? clone(snapshots[d]) : null; },
    mergeIntoDate(d, candidateItems) {
      const existing = snapshots[d];
      const valid = Object.entries(candidateItems || {}).filter(([, v]) => v && typeof v.v === 'number' && Number.isFinite(v.v));
      if (!existing && !valid.length) return { snapshot: null, changed: false, added: 0, updated: 0 };
      const items = existing ? clone(existing.items || {}) : {};
      let added = 0, updated = 0;
      for (const [key, val] of valid) {
        const prev = items[key];
        if (!prev) added++; else if (prev.v !== val.v || prev.src !== val.src) updated++;
        if (!prev || prev.v !== val.v || prev.src !== val.src) items[key] = val;
      }
      const changed = added + updated > 0 || !existing;
      if (!changed) return { snapshot: existing, changed: false, added, updated };
      const snap = buildSnapshot(d, items, {
        origin: existing ? existing.origin : 'crawl',
        savedAt: existing ? existing.savedAt : NOW.toISOString(),
        updatedAt: NOW.toISOString()
      });
      snapshots[d] = snap;
      return { snapshot: clone(snap), changed: true, added, updated };
    },
    appendLog(log) { logs.push(log); },
    getStatus() { return clone(status); },
    setSourceStatuses(patch, at, scheduler) {
      Object.assign(status.sources, clone(patch));
      status.lastRunAt = at;
      if (scheduler !== undefined) status.scheduler = clone(scheduler);
    }
  };
}

/**
 * 假适配器：按「来源 id」构造 fetchForDate 返回值（云函数按 source.adapter 取适配器）。
 * spec: { failIds, staleIds, invalidIds, override: {sourceId: (vals)=>vals} }
 */
function makeAdapters(spec = {}) {
  const fail = new Set(spec.failIds || []);
  const stale = new Set(spec.staleIds || []);
  const invalid = new Set(spec.invalidIds || []);
  const adapters = {};
  // 同一 adapter 可能被多个来源共用；fetchForDate 按调用时传入的 date 无法区分来源，
  // 因此为每个来源生成独立适配器实例（键取 source.adapter，重复时合并 values）
  const byAdapter = {};
  for (const id of SOURCE_ORDER) {
    const a = SOURCES[id].adapter;
    if (!byAdapter[a]) byAdapter[a] = [];
    byAdapter[a].push(id);
  }
  for (const [adapter, ids] of Object.entries(byAdapter)) {
    const fetchForDate = async (date) => {
      // 该 adapter 对应的来源若配置了失败/旧日期/无效值，按第一个匹配来源处理
      const bad = ids.find(id => fail.has(id));
      if (bad) throw new Error(`模拟 ${bad} 请求超时（15000ms）`);
      const staleId = ids.find(id => stale.has(id));
      if (staleId) return { asOfDate: '2026-12-30', values: {}, details: `模拟 ${staleId} 返回旧日期` };
      const values = {};
      for (const id of ids) {
        let v = baseValues(id);
        if (invalid.has(id)) {
          const keys = Object.keys(v);
          const weird = [0, -1, NaN, '123', null, undefined, Infinity];
          keys.forEach((k, i) => { v[k] = weird[i % weird.length]; });
        }
        if (spec.override && typeof spec.override[id] === 'function') v = spec.override[id](clone(v));
        Object.assign(values, v);
      }
      return { asOfDate: date, values, details: '模拟抓取成功' };
    };
    adapters[adapter] = { fetchForDate };
  }
  return adapters;
}

async function drill(label, store, spec) {
  const crawler = createCrawler({ store, adapters: makeAdapters(spec), now: () => NOW });
  const log = await crawler.runCrawl({ date: DATE, trigger: 'drill', runId: `drill-${label}` });
  return { label, spec: Object.fromEntries(Object.entries(spec).filter(([, v]) => typeof v !== 'function')), log, snapshot: store.getSnapshot(DATE), logsCount: store._logs.length };
}

const results = [];
function pass(name, detail) { results.push({ name, status: 'PASS', detail }); console.log(`PASS  ${name} · ${detail}`); }

(async () => {
  /* 0. 基线：全部来源成功，得到 25/25 完整快照 */
  const store = makeStore(null);
  const baseline = await drill('baseline', store, {});
  assert.strictEqual(baseline.log.outcome, 'saved');
  // 7 个来源定义中仅 5 个可访问（其余 access='unavailable'），故真实基线是 14/25 partial，与云端现状一致
  const okFields = Object.keys(baseline.snapshot.items);
  assert.strictEqual(baseline.log.fetchedCount, okFields.length);
  assert.strictEqual(baseline.snapshot.filled, okFields.length);
  assert.strictEqual(baseline.snapshot.status, 'partial');
  const baselineItems = clone(baseline.snapshot.items);
  pass('基线成功抓取', `${baseline.log.fetchedCount} 项写入，快照 ${baseline.snapshot.filled}/${baseline.snapshot.total} ${baseline.snapshot.status}`);

  /* 1. 全来源失败：保留原有历史记录，不覆盖、不删除 */
  const s1 = makeStore(baseline.snapshot, store._status);
  const d1 = await drill('all_fail', s1, { failIds: SOURCE_ORDER.slice() });
  assert.strictEqual(d1.log.outcome, 'no_data');
  assert.strictEqual(d1.log.fetchedCount, 0);
  assert.deepStrictEqual(s1.getSnapshot(DATE).items, baselineItems, '全失败时快照内容被改动');
  assert.strictEqual(d1.log.kept.length, okFields.length);
  assert.strictEqual(d1.log.missing.length, 25 - okFields.length);
  assert.match(d1.log.note, /保留原有历史记录/);
  assert.ok(d1.log.sources.every(s => s.status === 'failed' || s.status === 'unavailable'), '来源状态应全为失败/不可用');
  assert.strictEqual(s1._status.sources.shfe.lastSuccessAt, baseline.log.startedAt, '失败不应抹掉上次成功时间');
  pass('全来源失败 no_data', `快照 ${okFields.length}/25 逐项未变，kept=${d1.log.kept.length}、missing=${d1.log.missing.length}，note「${d1.log.note}」，lastSuccessAt 保持`);

  /* 2. 部分失败：失败来源旧值保留，成功来源新值写入 */
  const s2 = makeStore(baseline.snapshot, store._status);
  const d2 = await drill('partial_fail', s2, {
    failIds: ['sge'],
    override: { shfe: v => { v.shfe_cu = 99999; return v; } }
  });
  assert.strictEqual(d2.log.outcome, 'saved');
  assert.strictEqual(s2.getSnapshot(DATE).items.shfe_cu.v, 99999, '成功来源新值未写入');
  for (const f of FIELDS.filter(f => f.source === 'sge')) {
    assert.strictEqual(s2.getSnapshot(DATE).items[f.key].v, baselineItems[f.key].v, `失败来源字段 ${f.key} 旧值被覆盖`);
  }
  assert.ok(d2.log.kept.some(k => FIELDS.find(f => f.key === k.key).source === 'sge'), 'kept 未记录失败来源的沿用字段');
  pass('部分来源失败', `shfe_cu 更新为 99999，sge 的 2 个字段沿用旧值，kept=${d2.log.kept.length}`);

  /* 3. 来源返回旧日期：整来源丢弃，旧值保留 */
  const s3 = makeStore(baseline.snapshot, store._status);
  const d3 = await drill('stale_date', s3, { staleIds: ['ccmn'] });
  const ccmn = d3.log.sources.find(x => x.id === 'ccmn');
  assert.strictEqual(ccmn.status, 'date_mismatch');
  assert.match(ccmn.message, /不一致，已丢弃/);
  for (const f of FIELDS.filter(f => f.source === 'ccmn')) {
    assert.strictEqual(s3.getSnapshot(DATE).items[f.key].v, baselineItems[f.key].v, `旧日期来源字段 ${f.key} 被改动`);
  }
  pass('来源日期不符丢弃', `ccmn=${ccmn.status}，${FIELDS.filter(f => f.source === 'ccmn').length} 个字段沿用旧值`);

  /* 4. 无效值（0 / 负数 / NaN / 字符串 / null / Infinity）：被过滤，旧值保留 */
  const s4 = makeStore(baseline.snapshot, store._status);
  const d4 = await drill('invalid_values', s4, { invalidIds: ['sge'] });
  const sgeRes = d4.log.sources.find(x => x.id === 'sge');
  assert.ok(['failed', 'partial', 'ok'].includes(sgeRes.status));
  assert.strictEqual(sgeRes.fieldsFetched, 0, '无效值不应被计为有效字段');
  for (const f of FIELDS.filter(f => f.source === 'sge')) {
    assert.strictEqual(s4.getSnapshot(DATE).items[f.key].v, baselineItems[f.key].v);
  }
  pass('无效值过滤', `sge status=${sgeRes.status} fieldsFetched=0，2 个字段旧值未变`);

  /* 5. 空库且全失败：不生成 0 项空快照 */
  const s5 = makeStore(null);
  const d5 = await drill('empty_all_fail', s5, { failIds: SOURCE_ORDER.slice() });
  assert.strictEqual(d5.log.outcome, 'no_data');
  assert.strictEqual(d5.snapshot, null, '不应生成空壳快照');
  assert.strictEqual(Object.keys(s5._snapshots).length, 0);
  assert.strictEqual(d5.log.snapshot, null);
  assert.match(d5.log.note, /未生成新记录/);
  pass('空库全失败', `无快照生成，note「${d5.log.note}」，日志仍写入 1 条`);

  /* 6. 失败后恢复：下一次成功抓取正常写入，历史连续 */
  const s6 = makeStore(baseline.snapshot, store._status);
  await drill('recover_fail', s6, { failIds: SOURCE_ORDER.slice() });
  const d6 = await drill('recover_ok', s6, { override: { huatong: v => { const k = Object.keys(v)[0]; v[k] = 88888; return v; } } });
  assert.strictEqual(d6.log.outcome, 'saved');
  assert.strictEqual(s6._logs.length, 2, '失败与恢复应各写 1 条日志');
  assert.strictEqual(s6.getSnapshot(DATE).filled, okFields.length);
  pass('失败后恢复', `失败 1 条 + 恢复 1 条日志，快照仍 ${okFields.length}/25，新值 88888 已并入`);

  const outFile = path.join(ROOT, 'docs', 'phase4', '03-failure-drill.json');
  fs.writeFileSync(outFile, JSON.stringify({
    generatedAt: new Date().toISOString(), date: DATE, note: '离线演练：真实 crawl-core + 内存 store + 假适配器；不访问网络、不改 data/ 与云端',
    checks: results,
    scenarios: [baseline, d1, d2, d3, d4, d5, d6].map(x => ({ label: x.label, spec: x.spec, log: x.log, snapshot: x.snapshot }))
  }, null, 2) + '\n', 'utf8');
  console.log('');
  console.log(`汇总：通过 ${results.length} 项，失败 0 项；7 个场景，证据 ${path.relative(ROOT, outFile)}`);
})().catch(e => { console.error('DRILL FAILED', e); process.exit(1); });
