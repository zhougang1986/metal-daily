'use strict';

/** 初始化数据目录并写入 2026-12-01 样例快照（若不存在） */
const store = require('../lib/store');
store.load();
const snap = store.getSnapshot('2026-12-01');
console.log(snap ? `样例快照就绪：2026-12-01 ${snap.filled}/${snap.total} 项（${snap.origin}）` : '未写入样例快照：请检查 server/seed/sample-2026-12-01.json');
