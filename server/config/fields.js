'use strict';

/**
 * 字段定义：顺序、名称、样例数值均以用户提供的 2026-12-01 报价单图片为准（共 25 行）。
 * key       稳定标识（接口、存储使用）
 * name      图片中的原始字段名（页面展示名称）
 * group     页面分组
 * unit      计价单位。basis=explicit 表示由数据源口径明确；inferred 表示按品种常规口径标注，界面会提示；
 *           pending 表示单位尚未确认，只展示数值不做单位换算
 * decimals  展示小数位（融通白银样例为 9.552，三位小数）
 * source    来源 id（见 sources.js）
 * rule      口径说明（写明取自来源的哪一个量）
 */

const FIELDS = [
  { key: 'shfe_cu',        name: '上海期货铜',        group: '期货',     unit: '元/吨', unitBasis: 'explicit', decimals: 2, source: 'shfe',  rule: '上期所铜期货最近交割月合约（cu_f 首个合约）当日结算价 SETTLEMENTPRICE' },
  { key: 'shfe_cu_day_avg',name: '上海期货铜日间均价',group: '期货',     unit: '元/吨', unitBasis: 'explicit', decimals: 2, source: 'shfe',  rule: '上期所日间均价数据 2026-12-01dailyTimePrice.dat 中，同一最近交割月合约 9:00-15:00 时段的 REFSETTLEMENTPRICE（日间均价）' },
  { key: 'shfe_ni',        name: '上海期货镍',        group: '期货',     unit: '元/吨', unitBasis: 'explicit', decimals: 2, source: 'shfe',  rule: '上期所镍期货最近交割月合约（ni_f 首个合约）当日结算价 SETTLEMENTPRICE' },

  { key: 'ccmn_cu',        name: '长江现货铜',        group: '现货·有色', unit: '元/吨', unitBasis: 'inferred', decimals: 2, source: 'ccmn',  rule: '长江有色金属网“长江现货”1#铜 均价列（含税）' },
  { key: 'smm_cu',         name: '上海有色铜',        group: '现货·有色', unit: '元/吨', unitBasis: 'explicit', decimals: 2, source: 'smm',   rule: '上海有色基本金属现货报价 1#电解铜 均价' },
  { key: 'smm_ni',         name: '上海有色电解镍',    group: '现货·有色', unit: '元/吨', unitBasis: 'explicit', decimals: 2, source: 'smm',   rule: '上海有色基本金属现货报价 1#电解镍 均价' },
  { key: 'smm_zn',         name: '上海有色1#锌',      group: '现货·有色', unit: '元/吨', unitBasis: 'explicit', decimals: 2, source: 'smm',   rule: '上海有色基本金属现货报价 1#锌锭 均价' },
  { key: 'smm_sn',         name: '上海有色锡',        group: '现货·有色', unit: '元/吨', unitBasis: 'explicit', decimals: 2, source: 'smm',   rule: '上海有色基本金属现货报价 1#锡 均价' },
  { key: 'smm_pt',         name: '上海有色铂',        group: '现货·贵金属', unit: '元/克', unitBasis: 'explicit', decimals: 2, source: 'smm', rule: '上海有色贵金属现货报价 铂99.95%(元/克) 均价' },
  { key: 'smm_pd_imp',     name: '上海有色钯(进口)',  group: '现货·贵金属', unit: '元/克', unitBasis: 'explicit', decimals: 2, source: 'smm', rule: '上海有色贵金属现货报价 钯99.95%(元/克) 均价' },
  { key: 'smm_pd_dom',     name: '上海有色钯(国产)',  group: '现货·贵金属', unit: '元/克', unitBasis: 'explicit', decimals: 2, source: 'smm', rule: '上海有色钯(国产) 均价；公开镜像未收录该行，来源受限' },
  { key: 'ht_ag3',         name: '华通3#银',          group: '现货·贵金属', unit: '元/千克', unitBasis: 'explicit', decimals: 2, source: 'huatong', rule: '中国白银网 华通白银 国标三号 结算价（样例 2026-12-01=10205 与结算价一致）' },
  { key: 'ht_pd_powder',   name: '华通钯粉99.95',     group: '现货·贵金属', unit: '元/克', unitBasis: 'explicit', decimals: 2, source: 'huatong', rule: '中国白银网 华通贵金属 钯粉 99.95% 今日均价' },

  { key: 'sge_au9995',     name: '金9995',            group: '黄金',     unit: '元/克', unitBasis: 'explicit', decimals: 2, source: 'sge',   rule: '上金所 Au99.95 加权平均价（样例 770.00 与当日加权平均价一致）' },
  { key: 'sge_au9999',     name: '金9999',            group: '黄金',     unit: '元/克', unitBasis: 'explicit', decimals: 2, source: 'sge',   rule: '上金所 Au99.99 加权平均价（样例 775.49 与当日加权平均价一致，收盘价为 779.99）' },

  { key: 'rtj_gold',       name: '融通黄金',          group: '融通',     unit: '元/克', unitBasis: 'inferred', decimals: 2, source: 'rtj',   rule: '融通金报价（WebSocket 推送协议未解析，待接入）' },
  { key: 'rtj_silver',     name: '融通白银',          group: '融通',     unit: '元/克', unitBasis: 'inferred', decimals: 3, source: 'rtj',   rule: '融通金报价（WebSocket 推送协议未解析，待接入）' },
  { key: 'rtj_pt',         name: '融通铂金',          group: '融通',     unit: '元/克', unitBasis: 'inferred', decimals: 2, source: 'rtj',   rule: '融通金报价（WebSocket 推送协议未解析，待接入）' },
  { key: 'rtj_pt9995',     name: '融通铂9995',        group: '融通',     unit: '元/克', unitBasis: 'inferred', decimals: 2, source: 'rtj',   rule: '融通金报价（WebSocket 推送协议未解析，待接入）' },
  { key: 'rtj_pd',         name: '融通钯金',          group: '融通',     unit: '元/克', unitBasis: 'inferred', decimals: 2, source: 'rtj',   rule: '融通金报价（WebSocket 推送协议未解析，待接入）' },
  { key: 'rtj_rh',         name: '融通铑金',          group: '融通',     unit: '元/克', unitBasis: 'inferred', decimals: 2, source: 'rtj',   rule: '融通金报价（WebSocket 推送协议未解析，待接入）' },
  { key: 'rtj_ir',         name: '融通铱',            group: '融通',     unit: '元/克', unitBasis: 'inferred', decimals: 2, source: 'rtj',   rule: '融通金报价（WebSocket 推送协议未解析，待接入）' },
  { key: 'rtj_ru',         name: '融通钌',            group: '融通',     unit: '元/克', unitBasis: 'inferred', decimals: 2, source: 'rtj',   rule: '融通金报价（WebSocket 推送协议未解析，待接入）' },

  { key: 'intl_pd',        name: '国际钯',            group: '国际',     unit: '—',    unitBasis: 'pending',  decimals: 2, source: 'intl',  rule: '未找到可验证的公开来源与计价单位，待确认' },
  { key: 'cny_intl_pd',    name: '人民币国际钯',      group: '国际',     unit: '—',    unitBasis: 'pending',  decimals: 2, source: 'intl',  rule: '未找到可验证的公开来源与计价单位，待确认' }
];

const GROUPS = ['期货', '现货·有色', '现货·贵金属', '黄金', '融通', '国际'];

module.exports = { FIELDS, GROUPS };
