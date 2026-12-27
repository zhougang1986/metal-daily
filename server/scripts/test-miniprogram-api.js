'use strict';

/**
 * 阶段 3 小程序端接口单元测试（不依赖微信开发者工具与云端网络）
 * 用 wx.cloud.callFunction 替身校验 miniprogram/utils/api.js 的参数映射、信封拆包与错误码转换：
 *   - 各方法发出的 { name, data.action, data.*, config.env } 是否正确；
 *   - 云端信封 { ok:true, data } 是否原样 resolve；{ ok:false, code, error } 是否转为带 code 的 Error；
 *   - wx.cloud.callFunction 自身失败（超时 / 云环境 / 网络）与返回异常时的用户可读文案；
 *   - 基础库无 wx.cloud、App 未就绪（getApp 抛错）时的降级行为。
 * 页面级回归见 server/scripts/mp-simulate.js；真实云端调用证据见 docs/phase3/。
 */
const path = require('path');
const assert = require('assert');

const MP = path.resolve(__dirname, '..', '..', 'miniprogram');
const ENV = 'ENV_TEST';

let calls = [];
let behavior = null;
let appMode = 'ok';

global.getApp = () => {
  if (appMode === 'throw') throw new Error('getApp unavailable');
  return { globalData: { envId: ENV } };
};
global.wx = {
  cloud: {
    callFunction(opts) {
      calls.push(opts);
      return behavior(opts);
    }
  }
};

const api = require(path.join(MP, 'utils', 'api.js'));
const results = [];
const ok = (name, detail) => { results.push('PASS  ' + name + (detail ? ' · ' + detail : '')); };

function use(fn) { calls = []; behavior = fn; }
function envelopeOk(data) { return () => Promise.resolve({ result: { ok: true, data }, requestID: 'rid-1' }); }

async function expectReject(promise, code, msgPart) {
  let err = null;
  try { await promise; } catch (e) { err = e; }
  assert(err instanceof Error, '应以 Error 拒绝');
  assert.strictEqual(err.code, code, '错误码应为 ' + code + '，实际 ' + err.code);
  if (msgPart) assert(err.message.includes(msgPart), '错误文案应包含「' + msgPart + '」，实际：' + err.message);
  return err;
}

(async () => {
  /* ---------- 1. 方法与参数映射 ---------- */
  const routes = [
    ['getOverview()', () => api.getOverview(), { action: 'overview' }],
    ['getOverview(date)', () => api.getOverview('2026-12-01'), { action: 'overview', date: '2026-12-01' }],
    ['getSnapshots()', () => api.getSnapshots(), { action: 'snapshots' }],
    ['getCompare(a,b)', () => api.getCompare('2026-12-17', '2026-12-18'), { action: 'compare', a: '2026-12-17', b: '2026-12-18' }],
    ['getStats(key)', () => api.getStats('shfe_cu'), { action: 'fieldStats', key: 'shfe_cu' }],
    ['getStatus()', () => api.getStatus(), { action: 'status' }],
    ['crawl()', () => api.crawl(), { action: 'crawl' }],
    ['crawl(date)', () => api.crawl('2026-12-31'), { action: 'crawl', date: '2026-12-31' }]
  ];
  for (const [label, invoke, expectData] of routes) {
    const data = { fake: label, canCrawl: true };
    use(envelopeOk(data));
    const got = await invoke();
    assert.strictEqual(got, data, label + ' 应原样 resolve 云端 data');
    assert.strictEqual(calls.length, 1, label + ' 应只调用一次 callFunction');
    const c = calls[0];
    assert.strictEqual(c.name, 'metals', label + ' 云函数名应为 metals');
    assert.deepStrictEqual(c.config, { env: ENV }, label + ' 应带 config.env');
    assert.deepStrictEqual(c.data, expectData, label + ' 参数映射不符');
    ok('参数映射 ' + label, JSON.stringify(c.data));
  }

  /* ---------- 2. 云端失败信封 → 带 code 的 Error ---------- */
  for (const [code, message] of [
    ['BUSY', '已有抓取任务在执行（manual-1797），请稍后再试'],
    ['FORBIDDEN', '无权限：抓取仅限管理员'],
    ['BAD_REQUEST', '日期格式应为 YYYY-MM-DD'],
    ['UNKNOWN_ACTION', '未知 action：nope']
  ]) {
    use(() => Promise.resolve({ result: { ok: false, code, error: message } }));
    const err = await expectReject(api.crawl(), code, message);
    assert.strictEqual(err.message, message);
    ok('失败信封 ' + code, '保留 code 与文案');
  }
  use(() => Promise.resolve({ result: { ok: false, code: 'INTERNAL' } }));
  await expectReject(api.getStatus(), 'INTERNAL', '云端处理失败');
  ok('失败信封缺 error 文案', '使用兜底文案');

  /* ---------- 3. callFunction 自身失败的用户可读文案 ---------- */
  use(() => Promise.reject({ errCode: -1, errMsg: 'cloud.callFunction:fail requestID=abc Timeout' }));
  let e1 = await expectReject(api.getStatus(), 'TIMEOUT', '超时');
  assert(e1.detail && e1.detail.includes('Timeout'), '应保留原始 detail 便于排查');
  ok('传输失败 → 超时', 'TIMEOUT 文案 + detail 保留');

  use(() => Promise.reject({ errMsg: 'cloud.callFunction:fail Error: errCode: -501000 env not exists' }));
  await expectReject(api.getStatus(), 'ENV_ERROR', '云环境');
  ok('传输失败 → 云环境不可用', 'ENV_ERROR 文案');

  use(() => Promise.reject({ errMsg: 'cloud.callFunction:fail network error' }));
  await expectReject(api.getStatus(), 'NETWORK', '无法连接云端服务');
  use(() => Promise.reject(new Error('socket hang up')));
  await expectReject(api.getStatus(), 'NETWORK', '无法连接云端服务');
  ok('传输失败 → 网络', 'NETWORK 文案');

  /* ---------- 4. 云端返回结构异常 ---------- */
  use(() => Promise.resolve({ result: 'oops' }));
  await expectReject(api.getStatus(), 'BAD_RESPONSE', '云端返回格式异常');
  use(() => Promise.resolve({}));
  await expectReject(api.getStatus(), 'BAD_RESPONSE', '云端返回格式异常');
  ok('返回结构异常', '非对象 result → BAD_RESPONSE');

  /* ---------- 5. 基础库无 wx.cloud ---------- */
  const savedWx = global.wx;
  global.wx = {};
  await expectReject(api.getStatus(), 'NO_CLOUD', '不支持云开发');
  global.wx = savedWx;
  ok('无 wx.cloud', 'NO_CLOUD 提示升级微信');

  /* ---------- 6. App 未就绪（getApp 抛错）时仍可调用，config 省略 ---------- */
  appMode = 'throw';
  use(envelopeOk({ ok: 1 }));
  const got = await api.getStatus();
  assert.deepStrictEqual(got, { ok: 1 });
  assert.strictEqual(calls[0].config, undefined, '取不到 envId 时不传 config，沿用 wx.cloud.init 的环境');
  appMode = 'ok';
  ok('getApp 不可用降级', '不传 config.env，沿用 wx.cloud.init');

  console.log(results.join('\n'));
  console.log(`\n全部 ${results.length} 项通过`);
})().catch(e => { console.error('MINI API TEST FAIL:', e && e.stack || e); process.exit(1); });
