'use strict';

/**
 * 生成云函数目录 cloudfunctions/metals（阶段 2：PostgreSQL 存储 + 读接口 + 云端抓取 + 定时触发）。
 * 当前环境为云开发 PG 模式（无文档型数据库实例），云函数经 TCB 云 API ExecutePGSql 读写 public.metals_docs。
 * 微信云函数只能上传函数目录内的文件，因此把 server 下的公共代码（配置 / 工具 / 抓取核心 / 适配器 / 统计核心 / 云端存储层 / handler）
 * 拷入函数目录，保持与 server 相同的相对目录结构，require 路径无需改写。
 *
 * 同时打包迁移数据 seed/migrate-data.json（来自 data/*.json 的当前快照），
 * 以及管理员名单 admins.json（来自 server/cloud/admins.json，若存在）。
 *
 * 用法：node server/scripts/build-cloud-metals.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const DATA = path.join(ROOT, 'data');
const TARGET = path.join(ROOT, 'cloudfunctions', 'metals');
const ADMINS_FILE = path.join(SERVER, 'cloud', 'admins.json');

function rmrf(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

function copy(rel, destRel = rel) {
  const src = path.join(SERVER, rel);
  const dest = path.join(TARGET, destRel);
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

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

rmrf(TARGET);
fs.mkdirSync(TARGET, { recursive: true });

// 公共代码（保持相对 server 的目录层级）
[
  'config/fields.js',
  'config/sources.js',
  'lib/html.js',
  'lib/http.js',
  'lib/stats-core.js',
  'lib/crawl-core.js',
  'lib/tcb-sql.js',
  'lib/store-pg.js',
  'cloud/handler.js',
  'adapters/shfe.js',
  'adapters/sge.js',
  'adapters/ccmn.js',
  'adapters/metalsinfo.js',
  'adapters/huatong.js'
].forEach(rel => copy(rel));

/* ---------------- index.js（云函数入口） ---------------- */
const indexJs = `'use strict';

/**
 * 云函数 metals —— 金属报价日报（微信云开发 · PostgreSQL 模式 · 阶段 2）
 * 由 server/scripts/build-cloud-metals.js 生成，请勿手改本目录（改 server/ 后重新生成并部署）。
 *
 * 存储：环境为 PG 模式（无文档型数据库实例，pgdoc 插件暂不可开通），
 * 通过 TCB 云 API ExecutePGSql（TC3 签名，使用运行时注入的临时凭证）读写 public.metals_docs 单表。
 * 动作：读接口 / setup / migrate / crawl（手动抓取）；Timer 事件触发每日定时抓取（16:10 主、16:40 补偿）。
 */

let builtinAdmins = [];
try {
  builtinAdmins = (require('./admins.json').adminOpenids || []).filter(Boolean);
} catch (_) { builtinAdmins = []; }

let seed = null;
try {
  seed = require('./seed/migrate-data.json');
} catch (_) { seed = null; }

exports.main = async (event = {}) => {
  try {
    // 全部延迟加载：依赖加载/初始化失败时也能把真实错误包进信封返回，便于排查
    const { createStorePg } = require('./lib/store-pg');
    const { createTcbClient } = require('./lib/tcb-sql');
    const { createHandler } = require('./cloud/handler');
    // wx-server-sdk 仅用于 getWXContext（调用者 openid / 环境）；数据库读写走 PG 存储层
    const cloud = require('wx-server-sdk');
    cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
    const wxContext = cloud.getWXContext() || {};
    // 定时触发器调用时 getWXContext().ENV 与 TCB_ENV 都可能为空（阶段 2 实测：timer 事件的 WX 上下文字段全为空），
    // 必须兜底到 SCF_NAMESPACE / 当前部署环境 ID，否则 ExecutePGSql 会带空 EnvId 失败
    const envId = wxContext.ENV || process.env.TCB_ENV || process.env.SCF_NAMESPACE || 'extreme-tahr-d0gi3zxn28431bef2';
    const client = createTcbClient({ envId });
    const store = createStorePg((sql) => client.executePGSql(sql));
    const admins = String(process.env.ADMIN_OPENIDS || '')
      .split(',').map(s => s.trim()).filter(Boolean)
      .concat(builtinAdmins);
    const handler = createHandler({ store, env: envId, admins, seed });
    return await handler.handle(event, {
      openid: wxContext.OPENID || '',
      unionid: wxContext.UNIONID || '',
      env: envId
    });
  } catch (e) {
    console.error('[metals] fatal', e);
    return { ok: false, code: 'INTERNAL', error: String((e && (e.stack || e.message)) || e).slice(0, 1500) };
  }
};
`;

