'use strict';

/**
 * 生成阶段 0 云端探针函数目录 cloudfunctions/probe：
 * 把 server 下的配置、HTTP 工具、5 个适配器与 phase0-core.js 拷进函数目录，
 * 使函数自包含（微信云函数只能上传各自目录内的文件）。
 *
 * 注意：云函数运行时为 Node v16.13.1（无全局 fetch），server/lib/http.js 已改用内置 http/https/zlib，
 * 本地 Node 22 与云端 Node 16 共用同一份实现。
 *
 * 用法：node server/scripts/build-cloud-probe.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const TARGET = path.join(ROOT, 'cloudfunctions', 'probe');

function rmrf(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

function copy(rel) {
  const src = path.join(SERVER, rel);
  const dest = path.join(TARGET, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p).replace(/\\/g, '/'));
  }
  return out;
}

rmrf(TARGET);
fs.mkdirSync(TARGET, { recursive: true });

[
  'phase0-core.js',
  'config/fields.js',
  'config/sources.js',
  'lib/http.js',
  'lib/html.js',
  'adapters/shfe.js',
  'adapters/sge.js',
  'adapters/ccmn.js',
  'adapters/metalsinfo.js',
  'adapters/huatong.js'
].forEach(copy);

const indexJs = `'use strict';

const { runProbe } = require('./phase0-core');

function defaultDate() {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23'
  });
  const p = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]));
  const ymd = p.year + '-' + p.month + '-' + p.day;
  const hour = Number(p.hour);
  if (hour >= 9) return ymd;
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

exports.main = async (event = {}) => {
  const date = event && typeof event.date === 'string' && /^\\d{4}-\\d{2}-\\d{2}$/.test(event.date) ? event.date : defaultDate();
  try {
    const res = await runProbe({ date, egress: event.egress !== false });
    return { ok: true, ...res };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), date };
  }
};
`;

const packageJson = {
  name: 'probe',
  version: '1.0.0',
  description: '阶段 0 探针：从云函数出口实测 5 个来源、14 个字段（只读）',
  main: 'index.js',
  private: true
};

const readme = [
  '# probe 云函数（阶段 0 探针）',
  '',
  '由 `node server/scripts/build-cloud-probe.js` 生成，请勿手改本目录（改 `server/` 后重新生成）。',
  '',
  '## 已完成的实测（2026-12-18）',
  '',
  '- 小程序 AppID：`wx52049c2e908aacea`；云开发环境：`extreme-tahr-d0gi3zxn28431bef2`（名称 extreme-tahr，地域上海，个人版免费体验 6 个月）。',
  '- 云端运行时：Node **v16.13.1**（linux，`hasFetch: false`，无全局 fetch）。`server/lib/http.js` 已改用 Node 内置 `http/https/zlib`，本地 Node 22 与云端 Node 16 共用同一实现。',
  '- 实测结论：5 个来源从腾讯云函数出口均可访问（无 403 / 验证码 / 超时）；跨 2026-12-17 与 2026-12-18 两次调用，14 个字段均有云端成功取值记录；12-18 云端与本地取到的 12 项逐项一致。详见 `docs/phase0/实测报告.md`。',
  '',
  '## 部署方式（本机已验证）',
  '',
  '1. 确认根目录 `project.config.json` 已填真实 AppID 且有 `cloudfunctionRoot: "cloudfunctions/"`；`cloudfunctions/probe/` 已生成。',
  '2. 命令行部署（开发者工具已登录并开启服务端口）：',
  '',
  '   ```',
  '   "D:/WeChatDevTools2/cli.bat" cloud functions deploy --project <仓库根目录绝对路径> --env extreme-tahr-d0gi3zxn28431bef2 --names probe',
  '   ```',
  '',
  '   若刚创建的函数仍处于 Creating 状态，等待约 25 秒后重试；执行前清掉终端中的 `ELECTRON_RUN_AS_NODE`、`NODE_OPTIONS` 与代理变量更稳。',
  '3. 也可在开发者工具资源管理器右键 `cloudfunctions/probe` → 「上传并部署：云端安装依赖（不上传 node_modules）」。',
  '4. 无第三方依赖，无需安装依赖；实测单次 1.2–2.5 秒。建议在控制台把超时时间调到 60 秒（默认值下也跑通，拉高更稳）。',
  '',
  '## 调用与测试',
  '',
  '- 入参：`{"date":"2026-12-17"}`（可加 `"egress": false` 跳过出口 IP 探测）；不传 date 则按上海时区取当日/上一交易日。',
  '- 关注返回：`summary.filledFields`（≤14）、`sources[].status`（`ok / partial / failed / date_mismatch`）、`sources[].message`、`env.egressIp`（云函数出口 IP）。',
  '- 只读函数：不读写数据库、不写文件、不影响 `data/` 快照。',
  ''
].join('\n');

fs.writeFileSync(path.join(TARGET, 'index.js'), indexJs, 'utf8');
fs.writeFileSync(path.join(TARGET, 'package.json'), JSON.stringify(packageJson, null, 2) + '\n', 'utf8');
fs.writeFileSync(path.join(TARGET, 'README.md'), readme, 'utf8');

console.log('已生成 cloudfunctions/probe:');
for (const f of listFiles(TARGET)) console.log('  ' + f);
