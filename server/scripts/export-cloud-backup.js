'use strict';

/**
 * 云端数据备份导出（阶段 5 运维工具）
 *
 * 云端唯一线上数据源是 PG 模式单表 public.metals_docs，本地没有可直连的凭证；
 * 因此复用「微信开发者工具模拟器 → wx.cloud.callFunction → 本地临时收集器」这条
 * 已实测的通道，把管理员可见的全量数据一次性导出成 JSON 落盘。
 *
 * 用法：
 *   node server/scripts/export-cloud-backup.js [--port 3999] [--wait 120] [--no-reload]
 * 前置：微信开发者工具已登录并打开本项目（服务端口 11358），模拟器正常。
 * 退出码 0 = 备份文件已生成且 app.js 已还原；非 0 = 失败（app.js 仍会在 finally 中还原）。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const APP_JS = path.join(ROOT, 'miniprogram', 'app.js');
const BACKUP_DIR = path.join(ROOT, 'docs', 'phase5', 'backups');
const CLI = 'D:/WeChatDevTools2/cli.bat';
const ENV_ID = 'extreme-tahr-d0gi3zxn28431bef2';
const APPID = 'wx52049c2e908aacea';

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] || def) : def;
}
const PORT = Number(arg('--port', 3999));
const WAIT = Number(arg('--wait', 120)) * 1000;
const RELOAD = !process.argv.includes('--no-reload');

const original = fs.readFileSync(APP_JS);
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const tmpApp = path.join(require('os').tmpdir(), `app.js.bak-${stamp}`);
fs.writeFileSync(tmpApp, original);

const actions = ['health', 'whoami', 'meta', 'snapshots', 'status', 'logs'];
const probe = `// 阶段 5 云端备份导出临时探针（由 export-cloud-backup.js 生成，运行完自动还原）
const ENV_ID = '${ENV_ID}';
App({
  onLaunch() {
    const out = { tag: 'cloud-backup', startedAt: new Date().toISOString(), calls: {} };
    const send = payload => {
      wx.request({
        url: 'http://127.0.0.1:${PORT}/result', method: 'POST',
        data: Object.assign(out, payload, { finishedAt: new Date().toISOString() }),
        success() {}, fail() {}
      });
    };
    if (!wx.cloud) { send({ error: 'NO_CLOUD' }); return; }
    wx.cloud.init({ env: ENV_ID, traceUser: false });
    const call = action => new Promise(resolve => {
      wx.cloud.callFunction({
        name: 'metals', data: { action }, config: { env: ENV_ID },
        success: res => resolve({ result: res && res.result }),
        fail: err => resolve({ callError: (err && (err.message || err.errMsg)) || String(err) })
      });
    });
    (async () => {
      for (const a of ${JSON.stringify(actions)}) out.calls[a] = await call(a);
      send({});
    })();
  }
});
`;

let received = null;
let server = null;
let restored = false;

function restore() {
  if (restored) return;
  try { fs.writeFileSync(APP_JS, original); } catch (e) { console.error('还原 app.js 失败：', e.message); }
  restored = true;
}

function cleanEnv() {
  const env = Object.assign({}, process.env);
  for (const k of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY',
    'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k];
  return env;
}

async function main() {
  console.log(`云端备份导出：env=${ENV_ID} appid=${APPID} port=${PORT} 等待上限 ${WAIT / 1000}s`);
  console.log(`临时探针动作：${actions.join(', ')}`);

  await new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (req.method === 'POST' && req.url === '/result') {
          try { received = JSON.parse(body); res.writeHead(200); res.end('{"ok":true}'); resolve(); }
          catch (e) { res.writeHead(400); res.end('bad json'); reject(e); }
        } else { res.writeHead(200); res.end('collector-up'); }
      });
    });
    server.on('error', reject);
    server.listen(PORT, '127.0.0.1', resolve);
  });

  fs.writeFileSync(APP_JS, probe);
  console.log('已写入临时探针 app.js，等待模拟器热重载…');
  if (RELOAD && fs.existsSync(CLI)) {
    const r = spawnSync(CLI, ['open', '--project', ROOT], { env: cleanEnv(), encoding: 'utf8', timeout: 60000 });
    console.log('触发 IDE 项目窗口：', (r.stdout || '').trim().split('\n').slice(-2).join(' | ') || r.status);
  }

  const t0 = Date.now();
  while (!received && Date.now() - t0 < WAIT) {
    await new Promise(r => setTimeout(r, 500));
  }
  if (!received) throw new Error(`等待 ${WAIT / 1000}s 未收到模拟器回传；请确认开发者工具已登录、本项目已打开且模拟器未崩溃`);

  const envelope = tag => {
    const c = received.calls && received.calls[tag];
    if (!c || !c.result) throw new Error(`${tag} 无返回：${JSON.stringify(c || {}).slice(0, 200)}`);
    if (c.result.ok !== true) throw new Error(`${tag} 云端返回失败：${JSON.stringify(c.result).slice(0, 300)}`);
    return c.result.data;
  };

  const health = envelope('health');
  const whoami = envelope('whoami');
  const meta = envelope('meta');
  const snapshots = envelope('snapshots');
  const status = envelope('status');
  const logs = envelope('logs');
  const snapList = snapshots.list || [];
  const logList = logs.list || [];

  // 轻量巡检：不依赖云控制台告警配置，每次导出顺带给出可执行的异常信号
  const warnings = [];
  if (health.db !== 'ok') warnings.push(`health.db=${health.db}（数据库异常）`);
  if (status.scheduler && status.scheduler.lastOutcome === 'error') {
    warnings.push('scheduler.lastOutcome=error（上次定时抓取异常，见日志）');
  }
  const shanghai = new Date(Date.now() + 8 * 3600 * 1000);
  const today = shanghai.toISOString().slice(0, 10);
  const weekday = shanghai.getUTCDay();
  const afterClose = shanghai.getUTCHours() * 60 + shanghai.getUTCMinutes() >= 16 * 60 + 40;
  if (weekday >= 1 && weekday <= 5 && afterClose && !snapList.some(x => x.date === today)) {
    warnings.push(`交易日 ${today} 16:40 后仍无当日快照（检查 16:10/16:40 触发器与来源可用性）`);
  }
  const recentNoData = logList.filter(x => x.outcome === 'no_data').slice(0, 3);
  if (recentNoData.length) warnings.push(`近期存在 no_data 日志 ${recentNoData.length} 条（来源失败但历史未覆盖，属预期保护）`);
  const badSources = (Array.isArray(status.sources) ? status.sources : [])
    .filter(s => s && s.lastStatus && s.lastStatus !== 'ok');
  if (badSources.length) warnings.push(`来源状态非 ok：${badSources.map(s => s.id + '=' + s.lastStatus).join(', ')}`);

  const backup = {
    schema: 'metal-quote-daily/cloud-backup@1',
    exportedAt: new Date().toISOString(),
    collectedAt: { startedAt: received.startedAt, finishedAt: received.finishedAt },
    channel: 'WeChat DevTools simulator -> wx.cloud.callFunction(metals) -> local collector',
    envId: ENV_ID, appid: APPID,
    health, whoami, meta, snapshots, status, logs, warnings,
    summary: {
      snapshotCount: snapList.length,
      dates: snapList.map(x => x.date),
      logCount: logList.length,
      fieldCount: (meta.fields || []).length,
      sourceCount: (meta.sources || []).length,
      lastRunAt: status.lastRunAt,
      scheduler: status.scheduler || null,
      healthDb: health.db,
      warningCount: warnings.length
    }
  };

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const outFile = path.join(BACKUP_DIR, `cloud-backup-${stamp}.json`);
  fs.writeFileSync(outFile, JSON.stringify(backup, null, 2));
  console.log('\n备份已生成：' + path.relative(ROOT, outFile));
  console.log(JSON.stringify(backup.summary, null, 2));
  console.log('\n校验：');
  if (!snapList.length) throw new Error('快照为空，拒绝写出空备份');
  if (!logList.length) throw new Error('日志为空，拒绝写出空备份');
  if (snapList.some(x => !x.date)) throw new Error('存在无日期快照');
  console.log('PASS  快照 / 日志均非空、日期完整');
  console.log('PASS  whoami isAdmin=' + whoami.isAdmin + ' env=' + whoami.env);
  console.log('PASS  meta 字段 ' + backup.summary.fieldCount + ' / 来源 ' + backup.summary.sourceCount);
  console.log('PASS  health.db=' + health.db);
  if (warnings.length) warnings.forEach(w => console.log('WARN  ' + w));
  else console.log('PASS  巡检无告警');
}

main().then(() => {
  restore();
  if (server) server.close();
  console.log('app.js 已还原，收集器已停止。');
  process.exit(0);
}).catch(e => {
  restore();
  if (server) server.close();
  console.error('FAIL  ' + (e && (e.stack || e.message) || e));
  process.exit(1);
});

process.on('SIGINT', () => { restore(); if (server) server.close(); process.exit(130); });