/* ---------------- package.json / config.json ---------------- */
const packageJson = {
  name: 'metals',
  version: '1.0.0',
  description: '金属报价日报云函数：PostgreSQL 存储 + 读接口 + 云端抓取与定时触发（阶段 2）',
  main: 'index.js',
  private: true,
  dependencies: {
    // 5.0.1-beta.1+ 才支持 PG 模式环境；本函数只用它取 getWXContext（数据库读写走 tcb-sql.js / store-pg.js）
    'wx-server-sdk': '5.0.1-beta.2'
  }
};

// 定时触发器（7 位 Cron：秒 分 时 日 月 周 年；周 0=周日、1=周一 … 6=周六；时区 UTC+8 北京时间）
const configJson = {
  permissions: {
    openapi: []
  },
  triggers: [
    { name: 'dailyCrawl', type: 'timer', config: '0 10 16 * * 1-5 *' },
    { name: 'dailyCrawlBackup', type: 'timer', config: '0 40 16 * * 1-5 *' }
  ]
};

/* ---------------- seed/migrate-data.json ---------------- */
const snapshots = readJsonSafe(path.join(DATA, 'snapshots.json'), {});
const logs = readJsonSafe(path.join(DATA, 'logs.json'), []);
const status = readJsonSafe(path.join(DATA, 'status.json'), {});
const seed = {
  generatedAt: new Date().toISOString(),
  source: 'data/snapshots.json + data/logs.json + data/status.json',
  snapshots,
  logs: Array.isArray(logs) ? logs.slice(-200) : [],
  status
};
fs.mkdirSync(path.join(TARGET, 'seed'), { recursive: true });
fs.writeFileSync(path.join(TARGET, 'seed', 'migrate-data.json'), JSON.stringify(seed, null, 2) + '\n', 'utf8');

/* ---------------- admins.json（若已配置） ---------------- */
const admins = readJsonSafe(ADMINS_FILE, null);
let adminCount = 0;
if (admins && Array.isArray(admins.adminOpenids) && admins.adminOpenids.length) {
  adminCount = admins.adminOpenids.length;
  fs.writeFileSync(path.join(TARGET, 'admins.json'), JSON.stringify({ adminOpenids: admins.adminOpenids }, null, 2) + '\n', 'utf8');
}

