'use strict';

/**
 * 统计口径核心（纯计算，不直接访问存储）。
 * 本地 server/lib/stats.js 与云端 cloudfunctions/metals 共用同一份实现，
 * 确保两端 overview / compare / fieldStats / listSnapshots / sourceList 结果逐项一致。
 *
 * provider 接口：
 *   listSnapshots() -> Snapshot[]（顺序不限，元素含 date/weekday/items 等）
 *   getSnapshot(date) -> Snapshot | null
 *   getStatus() -> { sources, lastRunAt, scheduler }
 *   weekdayLabel?(date) -> string（可选，缺省使用内置实现）
 */

const { FIELDS, GROUPS } = require('../config/fields');
const { SOURCES, SOURCE_ORDER } = require('../config/sources');

const FIELD_BY_KEY = Object.fromEntries(FIELDS.map(f => [f.key, f]));

function round(n, d) {
  if (n == null || !Number.isFinite(n)) return null;
  const p = Math.pow(10, d);
  return Math.round((n + Number.EPSILON) * p) / p;
}

function fmt(v, decimals) {
  if (v == null || !Number.isFinite(v)) return '—';
  return Number(v).toFixed(decimals);
}

function pctOf(base, cur) {
  if (base == null || cur == null || !Number.isFinite(base) || !Number.isFinite(cur)) return null;
  if (base <= 0) return null;
  return round(((cur - base) / base) * 100, 2);
}

function trendOf(diff) {
  if (diff == null || !Number.isFinite(diff)) return null;
  if (diff > 0) return 'up';
  if (diff < 0) return 'down';
  return 'flat';
}

function weekdayLabel(dateStr) {
  // 用 UTC 正午按日历日期计算星期，不受运行环境时区影响
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return '星期' + '日一二三四五六'[new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay()];
}

function sourceMeta(id) {
  const s = SOURCES[id] || {};
  return { id, name: s.name || id, access: s.access || 'unknown', url: s.url || '', note: s.note || '' };
}

function snapshotBrief(s) {
  return {
    date: s.date,
    weekday: s.weekday || weekdayLabel(s.date),
    status: s.status,
    filled: s.filled,
    total: s.total,
    origin: s.origin,
    savedAt: s.savedAt,
    updatedAt: s.updatedAt,
    note: s.note || ''
  };
}

/** 取某字段在 date 之前最近一次出现的值 */
function previousOccurrence(asc, beforeDate, key) {
  for (let i = asc.length - 1; i >= 0; i--) {
    const s = asc[i];
    if (s.date >= beforeDate) continue;
    const it = s.items && s.items[key];
    if (it && typeof it.v === 'number') return { date: s.date, v: it.v };
  }
  return null;
}

function buildRow(f, item, prev, opts = {}) {
  const v = item ? item.v : null;
  const pv = prev ? prev.v : null;
  const diff = v != null && pv != null ? round(v - pv, f.decimals) : null;
  return {
    key: f.key,
    name: f.name,
    group: f.group,
    unit: f.unit,
    unitBasis: f.unitBasis,
    decimals: f.decimals,
    value: v,
    valueText: fmt(v, f.decimals),
    prevDate: prev ? prev.date : null,
    prevValue: pv,
    prevText: fmt(pv, f.decimals),
    diff,
    diffText: diff == null ? null : (diff > 0 ? '+' : '') + fmt(diff, f.decimals),
    pct: diff == null ? null : pctOf(pv, v),
    trend: trendOf(diff),
    status: item ? 'ok' : 'missing',
    origin: item ? item.from : null,
    updatedAt: item ? item.at : null,
    sourceId: f.source,
    sourceName: sourceMeta(f.source).name,
    rule: f.rule,
    reason: opts.reason || null
  };
}

