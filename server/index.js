'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const store = require('./lib/store');
const stats = require('./lib/stats');
const { buildBootstrap } = require('./lib/bootstrap');
const { runCrawl, todayShanghai, targetDateNow, assertDate } = require('./crawler');
const { FIELDS, GROUPS } = require('./config/fields');
const { SOURCE_ORDER } = require('./config/sources');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.resolve(__dirname, '..');
const PREVIEW_DIR = path.join(ROOT, 'preview');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon'
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 1e5) req.destroy(); });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (_) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function serveStatic(res, relPath) {
  const clean = relPath === '/' || relPath === '' ? 'index.html' : relPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(PREVIEW_DIR, clean));
  if (!file.startsWith(PREVIEW_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const q = url.searchParams;

  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (req.method === 'GET' && p === '/api/health') {
    return sendJson(res, 200, { ok: true, time: new Date().toISOString(), today: todayShanghai() });
  }

  if (req.method === 'GET' && p === '/api/meta') {
    return sendJson(res, 200, {
      fields: FIELDS, groups: GROUPS,
      sources: stats.sourceList(),
      serverTime: new Date().toISOString(),
      today: todayShanghai(),
      scheduler: store.getStatus().scheduler || null
    });
  }

  if (req.method === 'GET' && p === '/api/snapshots') {
    return sendJson(res, 200, stats.listSnapshots());
  }

  const snapMatch = p.match(/^\/api\/snapshots\/(\d{4}-\d{2}-\d{2})$/);
  if (req.method === 'GET' && snapMatch) {
    const snap = store.getSnapshot(snapMatch[1]);
    if (!snap) return sendJson(res, 404, { error: `未找到 ${snapMatch[1]} 的快照` });
    return sendJson(res, 200, stats.overview(snapMatch[1]));
  }

  if (req.method === 'GET' && p === '/api/overview') {
    try {
      const date = q.get('date') || undefined;
      if (date) assertDate(date);
      return sendJson(res, 200, stats.overview(date));
    } catch (e) { return sendJson(res, e.statusCode || 500, { error: e.message }); }
  }

  if (req.method === 'GET' && p === '/api/compare') {
    try {
      const a = q.get('a'), b = q.get('b');
      return sendJson(res, 200, stats.compare(a, b));
    } catch (e) { return sendJson(res, e.statusCode || 500, { error: e.message }); }
  }

  const statsMatch = p.match(/^\/api\/stats\/([a-z0-9_]+)$/);
  if (req.method === 'GET' && statsMatch) {
    try { return sendJson(res, 200, stats.fieldStats(statsMatch[1])); }
    catch (e) { return sendJson(res, e.statusCode || 500, { error: e.message }); }
  }

  if (req.method === 'GET' && p === '/api/logs') {
    const limit = Math.min(Math.max(Number(q.get('limit')) || 20, 1), 200);
    return sendJson(res, 200, { logs: store.getLogs(limit) });
  }

  if (req.method === 'GET' && p === '/api/status') {
    const st = store.getStatus();
    return sendJson(res, 200, {
      sources: stats.sourceList(),
      lastRunAt: st.lastRunAt,
      scheduler: st.scheduler || null,
      today: todayShanghai(),
      logs: store.getLogs(10)
    });
  }

  if (req.method === 'GET' && p === '/api/bootstrap') {
    return sendJson(res, 200, buildBootstrap());
  }

  if (req.method === 'POST' && p === '/api/crawl') {
    if (crawling) return sendJson(res, 409, { error: '已有抓取任务在执行，请稍后再试' });
    crawling = true;
    try {
      const body = await readBody(req);
      const date = body.date || targetDateNow();
      const log = await runCrawl({ date, trigger: body.trigger || 'manual' });
      return sendJson(res, 200, log);
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { error: e.message });
    } finally { crawling = false; }
  }

  return sendJson(res, 404, { error: 'Not found' });
}

let crawling = false;

/* ---------------- 每日定时抓取 ---------------- */
function shanghaiParts(d = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short'
  });
  const parts = Object.fromEntries(fmt.formatToParts(d).map(x => [x.type, x.value]));
  return { ymd: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour}:${parts.minute}`, weekday: parts.weekday };
}

const SCHEDULE = {
  time: process.env.CRAWL_TIME || '16:10',
  days: (process.env.CRAWL_DAYS || 'Mon,Tue,Wed,Thu,Fri').split(',').map(s => s.trim()),
  enabled: process.env.DISABLE_SCHEDULER !== '1'
};

function startScheduler() {
  const info = { ...SCHEDULE, timezone: 'Asia/Shanghai', lastAutoRunDate: (store.getStatus().scheduler || {}).lastAutoRunDate || null };
  store.setSchedulerInfo(info);
  if (!SCHEDULE.enabled) return;
  setInterval(async () => {
    const now = shanghaiParts();
    const cur = store.getStatus().scheduler || info;
    if (cur.lastAutoRunDate === now.ymd) return;
    if (!SCHEDULE.days.includes(now.weekday)) return;
    if (now.hm < SCHEDULE.time) return;
    if (crawling) return;
    crawling = true;
    try {
      console.log(`[scheduler] ${now.ymd} ${now.hm} 自动抓取开始`);
      const log = await runCrawl({ date: now.ymd, trigger: 'schedule' });
      console.log(`[scheduler] 完成：${log.outcome} · ${log.note}`);
      store.setSchedulerInfo({ ...(store.getStatus().scheduler || info), lastAutoRunDate: now.ymd, lastOutcome: log.outcome, lastLogId: log.id });
    } catch (e) {
      console.error('[scheduler] 抓取异常：', e.message);
      store.setSchedulerInfo({ ...(store.getStatus().scheduler || info), lastAutoRunDate: now.ymd, lastOutcome: 'error', lastError: e.message });
    } finally { crawling = false; }
  }, 30000).unref?.();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET') return serveStatic(res, url.pathname);
    res.writeHead(405); res.end();
  } catch (e) {
    console.error('[server] error', e);
    if (!res.headersSent) sendJson(res, 500, { error: '服务器内部错误' });
  }
});

store.load();

if (require.main === module) {
  startScheduler();
  server.listen(PORT, HOST, () => {
    console.log(`报价日报服务已启动： http://${HOST}:${PORT}`);
    console.log(`预览页： http://${HOST}:${PORT}/  ·  定时抓取：${SCHEDULE.enabled ? `每交易日 ${SCHEDULE.time}（Asia/Shanghai）` : '已关闭'}`);
  });
}

module.exports = { server, startScheduler };
