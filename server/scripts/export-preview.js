'use strict';

/** 导出预览页离线兜底数据：写入 preview/data.js 与 preview/data.json */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const { buildBootstrap } = require('../lib/bootstrap');

store.load();
const data = buildBootstrap();
const dir = path.resolve(__dirname, '..', '..', 'preview');
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(data, null, 2), 'utf8');
fs.writeFileSync(path.join(dir, 'data.js'), `window.__BOOTSTRAP__ = ${JSON.stringify(data)};\n`, 'utf8');
console.log(`已导出预览数据：${data.list.total} 个快照，最新 ${data.overview.date}（${data.overview.summary.filled}/${data.overview.summary.total} 项）`);
