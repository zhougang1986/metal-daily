'use strict';

/** H5 替代版回归测试：在无浏览器环境下运行 stats-core.js + app.js，校验全部视图、路由与字段裁剪 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(WEB, p), 'utf8');
const data = JSON.parse(read('data/metals.json'));

function makeEl(id) {
  return {
    id,
    innerHTML: '', textContent: '', value: '', style: {},
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    setAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {}, select() {}, focus() {}, click() {}
  };
}
const els = {
  app: makeEl('app'), drawer: makeEl('drawer'), overlay: makeEl('overlay'),
  'share-modal': makeEl('share-modal'), 'share-card': makeEl('share-card'),
  toast: makeEl('toast')
};
const meta = { 'og:title': { setAttribute(k, v) { this.content = v; }, content: '' } };

let currentHash = '#/daily';
const listeners = {};
const win = {
  addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
  scrollTo() {},
  isSecureContext: true,
  __METALS_DATA__: data,
  StatsCore: null
};
win.location = {
  protocol: 'http:', origin: 'https://example.test', pathname: '/metal-daily/',
  get hash() { return currentHash; },
  replace(h) { currentHash = h; (listeners.hashchange || []).forEach(f => f()); }
};

const doc = {
  title: '',
  scrollingElement: { scrollTop: 0 },
  documentElement: { scrollTop: 0 },
  querySelector(s) {
    if (s === 'meta[property="og:title"]') return meta['og:title'];
    return els[s.replace(/^#/, '')] || null;
  },
  addEventListener(t, fn) { (listeners['doc:' + t] = listeners['doc:' + t] || []).push(fn); }
};
win.document = doc;
const ctx = vm.createContext(Object.assign(win, {
  window: win, document: doc, console,
  navigator: { share: null, clipboard: { writeText: async () => {} } },
  fetch: async () => ({ ok: true, json: async () => data }),
  setTimeout, clearTimeout, encodeURIComponent, isFinite, Number, String, Object, Array, Date, Error, Promise, Math, JSON
}));
vm.runInContext(read('assets/stats-core.js'), ctx, { filename: 'stats-core.js' });
vm.runInContext(read('assets/app.js'), ctx, { filename: 'app.js' });

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra || ''); }
}
function goto(hash) {
  currentHash = hash;
  (listeners.hashchange || []).forEach(f => f());
}

(async () => {
  await new Promise(r => setTimeout(r, 20));
  const app = els.app.innerHTML;
  check('日报渲染', app.includes('Daily Quotes') && app.includes('覆盖率') && app.includes('上海期货铜'));
  check('日报不含融通/国际', !/融通|国际钯|rtj_|intl_pd|cny_intl_pd/.test(app));
  check('日报无抓取按钮', !app.includes('立即抓取今日'));
  check('日报含分享入口', app.includes('data-action="share"'));
  check('日报 15 项字段', (app.match(/data-action="field"/g) || []).length === 15,
    (app.match(/data-action="field"/g) || []).length);

  goto('#/compare/2026-12-17/2026-12-18');
  const cmp = els.app.innerHTML;
  check('对比渲染', cmp.includes('两期快照对比') && cmp.includes('2026-12-17') && cmp.includes('2026-12-18'));
  check('对比不含融通/国际', !/融通|国际钯/.test(cmp));

  goto('#/history');
  const hist = els.app.innerHTML;
  check('历史渲染', hist.includes('全部快照') && (hist.match(/data-action="open-date"/g) || []).length === 3);

  goto('#/status');
  const st = els.app.innerHTML;
  check('状态渲染 5 个来源', st.includes('数据源与日志') && (st.match(/class="src-item"/g) || []).length === 5);
  check('状态不含融通/国际', !/融通|国际钯/.test(st));
  check('状态只读提示', st.includes('只读视图') && !st.includes('立即抓取今日'));

  goto('#/field/shfe_cu');
  const dr = els.drawer.innerHTML;
  check('字段抽屉渲染', dr.includes('上海期货铜') && dr.includes('区间最高') && dr.includes('快照走势'));

  goto('#/daily/2026-12-01');
  check('历史日报深链', els.app.innerHTML.includes('12月1日') && els.app.innerHTML.includes('样例录入'));

  // 分享面板
  (listeners['doc:click'] || []).forEach(fn => fn({ target: { closest: () => ({ getAttribute: () => 'share' }) }, preventDefault() {} }));
  check('分享面板渲染', els['share-card'].innerHTML.includes('复制链接') && els['share-card'].innerHTML.includes('二维码'));
  check('分享链接含当前路由', els['share-card'].innerHTML.includes('#/daily/2026-12-01'));

  console.log(`\n结果：${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
