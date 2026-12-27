'use strict';

const { FIELDS, GROUPS } = require('../config/fields');
const stats = require('./stats');
const store = require('./store');

/** 汇总一份完整展示数据（预览页离线兜底与服务端 /api/bootstrap 共用） */
function buildBootstrap() {
  const snap = stats.listSnapshots();
  const dates = snap.list.map(s => s.date).sort();
  const latest = dates[dates.length - 1] || null;
  const prev = dates[dates.length - 2] || null;
  const st = store.getStatus();
  return {
    generatedAt: new Date().toISOString(),
    meta: { fields: FIELDS, groups: GROUPS },
    list: snap,
    overview: latest ? stats.overview(latest) : { empty: true, fields: [] },
    compare: prev && latest ? stats.compare(prev, latest) : null,
    stats: Object.fromEntries(FIELDS.map(f => [f.key, stats.fieldStats(f.key)])),
    sources: stats.sourceList(),
    logs: store.getLogs(20),
    scheduler: st.scheduler || null
  };
}

module.exports = { buildBootstrap };
