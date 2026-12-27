'use strict';

/**
 * 抓取核心（本地 Node 服务与云函数 metals 共用）：
 * 与运行宿主无关，只通过注入的 store 读写（方法可为同步或异步，统一 await），适配器也可注入（测试用）。
 *
 * 流程（与本地原 crawler.js 保持一致）：
 *   并行抓取全部来源 → 只收「来源匹配 + 有限正数」的有效值 → 并入目标日期快照（失败/缺失不覆盖旧值）
 *   → 写抓取日志 → 更新来源状态（可同时写入 scheduler 信息）。
 *
 * 说明：本文件不直接 require 本地 store；由 crawler.js（本地）或云函数 handler（云端）注入各自存储层。
 */

const { FIELDS } = require('../config/fields');
const { SOURCES, SOURCE_ORDER } = require('../config/sources');

const FIELD_MAP = Object.fromEntries(FIELDS.map(f => [f.key, f]));
const SOURCE_OF_FIELD = Object.fromEntries(FIELDS.map(f => [f.key, f.source]));

function todayShanghai(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** 默认抓取目标日：上海时间 09:00 前视为上一自然日（凌晨尚未有当日行情） */
function targetDateNow(now = new Date()) {
  const ymd = todayShanghai(now);
  // 注意用 h23，en-GB 默认可能把零点格式化成 "24"
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hourCycle: 'h23' }).format(now));
  if (hour >= 9) return ymd;
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function assertDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw Object.assign(new Error('日期格式应为 YYYY-MM-DD'), { statusCode: 400 });
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) {
    throw Object.assign(new Error(`无效日期：${date}`), { statusCode: 400 });
  }
}

/** 延迟加载抓取适配器（云端只在真正抓取时加载，读接口冷启动不加载） */
function loadAdapters() {
  return {
    shfe: require('../adapters/shfe'),
    sge: require('../adapters/sge'),
    ccmn: require('../adapters/ccmn'),
    metalsinfo: require('../adapters/metalsinfo'),
    huatong: require('../adapters/huatong')
  };
}

/**
 * @param {{ store: object, adapters?: object, now?: () => Date }} deps
 *   store 需提供：getSnapshot / mergeIntoDate / appendLog / getStatus / setSourceStatuses
 *   （同步或异步均可；本地 store.js 为同步，云端 store-pg.js / store-cloud.js 为异步）
 */
