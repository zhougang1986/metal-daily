'use strict';

/**
 * 云函数 metals 的动作分派（不直接依赖 wx-server-sdk，便于本地用内存假库测试）。
 *
 * 统一返回信封：
 *   成功：{ ok: true, data: ... }
 *   失败：{ ok: false, code: 'BAD_REQUEST' | 'FORBIDDEN' | 'NOT_FOUND' | 'BUSY' | 'UNKNOWN_ACTION' | 'INTERNAL' | ..., error: '...' }
 *
 * action 清单（阶段 2）：
 *   health / whoami / meta / snapshots / overview / compare / fieldStats / status
 *   setup / migrate（管理员或控制台无 OPENID）
 *   crawl（管理员或控制台无 OPENID；加锁 → 抓取 → 合并快照 → 日志 → 状态 → 释放锁）
 * 事件分派：
 *   - 定时触发器事件（无 action 且 Type === 'Timer' 或带 TriggerName、无 OPENID）→ 定时抓取（trigger='schedule'）；
 *     当日已成功（saved/no_change）跳过；锁被占用跳过；支持 16:10 主触发器与 16:40 补偿触发器
 *   - 带 OPENID 的 Timer 事件视为伪造，403
 */

const { FIELDS, GROUPS } = require('../config/fields');
const { createStats, weekdayLabel } = require('../lib/stats-core');
const { createCrawler } = require('../lib/crawl-core');

const SCHEDULER_DEFAULTS = {
  time: '16:10',
  days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
  enabled: true,
  timezone: 'Asia/Shanghai'
};

function normalizeScheduler(sch) {
  return Object.assign({}, SCHEDULER_DEFAULTS, sch && typeof sch === 'object' ? sch : {});
}

/** 定时触发器类型：config.json 中主触发器 dailyCrawl、补偿触发器 dailyCrawlBackup */
function timerKind(event) {
  const name = String((event && (event.TriggerName || event.triggerName)) || '').trim();
  return name === 'dailyCrawlBackup' ? 'backup' : 'main';
}

function errorText(e) {
  return (e && e.message) || String(e);
}

function httpError(message, statusCode, code) {
  const e = new Error(message);
  e.statusCode = statusCode;
  if (code) e.code = code;
  return e;
}

function todayShanghai(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
}

function assertDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw httpError('日期格式应为 YYYY-MM-DD', 400);
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) {
    throw httpError(`无效日期：${date}`, 400);
  }
}

function toEnvelopeError(e) {
  const statusCode = e && e.statusCode;
  const code = (e && e.code) || ({
    400: 'BAD_REQUEST', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'BUSY', 501: 'NOT_IMPLEMENTED'
  }[statusCode]) || 'INTERNAL';
  return { ok: false, code, error: errorText(e) };
}

function normalizeSeedSnapshots(seedSnapshots) {
  if (!seedSnapshots) return {};
  if (Array.isArray(seedSnapshots)) {
    return Object.fromEntries(seedSnapshots.filter(s => s && s.date).map(s => [s.date, s]));
  }
  return seedSnapshots;
}

