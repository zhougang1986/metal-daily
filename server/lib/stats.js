'use strict';

/**
 * 本地存储版统计包装：保持原有同步导出接口不变（server/index.js、bootstrap.js 等继续使用）。
 * 具体统计口径在 lib/stats-core.js，与云端云函数共用。
 */

const store = require('./store');
const core = require('./stats-core');

const stats = core.createStats({
  listSnapshots: () => store.listSnapshots(),
  getSnapshot: date => store.getSnapshot(date),
  getStatus: () => store.getStatus(),
  weekdayLabel: date => store.weekdayLabel(date)
});

module.exports = {
  listSnapshots: stats.listSnapshots,
  overview: stats.overview,
  compare: stats.compare,
  fieldStats: stats.fieldStats,
  sourceList: stats.sourceList,
  fmt: core.fmt,
  round: core.round,
  pctOf: core.pctOf,
  trendOf: core.trendOf
};
