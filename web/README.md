# 金属日帖 · 手机网页版（小程序免费替代方案）

避开微信小程序的年费与发布审核：这是一个**手机优先的静态 H5 网页**，打开链接即可查看与分享，托管在 GitHub Pages 免费额度内；内容修改权限由 GitHub 仓库写权限在服务端强制保证。

## 已实现

- **完整保留原有五页结构与浏览体验**：日报、两期对比、全部快照、数据源与日志、单字段详情（统计/走势/口径/逐期记录），设计语言与微信小程序一致。
- **手机端友好**：底部悬浮导航、响应式卡片、安全区适配；桌面端自动切换为侧栏布局。
- **便捷分享**：每个页面都有独立链接（含日期、对比期或字段），支持复制链接、二维码、系统分享与微信转发引导；访客无需登录。
- **权限清晰**：只读访客只能查看与分享；只有仓库所有者及其添加的管理员能触发抓取、修正快照、添加/移除管理员。
- **字段裁剪**：仅保留 15 项有公开来源可核实的字段；此前无法获取的「融通金属」8 项与「国际钯 / 人民币国际钯」2 项已从数据、页面与日志中彻底移除。
- **自动更新**：GitHub Actions 每交易日北京时间 16:10 / 16:40 抓取并重建页面；抓取失败只记日志，不覆盖或清空已有快照。

## 本地预览

直接双击 `index.html` 即可（内置离线数据 `data/metals.js`），或：

```bash
python -m http.server 8765 --bind 127.0.0.1
# 浏览器打开 http://127.0.0.1:8765/
```

回归测试：`node web/scripts/test-web.js`

## 上线到 GitHub Pages（免费、无审核）

1. 在 https://github.com/new 新建**公开仓库** `metal-daily`（公开是免费 Pages 的前提，写权限仅你与协作者）。
2. 把本项目的 `web/`、`server/`、`data/`、`package.json` 上传到仓库根目录（保持目录层级，不要上传 `node_modules`、`.git`、`miniprogram`、`cloudfunctions`）。
3. 仓库 **Settings → Pages → Build and deployment**：Source 选 `Deploy from a branch`，Branch 选 `main`、目录选 `/web`，Save。约 1 分钟后得到 `https://<用户名>.github.io/metal-daily/`。
4. **Settings → Actions → General → Workflow permissions**：选 `Read and write permissions`，勾选 `Allow GitHub Actions to create and approve pull requests`（用于定时任务自动提交数据）。
5. 手动验证：仓库 **Actions → 每日抓取并发布金属日帖 → Run workflow**，确认能跑通并提交 `data/` 与 `web/data/`。

若仓库名或用户名不同，修改 `web/config/site.json` 中的 `githubOwner`、`githubRepo`。

## 权限与管理后台

访问 `https://<用户名>.github.io/metal-daily/admin.html`：

- **管理员定义**：你（仓库 Owner）和在 **Settings → Collaborators** 中添加的人。GitHub 在服务端校验 token 与仓库 `push` 权限，普通访客即使打开管理页也无法通过验证。
- **Token**：GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic)，勾选 `repo`（要添加/移除管理员还需 `admin:org` 中的协作者管理权限）。Token 只保存在当次浏览器会话，退出即清除。
- 管理员可执行：手动触发抓取、按日期逐项修正或清空字段、删除整期快照、添加/移除管理员、查看运行记录。
- 数据保存后会自动触发仓库的构建流程，约 1 分钟同步到公开页面。

## 数据口径

与微信小程序完全共用 `server/lib/stats-core.js`（打包为 `web/assets/stats-core.js`）：
- 涨跌 = 当前快照值 − 该字段上一次有值的快照值；幅度 = 差额 ÷ 基期值 × 100%（基期 ≤ 0 不计算）。
- 区间最高/最低/均值 = 已存快照中出现值的算术统计；缺失不参与计算，不按 0 处理。
- 红涨绿跌；缺失字段如实标注「待补」及原因。

## 文件说明

| 路径 | 作用 |
|---|---|
| `web/index.html` | 只读 H5 主应用（五页 + 分享） |
| `web/admin.html` / `assets/admin.js` | 管理员控制台（GitHub 权限鉴权） |
| `web/assets/style.css` | 手机优先响应式样式 |
| `web/assets/stats-core.js` | 由 `build.js` 从原统计内核与裁剪配置生成 |
| `web/data/metals.json` / `metals.js` | 公开数据（15 项裁剪结果、快照、来源状态、日志） |
| `web/config/site.json` | 站点与仓库配置 |
| `web/scripts/build.js` | 从 `data/` 裁剪不可获取字段并重建公开数据 |
| `web/scripts/daily-crawl.js` | Actions 定时抓取入口 |
| `web/scripts/test-web.js` | 无浏览器回归测试 |
| `web/.github/workflows/daily-crawl.yml` | 定时抓取 + 数据变更自动发布 |
