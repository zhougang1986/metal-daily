'use strict';

/**
 * 云数据库版存储层（微信云开发 wx-server-sdk database 实例）。
 * 与本地 server/lib/store.js 保持同一套方法语义：
 *   listSnapshots / getSnapshot / mergeIntoDate / appendLog / hasLog / getLogs
 *   getStatus / setSourceStatuses / setSchedulerInfo / saveStatus
 * 另提供：
 *   ensureCollections（创建 4 个集合）、putSnapshot / mergeStatusIfMissing（迁移用）
 *   acquireLock / refreshLock / releaseLock（抓取互斥锁，阶段 2 使用）
 *
 * 所有方法均返回 Promise；未在本地测试时可用 server/scripts/cloud-selftest.js 的内存假库验证。
 */

const { isDeepStrictEqual } = require('util');
const { FIELDS } = require('../config/fields');
const { weekdayLabel } = require('./stats-core');

const COLLECTIONS = ['snapshots', 'logs', 'status', 'locks'];
const MAX_LOGS = 500;
const PAGE_SIZE = 100;
const STATUS_ID = 'global';
const LOCK_ID = 'crawl';
const LOCK_TTL_MS = 5 * 60 * 1000;

function errorText(e) {
  return String((e && (e.errMsg || e.message)) || e || '');
}

function isNotFoundError(e) {
  if (!e) return false;
  if (e.errCode === -1 && /not exist|does not exist|不存在/i.test(errorText(e))) return true;
  return /not exist|does not exist|不存在|cannot find document|document with _id .* does not exist/i.test(errorText(e));
}

function isDuplicateError(e) {
  if (!e) return false;
  if (e.errCode === 11000) return true;
  return /duplicate|E11000|already exists|已存在|重复/i.test(errorText(e));
}

function isCollectionExistsError(e) {
  if (!e) return false;
  return /already exist|已存在|重复|exist/i.test(errorText(e)) && /collection|集合/i.test(errorText(e));
}

function stripId(doc) {
  if (!doc || typeof doc !== 'object') return doc;
  const { _id, ...rest } = doc;
  return rest;
}

function clone(obj) {
  return obj == null ? obj : JSON.parse(JSON.stringify(obj));
}

function filledCount(items) {
  return FIELDS.reduce((n, f) => n + (items[f.key] ? 1 : 0), 0);
}

function buildSnapshot(date, items, meta = {}) {
  const filled = filledCount(items);
  const now = new Date().toISOString();
  return {
    date,
    weekday: meta.weekday || weekdayLabel(date),
    status: filled === FIELDS.length ? 'complete' : 'partial',
    filled,
    total: FIELDS.length,
    origin: meta.origin || 'crawl',
    savedAt: meta.savedAt || now,
    updatedAt: meta.updatedAt || meta.savedAt || now,
    runId: meta.runId || null,
    note: meta.note || '',
    items
  };
}