function createCrawler({ store, adapters, now } = {}) {
  if (!store) throw new Error('createCrawler 需要 store');
  const ADAPTERS = adapters || loadAdapters();
  const clock = typeof now === 'function' ? now : () => new Date();

  async function runSource(source, date) {
    const base = { id: source.id, name: source.name, access: source.access, expected: source.fields.length };
    if (source.access === 'unavailable' || !ADAPTERS[source.adapter]) {
      return { ...base, status: 'unavailable', fieldsFetched: 0, asOfDate: null, message: source.note, values: {} };
    }
    try {
      const res = await ADAPTERS[source.adapter].fetchForDate(date);
      const asOf = res.asOfDate || null;
      if (asOf && asOf !== date) {
        return { ...base, status: 'date_mismatch', fieldsFetched: 0, asOfDate: asOf, message: `来源日期 ${asOf} 与目标日期 ${date} 不一致，已丢弃`, values: {} };
      }
      const values = {};
      for (const key of source.fields) {
        const v = res.values ? res.values[key] : undefined;
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) values[key] = v;
      }
      const got = Object.keys(values).length;
      if (!got) {
        return { ...base, status: 'failed', fieldsFetched: 0, asOfDate: asOf, message: res.partialNote || res.details || '未解析到有效数值', values: {} };
      }
      const status = got < source.fields.length ? 'partial' : 'ok';
      return {
        ...base, status, fieldsFetched: got, asOfDate: asOf, values,
        message: (res.details || '').slice(0, 400) || `取得 ${got} 项`
      };
    } catch (e) {
      const mismatch = e && e.dateMismatch;
      return {
        ...base,
        status: mismatch ? 'date_mismatch' : 'failed',
        fieldsFetched: 0,
        asOfDate: (e && e.asOfDate) || null,
        message: (e && e.message) || '抓取异常',
        values: {}
      };
    }
  }

  /**
   * 执行一次抓取并写入。
   * @param {{ date?: string, trigger?: string, runId?: string, scheduler?: object|((log)=>object) }} opts
   *   date 缺省为上海时区今日（09:00 前为上一日）；scheduler 提供时并入来源状态的同一次写入（定时触发用）
   */
  async function runCrawl(opts = {}) {
    const startedAt = clock();
    const date = opts.date || targetDateNow(startedAt);
    assertDate(date);
    const trigger = opts.trigger || 'manual';
    const runId = opts.runId || `${date}-${startedAt.getTime()}`;
    const at = startedAt.toISOString();

    const results = await Promise.all(SOURCE_ORDER.map(id => runSource(SOURCES[id], date)));

    const candidateItems = {};
    for (const r of results) {
      if (r.status !== 'ok' && r.status !== 'partial') continue;
      for (const [key, v] of Object.entries(r.values)) {
        if (!FIELD_MAP[key] || FIELD_MAP[key].source !== r.id) continue;
        candidateItems[key] = { v, src: r.id, at, from: 'crawl', runId };
      }
    }

    const existingBefore = await store.getSnapshot(date);
    const merge = await store.mergeIntoDate(date, candidateItems, { runId });
    const fetchedCount = Object.keys(candidateItems).length;

    // 失败/缺失字段：保留原记录（如果存在），只记录本次没取到的原因
    const resultBySource = Object.fromEntries(results.map(r => [r.id, r]));
    const kept = [], missing = [];
    const finalSnap = merge.snapshot;
    for (const f of FIELDS) {
      const has = finalSnap && finalSnap.items[f.key];
      const r = resultBySource[SOURCE_OF_FIELD[f.key]];
      if (candidateItems[f.key]) continue;
      if (has) kept.push({ key: f.key, reason: '本次未取到新值，沿用原有记录', from: finalSnap.items[f.key].from });
      else {
        const okButUnlisted = r && (r.status === 'ok' || r.status === 'partial');
        missing.push({
          key: f.key,
          reason: okButUnlisted ? '来源公开页面未单列该字段' : (r ? r.message : '来源未返回该字段'),
          status: r ? r.status : 'failed'
        });
      }
    }

    let outcome, note;
    if (!fetchedCount) {
      outcome = 'no_data';
      note = existingBefore
        ? '本次未取得可写入的数据，已保留原有历史记录，未作任何覆盖或删除'
        : '本次未取得可写入的数据，未生成新记录';
    } else if (merge.changed) {
      outcome = 'saved';
      note = `写入 ${merge.added + merge.updated} 项（新增 ${merge.added}，更新 ${merge.updated}）` +
        (kept.length ? `；${kept.length} 项未取到，沿用原记录` : '') +
        (missing.length ? `；${missing.length} 项仍缺失` : '');
    } else {
      outcome = 'no_change';
      note = '抓取结果与已有记录一致，未改动快照';
    }

    const finishedAt = clock();
    const log = {
      id: runId,
      date,
      trigger,
      startedAt: at,
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt - startedAt,
      fetchedCount,
      saved: { added: merge.added, updated: merge.updated, changed: merge.changed },
      snapshot: finalSnap ? { status: finalSnap.status, filled: finalSnap.filled, total: finalSnap.total, origin: finalSnap.origin } : null,
      outcome,
      note,
      missing,
      kept,
      sources: results.map(r => ({
        id: r.id, name: r.name, access: r.access, status: r.status,
        fieldsFetched: r.fieldsFetched, expected: r.expected,
        asOfDate: r.asOfDate, message: r.message
      }))
    };

    await store.appendLog(log);

    const prevStatus = (await store.getStatus()) || {};
    const prevSources = prevStatus.sources || {};
    const statusPatch = {};
    for (const r of results) {
      const prev = prevSources[r.id] || {};
      const ok = r.status === 'ok' || r.status === 'partial';
      statusPatch[r.id] = {
        id: r.id,
        name: r.name,
        access: r.access,
        lastRunAt: at,
        lastStatus: r.status,
        lastMessage: r.message,
        lastAsOfDate: r.asOfDate,
        lastFieldsFetched: r.fieldsFetched,
        expected: r.expected,
        lastSuccessAt: ok ? at : (prev.lastSuccessAt || null)
      };
    }
    if (typeof store.setSourceStatuses === 'function') {
      const scheduler = typeof opts.scheduler === 'function' ? opts.scheduler(log) : opts.scheduler;
      if (scheduler !== undefined) await store.setSourceStatuses(statusPatch, at, scheduler);
      else await store.setSourceStatuses(statusPatch, at);
    }

    return log;
  }

  return { runCrawl, runSource };
}

module.exports = {
  createCrawler, loadAdapters,
  todayShanghai, targetDateNow, assertDate, FIELD_MAP, SOURCE_OF_FIELD
};
