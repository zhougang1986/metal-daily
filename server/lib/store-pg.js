'use strict';

/**
 * PostgreSQL 版存储层：当前云开发环境是 PG 模式（未开通文档型数据库，也无 pgdoc 插件），
 * 云函数 metals 通过 TCB 云 API ExecutePGSql 读写 public.metals_docs 单表，实现与
 * store-cloud.js 相同的存储语义：
 *   listSnapshots / getSnapshot / putSnapshot / mergeIntoDate
 *   appendLog / hasLog / getLogs / listLogIds / trimLogs
 *   getStatus / saveStatus / setSourceStatuses / setSchedulerInfo / mergeStatusIfMissing
 *   ensureCollections（建表，幂等）
 *   acquireLock / refreshLock / releaseLock（抓取互斥锁，阶段 2 使用）
 *   bulkMergeSeed（migrate 专用：一次 SQL 完成批量导入，减少云 API 往返）
 *
 * 表结构（单表多集合，coll + id 为主键，data 为 JSONB 文档）：
 *   public.metals_docs(coll text, id text, data jsonb, updated_at timestamptz, PRIMARY KEY(coll, id))
 *   coll 取值：snapshots（id=日期 YYYY-MM-DD）、logs（id=日志 runId）、status（id=global）、locks（id=crawl）
 *
 * 访问控制：只经云函数执行角色（TCB_QcsRole，应用层管理角色）调用 ExecutePGSql；
 * 建表后立即 REVOKE anon / authenticated，避免 public schema 表通过 PostgREST 暴露给小程序端/匿名。
 *
 * 参数：createStorePg(exec) —— exec(sqlText) => Promise<{ rows, affectedRows }>，通常是 tcb-sql.js 的 executePGSql。
 *
 * 注意：ExecutePGSql 返回的 jsonb 列是 JSON 字符串，数值/布尔列可能是字符串，统一在 parseData / toNum 中处理。
 */

const { isDeepStrictEqual } = require('util');
const { FIELDS } = require('../config/fields');
const { weekdayLabel } = require('./stats-core');

const TABLE = 'public.metals_docs';
const COLLECTIONS = ['snapshots', 'logs', 'status', 'locks'];
const MAX_LOGS = 500;
const STATUS_ID = 'global';
const LOCK_ID = 'crawl';
const LOCK_TTL_MS = 5 * 60 * 1000;
const LOCK_TTL_SQL = `${Math.round(LOCK_TTL_MS / 60000)} minutes`;

/* ---------------- 通用工具 ---------------- */

function quote(v) {
  return `'${String(v).replace(/'/g, "''")}'`;
}

function jsonb(v) {
  return `${quote(JSON.stringify(v))}::jsonb`;
}

function clone(obj) {
  return obj == null ? obj : JSON.parse(JSON.stringify(obj));
}

function errorText(e) {
  return String((e && (e.errMsg || e.message)) || e || '');
}

function toNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** jsonb 列还原为对象（接口可能返回 JSON 字符串或已解析对象） */
function parseData(v) {
  if (v == null) return null;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (_) { return null; }
  }
  return typeof v === 'object' ? v : null;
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

function normalizeStatus(raw) {
  const st = Object.assign({ sources: {}, lastRunAt: null, scheduler: null }, raw && typeof raw === 'object' ? clone(raw) : {});
  if (!st.sources || typeof st.sources !== 'object') st.sources = {};
  return st;
}

function normalizeSeedSnapshots(seedSnapshots) {
  if (!seedSnapshots) return {};
  if (Array.isArray(seedSnapshots)) {
    return Object.fromEntries(seedSnapshots.filter(s => s && s.date).map(s => [s.date, s]));
  }
  return seedSnapshots;
}

/* ---------------- 存储工厂 ---------------- */