function createStats(provider) {
  if (!provider || typeof provider.listSnapshots !== 'function') {
    throw new Error('createStats 需要 provider.listSnapshots');
  }
  const getStatus = () => {
    const st = typeof provider.getStatus === 'function' ? provider.getStatus() : null;
    return st || { sources: {}, lastRunAt: null, scheduler: null };
  };
  const getSnapshot = date => (typeof provider.getSnapshot === 'function' ? provider.getSnapshot(date) : null);
  const weekdayOf = date => (typeof provider.weekdayLabel === 'function' ? provider.weekdayLabel(date) : weekdayLabel(date));

  function sortedSnapshotsAsc() {
    return provider.listSnapshots().slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  function listSnapshots() {
    const list = provider.listSnapshots()
      .slice()
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .map(s => ({ ...snapshotBrief(s) }));
    return { list, total: list.length };
  }

  function sourceList() {
    const st = getStatus();
    return SOURCE_ORDER.map(id => {
      const s = SOURCES[id];
      const live = (st.sources && st.sources[id]) || {};
      return {
        id, name: s.name, access: s.access, url: s.url, urlNote: s.urlNote, note: s.note,
        fields: s.fields.map(k => ({ key: k, name: FIELD_BY_KEY[k].name })),
        lastRunAt: live.lastRunAt || null,
        lastStatus: live.lastStatus || null,
        lastMessage: live.lastMessage || '',
        lastAsOfDate: live.lastAsOfDate || null,
        lastFieldsFetched: live.lastFieldsFetched == null ? null : live.lastFieldsFetched,
        expected: s.fields.length,
        lastSuccessAt: live.lastSuccessAt || null
      };
    });
  }

  function overview(date) {
    const asc = sortedSnapshotsAsc();
    if (!asc.length) return { empty: true, fields: [], groups: GROUPS, summary: null, sources: sourceList() };
    const targetDate = date || asc[asc.length - 1].date;
    const snap = getSnapshot(targetDate);
    if (!snap) {
      const err = new Error(`未找到 ${targetDate} 的快照`); err.statusCode = 404; throw err;
    }
    const st = getStatus();
    const rows = FIELDS.map(f => {
      const item = snap.items[f.key];
      const prev = item ? previousOccurrence(asc, snap.date, f.key) : null;
      const srcState = (st.sources && st.sources[f.source]) || {};
      let reason = null;
      if (!item) {
        if (!srcState.lastRunAt) reason = (SOURCES[f.source] && SOURCES[f.source].note) || '尚未抓取';
        else if (srcState.lastStatus === 'ok' || srcState.lastStatus === 'partial') reason = '公开来源本次未单列该字段';
        else reason = srcState.lastMessage || (SOURCES[f.source] && SOURCES[f.source].note) || '本次未取到';
      }
      return buildRow(f, item, prev, { reason });
    });

    const groups = GROUPS.map(g => ({ name: g, rows: rows.filter(r => r.group === g) })).filter(g => g.rows.length);
    const withDiff = rows.filter(r => r.diff != null);
    const summary = {
      date: snap.date,
      weekday: snap.weekday || weekdayOf(snap.date),
      status: snap.status,
      filled: snap.filled,
      total: snap.total,
      missing: snap.total - snap.filled,
      origin: snap.origin,
      savedAt: snap.savedAt,
      updatedAt: snap.updatedAt,
      note: snap.note || '',
      up: withDiff.filter(r => r.trend === 'up').length,
      down: withDiff.filter(r => r.trend === 'down').length,
      flat: withDiff.filter(r => r.trend === 'flat').length,
      compared: withDiff.length,
      snapshotCount: asc.length,
      isLatest: snap.date === asc[asc.length - 1].date
    };
    return {
      empty: false, date: snap.date, summary, groups, fields: rows,
      sources: sourceList(), snapshotDates: asc.map(s => s.date)
    };
  }

  function compare(a, b) {
    if (!a || !b) { const e = new Error('请提供对比日期 a 与 b'); e.statusCode = 400; throw e; }
    const sa = getSnapshot(a), sb = getSnapshot(b);
    if (!sa || !sb) {
      const missing = [!sa ? a : null, !sb ? b : null].filter(Boolean).join('、');
      const e = new Error(`未找到快照：${missing}`); e.statusCode = 404; throw e;
    }
    const rows = FIELDS.map(f => {
      const ia = sa.items[f.key], ib = sb.items[f.key];
      const va = ia ? ia.v : null, vb = ib ? ib.v : null;
      const diff = va != null && vb != null ? round(vb - va, f.decimals) : null;
      let status = 'none';
      if (va != null && vb != null) status = 'both';
      else if (va != null) status = 'only_a';
      else if (vb != null) status = 'only_b';
      return {
        key: f.key, name: f.name, group: f.group, unit: f.unit, decimals: f.decimals,
        a: va, aText: fmt(va, f.decimals),
        b: vb, bText: fmt(vb, f.decimals),
        diff, diffText: diff == null ? null : (diff > 0 ? '+' : '') + fmt(diff, f.decimals),
        pct: diff == null ? null : pctOf(va, vb),
        trend: trendOf(diff),
        status
      };
    });
    const groups = GROUPS.map(g => ({ name: g, rows: rows.filter(r => r.group === g) })).filter(g => g.rows.length);
    const both = rows.filter(r => r.status === 'both');
    const withDiff = both.filter(r => r.diff != null);
    return {
      a: snapshotBrief(sa), b: snapshotBrief(sb),
      summary: {
        both: both.length,
        onlyA: rows.filter(r => r.status === 'only_a').length,
        onlyB: rows.filter(r => r.status === 'only_b').length,
        none: rows.filter(r => r.status === 'none').length,
        up: withDiff.filter(r => r.trend === 'up').length,
        down: withDiff.filter(r => r.trend === 'down').length,
        flat: withDiff.filter(r => r.trend === 'flat').length,
        total: FIELDS.length
      },
      groups, rows
    };
  }

  function fieldStats(key) {
    const f = FIELD_BY_KEY[key];
    if (!f) { const e = new Error(`未知字段：${key}`); e.statusCode = 404; throw e; }
    const asc = sortedSnapshotsAsc();
    const series = [];
    const missingDates = [];
    for (const s of asc) {
      const it = s.items && s.items[f.key];
      if (it && typeof it.v === 'number') {
        series.push({
          date: s.date,
          weekday: s.weekday || weekdayOf(s.date),
          value: it.v, valueText: fmt(it.v, f.decimals),
          from: it.from || null, at: it.at || null, origin: s.origin
        });
      } else {
        missingDates.push(s.date);
      }
    }
    const latest = series[series.length - 1] || null;
    const prev = series[series.length - 2] || null;
    const diff = latest && prev ? round(latest.value - prev.value, f.decimals) : null;
    const values = series.map(x => x.value);
    const sum = values.reduce((a, b) => a + b, 0);
    let high = null, low = null;
    for (const x of series) {
      if (!high || x.value > high.value) high = x;
      if (!low || x.value < low.value) low = x;
    }
    // 图表柱高：相对区间做归一化（仅用于展示）
    let chart = [];
    if (series.length) {
      const min = Math.min(...values), max = Math.max(...values);
      const span = max - min;
      chart = series.map(x => ({
        ...x,
        heightPct: span === 0 ? 60 : Math.round(18 + ((x.value - min) / span) * 82)
      }));
    }
    return {
      field: {
        key: f.key, name: f.name, group: f.group, unit: f.unit, unitBasis: f.unitBasis,
        decimals: f.decimals, rule: f.rule, sourceId: f.source
      },
      source: sourceMeta(f.source),
      series,
      chart,
      missingDates,
      summary: {
        count: series.length,
        latest: latest ? latest.value : null,
        latestText: latest ? fmt(latest.value, f.decimals) : '—',
        latestDate: latest ? latest.date : null,
        prev: prev ? prev.value : null,
        prevText: prev ? fmt(prev.value, f.decimals) : '—',
        prevDate: prev ? prev.date : null,
        diff,
        diffText: diff == null ? null : (diff > 0 ? '+' : '') + fmt(diff, f.decimals),
        pct: latest && prev ? pctOf(prev.value, latest.value) : null,
        trend: trendOf(diff),
        high: high ? { value: high.value, date: high.date, text: fmt(high.value, f.decimals) } : null,
        low: low ? { value: low.value, date: low.date, text: fmt(low.value, f.decimals) } : null,
        avg: series.length ? round(sum / series.length, f.decimals) : null,
        avgText: series.length ? fmt(sum / series.length, f.decimals) : '—'
      }
    };
  }

  return { listSnapshots, overview, compare, fieldStats, sourceList };
}

module.exports = {
  createStats, weekdayLabel, sourceMeta, snapshotBrief,
  fmt, round, pctOf, trendOf, FIELD_BY_KEY
};
