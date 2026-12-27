'use strict';

/**
 * 阶段 0 探针核心：只读抓取 5 个已接入来源，逐字段核对 14 项报价。
 * 不读写 data/ 下的任何快照、日志或状态；本地 CLI 与云端探针函数共用这一份逻辑。
 */

const { FIELDS } = require('./config/fields');
const { SOURCES, SOURCE_ORDER } = require('./config/sources');
const { request } = require('./lib/http');

const ADAPTERS = {
  shfe: require('./adapters/shfe'),
  sge: require('./adapters/sge'),
  ccmn: require('./adapters/ccmn'),
  metalsinfo: require('./adapters/metalsinfo'),
  huatong: require('./adapters/huatong')
};

const ACTIVE_SOURCES = SOURCE_ORDER.filter(id => SOURCES[id].access !== 'unavailable' && ADAPTERS[SOURCES[id].adapter]);
// 14 项 = 5 个已接入来源在 sources.js 中声明可抓取的字段并集
const ACTIVE_FIELD_KEYS = [...new Set(ACTIVE_SOURCES.flatMap(id => SOURCES[id].fields))];
// 归属已接入来源、但来源页面不提供、长期缺失的字段（如 smm_pd_dom 钯(国产)）
const KNOWN_GAP_FIELDS = FIELDS.filter(f => ACTIVE_SOURCES.includes(f.source) && !ACTIVE_FIELD_KEYS.includes(f.key));
const FIELD_MAP = Object.fromEntries(FIELDS.map(f => [f.key, f]));

/** 与 crawler.runSource 相同的判定口径：日期一致、正数、只保留该来源声明的字段 */
async function probeSource(source, date) {
  const started = Date.now();
  const base = { id: source.id, name: source.name, access: source.access, expected: source.fields.length };
  const done = (patch) => ({ ...base, ...patch, elapsedMs: Date.now() - started });
  if (!ADAPTERS[source.adapter]) {
    return done({ status: 'unavailable', fieldsFetched: 0, asOfDate: null, message: '无可用适配器', values: {} });
  }
  try {
    const res = await ADAPTERS[source.adapter].fetchForDate(date);
    const asOf = res.asOfDate || null;
    if (asOf && asOf !== date) {
      return done({
        status: 'date_mismatch', fieldsFetched: 0, asOfDate: asOf,
        message: `来源日期 ${asOf} 与目标日期 ${date} 不一致，已丢弃`, values: {}
      });
    }
    const values = {};
    for (const key of source.fields) {
      const v = res.values ? res.values[key] : undefined;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) values[key] = v;
    }
    const got = Object.keys(values).length;
    if (!got) {
      return done({
        status: 'failed', fieldsFetched: 0, asOfDate: asOf,
        message: res.partialNote || res.details || '未解析到有效数值', values: {}
      });
    }
    return done({
      status: got < source.fields.length ? 'partial' : 'ok',
      fieldsFetched: got, asOfDate: asOf, values,
      message: (res.details || '').slice(0, 400) || `取得 ${got} 项`
    });
  } catch (e) {
    const mismatch = e && e.dateMismatch;
    return done({
      status: mismatch ? 'date_mismatch' : 'failed',
      fieldsFetched: 0,
      asOfDate: (e && e.asOfDate) || null,
      message: (e && e.message) || '抓取异常',
      values: {}
    });
  }
}

async function detectEgress(timeoutMs = 5000) {
  const endpoints = [
    { url: 'https://4.ipw.cn', parse: t => t.trim() },
    { url: 'https://myip.ipip.net/json', parse: t => { try { return JSON.parse(t).data.ip; } catch (_) { return t.trim().slice(0, 80); } } },
    { url: 'https://api.ipify.org?format=json', parse: t => { try { return JSON.parse(t).ip; } catch (_) { return ''; } } }
  ];
  for (const ep of endpoints) {
    try {
      const r = await request(ep.url, { timeoutMs, headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) continue;
      const ip = ep.parse(r.buffer.toString('utf8'));
      if (ip) return { ip, source: ep.url };
    } catch (_) { /* 尝试下一个 */ }
  }
  return null;
}

function buildFieldMatrix(resultsBySource) {
  return ACTIVE_FIELD_KEYS.map(key => {
    const f = FIELD_MAP[key];
    const r = resultsBySource[f.source];
    const value = r && r.values ? r.values[key] : undefined;
    const filled = typeof value === 'number' && Number.isFinite(value) && value > 0;
    let reason = '';
    if (!filled) {
      if (!r) reason = '来源未执行';
      else if (r.status === 'ok' || r.status === 'partial') reason = '来源页面未单列或未解析到该字段';
      else reason = r.message || r.status;
    }
    return {
      key, name: f.name, source: f.source, group: f.group,
      unit: f.unit, decimals: f.decimals,
      filled, value: filled ? value : null,
      sourceStatus: r ? r.status : null,
      sourceAsOfDate: r ? r.asOfDate : null,
      reason
    };
  });
}

/**
 * @param {{date: string, egress?: boolean}} opts
 */
async function runProbe(opts = {}) {
  const date = opts.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error('probe 需要 date（YYYY-MM-DD）');
  const startedAt = new Date().toISOString();
  const t0 = Date.now();

  const [sources, egress] = await Promise.all([
    Promise.all(ACTIVE_SOURCES.map(id => probeSource(SOURCES[id], date))),
    opts.egress === false ? Promise.resolve(null) : detectEgress()
  ]);

  const resultsBySource = Object.fromEntries(sources.map(r => [r.id, r]));
  const fields = buildFieldMatrix(resultsBySource);
  const filled = fields.filter(f => f.filled).length;

  let intlShanghai = null;
  try {
    intlShanghai = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(new Date());
  } catch (e) { intlShanghai = 'ERR: ' + e.message; }

  return {
    ok: true,
    date,
    startedAt,
    durationMs: Date.now() - t0,
    env: {
      node: process.version,
      platform: process.platform,
      hasFetch: typeof fetch === 'function',
      intlShanghai,
      egressIp: egress ? egress.ip : null,
      egressSource: egress ? egress.source : null
    },
    sources: sources.map(r => ({
      ...r,
      values: Object.fromEntries(Object.entries(r.values).map(([k, v]) => [k, { value: v, name: FIELD_MAP[k] ? FIELD_MAP[k].name : k }]))
    })),
    fields,
    summary: {
      totalFields: ACTIVE_FIELD_KEYS.length,
      filledFields: filled,
      missingFields: ACTIVE_FIELD_KEYS.length - filled,
      allFilled: filled === ACTIVE_FIELD_KEYS.length,
      sourcesOk: sources.filter(s => s.status === 'ok' || s.status === 'partial').length,
      sourcesTried: sources.length,
      slowestSource: sources.slice().sort((a, b) => b.elapsedMs - a.elapsedMs)[0] || null
    },
    unavailableSources: SOURCE_ORDER.filter(id => SOURCES[id].access === 'unavailable').map(id => ({
      id, name: SOURCES[id].name, fields: SOURCES[id].fields
    })),
    knownGaps: KNOWN_GAP_FIELDS.map(f => ({
      key: f.key, name: f.name, source: f.source, reason: f.rule || '来源页面未单列该字段'
    }))
  };
}

module.exports = { runProbe, probeSource, detectEgress, ACTIVE_SOURCES, ACTIVE_FIELD_KEYS };