/* ---------------- README.md ---------------- */
const readme = [
  '# metals 云函数（阶段 2：PostgreSQL 存储 + 读接口 + 云端抓取 + 定时触发）',
  '',
  '由 `node server/scripts/build-cloud-metals.js` 生成，请勿手改本目录（改 `server/` 后重新生成并部署）。',
  '',
  '## 文件结构',
  '',
  '- `index.js`：云函数入口（`wx-server-sdk` 取 `getWXContext`；组装 TCB 客户端 / PG 存储层 / handler / 管理员名单 / 迁移数据）',
  '- `cloud/handler.js`：action 分派、Timer 事件分派、权限校验、加锁与补偿逻辑、统一返回信封',
  '- `lib/crawl-core.js`：抓取核心（与本地 `server/crawler.js` 共用：并行抓取、合并快照、写日志、更新来源状态）',
  '- `adapters/*.js`：5 个来源抓取适配器（上期所 / 上金所 / 长江有色 / 中金网转载上海有色 / 华通）',
  '- `lib/http.js`、`lib/html.js`：HTTP 客户端（Node 内置 http/https/zlib，云端 Node 16 无 fetch）与解析辅助',
  '- `lib/store-pg.js`：PostgreSQL 存储层（经 `ExecutePGSql` 读写 `public.metals_docs` 单表）',
  '- `lib/tcb-sql.js`：腾讯云 API TC3-HMAC-SHA256 签名客户端（`ExecutePGSql`）',
  '- `lib/stats-core.js`：统计口径核心（与本地 `server/lib/stats.js` 共用）',
  '- `config/fields.js`、`config/sources.js`：25 个字段与 7 个来源定义',
  '- `config.json`：权限与定时触发器（`dailyCrawl` 主抓取、`dailyCrawlBackup` 补偿）',
  '- `seed/migrate-data.json`：迁移数据快照（来自构建时的 `data/*.json`）',
  '- `admins.json`：管理员 openid 名单（构建时来自 `server/cloud/admins.json`，可无）',
  '',
  '## 调用方式',
  '',
  '```js',
  "wx.cloud.callFunction({ name: 'metals', data: { action: 'overview', date: '2026-12-17' } })",
  '```',
  '',
  '返回信封：成功 `{ ok: true, data }`；失败 `{ ok: false, code, error }`。',
  '',
  '| action | 入参 | 说明 | 权限 |',
  '|---|---|---|---|',
  '| `health` | 无 | 时间、上海时区今日、环境 ID、存储连通性 | 所有调用 |',
  '| `whoami` | 无 | 返回调用者 openid / isAdmin | 所有调用 |',
  '| `meta` | 无 | 字段、分组、来源定义、调度器信息 | 所有调用 |',
  '| `snapshots` | 无 | 快照列表（按日期倒序） | 所有调用 |',
  '| `overview` | `date?` | 某日（缺省最新）日报统计 | 所有调用 |',
  '| `compare` | `a`, `b` | 两日对比 | 所有调用 |',
  '| `fieldStats` | `key` | 单字段历史统计 | 所有调用 |',
  '| `status` | 无 | 来源状态、最近 10 条日志、`canCrawl` | 所有调用 |',
  '| `logs` | 无 | 全量抓取日志（最多 500 条，按 `startedAt` 倒序），返回 `{list,total}`；用于云端数据对齐与备份 | 管理员或控制台（无 OPENID） |',
  '| `setup` | 无 | 建表 `public.metals_docs` 并收紧权限（幂等） | 管理员或控制台（无 OPENID） |',
  '| `migrate` | 无 | 增量幂等同步 `seed/migrate-data.json`：快照/日志按主键只增不覆盖，`status` 以 seed 为准（`created / updated / skipped`） | 管理员或控制台（无 OPENID） |',
  '| `crawl` | `date?` | 手动抓取：加锁 → 并行抓取 5 来源 → 只并入有效值 → 写日志/状态 → 释放锁；返回抓取日志对象（`outcome / note / saved / sources` 等）；锁被占用返回 `BUSY` | 管理员或控制台（无 OPENID） |',
  '',
  '## 定时触发器',
  '',
  '`config.json` 的 `triggers`（7 位 Cron：秒 分 时 日 月 周 年，周 0=周日、1=周一…6=周六）：',
  '',
  '| 名称 | Cron | 说明 |',
  '|---|---|---|',
  '| `dailyCrawl` | `0 10 16 * * 1-5 *` | 交易日（周一至周五）16:10 主抓取（UTC+8） |',
  '| `dailyCrawlBackup` | `0 40 16 * * 1-5 *` | 16:40 补偿抓取（仅当日尚无成功记录时执行） |',
  '',
  'Timer 事件（无 `action`，`Type=Timer` 或带 `TriggerName`，且无 OPENID）规则：',
  '',
  '- 当日已成功（`status.scheduler.lastAutoRunDate` 为今天且 `lastOutcome` 为 `saved` / `no_change`）→ 跳过，返回 `{ skipped: true, reason: \'already-run\', … }`；主/补偿触发器都不重复抓。',
  '- 抓取互斥锁（`locks/crawl`，5 分钟过期可接管）被占用 → 跳过，返回 `{ skipped: true, reason: \'busy\', … }`，由 16:40 补偿触发器再判断。',
  '- 正常执行：`trigger = \'schedule\'`，抓取/合并/日志完成后，在同一次状态保存里更新 `scheduler.lastAutoRunDate / lastOutcome / lastLogId`。',
  '- 执行异常：尽力写入 `scheduler.lastOutcome = \'error\'`（附 `lastError`）后返回错误；已有快照与历史日志不受影响。',
  '- 带 OPENID 的 Timer 事件视为伪造，返回 `403 FORBIDDEN`。',
  '',
  '> 触发器需在云端单独创建/更新（开发者工具右键 `config.json`「上传触发器」，或调用 SCF `CreateTrigger`/`UpdateTrigger`）；仅部署函数代码不会自动生效。',
  '>',
  '> 实测要点（2026-12-18）：① 仅部署代码后 `ListTriggers` 为 0，`config.json.triggers` 不会随 `cloud functions deploy` 上传；用 SCF `CreateTrigger`（`Type: timer`、`TriggerDesc` 为 7 位 cron）可创建多个（实测 2 个长期 + 1 个临时触发器并存）。',
  '> ② 平台定时触发事件形如 `{"Time":"2026-12-18T09:35:00Z","Type":"Timer","Message":"","TriggerName":"dailyCrawl"}`，`getWXContext()` 的 `OPENID`/`ENV` 等字段全为空且 `TCB_ENV` 未注入，因此入口对 `envId` 做了 `wxContext.ENV || TCB_ENV || SCF_NAMESPACE || 部署环境ID` 兜底。',
  '> ③ 经其他云函数用 SCF API `Invoke`（ClientContext 传事件）调用本函数时 `getWXContext().OPENID` 非空，会被 Timer 权限规则按伪造拒绝，不能当作平台定时触发使用。',
  '',
  '## 存储（PostgreSQL 单表）',
  '',
  '当前环境为云开发 **PG 模式**（无文档型数据库实例；`pgdoc` 插件开通返回 `FailedOperation.DocumentExtensionUnavailable`，暂不可用），',
  '因此本函数用云 API `ExecutePGSql`（使用运行时注入的临时凭证，角色 `TCB_QcsRole`）读写 `public.metals_docs`：',
  '',
  '```sql',
  'CREATE TABLE IF NOT EXISTS public.metals_docs (',
  '  coll text NOT NULL, id text NOT NULL, data jsonb NOT NULL,',
  '  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (coll, id))',
  '```',
  '',
  '- `coll = snapshots`：`id` 为日期 `YYYY-MM-DD`，`data` 含 `date/weekday/status/filled/total/origin/items`',
  '- `coll = logs`：`id` 为日志 runId，按 `data->>\'startedAt\'` 倒序读取最近 10 条，保留上限 500 条',
  '- `coll = status`：`id = global`（来源状态、`lastRunAt`、`scheduler`）',
  '- `coll = locks`：`id = crawl`（抓取互斥锁，阶段 2 使用，5 分钟过期可原子接管）',
  '',
  '安全：建表后立即 `REVOKE ALL ON public.metals_docs FROM anon, authenticated`，小程序端/匿名角色无法通过 PostgREST 直连该表；所有访问统一经 `metals` 云函数。',
  '',
  '## 部署（本机已验证）',
  '',
  '```bash',
  'node server/scripts/build-cloud-metals.js',
  '"D:/WeChatDevTools2/cli.bat" cloud functions deploy --project "D:/WorkBudcun/2026-12-17-23-42-39" --env extreme-tahr-d0gi3zxn28431bef2 --names metals --remote-npm-install',
  '```',
  '',
  '- 部署前清掉终端中的 `ELECTRON_RUN_AS_NODE`、`NODE_OPTIONS` 与代理变量（`HTTP_PROXY` 等）。',
  '- 云函数运行时为 Node v16.13.1，依赖由 `--remote-npm-install` 在云端安装（仅 `wx-server-sdk@5.0.1-beta.2`）。',
  '- 默认超时 3 秒偏紧，已通过 SCF `UpdateFunctionConfiguration` 将 `metals` 超时调整为 20 秒。',
  '- 管理员：把管理员微信的 openid 写入仓库 `server/cloud/admins.json`（`{ "adminOpenids": ["o..."] }`）后重新构建部署；也可在控制台给函数配置环境变量 `ADMIN_OPENIDS`（逗号分隔）。',
  '',
  '## 本阶段未包含（阶段 3 起）',
  '',
  '- 小程序端 `utils/api.js` 改接 `wx.cloud.callFunction`（阶段 3）。',
  '',
  '## 测试数据快照',
  '',
  `- 构建时间：${seed.generatedAt}`,
  `- 快照日期：${Object.keys(snapshots).join('、') || '（无）'}；日志 ${seed.logs.length} 条`,
  adminCount ? `- 内置管理员 openid：${adminCount} 个` : '- 未配置内置管理员（首次部署可先用 `whoami` 获取 openid 后回填）',
  ''
].join('\n');

fs.writeFileSync(path.join(TARGET, 'index.js'), indexJs, 'utf8');
fs.writeFileSync(path.join(TARGET, 'package.json'), JSON.stringify(packageJson, null, 2) + '\n', 'utf8');
fs.writeFileSync(path.join(TARGET, 'config.json'), JSON.stringify(configJson, null, 2) + '\n', 'utf8');
fs.writeFileSync(path.join(TARGET, 'README.md'), readme, 'utf8');

console.log('已生成 cloudfunctions/metals:');
for (const f of listFiles(TARGET)) console.log('  ' + f);
console.log(`种子快照：${Object.keys(snapshots).join(', ') || '无'}；日志 ${seed.logs.length} 条；管理员 ${adminCount} 个`);
