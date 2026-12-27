'use strict';

/**
 * 小程序页面逻辑本地模拟校验（不依赖微信开发者工具）
 * 用法：先启动服务端（默认 http://127.0.0.1:3000），再执行 node server/scripts/mp-simulate.js
 * 作用：阶段 3 起小程序端统一走 wx.cloud.callFunction（云函数 metals）。这里用 callFunction 替身把
 *       云函数 action 转给本地 HTTP API 并包成云端信封 { ok, data } / { ok:false, code, error }，
 *       再用真实的 miniprogram/app.js + miniprogram/utils/api.js 跑通各页面 onLoad / 交互方法，校验数据绑定字段。
 */
const path = require('path');
const assert = require('assert');

const BASE = process.env.API_BASE || 'http://127.0.0.1:3000';
const MP = path.resolve(__dirname, '..', '..', 'miniprogram');

let appInstance = null;
let captured = null;
let cloudInitOpts = null;
const cloudCalls = [];

global.App = (cfg) => { appInstance = Object.assign({}, cfg); };
global.getApp = () => appInstance;
global.Page = (cfg) => { captured = cfg; };

const calls = { navigateTo: [], switchTab: [], titles: [] };

async function httpJson(pathname, { method = 'GET', body } = {}) {
  const opts = { method, headers: {} };
  if (body !== undefined) { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(BASE + pathname, opts);
  let json = null;
  try { json = await res.json(); } catch (_) {}
  return { status: res.status, json };
}

/** 把云函数 action 路由到本地 HTTP API，返回云端信封 */
async function callCloudFunction({ name, data }) {
  if (name !== 'metals') return { ok: false, code: 'UNKNOWN_ACTION', error: '未知云函数：' + name };
  const ev = data || {};
  const action = ev.action;
  let r;
  if (action === 'health') {
    r = await httpJson('/api/health');
  } else if (action === 'meta') {
    r = await httpJson('/api/meta');
  } else if (action === 'overview') {
    r = await httpJson('/api/overview' + (ev.date ? '?date=' + encodeURIComponent(ev.date) : ''));
  } else if (action === 'snapshots') {
    r = await httpJson('/api/snapshots');
  } else if (action === 'compare') {
    r = await httpJson('/api/compare?a=' + encodeURIComponent(ev.a || '') + '&b=' + encodeURIComponent(ev.b || ''));
  } else if (action === 'fieldStats') {
    r = await httpJson('/api/stats/' + encodeURIComponent(ev.key || ''));
  } else if (action === 'status') {
    r = await httpJson('/api/status');
    // 本地模拟按管理员身份放行（云端由 ADMIN_OPENIDS 判定；非管理员时该字段为 false，页面隐藏抓取按钮）
    if (r.status === 200 && r.json) r.json = Object.assign({}, r.json, { canCrawl: true });
  } else if (action === 'crawl') {
    r = await httpJson('/api/crawl', { method: 'POST', body: ev.date ? { date: ev.date } : {} });
  } else {
    return { ok: false, code: 'UNKNOWN_ACTION', error: '未知 action：' + action };
  }
  if (r.status >= 200 && r.status < 300) return { ok: true, data: r.json };
  const code = ({ 400: 'BAD_REQUEST', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'BUSY' }[r.status]) || 'INTERNAL';
  return { ok: false, code, error: (r.json && r.json.error) || ('HTTP ' + r.status) };
}

global.wx = {
  cloud: {
    init(opts) { cloudInitOpts = opts; },
    callFunction({ name, data, config, success }) {
      // 与真实 wx.cloud.callFunction 一致：同时返回 Promise 并支持 success 回调
      cloudCalls.push({ name, data, config });
      return callCloudFunction({ name, data }).then(result => {
        const res = { result, requestID: 'sim-' + Date.now() };
        if (success) success(res);
        return res;
      });
    }
  },
  setNavigationBarTitle(o) { calls.titles.push(o.title); },
  getStorageSync() { return ''; },
  setClipboardData() {},
  stopPullDownRefresh() {},
  navigateTo(o) { calls.navigateTo.push(o.url); },
  switchTab(o) { calls.switchTab.push(o.url); }
};

function loadPage(rel) {
  captured = null;
  delete require.cache[require.resolve(path.join(MP, rel))];
  require(path.join(MP, rel));
  const cfg = captured;
  const page = Object.assign({}, cfg);
  page.data = JSON.parse(JSON.stringify(cfg.data || {}));
  page.setData = function (patch) { Object.assign(this.data, patch); };
  return page;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return;
    await sleep(80);
  }
  throw new Error('等待超时');
}