function createStoreCloud(db) {
  if (!db || typeof db.collection !== 'function') {
    throw new Error('createStoreCloud 需要云数据库实例（wx-server-sdk cloud.database()）');
  }

  const col = name => db.collection(name);

  async function getDocRaw(collection, id) {
    try {
      const res = await col(collection).doc(id).get();
      const data = res && res.data;
      if (Array.isArray(data)) return data[0] || null;
      return data && typeof data === 'object' ? data : null;
    } catch (e) {
      if (isNotFoundError(e)) return null;
      throw e;
    }
  }

  async function setDoc(collection, id, data) {
    const body = clone(stripId(data));
    await col(collection).doc(id).set({ data: body });
    return body;
  }

  async function fetchAll(collection) {
    const out = [];
    for (let skip = 0; ; skip += PAGE_SIZE) {
      const res = await col(collection).skip(skip).limit(PAGE_SIZE).get();
      const batch = (res && res.data) || [];
      out.push(...batch);
      if (batch.length < PAGE_SIZE) break;
      // 防御性上限：单集合超过 2 万条时停止翻页，避免异常数据导致死循环
      if (skip >= 20000) break;
    }
    return out;
  }

  async function ensureCollections() {
    const created = [], existing = [], failed = [];
    if (typeof db.createCollection !== 'function') {
      throw new Error('当前 wx-server-sdk 版本不支持 db.createCollection，请在控制台手动创建集合：' + COLLECTIONS.join('、'));
    }
    // 并行创建以缩短云函数耗时（云函数默认超时较短）
    const outcomes = await Promise.all(COLLECTIONS.map(async (name) => {
      try {
        await db.createCollection(name);
        return { name, result: 'created' };
      } catch (e) {
        if (isCollectionExistsError(e) || isDuplicateError(e)) return { name, result: 'existing' };
        return { name, result: 'failed', error: errorText(e) };
      }
    }));
    for (const o of outcomes) {
      if (o.result === 'created') created.push(o.name);
      else if (o.result === 'existing') existing.push(o.name);
      else { failed.push({ name: o.name, error: o.error }); }
    }
    if (failed.length) {
      throw new Error(`创建集合失败：${failed.map(f => f.name + '（' + f.error + '）').join('；')}`);
    }
    return { created, existing, failed, collections: COLLECTIONS };
  }

  /* ---------------- snapshots ---------------- */

  async function listSnapshots() {
    const docs = await fetchAll('snapshots');
    return docs
      .map(d => {
        const s = stripId(d);
        if (!s.date && d._id) s.date = d._id;
        return s;
      })
      .filter(s => s && s.date)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
  }

  async function getSnapshot(date) {
    const doc = await getDocRaw('snapshots', date);
    if (!doc) return null;
    const s = stripId(doc);
    if (!s.date) s.date = date;
    return s;
  }

  async function putSnapshot(date, snap) {
    const body = clone(stripId(snap));
    body.date = date;
    body.weekday = body.weekday || weekdayLabel(date);
    body.total = body.total || FIELDS.length;
    if (body.filled == null) body.filled = filledCount(body.items || {});
    if (!body.status) body.status = body.filled === FIELDS.length ? 'complete' : 'partial';
    body.items = body.items || {};
    await setDoc('snapshots', date, body);
    return body;
  }

  /**
   * 把一次抓取成功的结果并入指定日期的快照。规则与本地 store.mergeIntoDate 完全一致：
   * 只新增/更新本次成功取到的字段；失败或缺失字段一律保持原值，不删除任何已有条目；
   * 没有任何有效数值且原本无快照时不新建；值无变化时不写库。
   */
  async function mergeIntoDate(date, candidateItems, meta = {}) {
    const existingRaw = await getDocRaw('snapshots', date);
    const existing = existingRaw ? stripId(existingRaw) : null;
    const validItems = Object.entries(candidateItems || {})
      .filter(([, val]) => val && typeof val.v === 'number' && Number.isFinite(val.v));
    if (!existing && !validItems.length) {
      return { snapshot: null, changed: false, added: 0, updated: 0 };
    }
    const items = existing ? clone(existing.items || {}) : {};
    let added = 0, updated = 0;
    for (const [key, val] of validItems) {
      if (typeof val.v !== 'number' || !Number.isFinite(val.v)) continue;
      const prev = items[key];
      if (!prev) added++;
      else if (prev.v !== val.v || prev.src !== val.src) updated++;
      if (!prev || prev.v !== val.v || prev.src !== val.src) {
        items[key] = val;
      }
    }
    const changed = added + updated > 0 || !existing;
    if (!changed) {
      return { snapshot: existing, changed: false, added, updated };
    }
    const now = new Date().toISOString();
    const snap = buildSnapshot(date, items, {
      origin: existing ? existing.origin : 'crawl',
      savedAt: existing ? existing.savedAt : now,
      updatedAt: now,
      runId: meta.runId || null,
      note: existing ? existing.note : ''
    });
    await putSnapshot(date, snap);
    return { snapshot: snap, changed: true, added, updated };
  }

  /* ---------------- logs ---------------- */

  async function hasLog(id) {
    if (!id) return false;
    return !!(await getDocRaw('logs', id));
  }

  async function trimLogs() {
    // 只保留最新 MAX_LOGS 条（按 startedAt 倒序）
    try {
      const res = await col('logs').orderBy('startedAt', 'desc').skip(MAX_LOGS).limit(100).get();
      const stale = (res && res.data) || [];
      for (const d of stale) {
        if (d && d._id) await col('logs').doc(d._id).remove();
      }
      return stale.length;
    } catch (_) { return 0; /* 清理失败不影响日志写入 */ }
  }

  async function appendLog(entry, opts = {}) {
    const e = clone(entry || {});
    const id = e.id || e.runId || `log-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    e.id = id;
    delete e._id;
    try {
      await col('logs').add({ data: { ...e, _id: id } });
    } catch (err) {
      // 同一 runId 重复写入视为幂等成功（不覆盖原日志）
      if (!isDuplicateError(err)) throw err;
      return e;
    }
    if (!opts.skipTrim) await trimLogs();
    return e;
  }

  /** 迁移用：一次取回全部日志 ID，避免逐条查询 */
  async function listLogIds() {
    const docs = await fetchAll('logs');
    return docs.map(d => d._id || d.id).filter(Boolean);
  }

  async function getLogs(limit = 30) {
    const n = Math.min(Math.max(Number(limit) || 30, 1), 500);
    let docs = [];
    try {
      const res = await col('logs').orderBy('startedAt', 'desc').limit(n).get();
      docs = (res && res.data) || [];
    } catch (_) {
      // 兼容个别未建 startedAt 索引/字段的情况：退化为全量读取后排序
      docs = await fetchAll('logs');
    }
    return docs
      .map(d => stripId(d))
      .filter(l => l && (l.id || l.startedAt))
      .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
      .slice(0, n);
  }

  /* ---------------- status ---------------- */

  function normalizeStatus(raw) {
    const st = Object.assign({ sources: {}, lastRunAt: null, scheduler: null }, stripId(raw) || {});
    if (!st.sources || typeof st.sources !== 'object') st.sources = {};
    return st;
  }

  async function getStatus() {
    const doc = await getDocRaw('status', STATUS_ID);
    return normalizeStatus(doc);
  }

  async function saveStatus(status) {
    const body = normalizeStatus(status);
    await setDoc('status', STATUS_ID, body);
    return body;
  }

  /** 更新来源状态；第三参 scheduler 提供时同一次写库一并更新（抓取流程用） */
  async function setSourceStatuses(map, runAt, scheduler) {
    const st = await getStatus();
    Object.assign(st.sources, map || {});
    st.lastRunAt = runAt || new Date().toISOString();
    if (scheduler !== undefined) st.scheduler = scheduler;
    await saveStatus(st);
    return st;
  }

  async function setSchedulerInfo(info) {
    const st = await getStatus();
    st.scheduler = info;
    await saveStatus(st);
    return st;
  }

  /**
   * 迁移用（以 seed 为准同步状态）：
   * - 状态文档缺失：按 seed 创建（返回 'created'）；
   * - 已存在：seed 提供的字段覆盖现有值（sources 按来源合并、同名来源以 seed 为准，seed 未提供的来源/字段保留）；
   *   合并结果与现有完全一致时不写库（返回 'skipped'），否则写入并返回 'updated'。
   * 这样在本地新增抓取后，重建 seed 再执行 migrate 即可把最新状态同步到云端；重复执行幂等。
   */
  async function mergeStatusIfMissing(seed) {
    if (!seed || typeof seed !== 'object') return 'skipped';
    const existingRaw = await getDocRaw('status', STATUS_ID);
    const existing = normalizeStatus(existingRaw);
    const next = normalizeStatus(existing);
    if (seed.sources && typeof seed.sources === 'object') {
      next.sources = Object.assign({}, existing.sources, clone(seed.sources));
    }
    if (seed.lastRunAt !== undefined) next.lastRunAt = seed.lastRunAt;
    if (seed.scheduler !== undefined) next.scheduler = seed.scheduler;
    if (!existingRaw) {
      await saveStatus(next);
      return 'created';
    }
    if (isDeepStrictEqual(existing, next)) return 'skipped';
    await saveStatus(next);
    return 'updated';
  }

  /* ---------------- locks（抓取互斥） ---------------- */

  async function acquireLock(owner) {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const existing = await getDocRaw('locks', LOCK_ID);
    if (existing) {
      const at = Date.parse(existing.at || '') || 0;
      const expired = !at || now - at > LOCK_TTL_MS;
      if (!expired) return { ok: false, owner: existing.owner || null, at: existing.at || null };
      await setDoc('locks', LOCK_ID, { owner, at: nowIso });
      return { ok: true, owner, at: nowIso, tookOver: true };
    }
    try {
      await col('locks').add({ data: { _id: LOCK_ID, owner, at: nowIso } });
      return { ok: true, owner, at: nowIso };
    } catch (e) {
      if (isDuplicateError(e)) {
        const doc = await getDocRaw('locks', LOCK_ID);
        return { ok: false, owner: (doc && doc.owner) || null, at: (doc && doc.at) || null };
      }
      throw e;
    }
  }

  async function refreshLock(owner) {
    const existing = await getDocRaw('locks', LOCK_ID);
    if (!existing || existing.owner !== owner) return false;
    await setDoc('locks', LOCK_ID, { owner, at: new Date().toISOString() });
    return true;
  }

  async function releaseLock(owner) {
    const existing = await getDocRaw('locks', LOCK_ID);
    if (!existing) return true;
    if (existing.owner !== owner) return false;
    await col('locks').doc(LOCK_ID).remove();
    return true;
  }

  return {
    ensureCollections,
    listSnapshots, getSnapshot, putSnapshot, mergeIntoDate,
    appendLog, hasLog, getLogs, listLogIds, trimLogs,
    getStatus, saveStatus, setSourceStatuses, setSchedulerInfo, mergeStatusIfMissing,
    acquireLock, refreshLock, releaseLock
  };
}

module.exports = {
  createStoreCloud, COLLECTIONS, MAX_LOGS, LOCK_TTL_MS,
  isNotFoundError, isDuplicateError, isCollectionExistsError,
  buildSnapshot, filledCount, weekdayLabel
};
