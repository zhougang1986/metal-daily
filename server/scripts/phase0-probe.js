'use strict';

/**
 * 阶段 0 本地实测探针（只读，不写 data/）：
 *   node server/scripts/phase0-probe.js [YYYY-MM-DD] [--out=docs/phase0/local-probe-<date>.json] [--no-egress]
 * 不传日期时取与线上抓取一致的默认目标日（上海时间 09:00 前视为上一自然日）。
 */

const fs = require('fs');
const path = require('path');
const { runProbe } = require('../phase0-core');
const { targetDateNow } = require('../crawler');

const ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  const out = { date: null, out: null, egress: true };
  for (const a of argv) {
    if (a === '--no-egress') out.egress = false;
    else if (a.startsWith('--out=')) out.out = a.slice(6);
    else if (/^\d{4}-\d{2}-\d{2}$/.test(a)) out.date = a;
  }
  if (!out.date) out.date = targetDateNow();
  if (!out.out) out.out = path.join(ROOT, 'docs', 'phase0', `local-probe-${out.date}.json`);
  return out;
}

function loadStoredSnapshot(date) {
  try {
    const file = path.join(ROOT, 'data', 'snapshots.json');
    const all = JSON.parse(fs.readFileSync(file, 'utf8'));
    return all[date] || null;
  } catch (_) { return null; }
}

function fmtNum(field, v) {
  if (v === null || v === undefined) return '—';
  return Number(v).toFixed(Math.min(field.decimals ?? 2, 4));
}

function printReport(res, stored) {
  const lines = [];
  const e = res.env;
  lines.push(`=== 阶段 0 探针 · 目标日期 ${res.date} · ${res.startedAt} ===`);
  lines.push(`环境：Node ${e.node} · ${e.platform} · fetch=${e.hasFetch ? '有' : '无'} · 上海时间=${e.intlShanghai}`);
  lines.push(`出口 IP：${e.egressIp || '（未能获取）'}${e.egressSource ? '（' + e.egressSource + '）' : ''}`);
  lines.push('');
  lines.push('--- 数据源（5 个已接入来源） ---');
  for (const s of res.sources) {
    lines.push(`[${s.status.toUpperCase().padEnd(13)}] ${s.id.padEnd(9)} ${s.name}  字段 ${s.fieldsFetched}/${s.expected}  asOf=${s.asOfDate || '—'}  ${s.elapsedMs}ms`);
    lines.push(`    ${s.message}`);
  }
  lines.push('');
  lines.push('--- 14 个字段核对 ---');
  const keyW = Math.max(...res.fields.map(f => f.key.length));
  res.fields.forEach((f, i) => {
    const idx = String(i + 1).padStart(2, ' ');
    if (f.filled) {
      let extra = '';
      if (stored && stored.items && stored.items[f.key]) {
        const prev = stored.items[f.key].v;
        extra = `  (存档 ${prev}，${f.value === prev ? '一致' : '变化 ' + (f.value - prev >= 0 ? '+' : '') + (f.value - prev)})`;
      }
      lines.push(`${idx}. ${f.filled ? 'OK ' : 'MISS'} ${f.key.padEnd(keyW)} ${f.name} = ${fmtNum(f, f.value)} ${f.unit}${extra}`);
    } else {
      lines.push(`${idx}. MISS ${f.key.padEnd(keyW)} ${f.name} — ${f.reason}`);
    }
  });
  lines.push('');
  const s = res.summary;
  lines.push(`汇总：字段 ${s.filledFields}/${s.totalFields}（缺失 ${s.missingFields}） · 来源可用 ${s.sourcesOk}/${s.sourcesTried} · 总耗时 ${res.durationMs}ms · 最慢 ${s.slowestSource ? s.slowestSource.id + ' ' + s.slowestSource.elapsedMs + 'ms' : '—'}`);
  if (stored) lines.push(`对比存档：data/snapshots.json 中 ${res.date} 已存 ${stored.filled}/${stored.total}（origin=${stored.origin}）`);
  if (res.knownGaps && res.knownGaps.length) {
    lines.push(`已知缺口（归属已接入来源但页面无该字段）：${res.knownGaps.map(g => `${g.key} ${g.name} — ${g.reason}`).join('；')}`);
  }
  lines.push(`未接入来源（不计入 14 项）：${res.unavailableSources.map(u => `${u.name}(${u.fields.length}项)`).join('、')}`);
  console.log(lines.join('\n'));
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const res = await runProbe({ date: args.date, egress: args.egress });
  const stored = loadStoredSnapshot(args.date);
  printReport(res, stored);

  const outPath = path.isAbsolute(args.out) ? args.out : path.join(ROOT, args.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ ...res, storedSnapshot: stored ? {
    filled: stored.filled, total: stored.total, origin: stored.origin, updatedAt: stored.updatedAt || stored.savedAt
  } : null }, null, 2), 'utf8');
  console.log(`\nJSON 已写入：${outPath}`);
})().catch(e => {
  console.error('[phase0-probe] 失败：', e && e.stack || e);
  process.exit(1);
});
