'use strict';

const fs = require('fs');
const path = require('path');
const { FIELDS } = require('../config/fields');

const ROOT = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.join(ROOT, 'data');
const FILES = {
  snapshots: path.join(DATA_DIR, 'snapshots.json'),
  logs: path.join(DATA_DIR, 'logs.json'),
  status: path.join(DATA_DIR, 'status.json')
};
const MAX_LOGS = 500;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    // 文件损坏时不静默丢弃：备份后回退，避免覆盖原文件
    try {
      const bak = `${file}.corrupt-${Date.now()}`;
      fs.copyFileSync(file, bak);
      console.error(`[store] ${path.basename(file)} 解析失败，已备份到 ${path.basename(bak)}`);
    } catch (_) { /* ignore */ }
    return fallback;
  }
}

/** 原子写入：先写临时文件再 rename，避免进程中断写出半截 JSON */
function writeJsonAtomic(file, obj) {
  ensureDir();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

const cache = {
  loaded: false,
  snapshots: {},   // date -> snapshot
  logs: [],
  status: { sources: {}, lastRunAt: null, scheduler: null }
};

function load() {
  if (cache.loaded) return;
  ensureDir();
  cache.snapshots = readJson(FILES.snapshots, {});
  cache.logs = readJson(FILES.logs, []);
  cache.status = Object.assign({ sources: {}, lastRunAt: null, scheduler: null }, readJson(FILES.status, {}));
  cache.loaded = true;
  seedIfEmpty();
}

function saveSnapshots() { writeJsonAtomic(FILES.snapshots, cache.snapshots); }
function saveLogs() { writeJsonAtomic(FILES.logs, cache.logs); }
function saveStatus() { writeJsonAtomic(FILES.status, cache.status); }

function weekdayLabel(dateStr) {
  // 用 UTC 正午按日历日期计算星期，不受运行环境时区影响
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return '星期' + '日一二三四五六'[new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay()];
}

/** 写入 2026-12-01 样例快照（仅在不存在时写入，不覆盖任何已有记录） */
function seedIfEmpty() {
  if (cache.snapshots['2026-12-01']) return false;
  const seedFile = path.join(ROOT, 'server', 'seed', 'sample-2026-12-01.json');
  if (!fs.existsSync(seedFile)) return false;
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  const at = seed.recordedAt || '2026-12-01T16:00:00+08:00';
  const items = {};
  for (const f of FIELDS) {
    if (typeof seed.values[f.key] === 'number') {
      items[f.key] = { v: seed.values[f.key], src: f.source, at, from: 'sample' };
    }
  }
  cache.snapshots['2026-12-01'] = buildSnapshot('2026-12-01', items, {
    origin: 'sample', savedAt: seed.savedAt || new Date().toISOString(), note: seed.note || ''
  });
  saveSnapshots();
  return true;
}

function filledCount(items) {
  return FIELDS.reduce((n, f) => n + (items[f.key] ? 1 : 0), 0);
}

function buildSnapshot(date, items, meta = {}) {
  const filled = filledCount(items);
  return {
    date,
    weekday: weekdayLabel(date),
    status: filled === FIELDS.length ? 'complete' : 'partial',
    filled,
    total: FIELDS.length,
    origin: meta.origin || 'crawl',
    savedAt: meta.savedAt || new Date().toISOString(),
    updatedAt: meta.updatedAt || meta.savedAt || new Date().toISOString(),
    runId: meta.runId || null,
    note: meta.note || '',
    items
  };
}

/**
 * 把一次抓取成功的结果并入指定日期的快照。
 * 规则：只新增/更新本次成功取到的字段；失败或缺失字段一律保持原值，不删除任何已有条目。
 * 返回 { snapshot, changed, added, updated }
 */
function mergeIntoDate(date, candidateItems, meta = {}) {
  load();
  const existing = cache.snapshots[date];
  const validItems = Object.entries(candidateItems || {}).filter(([, val]) => typeof val.v === 'number' && Number.isFinite(val.v));
  // 没有任何有效数值时不新建快照（避免写出 0 项的空壳记录污染历史）
  if (!existing && !validItems.length) {
    return { snapshot: null, changed: false, added: 0, updated: 0 };
  }
  const items = existing ? JSON.parse(JSON.stringify(existing.items || {})) : {};
  let added = 0, updated = 0;
  for (const [key, val] of validItems) {
    if (typeof val.v !== 'number' || !Number.isFinite(val.v)) continue;
    const prev = items[key];
    if (!prev) added++;
    else if (prev.v !== val.v || prev.src !== val.src) updated++;
    if (!prev || prev.v !== val.v || prev.src !== val.src) {
      items[key] = val;
    }
  }
  const changed = added + updated > 0 || !existing;
  if (!changed) {
    return { snapshot: existing, changed: false, added, updated };
  }
  const snap = buildSnapshot(date, items, {
    origin: existing && existing.origin === 'sample' && !added && !updated ? 'sample' : (existing ? existing.origin : 'crawl'),
    savedAt: existing ? existing.savedAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    runId: meta.runId || null,
    note: existing ? existing.note : ''
  });
  cache.snapshots[date] = snap;
  saveSnapshots();
  return { snapshot: snap, changed: true, added, updated };
}

function listSnapshots() {
  load();
  return Object.values(cache.snapshots)
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .map(s => ({ ...s }));
}

function getSnapshot(date) {
  load();
  return cache.snapshots[date] ? JSON.parse(JSON.stringify(cache.snapshots[date])) : null;
}

function appendLog(entry) {
  load();
  cache.logs.push(entry);
  if (cache.logs.length > MAX_LOGS) cache.logs = cache.logs.slice(-MAX_LOGS);
  saveLogs();
}

function getLogs(limit = 30) {
  load();
  return cache.logs.slice(-limit).reverse();
}

function setSourceStatuses(map, runAt) {
  load();
  Object.assign(cache.status.sources, map);
  cache.status.lastRunAt = runAt || new Date().toISOString();
  saveStatus();
}

function getStatus() {
  load();
  return JSON.parse(JSON.stringify(cache.status));
}

function setSchedulerInfo(info) {
  load();
  cache.status.scheduler = info;
  saveStatus();
}

module.exports = {
  ROOT, DATA_DIR, FILES,
  load, seedIfEmpty, mergeIntoDate, listSnapshots, getSnapshot,
  appendLog, getLogs, setSourceStatuses, getStatus, setSchedulerInfo,
  weekdayLabel, writeJsonAtomic, readJson
};
