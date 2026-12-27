'use strict';

/**
 * 腾讯云 API 调用（TC3-HMAC-SHA256 签名），当前用于云函数 metals 内调用 TCB 的 ExecutePGSql。
 *
 * 凭证说明：
 * - 云函数运行时由平台注入临时凭证：TENCENTCLOUD_SECRETID / TENCENTCLOUD_SECRETKEY / TENCENTCLOUD_SESSIONTOKEN
 *   （函数执行角色 TCB_QcsRole 具备调用 ExecutePGSql 的权限，阶段 1 已实测）。
 * - 也可在构造时显式传入 secretId / secretKey / token / region（测试用）。
 *
 * 只用 Node 内置 crypto / https，兼容云函数 Nodejs16.13 运行时。
 */

const https = require('https');
const crypto = require('crypto');

function sha256Hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function hmac(key, s) {
  return crypto.createHmac('sha256', key).update(s, 'utf8').digest();
}

function createTcbClient(opts = {}) {
  const credentials = () => ({
    secretId: opts.secretId != null ? opts.secretId : (process.env.TENCENTCLOUD_SECRETID || ''),
    secretKey: opts.secretKey != null ? opts.secretKey : (process.env.TENCENTCLOUD_SECRETKEY || ''),
    token: opts.token !== undefined ? opts.token : (process.env.TENCENTCLOUD_SESSIONTOKEN || ''),
    region: opts.region || process.env.TENCENTCLOUD_REGION || 'ap-shanghai'
  });

  /** 发起一次腾讯云 API 请求，返回 Response 主体（已去掉外层 Response 包装）；出错时抛带 code 的 Error */
  function request({ action, version = '2018-06-08', service = 'tcb', payload = {}, timeoutMs = 15000 }) {
    const { secretId, secretKey, token, region } = credentials();
    if (!secretId || !secretKey) {
      return Promise.reject(new Error('缺少腾讯云临时凭证（TENCENTCLOUD_SECRETID / TENCENTCLOUD_SECRETKEY）'));
    }
    const host = `${service}.tencentcloudapi.com`;
    const body = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000);
    const date = new Date(ts * 1000).toISOString().slice(0, 10);
    const contentType = 'application/json; charset=utf-8';
    const canonicalRequest = [
      'POST', '/', '',
      `content-type:${contentType}`,
      `host:${host}`,
      '',
      'content-type;host',
      sha256Hex(body)
    ].join('\n');
    const scope = `${date}/${service}/tc3_request`;
    const stringToSign = ['TC3-HMAC-SHA256', String(ts), scope, sha256Hex(canonicalRequest)].join('\n');
    const secretDate = hmac(`TC3${secretKey}`, date);
    const secretService = hmac(secretDate, service);
    const secretSigning = hmac(secretService, 'tc3_request');
    const signature = crypto.createHmac('sha256', secretSigning).update(stringToSign, 'utf8').digest('hex');
    const headers = {
      Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=content-type;host, Signature=${signature}`,
      'Content-Type': contentType,
      Host: host,
      'X-TC-Action': action,
      'X-TC-Timestamp': String(ts),
      'X-TC-Version': version,
      'X-TC-Region': region,
      'Content-Length': Buffer.byteLength(body, 'utf8')
    };
    if (token) headers['X-TC-Token'] = token;

    return new Promise((resolve, reject) => {
      const req = https.request({ host, path: '/', method: 'POST', headers, timeout: timeoutMs }, (res) => {
        // 必须先收集 Buffer 再整体按 UTF-8 解码：逐块 += 会把跨块的多字节汉字拆坏（出现 U+FFFD）
        const chunks = [];
        res.on('data', c => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
        res.on('end', () => {
          const data = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try { parsed = JSON.parse(data); } catch (_) {
            reject(new Error(`云 API ${action} 返回非 JSON（HTTP ${res.statusCode}）：${String(data).slice(0, 200)}`));
            return;
          }
          const response = parsed && parsed.Response;
          if (!response) { reject(new Error(`云 API ${action} 返回结构异常`)); return; }
          if (response.Error) {
            const err = new Error(`云 API ${action} 失败：[${response.Error.Code}] ${response.Error.Message}`);
            err.code = response.Error.Code;
            err.requestId = response.RequestId || '';
            reject(err);
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const err = new Error(`云 API ${action} HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            err.requestId = response.RequestId || '';
            reject(err);
            return;
          }
          resolve(response);
        });
      });
      req.on('timeout', () => { req.destroy(new Error(`云 API ${action} 超时（${timeoutMs}ms）`)); });
      req.on('error', reject);
      req.end(body);
    });
  }

  /**
   * 执行一条 SQL（对应云开发 PostgreSQL 的 ExecutePGSql 管控面接口，需要云函数执行角色具备权限）。
   * 限制：一次只能一条语句（不能分号拼接）；DDL 如失败可改用 DO 块包装。
   * @param {string} sql
   * @param {string} [role] 以指定角色执行（调试 RLS 用），默认不传（应用层管理角色，BYPASSRLS）
   * @returns {Promise<{rows: object[], affectedRows: number, columns: string[], executionTimeMs: number|null, requestId: string}>}
   *   rows 为按列名映射的对象；值保持接口返回的原始形态（jsonb 列返回 JSON 字符串，数值/布尔可能为字符串）。
   */
  async function executePGSql(sql, role) {
    if (!sql || typeof sql !== 'string') throw new Error('ExecutePGSql 需要 SQL 文本');
    const payload = { EnvId: opts.envId || process.env.TCB_ENV || '', Sql: sql };
    if (role) payload.Role = role;
    const response = await request({ action: 'ExecutePGSql', payload });
    const columns = Array.isArray(response.Columns) ? response.Columns : [];
    const rawRows = Array.isArray(response.Rows) ? response.Rows : [];
    const rows = rawRows.map((line) => {
      try {
        const arr = JSON.parse(line);
        const obj = {};
        columns.forEach((c, i) => { obj[c] = arr[i] === undefined ? null : arr[i]; });
        return obj;
      } catch (_) { return {}; }
    });
    return {
      rows,
      affectedRows: Number(response.AffectedRows || 0),
      columns,
      executionTimeMs: response.ExecutionTimeMs != null ? Number(response.ExecutionTimeMs) : null,
      requestId: response.RequestId || ''
    };
  }

  return { request, executePGSql };
}

module.exports = { createTcbClient };
