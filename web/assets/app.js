/* 手机优先 H5 · 金属日帖
 * 只读浏览 + 便捷分享；内容修改仅限管理员（见 admin.html，由 GitHub 仓库写权限鉴权）
 * 统计口径由 StatsCore 提供，与微信小程序 / 云端云函数完全一致
 */
(function () {
'use strict';

const $ = (s, el) => (el || document).querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const fmt = (v, d) => (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(d == null ? 2 : d);
const pctTxt = p => p == null ? '' : (p > 0 ? '+' : '') + Number(p).toFixed(2) + '%';
const msk = s => String(s || '').replace(/^(\d{4})-/, '').replace('-', '.');

const SOURCE_SHORT = { shfe:'上期所', sge:'上金所', ccmn:'长江有色', smm:'上海有色', huatong:'华通' };
const ACCESS_LABEL = { 'public':['可回补历史','ok'], 'today-only':['仅当日页面','partial'], 'unavailable':['暂不可用','failed'] };
const GROUP_EN = { '期货':'Futures', '现货·有色':'Spot · Base metals', '现货·贵金属':'Spot · Precious', '黄金':'Gold' };
const OUTCOME_LABEL = { saved:'已保存', no_change:'无变化', no_data:'未取得数据', error:'异常' };
const TREND_LABEL = { up:'上涨', down:'下跌', flat:'持平' };
const DAY_CN = { Mon:'一', Tue:'二', Wed:'三', Thu:'四', Fri:'五', Sat:'六', Sun:'日' };

const S = {
  data: null,
  stats: null,
  dates: [],           // 新 -> 旧
  view: 'daily',
  date: null,
  cmpA: null, cmpB: null,
  fieldKey: null,
  baseRoute: '#/daily',
  banner: null,
  shareOpen: false
};

/* ---------- 工具 ---------- */
function trendIcon(t) {
  if (t === 'up') return '<span class="tri">▲</span>';
  if (t === 'down') return '<span class="tri">▼</span>';
  return '<span class="tri">■</span>';
}
function chg(r, withVs) {
  const cls = r.trend || 'na';
  const txt = r.trend === 'flat' ? '0' : (r.diffText || '—');
  const p = r.pct != null ? ' <span style="font-weight:500;opacity:.82">' + pctTxt(r.pct) + '</span>' : '';
  return '<span class="chg ' + cls + '">' + (r.trend ? trendIcon(r.trend) : '') + txt + p + '</span>' +
    (withVs && r.prevDate ? '<span class="vs">较 ' + msk(r.prevDate) + '</span>' : '');
}
function statusPill(s) {
  if (!s) return '';
  if (s.status === 'complete') return '<span class="pill ok"><span class="dot"></span>完整快照</span>';
  if (s.origin === 'sample') return '<span class="pill ok"><span class="dot"></span>样例快照</span>';
  return '<span class="pill partial"><span class="dot"></span>部分采集</span>';
}
function timeShort(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso).slice(0, 16).replace('T', ' ');
  const p = n => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function monthDay(date) {
  const p = String(date).split('-');
  return Number(p[1]) + '月' + Number(p[2]) + '日';
}
function shortReason(t, n) {
  t = String(t || '暂未取到');
  const max = n || 26;
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('on'), 2600);
}

/* ---------- 图标 ---------- */
const IC = {
  daily:'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9h8M8 13h8M8 17h5"/></svg>',
  compare:'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 5v14M7 5l-3 3M7 5l3 3M17 19V5M17 19l-3-3M17 19l3-3"/></svg>',
  history:'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/></svg>',
  status:'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12a8 8 0 1 1 2.3 5.6"/><path d="M4 19v-5h5"/></svg>',
  share:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M8.6 10.5l6.8-4"/></svg>',
  chev:'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 5l7 7-7 7"/></svg>'
};

/* ---------- 路由 ---------- */
function parseRoute() {
  const raw = (location.hash || '#/daily').replace(/^#\/?/, '');
  const p = raw.split('/').filter(Boolean);
  const view = ['daily', 'compare', 'history', 'status', 'field'].includes(p[0]) ? p[0] : 'daily';
  return { view, a: p[1] || '', b: p[2] || '' };
}
function routeFor(view, a, b) {
  if (view === 'daily' && a) return '#/daily/' + a;
  if (view === 'compare' && a && b) return '#/compare/' + a + '/' + b;
  if (view === 'field' && a) return '#/field/' + a;
  return '#/' + view;
}
function navigate(view, a, b, replace) {
  const h = routeFor(view, a, b);
  if (location.hash === h) { applyRoute(); return; }
  if (replace) location.replace(h); else location.hash = h;
}
function applyRoute() {
  if (!S.data) return;
  const r = parseRoute();
  if (r.view === 'field') {
    if (!S.fieldKey) {
      S.baseRoute = S.lastBaseRoute || '#/daily';
      openField(r.a, true);
    } else if (r.a !== S.fieldKey) {
      openField(r.a, true);
    }
    updateDocTitle();
    return;
  }
  S.lastBaseRoute = location.hash || '#/daily';
  if (S.fieldKey) closeField(true);
  S.view = r.view;
  if (r.view === 'daily') {
    S.date = (r.a && S.dates.includes(r.a)) ? r.a : (S.date || S.dates[0] || null);
    if (r.a && S.dates.includes(r.a) && r.a !== S.date) S.date = r.a;
  } else if (r.view === 'compare') {
    const dates = S.dates;
    S.cmpA = (r.a && dates.includes(r.a)) ? r.a : (dates.length > 1 ? dates[1] : dates[0]);
    S.cmpB = (r.b && dates.includes(r.b)) ? r.b : (dates[0] || null);
  }
  S.banner = null;
  render();
  updateDocTitle();
}
function updateDocTitle() {
  if (!S.data) return;
  const site = S.data.site || {};
  let title = site.name || '金属日帖';
  if (S.view === 'daily' && S.date) title = monthDay(S.date) + '日报 · ' + title;
  else if (S.view === 'compare') title = '两期对比 · ' + title;
  else if (S.view === 'history') title = '历史快照 · ' + title;
  else if (S.view === 'status') title = '数据源与状态 · ' + title;
  if (S.fieldKey) {
    const f = (S.data.meta.fields || []).find(x => x.key === S.fieldKey);
    if (f) title = f.name + ' · ' + title;
  }
  document.title = title;
  const og = $('meta[property="og:title"]');
  if (og) og.setAttribute('content', title);
}

/* ---------- 数据 ---------- */
async function boot() {
  try {
    if (location.protocol !== 'file:') {
      const res = await fetch('./data/metals.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      S.data = await res.json();
    } else {
      S.data = window.__METALS_DATA__;
      if (!S.data) throw new Error('缺少离线数据文件');
    }
  } catch (e) {
    S.data = window.__METALS_DATA__ || null;
    if (!S.data) {
      $('#app').innerHTML = '<div class="main"><div class="empty">暂时读不到数据（' + esc(e.message) + '）<br>请刷新重试。</div></div>';
      return;
    }
  }
  const core = window.StatsCore;
  const snaps = S.data.snapshots || [];
  S.stats = core.createStats({
    listSnapshots: () => snaps,
    getSnapshot: d => snaps.find(s => s.date === d) || null,
    getStatus: () => S.data.status || {},
    weekdayLabel: core.weekdayLabel
  });
  S.dates = S.stats.listSnapshots().list.map(x => x.date).sort().reverse();
  S.date = S.dates[0] || null;
  S.cmpA = S.dates.length > 1 ? S.dates[1] : S.dates[0];
  S.cmpB = S.dates[0];
  S.lastBaseRoute = '#/daily';
  applyRoute();
}
function briefOf(date) {
  const l = S.data.snapshots || [];
  return l.find(x => x.date === date) || { date, weekday:'', filled:0, total:(S.data.meta.fields || []).length, status:'partial', origin:'crawl' };
}
function overviewOf(date) {
  const d = date || S.date;
  return d ? S.stats.overview(d) : { empty: true };
}
function compareOf(a, b) {
  if (!a || !b || a === b) return null;
  try { return S.stats.compare(a, b); }
  catch (e) { return null; }
}
function statsOf(key) {
  try { return S.stats.fieldStats(key); }
  catch (e) { return null; }
}

/* ---------- 渲染 ---------- */
function render() {
  if (!S.data) return;
  const sc = document.scrollingElement || document.documentElement;
  const keep = sc.scrollTop;
  const viewHtml = S.view === 'daily' ? viewDaily()
    : S.view === 'compare' ? viewCompare()
    : S.view === 'history' ? viewHistory()
    : viewStatus();
  $('#app').innerHTML =
    '<div class="shell">' +
      rail() +
      '<main class="main"><div class="topbar">' + topbar() + '</div>' + viewHtml + footer() + '</main>' +
    '</div>' + mobileTabs();
  sc.scrollTop = S.view === 'daily' ? keep : 0;
  if (S.fieldKey) renderDrawer();
  if (S.shareOpen) renderShare();
  updateDocTitle();
}
function rail() {
  const nav = [['daily','日报',IC.daily],['compare','对比',IC.compare],['history','历史',IC.history],['status','状态',IC.status]];
  const total = (S.data.meta.fields || []).length;
  return '<aside class="rail">' +
    '<a class="brand" href="#/daily" data-action="nav" data-view="daily"><span class="brand-mark">金</span><span class="brand-text"><b>' + esc(S.data.site.name || '金属日帖') + '</b><span>Daily Quotes</span></span></a>' +
    '<nav class="nav">' + nav.map(([v,t,ic]) => '<button class="' + (S.view===v?'on':'') + '" data-action="nav" data-view="' + v + '">' + ic + t + '</button>').join('') + '</nav>' +
    '<div class="rail-foot"><b>' + total + ' 项报价字段</b><br>每日采集 · 快照存档<br>口径以数据来源为准<br><br><a href="./admin.html">管理员入口 ›</a></div>' +
  '</aside>';
}
function topbar() {
  const name = { daily:'日报', compare:'汇总对比', history:'历史列表', status:'数据源与状态' }[S.view] || '日报';
  return '<div class="crumb">' + name + ' / ' + (S.data.meta.fields || []).length + ' 个字段</div>' +
    '<div class="right">' +
      '<span class="pill ok"><span class="dot"></span>公开只读</span>' +
      '<button class="btn ghost" data-action="share">' + IC.share + '分享</button>' +
    '</div>';
}
function footer() {
  return '<div class="foot"><span>快照保存在公开数据仓库；抓取失败不会覆盖或清空已有记录。<a href="./admin.html">管理员入口</a></span><span>最后更新 ' + esc(timeShort(S.data.generatedAt)) + '</span></div>';
}
function mobileTabs() {
  const nav = [['daily','日报',IC.daily],['compare','对比',IC.compare],['history','历史',IC.history],['status','状态',IC.status]];
  return '<nav class="mobile-tabs">' + nav.map(([v,t,ic]) => '<button class="' + (S.view===v?'on':'') + '" data-action="nav" data-view="' + v + '">' + ic + t + '</button>').join('') + '</nav>';
}

/* ---------- 日报 ---------- */
function viewDaily() {
  const o = overviewOf(S.date);
  if (!o || o.empty) return '<div class="empty">暂无快照数据</div>';
  const s = o.summary;
  const dates = S.dates;
  const idx = dates.indexOf(o.date);
  const prevDate = idx >= 0 && idx < dates.length - 1 ? dates[idx + 1] : null;
  const nextDate = idx > 0 ? dates[idx - 1] : null;

  let html = '';
  if (S.banner) html += '<div class="banner ' + (S.banner.type==='warn'?'warn':'') + '">' + esc(S.banner.text) + '<button class="x" data-action="close-banner">×</button></div>';
  html += '<section class="hero">' +
    '<div><div class="kicker">Daily Quotes · 每日报价</div>' +
      '<h1>' + esc(monthDay(o.date)) + '<small>' + esc(s.weekday) + '</small></h1>' +
      '<div class="hero-meta"><span>' + esc(o.date.slice(0,4)) + ' 年</span><i class="sep"></i><span>已采集 <b style="font-family:var(--num);color:var(--ink)">' + s.filled + ' / ' + s.total + '</b> 项</span><i class="sep"></i><span>快照于 ' + esc(timeShort(s.updatedAt || s.savedAt)) + '</span>' +
        (s.origin === 'sample' ? '<i class="sep"></i><span>样例录入</span>' : '') +
      '</div></div>' +
    '<div class="hero-right">' +
      '<span class="prev-next"><button data-action="step-date" data-date="' + (prevDate || '') + '" ' + (prevDate ? '' : 'disabled style="opacity:.35"') + ' title="上一快照">‹</button><button data-action="step-date" data-date="' + (nextDate || '') + '" ' + (nextDate ? '' : 'disabled style="opacity:.35"') + ' title="下一快照">›</button></span>' +
      '<span class="date-pick"><select data-action="pick-date" aria-label="选择日期">' + dates.map(d => '<option value="' + d + '" ' + (d === o.date ? 'selected' : '') + '>' + d + ' · ' + esc(briefOf(d).weekday || '') + '</option>').join('') + '</select></span>' +
      statusPill({ status: s.status, origin: s.origin }) +
    '</div>' +
  '</section>';
  html += '<section class="tiles">' +
    tile('up', TREND_LABEL.up, s.up) + tile('down', TREND_LABEL.down, s.down) +
    tile('flat', TREND_LABEL.flat, s.flat) + tile('na', '待补字段', s.missing) +
  '</section>';
  const pct = Math.round(s.filled / s.total * 100);
  html += '<section class="coverage">' +
    '<span class="ctext">覆盖率 <b>' + pct + '%</b></span>' +
    '<span class="cbar"><i style="width:' + pct + '%"></i></span>' +
    '<span class="ctext">' + s.filled + ' 已采集 · ' + (s.total - s.filled) + ' 待补</span>' +
    '<span class="legend"><span><i style="background:var(--accent)"></i>已有数值</span><span><i style="background:var(--warn-soft);border:1px solid #E7CFAF"></i>待补</span></span>' +
  '</section>';
  html += o.groups.map(g =>
    '<section class="group"><div class="group-head"><h2>' + esc(g.name) + '</h2><span>' + esc(GROUP_EN[g.name] || '') + '</span><em>' + g.rows.filter(r => r.status === 'ok').length + ' / ' + g.rows.length + '</em></div><div class="card">' +
      g.rows.map(r => r.status === 'ok' ? rowHtml(r) : rowMissingHtml(r)).join('') +
    '</div></section>'
  ).join('');
  return html;
}
function tile(kind, label, num) {
  return '<div class="tile ' + kind + '"><div class="lab"><i></i>' + label + '</div><div class="num">' + num + '<small>项</small></div></div>';
}
function rowHtml(r) {
  return '<div class="row" data-action="field" data-key="' + r.key + '" role="button" tabindex="0">' +
    '<div class="row-main"><span class="name">' + esc(r.name) + '</span><span class="tag">' + esc(SOURCE_SHORT[r.sourceId] || r.sourceName) + '</span></div>' +
    '<div class="row-num">' + esc(r.valueText) + '<span class="unit">' + esc(r.unit) + '</span></div>' +
    '<div class="row-delta">' + (r.trend ? chg(r, true) : '<span class="vs">暂无前值可比</span>') + '</div>' +
  '</div>';
}
function rowMissingHtml(r) {
  return '<div class="row is-missing" data-action="field" data-key="' + r.key + '" role="button" tabindex="0">' +
    '<div class="row-main"><span class="name">' + esc(r.name) + '</span><span class="tag">' + esc(SOURCE_SHORT[r.sourceId] || '') + '</span></div>' +
    '<div class="row-num">待补</div>' +
    '<div class="row-delta"><span class="reason" title="' + esc(r.reason || '') + '">' + esc(shortReason(r.reason)) + '</span></div>' +
  '</div>';
}

/* ---------- 对比 ---------- */
function viewCompare() {
  const dates = S.dates;
  if (dates.length < 2) {
    return '<section class="hero"><div><div class="kicker">Compare · 汇总对比</div><h1>两期快照对比</h1><div class="hero-meta">至少需要两期快照，当前只有 ' + dates.length + ' 期。</div></div></section>';
  }
  let html = '<section class="hero"><div><div class="kicker">Compare · 汇总对比</div><h1>两期快照对比</h1>' +
    '<div class="hero-meta"><span>差额 = 对比期 B − 基准期 A</span><i class="sep"></i><span>幅度以基准期为分母</span></div></div></section>';
  html += '<section class="cmp-bar">' +
    cmpSelect('基准期 A', S.cmpA, dates, 'a') +
    '<button class="swap" data-action="swap-dates" title="交换基准与对比">⇄</button>' +
    cmpSelect('对比期 B', S.cmpB, dates, 'b') +
    '<span style="margin-left:auto">' + statusPill(briefOf(S.cmpA)) + ' ' + statusPill(briefOf(S.cmpB)) + '</span>' +
  '</section>';
  if (S.cmpA === S.cmpB) return html + '<div class="empty">基准期与对比期相同，请更换其中一个日期。</div>';
  const d = compareOf(S.cmpA, S.cmpB);
  if (!d) return html + '<div class="empty">暂时无法对比所选两期。</div>';
  const sm = d.summary;
  html += '<section class="tiles">' +
    tile('up','上涨',sm.up) + tile('down','下跌',sm.down) + tile('flat','持平',sm.flat) +
    '<div class="tile na"><div class="lab"><i></i>不可比</div><div class="num">' + (sm.onlyA + sm.onlyB + sm.none) + '<small>项</small></div></div>' +
  '</section>';
  html += '<div class="banner" style="background:#fff;border-color:var(--line);color:var(--sub)"><b style="color:var(--ink);font-family:var(--num)">A ' + esc(d.a.date) + '</b>（' + d.a.filled + '/' + d.a.total + ' 项）　→　<b style="color:var(--ink);font-family:var(--num)">B ' + esc(d.b.date) + '</b>（' + d.b.filled + '/' + d.b.total + ' 项）　·　仅两期都有数值时计算差额（' + sm.both + ' 项可比，其中 ' + sm.moved + ' 项有变动）</div>';
  html += d.groups.map(g => {
    const rows = g.rows.map(r => {
      const t = r.trend || 'na';
      const dim = r.status !== 'both';
      const uncomp = r.status === 'only_a' ? '仅基准期有值' : r.status === 'only_b' ? '仅对比期有值' : '两期均缺失';
      return '<div class="cmp-row ' + (dim ? 'dim' : '') + '">' +
        '<div class="cn"><span class="nm">' + esc(r.name) + '</span>' + (dim ? '<span class="cmp-uncomp">' + uncomp + '</span>' : '') + '</div>' +
        '<div class="v a">' + esc(r.aText) + '</div>' +
        '<div class="v b">' + esc(r.bText) + '</div>' +
        '<div class="v d ' + t + '">' + (r.diff == null ? '—' : (t==='up'?'▲ ':t==='down'?'▼ ':'') + esc(r.diffText)) + '</div>' +
        '<div class="v p ' + t + '">' + (r.pct == null ? '—' : pctTxt(r.pct)) + '</div>' +
      '</div>';
    }).join('');
    return '<section class="group"><div class="group-head"><h2>' + esc(g.name) + '</h2><span>' + esc(GROUP_EN[g.name] || '') + '</span></div>' +
      '<div class="cmp-table"><div class="cmp-row head"><div>字段</div><div class="v">基准 A</div><div class="v">对比 B</div><div class="v">差额</div><div class="v">幅度</div></div>' + rows + '</div></section>';
  }).join('');
  return html;
}
function cmpSelect(label, val, dates, slot) {
  return '<div class="cmp-field"><label>' + label + '</label><select data-action="pick-compare" data-slot="' + slot + '">' +
    dates.map(d => '<option value="' + d + '" ' + (d === val ? 'selected' : '') + '>' + d + ' · ' + esc(briefOf(d).weekday || '') + '</option>').join('') + '</select></div>';
}

/* ---------- 历史 ---------- */
function viewHistory() {
  const list = S.stats.listSnapshots().list;
  let html = '<section class="hero"><div><div class="kicker">Archive · 历史列表</div><h1>全部快照</h1>' +
    '<div class="hero-meta"><span>共 ' + list.length + ' 期</span><i class="sep"></i><span>每次抓取只追加或补全，不删除历史</span></div></div></section>';
  if (!list.length) return html + '<div class="empty">暂无历史快照</div>';
  html += '<div class="hist">' + list.map(x => {
    const p = x.date.split('-');
    const cells = [];
    for (let i = 0; i < x.total; i++) cells.push('<i class="' + (i < x.filled ? '' : 'off') + '"></i>');
    return '<div class="hist-item" data-action="open-date" data-date="' + x.date + '" role="button" tabindex="0">' +
      '<div class="hist-date"><b>' + p[2] + '</b><span>' + p[0] + '.' + p[1] + '</span></div>' +
      '<div class="hist-mid"><div class="t">' + esc(x.weekday) + ' ' + statusPill(x) + '</div>' +
        '<div class="m"><span>已采集 ' + x.filled + ' / ' + x.total + '</span><span>' + (x.origin === 'sample' ? '样例录入' : '自动抓取') + '</span><span>存档 ' + esc(timeShort(x.updatedAt || x.savedAt)) + '</span></div>' +
        '<div class="hist-bar">' + cells.join('') + '</div></div>' +
      '<div class="hist-go">查看日报 ' + IC.chev + '</div>' +
    '</div>';
  }).join('') + '</div>';
  return html;
}

/* ---------- 状态 ---------- */
function viewStatus() {
  const srcs = S.stats.sourceList() || [];
  const logs = S.data.logs || [];
  const sch = S.data.status && S.data.status.scheduler || {};
  const lastRun = S.data.status && S.data.status.lastRunAt;
  let html = '<section class="hero"><div><div class="kicker">Status · 抓取状态</div><h1>数据源与日志</h1>' +
    '<div class="hero-meta"><span>逐项标明可抓取范围，未取到的字段不用猜测值填充</span></div></div>' +
    '<div class="hero-right"><span class="pill ok"><span class="dot"></span>只读视图</span></div></section>';
  html += '<section class="sched">' +
    '<div class="panel"><h3>每日自动抓取</h3><div class="big">' + (sch.enabled === false ? '定时任务已关闭' : '每交易日 ' + esc(sch.time || '16:10') + ' 自动执行') + '</div>' +
      '<p>时区 <b>Asia/Shanghai</b>　执行日 <b>' + esc((sch.days || ['Mon','Tue','Wed','Thu','Fri']).map(d => DAY_CN[d] || d).join('、')) + '</b><br>' +
      '最近自动运行：<b>' + esc(sch.lastAutoRunDate || '尚未触发') + '</b>' + (sch.lastOutcome ? '（' + esc(OUTCOME_LABEL[sch.lastOutcome] || sch.lastOutcome) + '）' : '') + '<br>' +
      '最近抓取记录：<b>' + esc(timeShort(lastRun)) + '</b><br>' +
      '16:40 自动补偿：16:10 未成功时再执行一次，当日已成功则不重复抓取。</p></div>' +
    '<div class="panel"><h3>存储与失败保护</h3><p>数据保存在公开仓库 <b>data/metals.json</b>，由定时任务自动更新。<br>' +
      '抓取失败的来源只更新状态与日志；已有快照中的原值原样保留，本次缺失字段不会被写成 0 或空值。<br>' +
      '修改内容仅限仓库所有者及其添加的管理员。</p></div>' +
  '</section>';
  html += '<div class="group-head"><h2>数据源</h2><span>Sources</span><em>' + srcs.length + ' 个来源</em></div><div class="src">';
  html += srcs.map(s => {
    const al = ACCESS_LABEL[s.access] || ['未知','failed'];
    const st = s.lastStatus;
    const stateLabel = st === 'ok' ? ['本次正常','ok'] : st === 'partial' ? ['部分取得','partial'] : st === 'date_mismatch' ? ['日期不符未采用','partial'] : st === 'failed' ? ['抓取失败','failed'] : st === 'unavailable' ? ['暂不可用','partial'] : ['尚未抓取',''];
    return '<div class="src-item">' +
      '<div class="src-top"><b>' + esc(s.name) + '</b><span class="pill ' + al[1] + '">' + al[0] + '</span>' +
        (st ? '<span class="pill ' + stateLabel[1] + '"><span class="dot"></span>' + stateLabel[0] + '</span>' : '') +
        '<span class="grow"></span><span class="cnt">' + (s.lastFieldsFetched == null ? '—' : s.lastFieldsFetched) + ' / ' + s.expected + ' 项</span></div>' +
      '<div class="src-desc">' + esc(s.note) + (s.url ? '<br><code>' + esc(s.url) + '</code>' + (s.urlNote ? '　' + esc(s.urlNote) : '') : '') +
        (s.lastMessage ? '<br>最近结果（' + esc(timeShort(s.lastRunAt)) + '）：' + esc(s.lastMessage) : '') + '</div>' +
    '</div>';
  }).join('') + '</div>';
  html += '<div class="group-head"><h2>最近抓取日志</h2><span>Crawl log</span><em>' + logs.length + ' 条</em></div>';
  if (!logs.length) html += '<div class="empty">暂无抓取日志。</div>';
  else html += '<div class="logs">' + logs.map(l => '<div class="log">' +
      '<span class="lt">' + esc(timeShort(l.startedAt)) + '</span>' +
      '<span class="lm"><b>' + esc(l.date) + '</b> · ' + esc(({cli:'命令行',schedule:'定时',manual:'手动',seed:'初始化'}[l.trigger] || l.trigger)) + ' · 取到 ' + l.fetchedCount + ' 项 · ' + esc(l.note) + '</span>' +
      '<span class="lo ' + l.outcome + '">' + esc(OUTCOME_LABEL[l.outcome] || l.outcome) + '</span>' +
    '</div>').join('') + '</div>';
  html += '<div class="group-head" style="margin-top:30px"><h2>口径说明</h2><span>Definitions</span></div>' +
    '<div class="note"><b>统计口径：</b>“涨跌”= 该字段当前快照值 − 该字段上一次出现的快照值；“幅度”= 差额 ÷ 基期值 × 100%（基期 ≤ 0 时不计算）。区间最高/最低/均值为已存快照中出现值的算术统计，均值保留字段小数位。缺失快照不参与计算，也不按 0 处理。</div>' +
    '<div class="note"><b>字段范围：</b>仅展示具有可核实公开来源的 ' + (S.data.meta.fields || []).length + ' 项字段；此前无法获取的栏目已移除，不再展示猜测值或占位数据。</div>';
  return html;
}

/* ---------- 字段抽屉 ---------- */
function openField(key, fromRoute) {
  if (!key || !(S.data.meta.fields || []).some(f => f.key === key)) { closeField(); return; }
  S.fieldKey = key;
  $('#drawer').classList.add('on');
  $('#overlay').classList.add('on');
  $('#drawer').setAttribute('aria-hidden', 'false');
  if (!fromRoute) {
    S.lastBaseRoute = location.hash && !location.hash.startsWith('#/field') ? location.hash : (S.lastBaseRoute || '#/daily');
    navigate('field', key);
  }
  renderDrawer();
}
function closeField(fromRoute) {
  S.fieldKey = null;
  $('#drawer').classList.remove('on');
  $('#overlay').classList.remove('on');
  $('#drawer').setAttribute('aria-hidden', 'true');
  const base = S.lastBaseRoute || '#/daily';
  if (!fromRoute) {
    if (location.hash === base) applyRoute(); else location.replace(base);
  } else if (location.hash.startsWith('#/field') && location.hash !== base) {
    location.replace(base);
  }
}
function renderDrawer() {
  const el = $('#drawer');
  const key = S.fieldKey;
  if (!key) { el.innerHTML = ''; return; }
  const f = statsOf(key);
  const meta = (S.data.meta.fields || []).find(x => x.key === key) || {};
  const name = f ? f.field.name : (meta.name || key);
  let body = '';
  if (!f) {
    body = '<div class="drawer-body"><div class="empty" style="padding:30px 10px">未找到该字段的统计。</div></div>';
  } else {
    const sm = f.summary;
    const unitNote = f.field.unitBasis === 'pending' ? '<span class="tag-note">单位待确认</span>' : (f.field.unitBasis === 'inferred' ? '<span class="tag-note">惯用单位</span>' : '');
    body = '<div class="drawer-body">' +
      '<div class="big-val"><b>' + esc(sm.latestText) + '</b>' + (sm.latest ? (sm.trend === 'flat' ? '<span class="chg flat">■ 0</span>' : '<span class="chg ' + (sm.trend || 'na') + '">' + trendIcon(sm.trend) + esc(sm.diffText || '') + (sm.pct != null ? ' ' + pctTxt(sm.pct) : '') + '</span>') : '') + '</div>' +
      '<div class="sub-line">' + (sm.latest ? ('最新快照 ' + esc(sm.latestDate) + ' · 单位 ' + esc(f.field.unit) + (sm.prevDate ? ' · 前一有值快照 ' + esc(sm.prevDate) + '（' + esc(sm.prevText) + '）' : ' · 暂无前值')) : '尚无已存数值') + '</div>' +
      '<div class="stat-grid">' +
        '<div><span>区间最高</span><b>' + (sm.high ? esc(sm.high.text) : '—') + '</b><small>' + (sm.high ? esc(sm.high.date) : '') + '</small></div>' +
        '<div><span>区间最低</span><b>' + (sm.low ? esc(sm.low.text) : '—') + '</b><small>' + (sm.low ? esc(sm.low.date) : '') + '</small></div>' +
        '<div><span>较前值</span><b style="color:' + (sm.trend==='up'?'var(--up)':sm.trend==='down'?'var(--down)':'var(--ink)') + '">' + (sm.diff == null ? '—' : esc(sm.diffText)) + '</b><small>' + (sm.pct != null ? pctTxt(sm.pct) : '') + '</small></div>' +
        '<div><span>算术均值</span><b>' + esc(sm.avgText) + '</b><small>' + sm.count + ' 期</small></div>' +
        '<div><span>最高−最低</span><b>' + (sm.high && sm.low ? fmt(sm.high.value - sm.low.value, f.field.decimals) : '—') + '</b><small>极差</small></div>' +
        '<div><span>快照样本</span><b>' + sm.count + '</b><small>缺失 ' + f.missingDates.length + ' 期</small></div>' +
      '</div>';
    if (f.chart && f.chart.length) {
      body += '<div class="sec-t">快照走势 · ' + f.chart.length + ' 期</div>' +
        '<div class="chart">' + f.chart.map(x => '<div class="bar ' + (x.date === sm.latestDate ? '' : 'dim') + '" title="' + x.date + ' · ' + x.valueText + '"><em>' + x.valueText + '</em><i style="height:' + x.heightPct + '%"></i></div>').join('') + '</div>' +
        '<div class="chart-x">' + f.chart.map(x => '<span>' + x.date.slice(5) + '</span>').join('') + '</div>';
    } else {
      body += '<div class="note">该字段尚无任何已存数值，因此没有走势与统计。</div>';
    }
    body += '<div class="sec-t">口径与来源</div>' +
      '<div class="note">' + unitNote + '<b>' + esc(f.field.name) + '</b>　' + esc(f.field.group) + ' · 单位 ' + esc(f.field.unit) + '<br>' + esc(f.field.rule) + '</div>' +
      '<div class="note"><b>来源：</b>' + esc(f.source.name) + '<br>' + (f.source.url ? '<a href="' + esc(f.source.url) + '" target="_blank" rel="noopener">' + esc(f.source.url) + '</a>' : '来源待补充') + '<br>' + esc(f.source.note) + '</div>';
    body += '<div class="sec-t">逐期记录</div><div>' +
      f.series.slice().reverse().map(x => '<div class="rule-row"><span>' + esc(x.date) + ' ' + esc(x.weekday || '') + '</span><b>' + esc(x.valueText) + ' ' + esc(f.field.unit) + '　<span style="font-weight:500;color:var(--faint);font-size:11px">' + (x.from === 'sample' ? '样例' : '抓取') + '</span></b></div>').join('') +
      f.missingDates.slice().reverse().map(d => '<div class="rule-row" style="opacity:.6"><span>' + esc(d) + ' ' + esc(briefOf(d).weekday || '') + '</span><b style="font-family:var(--sans);font-weight:500;color:var(--warn)">未取到（待补）</b></div>').join('') +
      '</div></div>';
  }
  el.innerHTML = '<div class="drawer-head"><div><div class="k">' + esc(f ? (f.field.group + ' · ' + (SOURCE_SHORT[f.source.id] || f.source.name)) : '字段详情') + '</div>' +
    '<h2>' + esc(name) + '</h2><div class="u">' + (f ? '单位 ' + esc(f.field.unit) : '') + '</div></div>' +
    '<button class="xbtn" data-action="close-field" aria-label="关闭">✕</button></div>' + body;
}

/* ---------- 分享 ---------- */
function shareUrl() {
  return location.origin + location.pathname + (location.hash || '#/daily');
}
function openShare() {
  S.shareOpen = true;
  renderShare();
  $('#share-modal').classList.add('on');
  $('#share-modal').setAttribute('aria-hidden', 'false');
}
function closeShare() {
  S.shareOpen = false;
  $('#share-modal').classList.remove('on');
  $('#share-modal').setAttribute('aria-hidden', 'true');
}
function renderShare() {
  const url = shareUrl();
  const qr = 'https://api.qrserver.com/v1/create-qr-code/?size=336x336&margin=8&data=' + encodeURIComponent(url);
  $('#share-card').innerHTML =
    '<div class="modal-head"><div><b>分享这一页</b><span>任何人都可查看与转发，无需登录</span></div><button class="xbtn" data-action="close-share" aria-label="关闭">✕</button></div>' +
    '<div class="qrbox"><img src="' + qr + '" alt="扫码打开当前页面" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'grid\'"><div class="qrfail" style="display:none">二维码加载失败，请直接复制链接</div><p>' + esc(url) + '</p></div>' +
    '<input class="share-url" id="share-input" readonly value="' + esc(url) + '" onclick="this.select()">' +
    '<div class="share-actions"><button class="btn" data-action="copy-link">复制链接</button>' +
      (navigator.share ? '<button class="btn ghost" data-action="system-share">系统分享</button>' : '') +
    '</div>' +
    '<div class="share-tip">微信内：点右上角「…」→ 转发给朋友 / 分享到朋友圈；<br>链接包含当前页面（日期、对比或字段），对方打开即可直达。</div>';
}
async function copyLink() {
  const url = shareUrl();
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(url);
    else {
      const el = $('#share-input');
      el.select();
      if (!document.execCommand('copy')) throw new Error('copy failed');
    }
    toast('链接已复制，可直接发给朋友');
  } catch (e) {
    const el = $('#share-input');
    el.select();
    toast('请长按上方链接复制');
  }
}

/* ---------- 事件 ---------- */
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const act = t.getAttribute('data-action');
  if (act === 'nav') { e.preventDefault(); navigate(t.getAttribute('data-view')); return; }
  if (act === 'field') { openField(t.getAttribute('data-key')); return; }
  if (act === 'close-field') { e.stopPropagation(); closeField(); return; }
  if (act === 'share') { openShare(); return; }
  if (act === 'close-share') {
    if (t.id === 'share-modal' && e.target !== t) return;
    e.stopPropagation(); closeShare(); return;
  }
  if (act === 'copy-link') { copyLink(); return; }
  if (act === 'system-share') {
    try { await navigator.share({ title: document.title, url: shareUrl() }); } catch (_) {}
    return;
  }
  if (act === 'close-banner') { S.banner = null; render(); return; }
  if (act === 'step-date') { const d = t.getAttribute('data-date'); if (d) navigate('daily', d); return; }
  if (act === 'open-date') { navigate('daily', t.getAttribute('data-date')); window.scrollTo(0, 0); return; }
  if (act === 'swap-dates') { navigate('compare', S.cmpB, S.cmpA); return; }
});
document.addEventListener('change', (e) => {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const act = t.getAttribute('data-action');
  if (act === 'pick-date') navigate('daily', t.value);
  if (act === 'pick-compare') {
    const slot = t.getAttribute('data-slot');
    navigate('compare', slot === 'a' ? t.value : S.cmpA, slot === 'b' ? t.value : S.cmpB);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { if (S.shareOpen) closeShare(); else if (S.fieldKey) closeField(); }
  if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.matches && e.target.matches('[role="button"][data-action]')) {
    e.preventDefault();
    e.target.click();
  }
});
window.addEventListener('hashchange', applyRoute);

boot();
})();
