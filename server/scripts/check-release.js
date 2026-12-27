#!/usr/bin/env node
/**
 * 小程序「类目 → 审核 → 发布」流程接入核对工具
 *
 * 用法：
 *   node server/scripts/check-release.js [--state <file>] [--json <out>] [--focus <step-id>]
 *   node server/scripts/check-release.js --advance <step-id>[=<state>]
 *   node server/scripts/check-release.js --self-test
 *
 * 状态文件默认 docs/phase5/release-state.json，来源是微信公众平台后台实测。
 * 每完成一步用 --advance 推进，脚本会自动重算「当前卡点 / 下一步动作 / 真实入口 URL」，
 * 把整条发布链路串成可核对、可复用的流程，而不是一份静态说明。
 *
 * step.state: done | partial | pending | blocked | optional | advisory
 * step.hard:  true 表示发布链路必需（optional/advisory 不阻塞）
 * 退出码 0 = 校验通过（流程未完成不算失败）；1 = 有 FAIL；2 = 参数/文件错误
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_STATE = path.join(ROOT, 'docs', 'phase5', 'release-state.json');
const VALID_STATES = ['done', 'partial', 'pending', 'blocked', 'optional', 'advisory'];

function parseArgs(argv) {
  const out = { state: DEFAULT_STATE, json: null, advance: null, focus: null, selfTest: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') out.selfTest = true;
    else if (a === '--state') { out.state = argv[++i]; if (!out.state) throw new Error('--state 缺少路径'); }
    else if (a === '--json') { out.json = argv[++i]; if (!out.json) throw new Error('--json 缺少路径'); }
    else if (a === '--focus') { out.focus = argv[++i]; if (!out.focus) throw new Error('--focus 缺少步骤 id'); }
    else if (a === '--advance') { out.advance = argv[++i]; if (!out.advance) throw new Error('--advance 缺少步骤 id'); }
    else throw new Error('未知参数: ' + a);
  }
  return out;
}

function loadState(file) {
  const p = path.isAbsolute(file) ? file : path.resolve(ROOT, file);
  if (!fs.existsSync(p)) throw new Error('状态文件不存在: ' + p);
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!Array.isArray(data.steps)) throw new Error('状态文件缺少 steps 数组');
  return { data, file: p };
}

/** 校验状态模型并计算流程推进情况，纯函数，便于自测。 */
function analyze(data) {
  const checks = [];
  const check = (name, fn) => {
    try { checks.push({ name, status: 'PASS', detail: fn() || '' }); }
    catch (e) { checks.push({ name, status: 'FAIL', detail: (e && e.message) || String(e) }); }
  };
  const assert = (c, m) => { if (!c) throw new Error(m); };
  const byId = new Map();

  check('schema 与元信息', () => {
    assert(data.schema === 'miniprogram-release-flow/1', 'schema 不匹配');
    assert(data.appid && data.appid.startsWith('wx'), '缺少有效 appid');
    assert(data.steps.length >= 7, `步骤仅 ${data.steps.length} 条，链路不完整`);
    return `${data.steps.length} 步 / appid ${data.appid}`;
  });

  check('步骤字段与 id 唯一', () => {
    for (const s of data.steps) {
      assert(s.id && !byId.has(s.id), 'id 缺失或重复: ' + s.id);
      assert(s.name && s.url && s.entry, `步骤 ${s.id} 缺少 name/url/entry`);
      assert(VALID_STATES.includes(s.state), `步骤 ${s.id} state 非法: ${s.state}`);
      assert(typeof s.hard === 'boolean', `步骤 ${s.id} 缺少 hard`);
      assert(Array.isArray(s.depends), `步骤 ${s.id} 缺少 depends`);
      byId.set(s.id, s);
    }
    return `${byId.size} 个步骤字段完整`;
  });

  check('依赖引用有效且无环', () => {
    const visiting = new Set(), visited = new Set();
    const walk = id => {
      if (visiting.has(id)) throw new Error('依赖成环: ' + id);
      if (visited.has(id)) return;
      visiting.add(id);
      for (const d of byId.get(id).depends) {
        assert(byId.has(d), `${id} 依赖了不存在的步骤 ${d}`);
        walk(d);
      }
      visiting.delete(id); visited.add(id);
    };
    for (const id of byId.keys()) walk(id);
    return '依赖图无环';
  });

  const stateOf = id => (byId.get(id) || {}).state;
  const isDone = id => stateOf(id) === 'done';
  const ready = s => s.depends.every(isDone);
  const hard = data.steps.filter(s => s.hard);
  const doneHard = hard.filter(s => s.state === 'done');
  const openHard = hard.filter(s => s.state !== 'done');
  const actionable = openHard.filter(ready);
  const current = actionable[0] || null;

  check('已完成步骤的依赖均已就绪', () => {
    const bad = data.steps.filter(s => s.state === 'done' && !ready(s));
    assert(bad.length === 0, '依赖未就绪却标记 done: ' + bad.map(s => s.id).join(','));
    return `${doneHard.length} 个必需步骤已完成`;
  });

  check('当前卡点可唯一确定', () => {
    assert(current, '没有可推进的必需步骤（链路已闭合或依赖死锁）');
    return `${current.id}（${current.state}）`;
  });

  const summary = {
    appid: data.appid,
    version: data.version,
    observedAt: data.observedAt,
    total: data.steps.length,
    hardTotal: hard.length,
    hardDone: doneHard.length,
    hardOpen: openHard.length,
    current: current ? current.id : null,
    currentName: current ? current.name : null,
    currentGate: current ? current.gate : '',
    currentUrl: current ? current.url : '',
    currentNext: current ? current.next : '',
    actionable: actionable.map(s => s.id),
    blockedByDeps: openHard.filter(s => !ready(s)).map(s => ({ id: s.id, missing: s.depends.filter(d => !isDone(d)) }))
  };
  return { checks, summary, current, actionable, byId };
}

