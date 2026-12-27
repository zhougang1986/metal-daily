'use strict';

/**
 * 定时触发观察核对（阶段 5 验收项）
 *
 * 读取 npm run backup:cloud 产出的云端备份 JSON，判定：
 *   - 交易日 16:10 主触发器是否产生 trigger='schedule' 且 date=当日 的日志
 *   - scheduler.lastAutoRunDate / lastOutcome 是否已更新且非 error
 *   - 16:40 补偿触发器是否未重复写入（当日 schedule 日志不超过 1 条）
 *   - 非交易日是否没有产生新抓取
 *   - 交易日 16:40 后是否存在当日快照
 *
 * 用法：
 *   node server/scripts/check-schedule.js [backup.json] [--date YYYY-MM-DD] [--baseline 基线备份.json] [--json out.json]
 * 不传文件则取 docs/phase5/backups/ 下最新的备份；不传 --date 则取备份采集日（上海时区）。
 * 推荐传 --baseline（阶段 5 首次全量备份），按日志 ID 做增量核对，避免把历史迁移的
 * 本地调度 schedule 日志误判成 16:40 补偿重复写入。
 * 退出码 0 = 全部 PASS（WARN 不算失败）；1 = 有 FAIL；2 = 参数/文件错误。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const BACKUP_DIR = path.join(ROOT, 'docs', 'phase5', 'backups');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] || def) : def;
}
const optsWithValue = ['--date', '--json', '--baseline'];
const argv = process.argv.slice(2);
let positional = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) { if (optsWithValue.includes(argv[i])) i++; continue; }
  if (!positional) positional = argv[i];
}
const file = positional ? path.resolve(positional) : (() => {
  const list = fs.existsSync(BACKUP_DIR)
    ? fs.readdirSync(BACKUP_DIR).filter(f => /^cloud-backup-.*\.json$/.test(f)).sort() : [];
  if (!list.length) return null;
  return path.join(BACKUP_DIR, list[list.length - 1]);
})();
const jsonOut = arg('--json', null);

if (!file || !fs.existsSync(file)) {
  console.error('FAIL  找不到备份文件；请先运行 npm run backup:cloud');
  process.exit(2);
}
const backup = JSON.parse(fs.readFileSync(file, 'utf8'));
if (backup.schema !== 'metal-quote-daily/cloud-backup@1') {
  console.error('FAIL  备份 schema 不匹配：' + backup.schema);
  process.exit(2);
}

// 统一按上海时区（UTC+8）换算，避免本机时区影响交易日判断
const shanghai = iso => {
  const d = new Date(new Date(iso).getTime() + 8 * 3600 * 1000);
  return { date: d.toISOString().slice(0, 10), weekday: d.getUTCDay(), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
};
const collected = shanghai(backup.collectedAt ? backup.collectedAt.finishedAt : backup.exportedAt);
const date = arg('--date', collected.date);
const d = new Date(date + 'T00:00:00Z');
const weekday = d.getUTCDay();
const isTradingDay = weekday >= 1 && weekday <= 5; // 仅按周一至周五；法定节假日需人工确认
const afterBackupTrigger = collected.minutes >= 16 * 60 + 40;

const logList = (backup.logs && backup.logs.list) || [];
const snapList = (backup.snapshots && backup.snapshots.list) || [];
const scheduler = backup.status && backup.status.scheduler;
const dayLogs = logList.filter(l => l.date === date);
const scheduleLogs = dayLogs.filter(l => l.trigger === 'schedule');

const baselineFile = arg('--baseline', null);
let baseline = null, baselineInfo = null, newLogs = [], newScheduleLogs = [];
if (baselineFile) {
  const bf = path.resolve(baselineFile);
  if (!fs.existsSync(bf)) { console.error('FAIL  基线备份不存在：' + bf); process.exit(2); }
  baseline = JSON.parse(fs.readFileSync(bf, 'utf8'));
  const baseIds = new Set(((baseline.logs && baseline.logs.list) || []).map(l => l.id));
  newLogs = logList.filter(l => !baseIds.has(l.id));
  newScheduleLogs = newLogs.filter(l => l.date === date && l.trigger === 'schedule');
  baselineInfo = {
    file: path.relative(ROOT, bf).replace(/\\/g, '/'),
    logCount: baseIds.size,
    snapshotCount: ((baseline.snapshots && baseline.snapshots.list) || []).length,
    scheduler: (baseline.status && baseline.status.scheduler) || null,
    newLogCount: newLogs.length
  };
}

const checks = [];
function check(name, fn) {
  try { checks.push({ name, status: 'PASS', detail: fn() || '' }); }
  catch (e) { checks.push({ name, status: 'FAIL', detail: (e && e.message) || String(e) }); }
}
function warn(name, detail) { checks.push({ name, status: 'WARN', detail }); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }

console.log(`定时触发核对：${path.relative(ROOT, file)}`);
console.log(`目标日期 ${date}（周${'日一二三四五六'[weekday]}，交易日=${isTradingDay}）采集时刻 ${collected.date} ${String(Math.floor(collected.minutes / 60)).padStart(2, '0')}:${String(collected.minutes % 60).padStart(2, '0')} 上海`);
if (baselineInfo) console.log(`基线 ${baselineInfo.file}（${baselineInfo.logCount} 条日志）→ 本次新增 ${baselineInfo.newLogCount} 条日志`);

check('备份完整性', () => {
  assert(backup.health && backup.health.db === 'ok', 'health.db 非 ok');
  assert(snapList.length > 0, '快照为空');
  assert(logList.length > 0, '日志为空');
  return `health.db=ok，快照 ${snapList.length} 条 / 日志 ${logList.length} 条`;
});

if (isTradingDay) {
  check('16:10 主触发器产生 schedule 日志', () => {
    assert(scheduleLogs.length >= 1, `当日无 trigger='schedule' 的日志（当日日志 ${dayLogs.length} 条）`);
    const l = scheduleLogs[0];
    return `日志 ${l.id}，outcome=${l.outcome}，durationMs=${l.durationMs}，fetchedCount=${l.fetchedCount}`;
  });
  check('scheduler 已更新且无异常', () => {
    assert(scheduler, 'status.scheduler 缺失');
    assert(scheduler.lastAutoRunDate === date, `lastAutoRunDate=${scheduler.lastAutoRunDate}，期望 ${date}`);
    assert(scheduler.lastOutcome !== 'error', `lastOutcome=error（上次定时抓取异常）`);
    return `lastAutoRunDate=${scheduler.lastAutoRunDate}，lastOutcome=${scheduler.lastOutcome}，lastLogId=${scheduler.lastLogId}`;
  });
  if (baseline) {
    check('16:10 主触发恰好写入 1 条、16:40 补偿未重复写入', () => {
      assert(newScheduleLogs.length === 1,
        `基线之后当日新增 schedule 日志 ${newScheduleLogs.length} 条（期望恰好 1 条）：${newScheduleLogs.map(l => l.id).join(', ') || '无'}`);
      return `新增 schedule 日志 ${newScheduleLogs[0].id}，补偿触发幂等跳过`;
    });
    check('scheduler 相对基线已推进到该交易日', () => {
      const before = baselineInfo.scheduler && baselineInfo.scheduler.lastAutoRunDate;
      assert(scheduler && scheduler.lastAutoRunDate === date, `scheduler.lastAutoRunDate=${scheduler && scheduler.lastAutoRunDate}，期望 ${date}`);
      assert(before !== date, `基线已为 ${date}，无法证明本次推进`);
      return `${before || '(无)'} → ${date}`;
    });
  } else {
    if (scheduleLogs.length <= 1) {
      check('16:40 补偿触发器未重复写入', () => `当日 schedule 日志 ${scheduleLogs.length} 条`);
    } else {
      warn('16:40 补偿触发器未重复写入（无基线，跳过判定）',
        `当日 schedule 日志 ${scheduleLogs.length} 条；历史备份可能含本地调度迁移日志，请用 --baseline 做增量核对`);
    }
  }
  if (afterBackupTrigger) {
    check('交易日 16:40 后存在当日快照', () => {
      assert(snapList.some(s => s.date === date), '当日无快照，请检查 16:10/16:40 触发器与来源可用性');
      const s = snapList.find(x => x.date === date);
      return `${s.date}（origin=${s.origin}）`;
    });
  }
} else {
  check('非交易日不产生新抓取', () => {
    const considered = baseline ? newLogs.filter(l => l.date === date) : dayLogs;
    assert(considered.length === 0, `非交易日 ${date} 出现 ${considered.length} 条抓取日志`);
    assert(!scheduler || scheduler.lastAutoRunDate !== date, 'scheduler 被非交易日推进');
    return '当日无抓取日志，scheduler 未推进';
  });
}

check('当日日志无异常结局', () => {
  const bad = dayLogs.filter(l => !['saved', 'no_change', 'no_data'].includes(l.outcome));
  assert(!bad.length, '异常 outcome：' + bad.map(l => l.id + '=' + l.outcome).join(', '));
  return dayLogs.length ? `当日 ${dayLogs.length} 条日志结局正常` : '当日无日志';
});

for (const c of checks) console.log(`${c.status}  ${c.name}${c.detail ? ' · ' + c.detail : ''}`);

const result = {
  generatedAt: new Date().toISOString(),
  backupFile: path.relative(ROOT, file).replace(/\\/g, '/'),
  collectedAt: backup.collectedAt || null,
  date, weekday: '日一二三四五六'[weekday], isTradingDay,
  afterBackupTrigger,
  baseline: baselineInfo,
  summary: {
    snapshotCount: snapList.length,
    logCount: logList.length,
    dayLogCount: dayLogs.length,
    scheduleLogCount: scheduleLogs.length,
    newScheduleLogCount: newScheduleLogs.length,
    scheduler: scheduler || null,
    warnings: backup.warnings || []
  },
  checks,
  passed: checks.filter(c => c.status === 'PASS').length,
  warned: checks.filter(c => c.status === 'WARN').length,
  failed: checks.filter(c => c.status === 'FAIL').length
};
if (jsonOut) {
  fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
  fs.writeFileSync(path.resolve(jsonOut), JSON.stringify(result, null, 2));
  console.log('证据已写出：' + path.relative(ROOT, path.resolve(jsonOut)));
}
console.log(`\n合计 ${result.passed} PASS / ${result.warned} WARN / ${result.failed} FAIL`);
process.exit(result.failed ? 1 : 0);