(async () => {
  require(path.join(MP, 'app.js'));
  if (appInstance && typeof appInstance.onLaunch === 'function') appInstance.onLaunch();
  assert(appInstance && appInstance.globalData && appInstance.globalData.envId, 'app.js 未初始化 globalData.envId');
  assert.strictEqual(appInstance.globalData.envId, 'extreme-tahr-d0gi3zxn28431bef2', '云环境 ID 不符');
  assert(cloudInitOpts && cloudInitOpts.env === appInstance.globalData.envId, 'app.js 未调用 wx.cloud.init 或环境不一致');

  const results = [];
  const ok = (name, detail) => { results.push('PASS  ' + name + (detail ? ' · ' + detail : '')); };

  /* ---------- 日报页 ---------- */
  const idx = loadPage('pages/index/index.js');
  idx.onLoad();
  await until(() => !idx.data.loading);
  assert(!idx.data.error, '日报页错误：' + idx.data.error);
  const ov = idx.data.overview;
  assert.strictEqual(ov.groups.reduce((n, g) => n + g.rows.length, 0), 25, '日报页应展示 25 个字段');
  assert.strictEqual(ov.dates.length >= 2, true, '日期列表应至少 2 期');
  assert(ov.months !== null && ov.monthDayText.length > 0, '缺少日期展示文本');
  const firstGroupRow = ov.groups[0].rows[0];
  assert(firstGroupRow.valueText && firstGroupRow.trendCls, '行字段缺少展示值');
  ok('日报页', `${ov.date} ${ov.summary.weekday} ${ov.summary.filled}/${ov.summary.total} 项，${ov.groups.length} 个分组`);
  assert(cloudCalls.length > 0 && cloudCalls[0].name === 'metals', '应通过 wx.cloud.callFunction 调用 metals');
  assert(cloudCalls[0].config && cloudCalls[0].config.env === appInstance.globalData.envId, 'callFunction 未带云环境 config.env');
  assert.strictEqual(cloudCalls[0].data.action, 'overview', '首屏应调用 overview');

  // 切换到样例快照（2026-12-01）
  const other = '2026-12-01';
  assert(ov.dates.includes(other), '最新快照页的日期列表应包含 2026-12-01，实际 ' + ov.dates.join(','));
  idx.onPickDate({ detail: { value: ov.dates.indexOf(other) } });
  await until(() => !idx.data.loading && idx.data.overview.date === other);
  assert.strictEqual(idx.data.overview.summary.filled, 25, '样例快照应有 25 项');
  assert.strictEqual(idx.data.overview.summary.status, 'complete');
  ok('日报页切换日期', `${other} 已完整加载`);
  idx.stepDate({ currentTarget: { dataset: { date: ov.dates[0] } } });
  await until(() => !idx.data.loading && idx.data.overview.date === ov.dates[0]);

  // 打开字段详情
  idx.openField({ currentTarget: { dataset: { key: 'sge_au9999' } } });
  assert(calls.navigateTo.pop().includes('key=sge_au9999'));
  ok('日报页点击字段', '跳转字段详情');

  /* ---------- 字段详情页 ---------- */
  const fld = loadPage('pages/field/field.js');
  fld.onLoad({ key: 'sge_au9999' });
  await until(() => !fld.data.loading);
  assert(!fld.data.error, '字段页错误：' + fld.data.error);
  // 快照会随每日抓取增加，按“已存数值期数”动态校验，避免写死期数
  assert(fld.data.d.summary.count >= 2, '金9999 已存数值期数应不少于 2');
  assert.strictEqual(fld.data.d.chart.length, fld.data.d.summary.count, '图表柱数与已存数值期数不一致');
  assert(Number(fld.data.d.summary.latestText) > 0, '金9999 最新值异常：' + fld.data.d.summary.latestText);
  assert(fld.data.d.sourceName.includes('上海黄金交易所'));
  ok('字段详情页', `金9999 最新 ${fld.data.d.summary.latestText}，区间 ${fld.data.d.summary.low.text}–${fld.data.d.summary.high.text}`);

  /* ---------- 对比页 ---------- */
  const cmp = loadPage('pages/compare/compare.js');
  cmp.onLoad();
  await until(() => !cmp.data.loading && cmp.data.result);
  assert.strictEqual(cmp.data.result.groups.reduce((n, g) => n + g.rows.length, 0), 25);
  assert(cmp.data.result.summary.both > 0);
  const before = { a: cmp.data.a, b: cmp.data.b };
  cmp.swap();
  await until(() => !cmp.data.loading && cmp.data.a === before.b && cmp.data.b === before.a);
  assert(cmp.data.result.summary.up === cmp.data.result ? cmp.data.result.summary.up : -1);
  ok('对比页', `A ${cmp.data.a} → B ${cmp.data.b}，可比 ${cmp.data.result.summary.both} 项，上涨 ${cmp.data.result.summary.up} / 下跌 ${cmp.data.result.summary.down}`);
  cmp.onPickA({ detail: { value: cmp.data.dates.indexOf(cmp.data.b) } });
  await until(() => cmp.data.same === true);
  ok('对比页相同日期处理', '显示“两期相同”提示');

  /* ---------- 历史页 ---------- */
  const his = loadPage('pages/history/history.js');
  his.onLoad();
  await until(() => !his.data.loading);
  assert(his.data.list.length >= 2);
  assert.strictEqual(his.data.list[0].cells.length, 25);
  his.openDate({ currentTarget: { dataset: { date: his.data.list[0].date } } });
  assert.strictEqual(appInstance.globalData.pendingDate, his.data.list[0].date);
  assert.strictEqual(calls.switchTab.pop(), '/pages/index/index');
  ok('历史页', `${his.data.list.length} 期快照，点击后回填日报日期`);

  /* ---------- 状态页 ---------- */
  const st = loadPage('pages/status/status.js');
  st.onLoad();
  await until(() => !st.data.loading);
  assert.strictEqual(st.data.sources.length, 7, '应有 7 个来源');
  assert(st.data.scheduler && st.data.scheduler.time);
  assert.strictEqual(st.data.canCrawl, true, '管理员身份下 canCrawl 应为 true，展示“立即抓取今日”');
  assert(st.data.canCrawl === true);
  assert(st.data.logs.length >= 1);
  const badSources = st.data.sources.filter(s => s.access === 'unavailable');
  assert.strictEqual(badSources.length, 2);
  ok('状态页', `${st.data.sources.length} 个来源，${st.data.logs.length} 条日志，定时 ${st.data.scheduler.time}`);

  // 触发一次手动抓取（真实请求，耗时数秒）
  st.crawl();
  await until(() => !st.data.busy, 60000);
  assert(st.data.banner && st.data.banner.text.includes('抓取'), '抓取后应有结果提示：' + JSON.stringify(st.data.banner));
  assert(appInstance.globalData.needRefresh === true);
  ok('状态页立即抓取', st.data.banner.text);

  console.log(results.join('\n'));
  console.log(`\n全部 ${results.length} 项通过`);
})().catch(e => { console.error('SIMULATE FAIL:', e && e.stack || e); process.exit(1); });
