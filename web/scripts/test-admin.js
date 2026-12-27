'use strict';

/** 管理后台权限边界测试：模拟 GitHub API 返回的 permissions，验证只读访客不出现任何写操作 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.resolve(__dirname, '..');
const code = fs.readFileSync(path.join(WEB, 'assets/admin.js'), 'utf8');
const data = JSON.parse(fs.readFileSync(path.join(WEB, 'data/metals.json'), 'utf8'));
const STORE_KEY = 'metal_daily_admin_pat';

function runScenario(name, permissions, sessionToken, expected) {
  const el = { innerHTML: '' };
  const listeners = {};
  const session = {};
  if (sessionToken) session[STORE_KEY] = 'test-token';
  const apiCalls = [];
  const win = {
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    sessionStorage: { getItem: k => session[k] || null, setItem: (k, v) => { session[k] = v; }, removeItem: k => { delete session[k]; } },
    fetch: async (url, opts) => {
      apiCalls.push({ url, opts });
      if (url.endsWith('/data/metals.json')) return { ok: true, json: async () => data };
      if (url.endsWith('/user')) return { ok: true, json: async () => ({ login: 'tester' }) };
      if (url.includes('/repos/') && !url.includes('/contents/') && !url.includes('/actions/')) {
        return { ok: true, json: async () => ({ permissions }) };
      }
      return { ok: true, json: async () => ({}) };
    },
    TextEncoder, TextDecoder, btoa, atob, URL, console, setTimeout, clearTimeout, isFinite, Number, String, Object, Array, Date, Error, Promise, Math, JSON
  };
  win.window = win;
  win.document = {
    querySelector: s => (s === '#admin-app' ? el : null),
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); }
  };
  vm.runInNewContext(code, vm.createContext(win), { filename: 'admin.js' });
  return new Promise(resolve => setTimeout(() => {
    const html = el.innerHTML;
    let pass = true;
    for (const [label, ok] of Object.entries(expected(html, apiCalls))) {
      if (!ok) { console.log('FAIL', name, '-', label); pass = false; }
    }
    if (pass) console.log('PASS', name);
    resolve(pass);
  }, 30));
}

(async () => {
  const results = [];
  results.push(await runScenario('未登录仅显示登录表单', {}, null, h => ({
    '显示登录表单': h.includes('id="login-form"'),
    '无抓取/编辑/管理员写操作': !h.includes('立即触发抓取') && !h.includes('保存并发布') && !h.includes('发送邀请'),
    '说明只读访客可查看分享': h.includes('查看与分享')
  })));
  results.push(await runScenario('无写权限账号为只读访客', { push: false, admin: false }, 'test-token', (h, calls) => ({
    '显示只读访客': h.includes('只读访客'),
    '无写操作入口': !h.includes('立即触发抓取') && !h.includes('保存并发布') && !h.includes('data-action="tab"'),
    '返回日报入口': h.includes('返回日报'),
    '仅调用只读 API': calls.every(c => !c.opts || !c.opts.method || c.opts.method === 'GET')
  })));
  results.push(await runScenario('协作者可抓取和修改内容但不能加管理员', { push: true, admin: false }, 'test-token', h => ({
    '显示管理员徽章': h.includes('管理员 · 可修改'),
    '显示手动抓取': h.includes('立即触发抓取'),
    '管理员页不显示添加表单': !h.includes('发送邀请')
  })));
  results.push(await runScenario('所有者可添加管理员', { push: true, admin: true }, 'test-token', h => ({
    '显示管理员徽章': h.includes('管理员 · 可修改'),
    '可进入管理员管理': h.includes('data-action="tab"')
  })));
  const ok = results.every(Boolean);
  console.log(`\n结果：${results.filter(Boolean).length} PASS / ${results.length - results.filter(Boolean).length} FAIL`);
  process.exit(ok ? 0 : 1);
})();