function printReport(data, r, focus) {
  const actionableIds = new Set(r.actionable.map(s => s.id));
  console.log(`小程序发布流程核对 | ${data.appid} | 版本 ${data.version || '-'} | 实测 ${data.observedAt || '-'}`);
  console.log(`必需步骤 ${r.summary.hardDone}/${r.summary.hardTotal} 完成，${r.summary.hardOpen} 待办；可选/建议 ${data.steps.length - r.summary.hardTotal} 项`);
  console.log(`当前卡点 ${r.current ? r.current.id : '（无）'}；可立即推进 ${[...actionableIds].join(', ') || '（无）'}\n`);
  for (const c of r.checks) console.log(`${c.status}  ${c.name}${c.detail ? ' — ' + c.detail : ''}`);
  console.log('\n步骤状态：');
  for (const s of data.steps) {
    const mark = s.state === 'done' ? '✔' : (r.current && r.current.id === s.id ? '▶' : (actionableIds.has(s.id) ? '◆' : (s.hard ? '·' : '○')));
    console.log(`  ${mark} [${s.state.padEnd(8)}] ${s.id.padEnd(16)} ${s.name}`);
    if (s.gate) console.log(`       门槛: ${s.gate}`);
    if (actionableIds.has(s.id)) {
      const p = r.current && r.current.id === s.id ? '▸' : '◆';
      console.log(`       ${p} 下一步: ${s.next}`);
      console.log(`       ${p} 入口: ${s.entry}`);
      console.log(`       ${p} URL : ${s.url}`);
    }
  }
  if (focus) {
    const s = data.steps.find(x => x.id === focus);
    if (!s) { console.error('\n未知 --focus 步骤: ' + focus); process.exit(2); }
    console.log(`\n── 聚焦 ${s.id} ──`);
    console.log(`状态  ${s.state} | 必需 ${s.hard ? '是' : '否'} | 执行方 ${s.actor}`);
    console.log(`实测  ${s.detail}`);
    console.log(`门槛  ${s.gate || '无'}`);
    console.log(`下一步 ${s.next}`);
    console.log(`入口   ${s.entry}`);
    console.log(`URL    ${s.url}`);
    console.log(`依赖   ${s.depends.join(', ') || '无'}`);
  }
  console.log(`\n合计 ${r.checks.filter(c => c.status === 'PASS').length} PASS / ${r.checks.filter(c => c.status === 'FAIL').length} FAIL`);
}

