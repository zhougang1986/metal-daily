/* 管理员控制台 · 权限由 GitHub 仓库写权限在服务端强制校验
 * 普通访客即使打开本页，也无法通过 /user + /repos/{owner}/{repo} 的 push 权限校验；
 * 所有写入（抓取、改数据、加管理员）均由 GitHub API 按 token 身份鉴权。
 */
(function () {
'use strict';

const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const API = 'https://api.github.com';
const STORE_KEY = 'metal_daily_admin_pat';

const S = {
  data: null, token: '', user: null, perms: null,
  tab: 'crawl', snapshots: null, sha: '', selectedDate: '',
  collaborators: null, runs: null, msg: null, busy: false
};

function toast(msg, err) {
  S.msg = { text: msg, err: !!err };
  render();
}
async function api(path, opts = {}) {
  const res = await fetch(API + path, Object.assign({
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: 'Bearer ' + S.token
    }
  }, opts));
  let body = null;
  try { body = await res.json(); } catch (_) {}
  if (!res.ok) {
    const m = (body && (body.message || body.error)) || ('HTTP ' + res.status);
    throw new Error(res.status === 401 ? 'Token 无效或已过期，请重新登录' : m);
  }
  return body;
}
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.slice(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(String(b64 || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}
function site() {
  return (S.data && S.data.site) || { githubOwner: 'zhougang1986', githubRepo: 'metal-daily', workflow: 'daily-crawl.yml' };
}
function repoPath() {
  const s = site();
  return `/repos/${s.githubOwner}/${s.githubRepo}`;
}
function isAdmin() {
  return !!(S.perms && S.perms.push);
}
function isOwner() {
  return !!(S.perms && S.perms.admin);
}

async function boot() {
  try {
    const res = await fetch('./data/metals.json', { cache: 'no-store' });
    if (res.ok) S.data = await res.json();
  } catch (_) {}
  S.token = sessionStorage.getItem(STORE_KEY) || '';
  if (S.token) {
    try { await login(S.token, true); return; }
    catch (e) { sessionStorage.removeItem(STORE_KEY); S.token = ''; }
  }
  render();
}
async function login(token, silent) {
  S.token = String(token || '').trim();
  if (!S.token) throw new Error('请输入 GitHub Token');
  const user = await api('/user');
  const repo = await api(repoPath());
  S.user = user;
  S.perms = repo.permissions || {};
  sessionStorage.setItem(STORE_KEY, S.token);
  if (!silent) toast(isAdmin() ? '验证通过：你是该仓库的管理员' : '验证通过，但当前账号没有写权限（只读访客）', !isAdmin());
  else render();
}
function logout() {
  sessionStorage.removeItem(STORE_KEY);
  S.token = ''; S.user = null; S.perms = null;
  S.snapshots = null; S.collaborators = null; S.runs = null;
  toast('已退出登录');
}

/* ---------- 数据操作 ---------- */
async function loadSnapshots() {
  const file = await api(repoPath() + '/contents/data/snapshots.json');
  S.snapshots = JSON.parse(b64decode(file.content));
  S.sha = file.sha;
  const dates = Object.keys(S.snapshots).sort().reverse();
  if (!S.selectedDate || !S.snapshots[S.selectedDate]) S.selectedDate = dates[0] || '';
  toast('已读取仓库快照数据');
}
async function saveSnapshots(message) {
  await api(repoPath() + '/contents/data/snapshots.json', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content: b64encode(JSON.stringify(S.snapshots, null, 2) + '\n'), sha: S.sha, branch: 'main' })
  });
  toast('已保存，自动发布流程正在重建公开页面（约 1 分钟）');
}
async function triggerCrawl(date) {
  const inputs = { trigger: 'manual' };
  if (date) inputs.date = date;
  await api(repoPath() + '/actions/workflows/' + encodeURIComponent(site().workflow || 'daily-crawl.yml') + '/dispatches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: 'main', inputs })
  });
  toast('已触发抓取任务，可在下方「运行记录」查看进度');
  await loadRuns();
}
async function loadCollaborators() {
  S.collaborators = await api(repoPath() + '/collaborators?per_page=100');
  toast('已读取管理员列表');
}
async function addCollaborator(username) {
  await api(repoPath() + '/collaborators/' + encodeURIComponent(username), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  toast('已向 ' + username + ' 发送协作者邀请（对方需接受后生效）');
  await loadCollaborators();
}
async function removeCollaborator(username) {
  await api(repoPath() + '/collaborators/' + encodeURIComponent(username), { method: 'DELETE' });
  toast('已移除 ' + username + ' 的管理权限');
  await loadCollaborators();
}
async function loadRuns() {
  S.runs = await api(repoPath() + '/actions/runs?per_page=6');
  render();
}

/* ---------- 渲染 ---------- */
function render() {
  const el = $('#admin-app');
  if (!S.data && !S.user) { el.innerHTML = '<div class="empty">正在加载站点配置…</div>'; return; }
  let html = '';
  if (!S.user) {
    html = '<section class="panel card" style="padding:20px"><h2 style="font-family:var(--serif);font-size:22px;margin-bottom:8px">管理员登录</h2>' +
      '<p class="hint" style="margin-bottom:16px">本页仅用于修改内容。权限由 GitHub 仓库写权限控制：只有仓库所有者及其添加的管理员能登录操作，其他访客请使用 <a href="./index.html">日报页面</a> 查看与分享。</p>' +
      '<form id="login-form"><div class="field"><label for="pat">GitHub Personal Access Token</label>' +
      '<input id="pat" type="password" autocomplete="off" placeholder="ghp_… 或 github_pat_…" required></div>' +
      '<button class="btn" type="submit">验证身份</button></form>' +
      '<div class="note" style="margin-top:16px"><b>Token 获取方式：</b>GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic)，勾选 <code>repo</code>（若需添加/移除管理员还需 <code>admin:org</code> 中的协作者管理权限）。<br>' +
      'Token 仅保存在当前浏览器会话中，不上传、不写入仓库，退出即清除。请像密码一样保管，不要发给他人。</div>' +
      msgHtml() + '</section>';
    el.innerHTML = html;
    return;
  }
  html += '<section class="panel card" style="padding:18px 20px;margin-bottom:16px">' +
    '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">' +
      '<div><div class="kicker">Signed in as</div><div style="font-size:18px;font-weight:700">@' + esc(S.user.login) + '</div></div>' +
      '<div style="display:flex;gap:8px;align-items:center">' +
        '<span class="pill ' + (isAdmin() ? 'ok' : 'partial') + '"><span class="dot"></span>' + (isAdmin() ? '管理员 · 可修改' : '只读访客') + '</span>' +
        '<button class="btn ghost" data-action="logout">退出</button>' +
      '</div></div>' +
    '<div class="hint" style="margin-top:10px">仓库：<code>' + esc(site().githubOwner + '/' + site().githubRepo) + '</code>　·　修改内容权限由 GitHub 服务端实时校验。</div>' +
    msgHtml() + '</section>';

  if (!isAdmin()) {
    html += '<div class="empty">当前账号没有该仓库的写权限，只能查看与分享。<br><br><a class="btn ghost" href="./index.html">返回日报</a></div>';
    el.innerHTML = html;
    return;
  }

  const tabs = [['crawl','手动抓取'],['edit','修改内容'],['admins','管理员'],['runs','运行记录']];
  html += '<div class="tabs">' + tabs.map(([k, t]) => '<button class="' + (S.tab===k?'on':'') + '" data-action="tab" data-tab="' + k + '">' + t + '</button>').join('') + '</div>';
  if (S.tab === 'crawl') html += tabCrawl();
  if (S.tab === 'edit') html += tabEdit();
  if (S.tab === 'admins') html += tabAdmins();
  if (S.tab === 'runs') html += tabRuns();
  el.innerHTML = html;
}
function msgHtml() {
  if (!S.msg) return '';
  return '<div class="status-msg ' + (S.msg.err ? 'err' : '') + '">' + esc(S.msg.text) + '</div>';
}
function tabCrawl() {
  return '<section class="panel card" style="padding:18px 20px">' +
    '<h3 style="font-size:12px;letter-spacing:.14em;color:var(--faint);margin-bottom:10px">MANUAL CRAWL</h3>' +
    '<p class="hint" style="margin-bottom:14px">按工作日北京时间 16:10 / 16:40 自动执行。需要临时补抓时可在此手动触发；抓取失败不会覆盖或清空已有快照。</p>' +
    '<form id="crawl-form"><div class="field"><label for="crawl-date">抓取日期（留空取当日）</label><input id="crawl-date" type="date"></div>' +
    '<button class="btn" type="submit"' + (S.busy ? ' disabled' : '') + '>立即触发抓取</button></form>' +
  '</section>';
}
function tabEdit() {
  if (!S.snapshots) {
    return '<section class="panel card" style="padding:18px 20px"><p class="hint">读取仓库中的原始快照后，可按日期逐项修正数值、清空待补字段或删除整期快照。</p>' +
      '<button class="btn" data-action="load-snapshots" style="margin-top:10px">读取快照数据</button></section>';
  }
  const dates = Object.keys(S.snapshots).sort().reverse();
  const cur = S.snapshots[S.selectedDate] || { items: {} };
  const fields = (S.data && S.data.meta && S.data.meta.fields) || [];
  return '<section class="panel card" style="padding:18px 20px">' +
    '<h3 style="font-size:12px;letter-spacing:.14em;color:var(--faint);margin-bottom:10px">EDIT SNAPSHOTS</h3>' +
    '<div class="field"><label for="edit-date">选择快照日期</label><select id="edit-date">' +
      dates.map(d => '<option value="' + d + '"' + (d === S.selectedDate ? ' selected' : '') + '>' + d + '</option>').join('') +
    '</select></div>' +
    '<div style="display:flex;justify-content:space-between;align-items:center;margin:12px 0 6px"><b style="font-size:13px">' + esc(S.selectedDate) + ' · ' + fields.length + ' 项字段</b>' +
      '<button class="del-btn" data-action="del-date">删除该期快照</button></div>' +
    '<div class="hint" style="margin-bottom:10px">留空表示「待补」（写入 null 或移除该项）；修改后点保存，公开页面会自动重建。</div>' +
    '<form id="edit-form">' + fields.map(f => {
      const item = cur.items && cur.items[f.key];
      const val = item && item.v != null ? item.v : '';
      return '<div class="edit-grid"><label for="f-' + f.key + '">' + esc(f.name) + '<small>' + esc(f.unit) + ' · ' + esc(f.source) + '</small></label>' +
        '<input id="f-' + f.key + '" name="' + f.key + '" type="number" step="any" value="' + esc(val) + '" placeholder="待补"></div>';
    }).join('') +
    '<button class="btn" type="submit" style="margin-top:16px">保存并发布</button></form>' +
  '</section>';
}
function tabAdmins() {
  if (!isOwner()) {
    return '<section class="panel card" style="padding:18px 20px"><p class="hint">只有仓库所有者（Owner）可以添加或移除管理员；你当前是协作者，可以修改内容与管理数据。</p></section>';
  }
  if (!S.collaborators) {
    return '<section class="panel card" style="padding:18px 20px"><p class="hint">管理员即 GitHub 仓库协作者，拥有内容修改权。也可直接在 GitHub Settings → Collaborators 管理。</p>' +
      '<button class="btn" data-action="load-admins" style="margin-top:10px">读取管理员列表</button></section>';
  }
  return '<section class="panel card" style="padding:18px 20px">' +
    '<h3 style="font-size:12px;letter-spacing:.14em;color:var(--faint);margin-bottom:10px">ADMINISTRATORS</h3>' +
    '<div>' + S.collaborators.map(u =>
      '<div class="rowline"><span>@' + esc(u.login) + ' <span class="tag">' + esc(u.permissions && u.permissions.admin ? 'owner/admin' : 'collaborator') + '</span></span>' +
      (u.permissions && u.permissions.admin ? '<span class="hint">不可移除</span>' : '<button class="del-btn" data-action="rm-admin" data-user="' + esc(u.login) + '">移除</button>') +
      '</div>').join('') + '</div>' +
    '<form id="admin-form" style="margin-top:16px"><div class="field"><label for="new-admin">添加管理员（GitHub 用户名）</label>' +
      '<input id="new-admin" placeholder="例如 zhougang1986" required></div>' +
      '<button class="btn" type="submit">发送邀请</button></form>' +
    '<div class="hint" style="margin-top:12px">对方接受 GitHub 邀请后即拥有修改内容权限；其他用户仍只能查看和分享。</div>' +
  '</section>';
}
function tabRuns() {
  if (!S.runs) {
    return '<section class="panel card" style="padding:18px 20px"><button class="btn" data-action="load-runs">查看最近运行记录</button></section>';
  }
  const list = (S.runs.workflow_runs || []);
  return '<section class="panel card" style="padding:18px 20px"><h3 style="font-size:12px;letter-spacing:.14em;color:var(--faint);margin-bottom:10px">WORKFLOW RUNS</h3>' +
    (list.length ? list.map(r => '<div class="rowline"><span>' + esc(String(r.created_at || '').replace('T',' ').slice(5,16)) + ' · ' + esc(r.display_title || r.name || '每日抓取') + '</span>' +
      '<span class="pill ' + (r.conclusion === 'success' ? 'ok' : r.status === 'in_progress' ? 'partial' : 'partial') + '">' + esc(r.conclusion || r.status || 'unknown') + '</span></div>').join('') : '<div class="hint">暂无运行记录</div>') +
    '<button class="btn ghost" data-action="load-runs" style="margin-top:12px">刷新</button></section>';
}

/* ---------- 事件 ---------- */
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const act = t.getAttribute('data-action');
  try {
    if (act === 'logout') { logout(); return; }
    if (act === 'tab') { S.tab = t.getAttribute('data-tab'); S.msg = null; render(); return; }
    if (act === 'load-snapshots') { await loadSnapshots(); return; }
    if (act === 'load-admins') { await loadCollaborators(); return; }
    if (act === 'load-runs') { await loadRuns(); return; }
    if (act === 'rm-admin') {
      const u = t.getAttribute('data-user');
      if (confirm('确认移除 @' + u + ' 的管理权限？')) await removeCollaborator(u);
      return;
    }
    if (act === 'del-date') {
      if (!confirm('确认删除 ' + S.selectedDate + ' 整期快照？此操作不可撤销。')) return;
      delete S.snapshots[S.selectedDate];
      const dates = Object.keys(S.snapshots).sort().reverse();
      S.selectedDate = dates[0] || '';
      await saveSnapshots('chore: 删除快照 ' + S.selectedDate);
      render();
    }
  } catch (err) { toast(err.message || '操作失败', true); }
});
document.addEventListener('change', async (e) => {
  if (e.target && e.target.id === 'edit-date') {
    S.selectedDate = e.target.value;
    render();
  }
});
document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    if (form.id === 'login-form') { await login($('#pat').value); return; }
    if (form.id === 'crawl-form') { await triggerCrawl($('#crawl-date').value); return; }
    if (form.id === 'admin-form') { await addCollaborator($('#new-admin').value.trim()); return; }
    if (form.id === 'edit-form') {
      const cur = S.snapshots[S.selectedDate] || { date: S.selectedDate, items: {} };
      const fields = (S.data && S.data.meta && S.data.meta.fields) || [];
      for (const f of fields) {
        const raw = form.elements[f.key] ? String(form.elements[f.key].value || '').trim() : '';
        if (raw === '') {
          if (cur.items[f.key]) delete cur.items[f.key];
        } else {
          const v = Number(raw);
          if (!Number.isFinite(v)) throw new Error(f.name + ' 不是有效数值');
          cur.items[f.key] = Object.assign({}, cur.items[f.key] || { src: f.source }, { v, from: 'manual', at: new Date().toISOString() });
        }
      }
      cur.filled = fields.filter(f => cur.items[f.key] && cur.items[f.key].v != null).length;
      cur.total = fields.length;
      cur.status = cur.filled === cur.total ? 'complete' : 'partial';
      cur.updatedAt = new Date().toISOString();
      S.snapshots[S.selectedDate] = cur;
      await saveSnapshots('chore: 修正 ' + S.selectedDate + ' 快照');
      render();
    }
  } catch (err) { toast(err.message || '操作失败', true); }
});

boot();
})();
