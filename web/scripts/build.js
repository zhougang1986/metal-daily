'use strict';

/**
 * 构建替代版（H5）所需的静态数据：
 *  - 从现有项目 data/ 读取快照、状态、日志
 *  - 剔除不可获取的「融通」8 项与「国际」2 项（共 10 项），只保留 15 项有公开来源的字段
 *  - 保留原有统计口径：把 server/lib/stats-core.js 与裁剪后的配置打包成浏览器可直接使用的模块
 *
 * 用法：node web/scripts/build.js
 * 也可用于 GitHub Actions 定时抓取后重建静态数据：node web/scripts/build.js --from <dataDir>
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const WEB = path.join(ROOT, 'web');

const argFrom = process.argv.indexOf('--from');
const DATA_DIR = argFrom > -1 ? path.resolve(process.argv[argFrom + 1]) : path.join(ROOT, 'data');

const { FIELDS: ALL_FIELDS, GROUPS: ALL_GROUPS } = require(path.join(ROOT, 'server/config/fields'));
const { SOURCES: ALL_SOURCES, SOURCE_ORDER: ALL_ORDER } = require(path.join(ROOT, 'server/config/sources'));

// 用户要求：不再展示无法获取的融通金属栏目；国际两项同样无可靠来源，一并移除
const DROP_GROUPS = new Set(['融通', '国际']);
const DROP_SOURCES = new Set(['rtj', 'intl']);

const FIELDS = ALL_FIELDS.filter(f => !DROP_GROUPS.has(f.group) && !DROP_SOURCES.has(f.source));
const GROUPS = ALL_GROUPS.filter(g => !DROP_GROUPS.has(g));
const SOURCE_ORDER = ALL_ORDER.filter(id => !DROP_SOURCES.has(id));
const SOURCES = Object.fromEntries(SOURCE_ORDER.map(id => [id, ALL_SOURCES[id]]));
const KEEP_KEYS = new Set(FIELDS.map(f => f.key));

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { if (fallback !== undefined) return fallback; throw e; }
}

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function cleanItems(items) {
  const out = {};
  for (const key of Object.keys(items || {})) {
    if (KEEP_KEYS.has(key)) out[key] = items[key];
  }
  return out;
}

function cleanSnapshot(s) {
  const items = cleanItems(s.items);
  const filled = FIELDS.filter(f => items[f.key] && items[f.key].v !== null && items[f.key].v !== undefined).length;
  const total = FIELDS.length;
  const status = filled === total ? 'complete' : (s.status === 'complete' ? 'partial' : s.status);
  return Object.assign({}, s, {
    items,
    filled,
    total,
    status,
    note: String(s.note || '').replace(/共\s*25\s*项/g, `共 ${total} 项`)
  });
}

function cleanSource(s) {
  const keepFields = (s.fields || []).filter(k => KEEP_KEYS.has(k));
  return Object.assign({}, s, {
    fields: keepFields,
    expected: keepFields.length
  });
}

function cleanLog(l) {
  const out = Object.assign({}, l);
  if (Array.isArray(out.kept)) out.kept = out.kept.filter(x => KEEP_KEYS.has(x.key));
  if (Array.isArray(out.missing)) out.missing = out.missing.filter(x => KEEP_KEYS.has(typeof x === 'string' ? x : x.key));
  if (Array.isArray(out.sources)) out.sources = out.sources.filter(s => !DROP_SOURCES.has(s.id)).map(s => {
    const o = Object.assign({}, s);
    if (o.id === 'smm' || o.id === 'shfe' || o.id === 'sge' || o.id === 'ccmn' || o.id === 'huatong') {
      o.expected = (SOURCES[o.id].fields || []).length;
    }
    return o;
  });
  if (out.snapshot) {
    out.snapshot = Object.assign({}, out.snapshot, { total: FIELDS.length });
    out.snapshot.filled = Math.min(out.snapshot.filled || 0, FIELDS.length);
  }
  if (out.note) out.note = String(out.note).replace(/25\s*项/g, `${FIELDS.length} 项`);
  return out;
}

function buildStatsBundle() {
  const core = fs.readFileSync(path.join(ROOT, 'server/lib/stats-core.js'), 'utf8');
  const config = `const FIELDS = ${JSON.stringify(FIELDS, null, 2)};\n` +
    `const GROUPS = ${JSON.stringify(GROUPS, null, 2)};\n` +
    `const SOURCES = ${JSON.stringify(SOURCES, null, 2)};\n` +
    `const SOURCE_ORDER = ${JSON.stringify(SOURCE_ORDER, null, 2)};\n`;
  const body = core
    .replace(/'use strict';/, '')
    .replace(/const \{ FIELDS, GROUPS \} = require\('\.\.\/config\/fields'\);/, '')
    .replace(/const \{ SOURCES, SOURCE_ORDER \} = require\('\.\.\/config\/sources'\);/, '')
    .replace(/module\.exports = \{[\s\S]*?\};\s*$/, '');
  const out = `/* 由 web/scripts/build.js 自动生成；口径与 server/lib/stats-core.js 一致，勿手改 */\n` +
    `(function (root) {\n'use strict';\n${config}\n${body}\n` +
    `  root.StatsCore = { createStats, weekdayLabel, sourceMeta, snapshotBrief, fmt, round, pctOf, trendOf, FIELD_BY_KEY, FIELDS, GROUPS, SOURCES, SOURCE_ORDER };\n` +
    `})(typeof window !== 'undefined' ? window : globalThis);\n`;
  fs.writeFileSync(path.join(WEB, 'assets/stats-core.js'), out, 'utf8');
  return out.length;
}

function main() {
  const rawSnaps = readJson(path.join(DATA_DIR, 'snapshots.json'), {});
  const rawStatus = readJson(path.join(DATA_DIR, 'status.json'), {});
  const rawLogs = readJson(path.join(DATA_DIR, 'logs.json'), []);

  const snapshots = Object.keys(rawSnaps)
    .sort()
    .map(d => cleanSnapshot(rawSnaps[d]));

  const statusSources = Object.fromEntries(
    Object.entries(rawStatus.sources || {})
      .filter(([id]) => !DROP_SOURCES.has(id))
      .map(([id, s]) => [id, cleanSource(s)])
  );
  for (const id of SOURCE_ORDER) {
    if (!statusSources[id]) statusSources[id] = cleanSource(Object.assign({}, SOURCES[id], { status: null, lastRunAt: null, lastMessage: '' }));
  }

  const logs = (Array.isArray(rawLogs) ? rawLogs : (rawLogs.list || []))
    .slice()
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    .map(cleanLog);

  const site = readJson(path.join(WEB, 'config/site.json'), {});
  const data = {
    generatedAt: new Date().toISOString(),
    site,
    meta: { fields: FIELDS, groups: GROUPS, sources: SOURCES, sourceOrder: SOURCE_ORDER },
    snapshots,
    status: {
      lastRunAt: rawStatus.lastRunAt || null,
      scheduler: rawStatus.scheduler || null,
      sources: statusSources,
      canCrawl: false
    },
    logs
  };

  writeJson(path.join(WEB, 'data/metals.json'), data);
  fs.writeFileSync(path.join(WEB, 'data/metals.js'), `window.__METALS_DATA__ = ${JSON.stringify(data)};\n`, 'utf8');
  const bundleSize = buildStatsBundle();
  console.log(`已构建替代版数据：${snapshots.length} 个快照 / ${FIELDS.length} 项字段 / ${SOURCE_ORDER.length} 个来源 / ${logs.length} 条日志`);
  console.log(`统计内核：web/assets/stats-core.js（${bundleSize} 字节）`);
}

main();
