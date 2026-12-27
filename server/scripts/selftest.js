'use strict';

/**
 * 服务端自测：接口、统计口径、失败保护。
 * 用法：node server/scripts/selftest.js   （会在随机端口拉起本机服务并发起真实 HTTP 请求）
 * 说明：其中抓取用例会访问公开数据源；失败保护用例只读取/比对，不会删除任何快照。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DISABLE_SCHEDULER = '1';
const { server } = require('../index');
const store = require('../lib/store');

const ROOT = path.resolve(__dirname, '..', '..');
const results = [];
const ok = (name, detail) => { results.push('PASS  ' + name + (detail ? ' · ' + detail : '')); };

function snapshotFileRaw() {
  return fs.readFileSync(path.join(ROOT, 'data', 'snapshots.json'), 'utf8');
}

(async () => {
  await new Promise(res => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const r = await fetch(base + p);
    let j = null; try { j = await r.json(); } catch (_) {}
    return { status: r.status, body: j };
  };
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    let j = null; try { j = await r.json(); } catch (_) {}
    return { status: r.status, body: j };
  };

  /* 1. 健康检查与元数据 */
  const health = await get('/api/health');
  assert.strictEqual(health.status, 200);
  assert.strictEqual(health.body.ok, true);
  ok('健康检查', 'GET /api/health 200');

  const meta = await get('/api/meta');
  assert.strictEqual(meta.body.fields.length, 25, '字段数应为 25');
  assert.strictEqual(meta.body.sources.length, 7, '来源数应为 7');
  ok('字段与来源清单', `25 个字段 / 7 个来源 / 分组 ${meta.body.groups.join('、')}`);

  /* 2. 样例快照（2026-12-01） */
  const snaps = await get('/api/snapshots');
  const sample = snaps.body.list.find(s => s.date === '2026-12-01');
  assert(sample, '缺少 2026-12-01 样例快照');
  assert.strictEqual(sample.filled, 25);
  assert.strictEqual(sample.status, 'complete');
  assert.strictEqual(sample.origin, 'sample');
  assert.strictEqual(sample.weekday, '星期二');
  ok('样例快照完整', '2026-12-01 星期二 · 25/25 项 · 来源 sample');

  const ov01 = await get('/api/overview?date=2026-12-01');
  assert.strictEqual(ov01.status, 200);
  const rows01 = ov01.body.groups.reduce((a, g) => a.concat(g.rows), []);
  assert.strictEqual(rows01.length, 25);
  const byKey01 = Object.fromEntries(rows01.map(r => [r.key, r]));
  const expectSample = {
    shfe_cu: '94710.00', shfe_cu_day_avg: '94810.00', shfe_ni: '118590.00', ccmn_cu: '97490.00',
    smm_cu: '97475.00', smm_ni: '119150.00', smm_zn: '24125.00', smm_sn: '319000.00',
    smm_pt: '317.00', smm_pd_imp: '219.50', smm_pd_dom: '209.50', ht_ag3: '10205.00',
    ht_pd_powder: '205.00', sge_au9995: '770.00', sge_au9999: '775.49', rtj_gold: '778.50',
    rtj_silver: '9.552', rtj_pt: '278.70', rtj_pt9995: '326.00', rtj_pd: '190.70',
    rtj_rh: '1700.00', rtj_ir: '1720.00', rtj_ru: '300.00', intl_pd: '190.82', cny_intl_pd: '190.79'
  };
  for (const [k, v] of Object.entries(expectSample)) {
    assert(byKey01[k], '缺少字段 ' + k);
    assert.strictEqual(byKey01[k].valueText, v, `${k} 样例值应为 ${v}，实际 ${byKey01[k].valueText}`);
  }
  ok('25 项样例数值逐项核对', '全部与图片一致（含 9.552 三位小数）');

  /* 3. 最新快照与统计 */
  const latestOv = await get('/api/overview');
  assert.strictEqual(latestOv.status, 200);
  const latest = latestOv.body;
  const latestRows = latest.groups.reduce((a, g) => a.concat(g.rows), []);
  assert.strictEqual(latestRows.length, 25);
  const filled = latestRows.filter(r => r.status === 'ok');
  assert(filled.length >= 14, '最新快照至少应有 14 项实抓数据，实际 ' + filled.length);
  assert.strictEqual(latest.summary.filled, filled.length);
  assert.strictEqual(latest.summary.up + latest.summary.down + latest.summary.flat <= filled.length, true);
  for (const r of filled) {
    assert(r.value !== null && r.unit, '有值字段缺单位：' + r.key);
    if (r.prevValue !== null) assert.strictEqual(r.diff, Number((r.value - r.prevValue).toFixed(r.decimals)), '差额计算不符：' + r.key);
  }
  for (const r of latestRows.filter(x => x.status === 'missing')) {
    assert(r.reason, '缺失字段应有原因说明：' + r.key);
    assert.strictEqual(r.value, null, '缺失字段不应有数值');
  }
  ok('最新快照统计', `${latest.date} ${latest.summary.weekday} · ${latest.summary.filled}/${latest.summary.total} 项 · 涨 ${latest.summary.up} / 跌 ${latest.summary.down} / 平 ${latest.summary.flat} / 待补 ${latest.summary.missing}`);

  const st = await get('/api/stats/sge_au9999');
  assert.strictEqual(st.status, 200);
  const s01 = st.body.series.find(x => x.date === '2026-12-01');
  assert(s01 && s01.value === 775.49, '金9999 的 2026-12-01 样例值应为 775.49');
  if (st.body.series.length >= 2) {
    const lat = st.body.series[st.body.series.length - 1];
    assert.strictEqual(st.body.summary.avg, Number(((st.body.series.reduce((a, x) => a + x.value, 0)) / st.body.series.length).toFixed(2)), '算术均值不符');
    assert(st.body.summary.high.value >= lat.value && st.body.summary.low.value <= lat.value);
  }
  ok('单字段统计', `金9999 共 ${st.body.summary.count} 期，均值 ${st.body.summary.avgText}，区间 ${st.body.summary.low.text}–${st.body.summary.high.text}`);

  /* 4. 对比与参数校验 */
  const cmp = await get(`/api/compare?a=2026-12-01&b=${latest.date}`);
  assert.strictEqual(cmp.status, 200);
  const cmpRows = cmp.body.rows;
  assert.strictEqual(cmpRows.length, 25);
  const cu = cmpRows.find(r => r.key === 'shfe_cu');
  assert.strictEqual(cu.a, 94710);
  assert.strictEqual(cu.diff, Number((cu.b - cu.a).toFixed(2)));
  assert.strictEqual(cmp.body.summary.both, filled.length, '两期都有的字段数应等于最新快照已填字段数');
  ok('两期对比', `2026-12-01 → ${latest.date} · 可比 ${cmp.body.summary.both} 项 · 涨 ${cmp.body.summary.up} / 跌 ${cmp.body.summary.down} / 平 ${cmp.body.summary.flat}`);

  const cmp404 = await get('/api/compare?a=2026-12-01&b=1999-01-01');
  assert.strictEqual(cmp404.status, 404);
  const ov400 = await get('/api/overview?date=2026-13-40');
  assert.strictEqual(ov400.status, 400);
  const badKey = await get('/api/stats/not_a_field');
  assert.strictEqual(badKey.status, 404);
  ok('异常参数处理', '缺快照 404 / 非法日期 400 / 未知字段 404');

  /* 5. 失败保护 A：目标日无任何数据时，不生成记录、不动历史 */
  const beforeA = snapshotFileRaw();
  const beforeCount = (await get('/api/snapshots')).body.list.length;
  const crawlA = await post('/api/crawl', { date: '2026-11-29' });
  assert.strictEqual(crawlA.status, 200);
  assert.strictEqual(crawlA.body.outcome, 'no_data', '非交易日应无数据写入，实际 ' + crawlA.body.outcome);
  assert.strictEqual(crawlA.body.fetchedCount, 0);
  const snapA = await get('/api/snapshots/2026-11-29');
  assert.strictEqual(snapA.status, 404, '无数据日期不应生成快照');
  assert.strictEqual((await get('/api/snapshots')).body.list.length, beforeCount, '快照数量不应变化');
  assert.strictEqual(snapshotFileRaw(), beforeA, '快照文件不应被改动');
  ok('失败保护 A：无数据日', '2026-11-29 未写入任何快照，snapshots 文件逐字节不变');

  /* 6. 失败保护 B：2026-12-01 部分来源日期不符，只允许一致字段参与比对，原 25 项样例原样保留 */
  const crawlB = await post('/api/crawl', { date: '2026-12-01' });
  assert.strictEqual(crawlB.status, 200);
  const stB = Object.fromEntries(crawlB.body.sources.map(s => [s.id, s.status]));
  assert.strictEqual(stB.shfe, 'ok', '上期所应正常返回 2026-12-01');
  assert.strictEqual(stB.sge, 'ok', '上金所应正常返回 2026-12-01');
  assert.strictEqual(stB.ccmn, 'date_mismatch', '长江有色为仅当日页面，应判为日期不符');
  assert.strictEqual(stB.smm, 'date_mismatch', '中金网转载为仅当日文章，应判为日期不符');
  assert.strictEqual(stB.huatong, 'date_mismatch', '华通页面为仅当日，应判为日期不符');
  assert.strictEqual(stB.rtj, 'unavailable');
  assert.strictEqual(stB.intl, 'unavailable');
  assert.strictEqual(crawlB.body.outcome, 'no_change', '取回值与样例一致，应无变化');
  assert.strictEqual(snapshotFileRaw(), beforeA, '失败/日期不符来源不得改动已有快照');
  assert.strictEqual(crawlB.body.snapshot.filled, 25);
  const keptB = crawlB.body.missing;
  assert(keptB.every(m => /未单列|WebSocket|未找到|网址|未确认|未核实/.test(m.reason) || m.reason.length > 0), '缺失项均应有原因');
  ok('失败保护 B：日期不符不覆盖', '上期所/上金所核对一致(no_change)，其余来源日期不符未采用，样例 25 项逐字节保留');

  /* 7. 最新日期重抓：结果一致则不改写 */
  const beforeC = snapshotFileRaw();
  const crawlC = await post('/api/crawl', { date: latest.date });
  assert.strictEqual(crawlC.status, 200);
  assert.strictEqual(['no_change', 'saved'].includes(crawlC.body.outcome), true);
  if (crawlC.body.outcome === 'no_change') assert.strictEqual(snapshotFileRaw(), beforeC, 'no_change 时快照文件不应改写');
  ok('最新日期重抓', `${latest.date} → ${crawlC.body.outcome}（${crawlC.body.note}）`);

  /* 8. 日志与来源状态 */
  const logs = await get('/api/logs?limit=5');
  assert(logs.body.logs.length >= 3);
  assert(logs.body.logs[0].startedAt >= logs.body.logs[logs.body.logs.length - 1].startedAt, '日志应按时间倒序');
  assert(logs.body.logs.some(l => l.outcome === 'no_data'));
  const status = await get('/api/status');
  assert.strictEqual(status.body.sources.length, 7);
  ok('日志与来源状态', `${logs.body.logs.length} 条日志倒序返回，7 个来源状态可查`);

  console.log(results.join('\n'));
  console.log(`\n全部 ${results.length} 项自测通过`);
  server.close();
  process.exit(0);
})().catch(e => {
  console.error('\nSELFTEST FAIL:', e && e.stack || e);
  try { server.close(); } catch (_) {}
  process.exit(1);
});
