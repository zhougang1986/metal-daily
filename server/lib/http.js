'use strict';

/**
 * 最小 HTTP 客户端（仅依赖 Node 内置模块 http/https/zlib）。
 * 不使用全局 fetch，保证在 Node 16 云函数运行时也能工作，且本地无需任何依赖。
 * 返回结构与原先 fetch 版本一致：{ status, ok, url, buffer, headers }。
 */

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { URL } = require('url');

const DEFAULTS = {
  timeoutMs: 15000,
  maxRedirects: 5,
  ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
};

function decodeBody(buf, encoding) {
  const e = String(encoding || '').toLowerCase().trim();
  try {
    if (e === 'gzip' || e === 'x-gzip') return zlib.gunzipSync(buf);
    if (e === 'deflate') return zlib.inflateSync(buf);
    if (e === 'br' && typeof zlib.brotliDecompressSync === 'function') return zlib.brotliDecompressSync(buf);
  } catch (_) { /* 解压失败则按原始字节返回 */ }
  return buf;
}

/**
 * @param {string} url
 * @param {{headers?: object, timeoutMs?: number, method?: string, body?: any}} opts
 */
function request(url, opts = {}, redirects = 0) {
  const { headers = {}, timeoutMs = DEFAULTS.timeoutMs, method = 'GET', body } = opts;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(String(url)); } catch (e) { return reject(new Error(`无效 URL：${url}`)); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error(`不支持的协议：${u.protocol}`));
    const lib = u.protocol === 'http:' ? http : https;

    const payload = body === undefined || body === null ? null
      : Buffer.isBuffer(body) ? body
        : typeof body === 'string' ? Buffer.from(body, 'utf8')
          : Buffer.from(JSON.stringify(body), 'utf8');

    const hdrs = {
      'User-Agent': DEFAULTS.ua,
      'Accept': '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...headers
    };
    if (payload && !Object.keys(hdrs).some(k => k.toLowerCase() === 'content-length')) {
      hdrs['Content-Length'] = payload.length;
    }

    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method,
      headers: hdrs,
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirects < DEFAULTS.maxRedirects) {
          let next;
          try { next = new URL(res.headers.location, u).toString(); } catch (_) { next = null; }
          if (next) {
            const nextMethod = status === 303 ? 'GET' : method;
            const nextBody = status === 303 ? undefined : body;
            request(next, { headers, timeoutMs, method: nextMethod, body: nextBody }, redirects + 1).then(resolve, reject);
            return;
          }
        }
        const raw = Buffer.concat(chunks);
        const buffer = decodeBody(raw, res.headers['content-encoding']);
        resolve({
          status,
          ok: status >= 200 && status < 300,
          url: u.toString(),
          buffer,
          headers: res.headers
        });
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`请求超时（${timeoutMs}ms）：${url}`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function fetchText(url, opts = {}) {
  const r = await request(url, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.buffer.toString('utf8');
}

async function fetchJson(url, opts = {}) {
  const text = await fetchText(url, opts);
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`响应不是合法 JSON：${url}`);
  }
}

module.exports = { request, fetchText, fetchJson };
