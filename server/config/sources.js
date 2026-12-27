'use strict';

/**
 * 数据源清单。
 * access:
 *   public      公开接口/页面，指定历史交易日可回补
 *   today-only  公开页面只展示“最新交易日”，仅当页面日期 == 抓取目标日期时采用
 *   unavailable 暂无可用抓取方式（需登录 / 推送协议未解析 / 来源未确认）
 * 说明：用户提供的图片中没有可读的网址清单，以下均为逐项核对数值后确认的公开页面，未确认的一律标 unavailable。
 */

const SOURCES = {
  shfe: {
    id: 'shfe',
    name: '上海期货交易所',
    access: 'public',
    adapter: 'shfe',
    url: 'https://www.shfe.com.cn/data/tradedata/future/dailydata/',
    urlNote: '日交易数据 kx{YYYYMMDD}.dat；日间均价 {YYYYMMDD}dailyTimePrice.dat',
    fields: ['shfe_cu', 'shfe_cu_day_avg', 'shfe_ni'],
    note: '按目标日期取最近交割月合约的结算价；日间均价取同一合约 9:00-15:00 时段的日间参考价。'
  },
  sge: {
    id: 'sge',
    name: '上海黄金交易所',
    access: 'public',
    adapter: 'sge',
    url: 'https://www.sge.com.cn/sjzx/quotation_daily_new',
    urlNote: 'start_date/end_date/inst_ids=Au99.99,Au99.95',
    fields: ['sge_au9995', 'sge_au9999'],
    note: '取 Au99.95 / Au99.99 当日加权平均价（样例金9999=775.49 即当日加权平均价）。'
  },
  ccmn: {
    id: 'ccmn',
    name: '长江有色金属网',
    access: 'today-only',
    adapter: 'ccmn',
    url: 'https://www.ccmn.cn/history_data/cjxh.html',
    urlNote: '页面固定展示最新交易日长江现货报价',
    fields: ['ccmn_cu'],
    note: '1#铜 均价列。页面日期与目标日期不一致时不采用（页面无历史日期参数）。'
  },
  smm: {
    id: 'smm',
    name: '上海有色网报价（中金网公开转载）',
    access: 'today-only',
    adapter: 'metalsinfo',
    url: 'https://www.metalsinfo.com/',
    urlNote: '首页当日的《上海有色基本金属/贵金属现货报价（日期）》文章',
    fields: ['smm_cu', 'smm_ni', 'smm_zn', 'smm_sn', 'smm_pt', 'smm_pd_imp'],
    note: '上海有色网原页部分行情需登录；改用中金网当日公开转载文章，逐项与样例数值核对一致后采用。钯(国产)未在公开转载中收录。'
  },
  huatong: {
    id: 'huatong',
    name: '中国白银网（华通报价）',
    access: 'today-only',
    adapter: 'huatong',
    url: 'https://www.ebaiyin.com/hangqing/list_htgjs.html',
    urlNote: '华通贵金属 list_htgjs.html；华通白银 list_ht.html',
    fields: ['ht_ag3', 'ht_pd_powder'],
    note: '3#银取“国标三号 结算价”，钯粉取“钯粉 99.95% 今日均价”。页面仅展示最新交易日。'
  },
  rtj: {
    id: 'rtj',
    name: '融通金',
    access: 'unavailable',
    adapter: 'unavailable',
    url: 'https://i.jzj9999.com/quoteh5',
    urlNote: '页面数据经 wss://rtjwbqt.ytj9999.com:8443/gateway 推送，需订阅协议',
    fields: ['rtj_gold', 'rtj_silver', 'rtj_pt', 'rtj_pt9995', 'rtj_pd', 'rtj_rh', 'rtj_ir', 'rtj_ru'],
    note: '已确认行情走 WebSocket 二进制推送，连接后不发送订阅无数据返回；字段映射与协议尚未解析，不做猜测取值。'
  },
  intl: {
    id: 'intl',
    name: '国际钯 / 人民币国际钯',
    access: 'unavailable',
    adapter: 'unavailable',
    url: '',
    urlNote: '未确认来源',
    fields: ['intl_pd', 'cny_intl_pd'],
    note: '图片未列出网址，公开检索未找到可验证该两项数值与计价单位的来源，待补充来源后再接入。'
  }
};

const SOURCE_ORDER = ['shfe', 'sge', 'ccmn', 'smm', 'huatong', 'rtj', 'intl'];

module.exports = { SOURCES, SOURCE_ORDER };