function createHandler({ store, env = '', admins = [], seed = null, adapters = null } = {}) {
  if (!store) throw new Error('createHandler 需要 store');
  const adminSet = new Set((admins || []).map(x => String(x || '').trim()).filter(Boolean));
  // 控制台/定时器等无 OPENID 调用视为服务端；小程序端调用必须是管理员名单内用户
  const isAdmin = openid => !openid || adminSet.has(openid);

  // 抓取器延迟创建：只读 action 的冷启动不加载适配器/HTTP 工具；测试可注入假适配器
  let crawler = null;
  function getCrawler() {
    if (!crawler) crawler = createCrawler({ store, adapters: adapters || undefined });
    return crawler;
  }

  function newLockOwner(prefix) {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  async function releaseQuietly(owner) {
    try { await store.releaseLock(owner); } catch (_) { /* 锁有 5 分钟 TTL 兜底，不掩盖主错误 */ }
  }

  /** 手动抓取：加锁 → 抓取（合并/日志/状态在 crawl-core 内完成）→ 释放锁；锁被占用返回 409 BUSY */
  async function runManualCrawl(date) {
    const owner = newLockOwner('manual');
    const lock = await store.acquireLock(owner);
    if (!lock || !lock.ok) {
      throw httpError(`已有抓取任务在执行${lock && lock.owner ? '（' + lock.owner + '）' : ''}，请稍后再试`, 409, 'BUSY');
    }
    try {
      return await getCrawler().runCrawl({ date, trigger: 'manual' });
    } finally {
      await releaseQuietly(owner);
    }
  }

  /**
   * 定时抓取（Timer 事件，trigger = 'schedule'）：
   * - 当日已成功（saved / no_change）→ 返回 { skipped:true, reason:'already-run' }，主触发器与 16:40 补偿触发器都不重复抓；
   * - 锁被占用 → 返回 { skipped:true, reason:'busy' }（不视为失败，补偿触发器稍后会再判断）；
   * - 成功 → 在写入来源状态的同一次状态保存里更新 scheduler.lastAutoRunDate / lastOutcome / lastLogId；
   * - 异常 → 尽力记录 scheduler.lastOutcome = 'error'（附 lastError），再抛出原错误；已有快照不受影响。
   */
  async function runTimerCrawl(event) {
    const kind = timerKind(event);
    const today = todayShanghai();
    const st = await store.getStatus();
    const sch = normalizeScheduler(st.scheduler);
    const lastOutcome = sch.lastOutcome;
    if (sch.lastAutoRunDate === today && (lastOutcome === 'saved' || lastOutcome === 'no_change')) {
      return {
        skipped: true, reason: 'already-run', trigger: kind, today,
        date: sch.lastAutoRunDate, outcome: lastOutcome, lastLogId: sch.lastLogId || null,
        message: `今日（${today}）已成功抓取（${lastOutcome}），无需重复执行`
      };
    }
    const owner = newLockOwner(kind === 'backup' ? 'backup' : 'schedule');
    const lock = await store.acquireLock(owner);
    if (!lock || !lock.ok) {
      return {
        skipped: true, reason: 'busy', trigger: kind, today, owner: (lock && lock.owner) || null,
        message: '已有抓取任务在执行，本次定时触发跳过'
      };
    }
    try {
      return await getCrawler().runCrawl({
        trigger: 'schedule',
        scheduler: (done) => Object.assign({}, sch, {
          lastAutoRunDate: today,
          lastOutcome: done.outcome,
          lastLogId: done.id
        })
      });
    } catch (e) {
      try {
        await store.setSchedulerInfo(Object.assign({}, sch, {
          lastAutoRunDate: today,
          lastOutcome: 'error',
          lastError: String((e && e.message) || e).slice(0, 300)
        }));
      } catch (_) { /* 状态记录失败不掩盖原始错误 */ }
      throw e;
    } finally {
      await releaseQuietly(owner);
    }
  }

  async function buildStats() {
    const snapshots = await store.listSnapshots();
    const status = await store.getStatus();
    return createStats({
      listSnapshots: () => snapshots,
      getSnapshot: date => snapshots.find(s => s.date === date) || null,
      getStatus: () => status,
      weekdayLabel
    });
  }

  async function runMigrate(seedData) {
    if (!seedData || !seedData.snapshots) {
      throw httpError('缺少迁移数据（seed/migrate-data.json）', 500);
    }
    // PostgreSQL 存储层：批量合并走单条 SQL（多 CTE），减少云 API 往返
    if (typeof store.bulkMergeSeed === 'function') {
      return await store.bulkMergeSeed(seedData);
    }
    const out = {
      snapshots: { added: 0, skipped: 0, dates: [] },
      logs: { added: 0, skipped: 0 },
      status: 'skipped'
    };
    const snaps = normalizeSeedSnapshots(seedData.snapshots);
    for (const [date, snap] of Object.entries(snaps)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !snap || typeof snap !== 'object') continue;
      const exists = await store.getSnapshot(date);
      if (exists) { out.snapshots.skipped++; continue; }
      const body = Object.assign({}, snap, { date });
      await store.putSnapshot(date, body);
      out.snapshots.added++;
      out.snapshots.dates.push(date);
    }
    // 日志：一次取回已有 ID（减少云数据库往返，避免触发云函数默认 3 秒超时）
    const existingLogIds = new Set(
      typeof store.listLogIds === 'function' ? await store.listLogIds() : []
    );
    for (const log of seedData.logs || []) {
      const id = log && (log.id || log._id);
      if (!id) continue;
      if (existingLogIds.has(id)) { out.logs.skipped++; continue; }
      await store.appendLog(log, { skipTrim: true });
      out.logs.added++;
    }
    if (out.logs.added && typeof store.trimLogs === 'function') await store.trimLogs();
    out.status = await store.mergeStatusIfMissing(seedData.status || null);
    return out;
  }

  async function dispatch(event, ctx) {
    const openid = (ctx && ctx.openid) || '';
    const action = String((event && event.action) || '').trim();
    const isTimer = !action && !!(event && (event.Type === 'Timer' || event.TriggerName));

    // 定时触发器事件：平台触发没有 OPENID；带 OPENID 的 Timer 事件不是平台触发，拒绝绕过权限
    if (isTimer) {
      if (openid) throw httpError('无权限：定时事件仅由平台触发', 403, 'FORBIDDEN');
      return await runTimerCrawl(event);
    }
    if (!action) throw httpError('缺少 action 参数', 400);

    switch (action) {
      case 'health': {
        await store.getStatus();
        return { time: new Date().toISOString(), today: todayShanghai(), env: ctx.env || env, db: 'ok' };
      }
      case 'whoami': {
        return {
          openid: openid || null,
          unionid: (ctx && ctx.unionid) || null,
          env: ctx.env || env,
          isAdmin: isAdmin(openid)
        };
      }
      case 'meta': {
        const stats = await buildStats();
        const st = await store.getStatus();
        return {
          fields: FIELDS,
          groups: GROUPS,
          sources: stats.sourceList(),
          serverTime: new Date().toISOString(),
          today: todayShanghai(),
          scheduler: st.scheduler || null
        };
      }
      case 'snapshots': {
        const stats = await buildStats();
        return stats.listSnapshots();
      }
      case 'overview': {
        const date = event.date || undefined;
        if (date) assertDate(date);
        const stats = await buildStats();
        return stats.overview(date);
      }
      case 'compare': {
        const stats = await buildStats();
        return stats.compare(event.a, event.b);
      }
      case 'fieldStats': {
        const key = typeof event.key === 'string' ? event.key : '';
        const stats = await buildStats();
        return stats.fieldStats(key);
      }
      case 'status': {
        const stats = await buildStats();
        const st = await store.getStatus();
        const logs = await store.getLogs(10);
        return {
          sources: stats.sourceList(),
          lastRunAt: st.lastRunAt,
          scheduler: st.scheduler || null,
          today: todayShanghai(),
          logs,
          canCrawl: isAdmin(openid)
        };
      }
      case 'logs': {
        // 阶段 4：全量日志导出，供数据对齐/备份使用（最多 500 条）；仅管理员或控制台
        if (!isAdmin(openid)) throw httpError('无权限：该操作仅限管理员', 403, 'FORBIDDEN');
        const list = await store.getLogs(500);
        return { list, total: list.length };
      }
      case 'setup': {
        if (!isAdmin(openid)) throw httpError('无权限：该操作仅限管理员', 403, 'FORBIDDEN');
        return await store.ensureCollections();
      }
      case 'migrate': {
        if (!isAdmin(openid)) throw httpError('无权限：该操作仅限管理员', 403, 'FORBIDDEN');
        return await runMigrate(seed);
      }
      case 'crawl': {
        if (!isAdmin(openid)) throw httpError('无权限：抓取仅限管理员', 403, 'FORBIDDEN');
        let date;
        if (event.date !== undefined && event.date !== null && event.date !== '') {
          if (typeof event.date !== 'string') throw httpError('日期格式应为 YYYY-MM-DD', 400);
          date = event.date.trim();
          assertDate(date);
        }
        return await runManualCrawl(date);
      }
      default:
        throw httpError(`未知 action：${action}`, 400, 'UNKNOWN_ACTION');
    }
  }

  async function handle(event = {}, ctx = {}) {
    try {
      const data = await dispatch(event || {}, ctx || {});
      return { ok: true, data };
    } catch (e) {
      return toEnvelopeError(e);
    }
  }

  return { handle, isAdmin, buildStats, runMigrate };
}

module.exports = { createHandler, todayShanghai, assertDate, toEnvelopeError, httpError };
