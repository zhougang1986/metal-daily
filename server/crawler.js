'use strict';

/**
 * 本地 Node 服务的抓取入口：把本地文件存储（server/lib/store.js）注入共享抓取核心 crawl-core.js。
 * 云函数 metals 用同一份 crawl-core.js（见 cloudfunctions/metals/lib/crawl-core.js），
 * 只是注入 PostgreSQL 存储层 store-pg.js。
 *
 * 导出与原实现保持一致：runCrawl / todayShanghai / targetDateNow / assertDate / FIELD_MAP。
 */

const store = require('./lib/store');
const {
  createCrawler, todayShanghai, targetDateNow, assertDate, FIELD_MAP
} = require('./lib/crawl-core');

const crawler = createCrawler({ store });

async function runCrawl(opts = {}) {
  return crawler.runCrawl(opts);
}

module.exports = { runCrawl, todayShanghai, targetDateNow, assertDate, FIELD_MAP, createCrawler };
