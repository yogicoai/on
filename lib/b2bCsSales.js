'use strict';

/**
 * B2B·CS 매출 — 이카운트 집계표(판매) 거래처그룹1 (매출)B2B · (매출)샐리필_B2B · (매출)CS
 *   적재: Desktop/b2bm 매크로(이카운트 다운로드 → onlinedata.b2b_cs_sales, 월 통째 교체)
 *   이 매출은 온라인(on.orders)·오프라인(off.orders) 어디에도 들어 있지 않다 → 전사 매출에 따로 더해야 한다.
 *   개인정보(고객명·연락처·주소)는 적재 단계에서 버려 DB에 없다.
 */

const store = require('./store');

const COLL = 'b2b_cs_sales';
const GROUP_LABEL = { B2B: 'B2B', SALLYFILL_B2B: '샐리필 B2B', CS: 'CS' };
const BASIS = '이카운트 판매(출고) 일자 기준 · 금액은 부가세 포함 합계 · 거래처그룹1 (매출)B2B·(매출)샐리필_B2B·(매출)CS. ' +
  '온라인(자사몰·스마트스토어·외부채널)·오프라인 매장 매출에는 포함되지 않은 별도 매출이다.';

const won = (n) => Math.round(n || 0);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const daysBetween = (s, e) => Math.round((Date.parse(e) - Date.parse(s)) / 86400000) + 1;

// 요청 그룹 해석: "b2b" → B2B+샐리필, "cs" → CS, "샐리필" → SALLYFILL_B2B
function resolveGroups(g) {
  const t = String(g || '').trim().toLowerCase();
  if (!t || t === 'all' || t === '전체') return null;
  if (/샐리필|셀리필|sally/.test(t)) return ['SALLYFILL_B2B'];
  if (/^cs$|씨에스|전화/.test(t)) return ['CS'];
  if (/b2b|비투비|특판|기업/.test(t)) return ['B2B', 'SALLYFILL_B2B'];
  return null;
}

async function meta() {
  const m = await (await store.collection('sync_meta')).findOne({ _id: 'b2b_cs_sales_meta' });
  return m || null;
}

/** 기간 합계 — 다른 도구(전사 매출)에서 더해 쓸 수 있게 가볍게 */
async function total(start, end) {
  const c = await store.collection(COLL);
  const [r] = await c.aggregate([
    { $match: { date: { $gte: start, $lte: end } } },
    { $group: { _id: null, qty: { $sum: '$qty' }, amount: { $sum: '$amount' } } },
  ]).toArray();
  const byG = await c.aggregate([
    { $match: { date: { $gte: start, $lte: end } } },
    { $group: { _id: '$group', qty: { $sum: '$qty' }, amount: { $sum: '$amount' } } },
  ]).toArray();
  return {
    금액: won(r && r.amount), 수량: (r && r.qty) || 0,
    그룹별: Object.fromEntries(byG.map((g) => [GROUP_LABEL[g._id] || g._id, { 금액: won(g.amount), 수량: g.qty }])),
  };
}

async function stats(start, end, opts = {}) {
  const groups = resolveGroups(opts.group);
  const c = await store.collection(COLL);
  const match = { date: { $gte: start, $lte: end } };
  if (groups) match.group = { $in: groups };
  const rows = await c.find(match, { projection: { _id: 0, date: 1, slipNo: 1, group: 1, vendor: 1, itemCode: 1, productName: 1, spec: 1, qty: 1, amount: 1 } }).toArray();

  const m = await meta();
  const loaded = m && m.months ? Object.keys(m.months).sort() : [];
  const months = [];
  for (let d = new Date(start.slice(0, 7) + '-01T00:00:00Z'); d.toISOString().slice(0, 10) <= end; d.setUTCMonth(d.getUTCMonth() + 1)) months.push(d.toISOString().slice(0, 7));
  const missing = months.filter((x) => !loaded.includes(x));

  let qty = 0, amount = 0;
  const slips = new Set();
  const byGroup = {}, byVendor = {}, byItem = {}, byDay = {};
  for (const r of rows) {
    qty += r.qty; amount += r.amount; slips.add(`${r.date}-${r.slipNo}`);
    const g = (byGroup[r.group] = byGroup[r.group] || { qty: 0, amount: 0, slips: new Set() });
    g.qty += r.qty; g.amount += r.amount; g.slips.add(`${r.date}-${r.slipNo}`);
    const v = (byVendor[r.vendor || '(미상)'] = byVendor[r.vendor || '(미상)'] || { qty: 0, amount: 0, groups: new Set() });
    v.qty += r.qty; v.amount += r.amount; v.groups.add(GROUP_LABEL[r.group] || r.group);
    const ik = r.itemCode || r.productName;
    const it = (byItem[ik] = byItem[ik] || { 품목코드: r.itemCode, 품목명: r.productName, 규격: r.spec, qty: 0, amount: 0 });
    it.qty += r.qty; it.amount += r.amount;
    const dk = daysBetween(start, end) > 62 ? r.date.slice(0, 7) : r.date;
    const dd = (byDay[dk] = byDay[dk] || { qty: 0, amount: 0 });
    dd.qty += r.qty; dd.amount += r.amount;
  }

  const out = {
    기간: `${start}~${end}`,
    대상: groups ? groups.map((g) => GROUP_LABEL[g]).join('·') : 'B2B·샐리필 B2B·CS 전체',
    기준: BASIS,
    합계: { 금액: won(amount), 수량: qty, 전표수: slips.size },
    그룹별: Object.entries(byGroup).sort((a, b) => b[1].amount - a[1].amount).map(([g, v]) => ({
      그룹: GROUP_LABEL[g] || g, 금액: won(v.amount), 비중: pct(v.amount, amount), 수량: v.qty, 전표수: v.slips.size,
    })),
    거래처별_상위: Object.entries(byVendor).sort((a, b) => b[1].amount - a[1].amount).slice(0, 15).map(([k, v]) => ({
      거래처: k, 그룹: Array.from(v.groups).join('·'), 금액: won(v.amount), 비중: pct(v.amount, amount), 수량: v.qty,
    })),
    품목별_상위: Object.values(byItem).sort((a, b) => b.amount - a.amount).slice(0, 15).map((v) => ({
      품목코드: v.품목코드, 품목명: v.품목명, 규격: v.규격 || undefined, 수량: v.qty, 금액: won(v.amount),
    })),
    [daysBetween(start, end) > 62 ? '월별' : '일별']: Object.entries(byDay).sort().map(([k, v]) => ({ 날짜: k, 금액: won(v.amount), 수량: v.qty })),
    적재된_월: loaded,
    최종_적재: m && m.lastUploadedAt ? new Date(m.lastUploadedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' }) : null,
  };
  if (missing.length) out.주의 = `${missing.join(', ')} 은(는) 아직 적재되지 않은 달이라 0 으로 잡혔다(매크로 적재 이후 달만 조회 가능).`;
  out.읽는_법 = '"B2B 매출"은 B2B+샐리필 B2B, "CS 매출"은 CS 그룹이다. 전사(전체) 매출을 말할 때는 온라인·오프라인 합계에 이 금액을 따로 더하고, 더했다고 밝힌다. ';
  return out;
}

module.exports = { stats, total, resolveGroups };