function createStorePg(exec) {
  if (typeof exec !== 'function') throw new Error('createStorePg 需要 exec(sql) 函数（tcb-sql.js 的 executePGSql）');

  async function sql(text) {
    const res = await exec(text);
    return { rows: (res && res.rows) || [], affectedRows: toNum(res && res.affectedRows, 0) };
  }

  async function getDoc(coll, id) {
    const { rows } = await sql(`SELECT data FROM ${TABLE} WHERE coll=${quote(coll)} AND id=${quote(id)} LIMIT 1`);
    if (!rows.length) return null;
    return parseData(rows[0].data);
  }

  async function upsertDoc(coll, id, data) {
    const body = clone(data) || {};
    delete body._id;
    await sql(
      `INSERT INTO ${TABLE} (coll, id, data, updated_at) VALUES (${quote(coll)}, ${quote(id)}, ${jsonb(body)}, now()) ` +
      `ON CONFLICT (coll, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`
    );
    return body;
  }

  /* ---------------- 建表 ---------------- */

  async function ensureCollections() {
    const check = await sql(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='metals_docs'`
    );
    const existed = toNum(check.rows[0] && check.rows[0].n, 0) > 0;
    await sql(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (` +
      `coll text NOT NULL, id text NOT NULL, data jsonb NOT NULL, ` +
      `updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (coll, id))`
    );
    // 收紧权限：数据只经云函数服务端访问，匿名/登录角色不授予任何表权限
    let revoked = true;
    try {
      await sql(`REVOKE ALL ON ${TABLE} FROM anon, authenticated`);
    } catch (_) { revoked = false; }
    return {
      created: existed ? [] : ['metals_docs'],
      existing: existed ? ['metals_docs'] : [],
      failed: [],
      collections: COLLECTIONS,
      table: TABLE,
      revokedAnonWrite: revoked
    };
  }

  /* ---------------- snapshots ---------------- */

  async function listSnapshots() {
    const { rows } = await sql(`SELECT data FROM ${TABLE} WHERE coll='snapshots'`);
    return rows
      .map(r => parseData(r.data))
      .filter(s => s && s.date)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
  }

  async function getSnapshot(date) {
    const doc = await getDoc('snapshots', date);
    if (!doc) return null;
    if (!doc.date) doc.date = date;
    return doc;
  }

  async function putSnapshot(date, snap) {
    const body = clone(snap) || {};
    body.date = date;
    body.weekday = body.weekday || weekdayLabel(date);
    body.total = body.total || FIELDS.length;
    if (body.filled == null) body.filled = filledCount(body.items || {});
    if (!body.status) body.status = body.filled === FIELDS.length ? 'complete' : 'partial';
    body.items = body.items || {};
    await upsertDoc('snapshots', date, body);
    return body;
  }

  /**
   * 把一次抓取成功的结果并入指定日期的快照（规则与 store-cloud.mergeIntoDate / 本地 store.mergeIntoDate 一致）：
   * 只新增/更新本次成功取到的字段；失败或缺失字段一律保持原值，不删除任何已有条目；
   * 没有任何有效数值且原本无快照时不新建；值无变化时不写库。
   */
  async function mergeIntoDate(date, candidateItems, meta = {}) {
    const existing = await getDoc('snapshots', date);
    const validItems = Object.entries(candidateItems || {})
      .filter(([, val]) => val && typeof val.v === 'number' && Number.isFinite(val.v));
    if (!existing && !validItems.length) {
      return { snapshot: null, changed: false, added: 0, updated: 0 };
    }
    const items = existing ? clone(existing.items || {}) : {};
    let added = 0, updated = 0;
    for (const [key, val] of validItems) {
      const prev = items[key];
      if (!prev) added++;
      else if (prev.v !== val.v || prev.src !== val.src) updated++;
      if (!prev || prev.v !== val.v || prev.src !== val.src) items[key] = val;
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

  async function appendLog(entry, opts = {}) {
    const e = clone(entry || {});
    const id = e.id || e.runId || `log-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    e.id = id;
    delete e._id;
    // 幂等：同一 id 已存在则忽略（保留原日志，不覆盖）
    await sql(
      `INSERT INTO ${TABLE} (coll, id, data, updated_at) VALUES ('logs', ${quote(id)}, ${jsonb(e)}, now()) ` +
      `ON CONFLICT (coll, id) DO NOTHING`
    );
    if (!opts.skipTrim) await trimLogs();
    return e;
  }

  async function hasLog(id) {
    if (!id) return false;
    const doc = await getDoc('logs', id);
    return !!doc;
  }

  async function listLogIds() {
    const { rows } = await sql(`SELECT id FROM ${TABLE} WHERE coll='logs'`);
    return rows.map(r => r.id).filter(Boolean);
  }

  async function getLogs(limit = 30) {
    const n = Math.min(Math.max(Number(limit) || 30, 1), MAX_LOGS);
    const { rows } = await sql(
      `SELECT data FROM ${TABLE} WHERE coll='logs' ` +
      `ORDER BY data->>'startedAt' DESC NULLS LAST, id DESC LIMIT ${Math.round(n)}`
    );
    return rows
      .map(r => parseData(r.data))
      .filter(l => l && (l.id || l.startedAt))
      .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
      .slice(0, n);
  }

  /** 只保留最新 MAX_LOGS 条（按 startedAt 倒序）；清理失败不影响日志写入 */
  async function trimLogs() {
    try {
      const { rows } = await sql(
        `WITH del AS (DELETE FROM ${TABLE} WHERE coll='logs' AND id NOT IN (` +
        `SELECT id FROM ${TABLE} WHERE coll='logs' ` +
        `ORDER BY data->>'startedAt' DESC NULLS LAST, id DESC LIMIT ${MAX_LOGS}) RETURNING 1) ` +
        `SELECT count(*)::int AS n FROM del`
      );
      return toNum(rows[0] && rows[0].n, 0);
    } catch (_) { return 0; }
  }

  /* ---------------- status ---------------- */

  async function getStatus() {
    return normalizeStatus(await getDoc('status', STATUS_ID));
  }

  async function saveStatus(status) {
    const body = normalizeStatus(status);
    await upsertDoc('status', STATUS_ID, body);
    return body;
  }

  /** 更新来源状态；第三参 scheduler 提供时同一次写库一并更新（抓取流程用，减少 ExecutePGSql 往返） */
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
   * 迁移用（以 seed 为准同步状态，与 store-cloud.mergeStatusIfMissing 同一规则）：
   * 缺失时创建（'created'）；已存在时 seed 提供的字段覆盖现有值（sources 按来源合并、同名来源以 seed 为准），
   * 合并结果与现有完全一致时不写库（'skipped'），否则写入并返回 'updated'。
   */
  function mergeStatusDoc(existing, seed) {
    const base = normalizeStatus(existing);
    const next = normalizeStatus(base);
    if (seed.sources && typeof seed.sources === 'object') {
      next.sources = Object.assign({}, base.sources, clone(seed.sources));
    }
    if (seed.lastRunAt !== undefined) next.lastRunAt = seed.lastRunAt;
    if (seed.scheduler !== undefined) next.scheduler = seed.scheduler;
    return next;
  }

  async function mergeStatusIfMissing(seed) {
    if (!seed || typeof seed !== 'object') return 'skipped';
    const existing = await getDoc('status', STATUS_ID);
    const next = mergeStatusDoc(existing, seed);
    if (!existing) {
      await saveStatus(next);
      return 'created';
    }
    if (isDeepStrictEqual(normalizeStatus(existing), next)) return 'skipped';
    await saveStatus(next);
    return 'updated';
  }

  /* ---------------- locks（抓取互斥，阶段 2 使用） ---------------- */

  /**
   * 原子抢占：INSERT ... ON CONFLICT DO UPDATE ... WHERE 锁已过期。
   * 锁不存在或已过期（now - at > TTL）时写入成功（返回 acquired=1）；
   * 否则不改动，再读取当前持锁人返回。
   * 注意：ExecutePGSql 对 DML 的 RETURNING/影响行数不直接返回，统一用「DML 放 CTE + SELECT 计数」拿到结果。
   */
  async function acquireLock(owner) {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const { rows } = await sql(
      `WITH up AS (INSERT INTO ${TABLE} AS m (coll, id, data, updated_at) ` +
      `VALUES ('locks', ${quote(LOCK_ID)}, ${jsonb({ owner, at: nowIso })}, now()) ` +
      `ON CONFLICT (coll, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now() ` +
      `WHERE (m.data->>'at') IS NULL OR (m.data->>'at')::timestamptz < now() - interval '${LOCK_TTL_SQL}' ` +
      `RETURNING 1) SELECT count(*)::int AS acquired FROM up`
    );
    if (toNum(rows[0] && rows[0].acquired, 0) > 0) return { ok: true, owner, at: nowIso };
    const cur = await getDoc('locks', LOCK_ID);
    return { ok: false, owner: (cur && cur.owner) || null, at: (cur && cur.at) || null };
  }

  async function refreshLock(owner) {
    const { rows } = await sql(
      `WITH up AS (UPDATE ${TABLE} SET data = ${jsonb({ owner, at: new Date().toISOString() })}, updated_at = now() ` +
      `WHERE coll='locks' AND id=${quote(LOCK_ID)} AND data->>'owner' = ${quote(owner)} RETURNING 1) ` +
      `SELECT count(*)::int AS n FROM up`
    );
    return toNum(rows[0] && rows[0].n, 0) > 0;
  }

  async function releaseLock(owner) {
    const { rows } = await sql(
      `WITH del AS (DELETE FROM ${TABLE} WHERE coll='locks' AND id=${quote(LOCK_ID)} AND data->>'owner' = ${quote(owner)} RETURNING 1) ` +
      `SELECT count(*)::int AS n FROM del`
    );
    if (toNum(rows[0] && rows[0].n, 0) > 0) return true;
    const cur = await getDoc('locks', LOCK_ID);
    return !cur; // 锁已不存在视为已释放；被他人持有则返回 false
  }

  /* ---------------- migrate 专用批量导入 ---------------- */

  /**
   * 一次性合并迁移种子：快照只补缺失日期；日志按 id 去重只补缺失；状态缺失时创建、存在时只补缺失字段。
   * 读取现有键 1 次 SQL + 写入 1 条多 CTE 语句（+ 必要时 1 条裁剪），避免多次云 API 往返。
   */
  async function bulkMergeSeed(seedData) {
    if (!seedData || !seedData.snapshots) throw new Error('缺少迁移数据');
    const out = {
      snapshots: { added: 0, skipped: 0, dates: [] },
      logs: { added: 0, skipped: 0 },
      status: 'skipped'
    };

    const { rows } = await sql(
      `SELECT coll, id, CASE WHEN coll='logs' THEN NULL ELSE data END AS data FROM ${TABLE} ` +
      `WHERE coll IN ('snapshots','logs','status')`
    );
    const snapDates = new Set();
    const logIds = new Set();
    let statusExisting = null;
    for (const r of rows) {
      if (r.coll === 'snapshots') snapDates.add(r.id);
      else if (r.coll === 'logs') logIds.add(r.id);
      else if (r.coll === 'status' && r.id === STATUS_ID) statusExisting = parseData(r.data);
    }

    const snapsToAdd = [];
    const snaps = normalizeSeedSnapshots(seedData.snapshots);
    for (const [date, snap] of Object.entries(snaps)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !snap || typeof snap !== 'object') continue;
      if (snapDates.has(date)) { out.snapshots.skipped++; continue; }
      const body = Object.assign({}, clone(snap), { date });
      delete body._id;
      snapsToAdd.push(body);
      out.snapshots.dates.push(date);
    }
    out.snapshots.added = snapsToAdd.length;

    const logsToAdd = [];
    for (const log of seedData.logs || []) {
      const id = log && (log.id || log._id);
      if (!id) continue;
      if (logIds.has(id)) { out.logs.skipped++; continue; }
      const body = clone(log);
      body.id = id;
      delete body._id;
      logsToAdd.push(body);
    }
    out.logs.added = logsToAdd.length;

    // 状态合并规则与 mergeStatusIfMissing 相同：seed 提供的字段以 seed 为准，内容无变化则 skipped
    let statusBody = null;
    const seedStatus = seedData.status && typeof seedData.status === 'object' ? seedData.status : null;
    if (seedStatus) {
      const next = mergeStatusDoc(statusExisting, seedStatus);
      if (!statusExisting) { statusBody = next; out.status = 'created'; }
      else if (!isDeepStrictEqual(normalizeStatus(statusExisting), next)) { statusBody = next; out.status = 'updated'; }
    }

    if (snapsToAdd.length || logsToAdd.length || statusBody) {
      const parts = [];
      const selects = [];
      if (snapsToAdd.length) {
        parts.push(
          `a AS (INSERT INTO ${TABLE} (coll, id, data) ` +
          `SELECT 'snapshots', x->>'date', x FROM jsonb_array_elements(${jsonb(snapsToAdd)}) AS t(x) ` +
          `ON CONFLICT (coll, id) DO NOTHING RETURNING 1)`
        );
        selects.push('(SELECT count(*)::int FROM a) AS s_added');
      }
      if (logsToAdd.length) {
        parts.push(
          `b AS (INSERT INTO ${TABLE} (coll, id, data) ` +
          `SELECT 'logs', x->>'id', x FROM jsonb_array_elements(${jsonb(logsToAdd)}) AS t(x) ` +
          `ON CONFLICT (coll, id) DO NOTHING RETURNING 1)`
        );
        selects.push('(SELECT count(*)::int FROM b) AS l_added');
      }
      if (statusBody) {
        parts.push(
          `c AS (INSERT INTO ${TABLE} (coll, id, data, updated_at) ` +
          `VALUES ('status', ${quote(STATUS_ID)}, ${jsonb(statusBody)}, now()) ` +
          `ON CONFLICT (coll, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now() RETURNING 1)`
        );
        selects.push('(SELECT count(*)::int FROM c) AS st_written');
      }
      await sql(`WITH ${parts.join(', ')} SELECT ${selects.join(', ')}`);
    }
    if (logsToAdd.length) await trimLogs();
    return out;
  }

  return {
    ensureCollections,
    listSnapshots, getSnapshot, putSnapshot, mergeIntoDate,
    appendLog, hasLog, getLogs, listLogIds, trimLogs,
    getStatus, saveStatus, setSourceStatuses, setSchedulerInfo, mergeStatusIfMissing,
    acquireLock, refreshLock, releaseLock,
    bulkMergeSeed
  };
}

module.exports = {
  createStorePg, TABLE, COLLECTIONS, MAX_LOGS, LOCK_TTL_MS,
  quote, jsonb, parseData, buildSnapshot, filledCount, weekdayLabel
};
