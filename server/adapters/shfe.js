'use strict';

const { fetchJson } = require('../lib/http');
const { ymd } = require('../lib/html');

const BASE = 'https://www.shfe.com.cn/data/tradedata/future/dailydata/';

function nearestContract(rows, productId) {
  const list = (rows || []).filter(r =>
    r.PRODUCTID === productId &&
    /^\d{4}$/.test(String(r.DELIVERYMONTH || '')) &&
    typeof r.SETTLEMENTPRICE === 'number' &&
    r.SETTLEMENTPRICE > 0
  );
  if (!list.length) return null;
  list.sort((a, b) => Number(a.DELIVERYMONTH) - Number(b.DELIVERYMONTH));
  return list[0];
}

async function fetchForDate(date) {
  const d = ymd(date);
  const [kx, dtp] = await Promise.all([
    fetchJson(`${BASE}kx${d}.dat`),
    fetchJson(`${BASE}${d}dailyTimePrice.dat`)
  ]);

  if (String(kx.report_date) !== d) throw new Error(`上期所日交易数据日期为 ${kx.report_date}，与目标 ${d} 不一致`);
  if (String(dtp.report_date) !== d) throw new Error(`上期所日间均价数据日期为 ${dtp.report_date}，与目标 ${d} 不一致`);
  if (kx.o_code !== '0000') throw new Error(`上期所日交易数据返回异常：${kx.o_msg || kx.o_code}`);

  const cu = nearestContract(kx.o_curinstrument, 'cu_f');
  const ni = nearestContract(kx.o_curinstrument, 'ni_f');
  if (!cu || !ni) throw new Error('上期所数据中未找到铜/镍最近交割月合约');

  const avgRows = (dtp.o_currefprice || []).filter(r =>
    r.PRODUCTID === 'cu_f' &&
    r.INSTRUMENTID === `CU${cu.DELIVERYMONTH}` &&
    r.TIME === '9:00-15:00' &&
    String(r.TRADINGDAY) === d &&
    typeof r.REFSETTLEMENTPRICE === 'number'
  );
  if (!avgRows.length) throw new Error(`上期所日间均价中未找到 CU${cu.DELIVERYMONTH} 的 9:00-15:00 记录`);

  return {
    asOfDate: date,
    values: {
      shfe_cu: cu.SETTLEMENTPRICE,
      shfe_cu_day_avg: avgRows[avgRows.length - 1].REFSETTLEMENTPRICE,
      shfe_ni: ni.SETTLEMENTPRICE
    },
    details: `铜 CU${cu.DELIVERYMONTH} 结算价 ${cu.SETTLEMENTPRICE}；镍 NI${ni.DELIVERYMONTH} 结算价 ${ni.SETTLEMENTPRICE}；日间均价取 CU${cu.DELIVERYMONTH} 9:00-15:00`
  };
}

module.exports = { id: 'shfe', fetchForDate };