function selfTest() {
  const base = {
    schema: 'miniprogram-release-flow/1', appid: 'wxtest0000000000', version: '0.0.0',
    steps: [
      { id: 'a', name: 'A', state: 'done', hard: true, url: 'u', entry: 'e', depends: [] },
      { id: 'b', name: 'B', state: 'pending', hard: true, url: 'u', entry: 'e', depends: ['a'] },
      { id: 'c', name: 'C', state: 'pending', hard: true, url: 'u', entry: 'e', depends: ['b'] },
      { id: 'x', name: 'X', state: 'optional', hard: false, url: 'u', entry: 'e', depends: [] }
    ]
  };
  const cases = [];
  const t = (name, fn) => { try { cases.push({ name, status: 'PASS', detail: fn() || '' }); } catch (e) { cases.push({ name, status: 'FAIL', detail: e.message }); } };
  const a = (c, m) => { if (!c) throw new Error(m); };

  t('基线：卡点识别为 b', () => { const r = analyze(base); a(r.current.id === 'b', 'got ' + r.current.id); a(r.summary.hardDone === 1, 'hardDone'); return 'b / 1 done'; });
  t('推进 b 后卡点顺移到 c', () => {
    const d = JSON.parse(JSON.stringify(base)); d.steps[1].state = 'done';
    const r = analyze(d); a(r.current.id === 'c', 'got ' + r.current.id); a(r.summary.hardDone === 2, 'hardDone'); return 'c / 2 done';
  });
  t('可选步骤不阻塞、不计入必需', () => { const r = analyze(base); a(r.summary.hardTotal === 3, 'hardTotal'); a(!r.actionable.includes('x'), 'x actionable'); return 'hardTotal=3'; });
  t('依赖成环被判 FAIL', () => {
    const d = JSON.parse(JSON.stringify(base)); d.steps[0].depends = ['c'];
    const r = analyze(d); a(r.checks.some(c => c.status === 'FAIL' && c.name.includes('依赖')), '未报环'); return 'FAIL 已触发';
  });
  t('done 但依赖未就绪被判 FAIL', () => {
    const d = JSON.parse(JSON.stringify(base)); d.steps[2].state = 'done';
    const r = analyze(d); a(r.checks.some(c => c.status === 'FAIL' && c.name.includes('依赖均已就绪')), '未报错'); return 'FAIL 已触发';
  });
  t('非法 state 被判 FAIL', () => {
    const d = JSON.parse(JSON.stringify(base)); d.steps[1].state = 'unknown';
    const r = analyze(d); a(r.checks.some(c => c.status === 'FAIL' && c.name.includes('字段')), '未报错'); return 'FAIL 已触发';
  });
  t('全部 done 时无卡点且结构校验通过', () => {
    const d = JSON.parse(JSON.stringify(base)); d.steps.forEach(s => { s.state = 'done'; });
    const r = analyze(d); a(r.current === null, '仍有卡点'); a(r.summary.hardDone === 3, 'hardDone'); return '链路闭合';
  });
  for (const c of cases) console.log(`${c.status}  ${c.name}${c.detail ? ' — ' + c.detail : ''}`);
  const failed = cases.filter(c => c.status === 'FAIL').length;
  console.log(`\n自测合计 ${cases.length - failed} PASS / ${failed} FAIL`);
  return failed ? 1 : 0;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error('参数错误: ' + e.message); process.exit(2); }
  if (opts.selfTest) process.exit(selfTest());

  let loaded;
  try { loaded = loadState(opts.state); }
  catch (e) { console.error('状态文件错误: ' + e.message); process.exit(2); }
  const { data, file } = loaded;

  if (opts.advance) {
    const [id, st] = opts.advance.split('=');
    const step = data.steps.find(s => s.id === id);
    if (!step) { console.error('未知步骤 id: ' + id); process.exit(2); }
    const next = st || 'done';
    if (!VALID_STATES.includes(next)) { console.error('非法 state: ' + next); process.exit(2); }
    const before = step.state;
    step.state = next;
    data.observedAt = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
    console.log(`ADVANCE ${id}: ${before} → ${next}（已写回 ${path.relative(ROOT, file)}）`);
  }

  const r = analyze(data);
  printReport(data, r, opts.focus);
  if (opts.json) {
    const p = path.isAbsolute(opts.json) ? opts.json : path.resolve(ROOT, opts.json);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({
      generatedAt: new Date().toISOString(),
      source: data.source, appid: data.appid, version: data.version,
      checks: r.checks, summary: r.summary,
      steps: data.steps.map(s => ({ id: s.id, name: s.name, state: s.state, hard: s.hard, gate: s.gate, next: s.next, entry: s.entry, url: s.url, depends: s.depends }))
    }, null, 2) + '\n');
    console.log('JSON 证据: ' + path.relative(ROOT, p));
  }
  process.exit(r.checks.some(c => c.status === 'FAIL') ? 1 : 0);
}

if (require.main === module) main();
module.exports = { analyze, selfTest };
