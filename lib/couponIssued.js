'use strict';

/**
 * 자사몰 쿠폰 발급(고객이 받은) 수 — 카페24 쿠폰 발급 내역(/coupons/{no}/issues)을 날짜별로 DB(cafe24_coupon_issued_daily)에 쌓는다.
 *   "12월 프로모션 동안 쿠폰 몇 장 나갔어", "윈터 뽑기 쿠폰 다운로드 수"처럼 기간·프로모션 기준 발급 수를 MCP 로 바로 답하려고 만들었다(2026-12-07).
 *   질문마다 카페24 를 다 훑으면 쿠폰 130여 개라 90초 넘게 걸리고, 같은 카페24 연결을 쓰는 다른 서비스 호출과 부딪힌다.
 *   그래서 매일 밤 동기화(lib/dailySync.js)가 최근 62일을 다시 맞추고, 조회는 DB + 오늘 실시간 추가분(쿠폰 목록의 누적 발급 수 차이)만 쓴다.
 *
 *   저장 문서(하루 한 개): { date, coupons: [{ no, issued, used, orders }], issued, used, syncedAt }
 *     issued = 그날 발급된 장 수 · used = 그날 발급된 것 중 갱신 때까지 쓴 장 수(사용일 기준이 아니다).
 *     orders = 쓴 쿠폰의 주문번호(related_order_id) — 조회 때 주문 원장(orders_raw)에서 결제 완료·취소·결제 금액을 다시 본다.
 *     회원 아이디는 저장하지 않는다. 주문번호도 MCP 응답에는 내보내지 않는다(건수·금액만).
 *   갱신 기록: sync_meta { _id: 'coupon_issued_meta', counts: {쿠폰번호: 누적 발급 수}, info: {쿠폰번호: 이름·혜택·받는 방식}, coveredFrom, refreshedAt, refreshedDate,
 *              hiddenSince: {쿠폰번호: 목록에서 빠진 날}, missing: {쿠폰번호: 발급 내역도 안 읽혀 그만 훑은 날} }
 *     · 누적 발급 수가 지난번과 같은 쿠폰은 그 뒤 받은 사람이 없으니 다시 훑지 않는다.
 *     · 아직 안 쓴 쿠폰이 남은 쿠폰은 사용 여부가 바뀔 수 있어 다시 훑는다.
 *   목록에서 빠진 쿠폰(2026-12-14): 카페24 쿠폰 목록(/coupons)은 사용 기간이 끝난 기간 지정 쿠폰·삭제 쿠폰을 안 보여 주지만 발급 내역은 그대로 읽힌다.
 *     · 한 번 본 쿠폰은 info 에 남겨 두고, 목록에서 빠진 날부터 HIDDEN_RESCAN_DAYS 일은 더 훑어 마지막 날 발급·사용까지 담는다.
 *     · 목록에 한 번도 안 잡힌 쿠폰(저장 시작 전에 끝난 블랙프라이데이 무료배송 쿠폰 등)은 그 쿠폰을 쓴 주문에 남은
 *       쿠폰번호(order_coupons.codes — lib/coupons.syncCouponNamesFromOrders 가 적재)로 찾아 채운다. 아무도 안 쓴 쿠폰은 이 방법으로 못 찾는다.
 */

const c = require('./cafe24');
const store = require('./store');
const { mapPool, chunkRanges } = require('./coupons');
const promoPeriods = require('./promoPeriods');
const { kstToday, addDays, daysBetween } = require('./cartStats');

const COLL = 'cafe24_coupon_issued_daily';
const META_ID = 'coupon_issued_meta';
const WINDOW_DAYS = 62;   // 매일 밤 다시 맞추는 범위 — 이보다 오래된 날의 사용 수는 그때 숫자로 굳는다
const MAX_DAILY = 62;     // 응답에 날짜별 표를 붙이는 최대 일수
const HIDDEN_RESCAN_DAYS = 7;   // 목록에서 빠진 쿠폰을 더 훑는 날 수(마지막 날 발급·사용 반영)
const N = (v) => Number(v) || 0;
const TYPE = { D: '고객 다운로드', A: '조건 자동 발급', M: '대상자 지정 발급' };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const kst = (iso) => (iso ? new Date(new Date(iso).getTime() + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') + ' KST' : '');

// 혜택 글 — 카페24 benefit_text 는 "3000KRW 할인"·"30.0% 할인,절사안함,최대할인금액 0KRW" 꼴이고 배송비 쿠폰(benefit_type E~J)은 비어 있다
function benefitText(cp) {
  const p = N(cp.benefit_percentage), w = N(cp.benefit_price), max = N(cp.benefit_percentage_max_price);
  if (p) return `${p}% 할인${max ? ` (최대 ${max.toLocaleString()}원)` : ''}`;
  if (w) return `${w.toLocaleString()}원 할인`;
  if (/^[E-J]$/.test(String(cp.benefit_type || '')) || /배송/.test(cp.coupon_name || '')) return '배송비 할인';
  return String(cp.benefit_text || '').replace(/(d+)KRW/g, (m, n) => `${Number(n).toLocaleString()}원`);
}

const infoOf = (cp) => ({
  name: cp.coupon_name || '',
  benefit: benefitText(cp),
  type: TYPE[cp.issue_type] || '기타',
  created: String(cp.created_date || '').slice(0, 10),
  stopped: cp.issue_status === 'stopped',
});

async function readMeta() { return (await store.collection('sync_meta')).findOne({ _id: META_ID }); }
const listCoupons = () => c.adminPaginate('/coupons', { shop_no: 1 }, 'coupons', { limit: 100, maxPages: 10 });
const listDeleted = () => c.adminPaginate('/coupons', { shop_no: 1, deleted: 'T' }, 'coupons', { limit: 100, maxPages: 10 });

// since 이후 주문에 쓴 쿠폰번호 → { name, percent, values(할인액→주문 수), orders } (order_coupons.codes)
async function couponsInOrders(since) {
  const docs = await (await store.collection('order_coupons')).find(
    { 'codes.0': { $exists: true }, order_id: { $gte: since.replace(/-/g, '') } },   // 주문번호 = YYYYMMDD-…
    { projection: { _id: 0, codes: 1 } }).toArray();
  const out = new Map();
  for (const d of docs) for (const x of d.codes || []) {
    const no = String(x.no || '');
    if (!no) continue;
    const f = out.get(no) || { name: x.name || '', percent: N(x.percent), values: new Map(), orders: 0 };
    f.orders++;
    if (N(x.value)) f.values.set(N(x.value), (f.values.get(N(x.value)) || 0) + 1);
    out.set(no, f);
  }
  return out;
}

// 주문으로만 아는 쿠폰의 혜택 — 정률이면 할인율, 배송비 쿠폰이면 배송비, 아니면 주문에 가장 많이 적용된 할인액
function benefitFromOrders(f) {
  if (f.percent) return `${f.percent}% 할인`;
  if (/배송/.test(f.name)) return '배송비 할인';
  const top = [...f.values].sort((a, b) => b[1] - a[1])[0];
  return top ? `${top[0].toLocaleString()}원 할인` : '';
}

// 한 쿠폰의 기간 발급 내역 — coupons.fetchIssuesInRange 와 달리 구간 하나라도 실패하면 던진다(일부만 받은 숫자로 저장본을 덮지 않게).
async function fetchIssues(no, from, to) {
  const out = [];
  for (const [s, e] of chunkRanges(from, to, 31)) {
    out.push(...await c.adminPaginate(`/coupons/${no}/issues`,
      { shop_no: 1, issued_start_date: s, issued_end_date: e }, 'issues', { limit: 100, maxPages: 100 }));
  }
  return out;
}

/**
 * from~오늘 발급 내역을 다시 맞춘다. 매일 밤 동기화가 부른다.
 *   full=true 면 발급 이력이 있는 쿠폰을 전부 훑는다(처음 채울 때). 아니면 바뀐 쿠폰만.
 */
async function refresh({ from, full = false, concurrency = 4, log = () => {} } = {}) {
  const today = kstToday();
  const meta = await readMeta();
  if (!meta) full = true;
  if (!from) from = addDays(today, -WINDOW_DAYS);
  // 처음 채운 날보다 앞은 바뀐 쿠폰만 훑어서는 채울 수 없다 → full 일 때만 넓힌다
  if (!full && meta.coveredFrom && from < meta.coveredFrom) from = meta.coveredFrom;
  if (from > today) from = today;

  const all = await listCoupons();
  const listed = new Set(all.map((cp) => cp.coupon_no));
  const prev = (meta && meta.counts) || {};
  const counts = {}, info = { ...((meta && meta.info) || {}) };
  for (const cp of all) { counts[cp.coupon_no] = N(cp.issued_count); info[cp.coupon_no] = infoOf(cp); }

  // 한 번 본 쿠폰은 목록에서 빠져도 계속 기록한다(이름·혜택은 info 에 남은 것, 누적 발급 수는 마지막으로 본 값)
  const hiddenSince = { ...((meta && meta.hiddenSince) || {}) };
  const missing = { ...((meta && meta.missing) || {}) };
  for (const no of Object.keys(hiddenSince)) if (listed.has(no)) delete hiddenSince[no];
  for (const no of Object.keys(info)) {
    if (listed.has(no)) continue;
    if (!hiddenSince[no]) hiddenSince[no] = today;
    if (!info[no].hidden) info[no] = { ...info[no], hidden: true };
    if (no in prev) counts[no] = prev[no];
  }

  // 목록에 한 번도 안 잡힌 쿠폰 — 저장 범위(coveredFrom~) 주문에 쓴 쿠폰번호 중 처음 보는 번호
  const coveredFrom = meta && meta.coveredFrom && meta.coveredFrom < from ? meta.coveredFrom : from;
  const found = new Map();
  try {
    for (const [no, f] of await couponsInOrders(coveredFrom)) if (!info[no] && !missing[no]) found.set(no, f);
  } catch (e) { log(`  ✗ 주문의 쿠폰번호 읽기 실패: ${e.message}`); }
  if (found.size) {
    let deleted = new Map();
    try { deleted = new Map((await listDeleted()).map((cp) => [cp.coupon_no, cp])); } catch (_) {}
    for (const [no, f] of [...found]) {
      // 있는 번호인지 확인 + 첫 발급일(만든 날 대신) — 날짜 없이 부르면 전체 기간 발급이 오지만 날짜 순이 아니라 전부 받아 가장 이른 날을 쓴다
      let issues;
      try { issues = await c.adminPaginate(`/coupons/${no}/issues`, { shop_no: 1 }, 'issues', { limit: 100, maxPages: 50 }); }
      catch (e) {
        if (e.status === 404) missing[no] = today; else log(`  ✗ 쿠폰 ${no} 확인 실패: ${e.message}`);
        found.delete(no);
        continue;
      }
      const firstIssued = issues.map((is) => String(is.issued_date || '').slice(0, 10)).filter(Boolean).sort()[0] || '';
      const d = deleted.get(no);
      info[no] = d
        ? { ...infoOf(d), hidden: true, deleted: true, fromOrders: true }
        : { name: f.name, benefit: benefitFromOrders(f), type: '알 수 없음', created: '', firstIssued, stopped: false, hidden: true, fromOrders: true };
      hiddenSince[no] = today;
    }
  }
  // 훑는 시작일 — 주문으로 새로 찾은 쿠폰만 저장 범위 처음(coveredFrom)부터, 나머지는 from 부터(다른 쿠폰까지 넓혀 훑지 않는다).
  //   만든 날 전에는 발급이 없으니 만든 날이 더 늦으면 거기부터(2025-01 부터 채울 때 호출 수가 크게 준다).
  const startOf = (no) => {
    const base = found.has(no) ? coveredFrom : from;
    const made = info[no] && info[no].created;
    return made && made > base ? made : base;
  };
  const dayFrom = found.size && coveredFrom < from ? coveredFrom : from;

  const col = await store.collection(COLL);
  try { await col.createIndex({ date: 1 }, { unique: true }); } catch (_) {}
  const days = daysBetween(dayFrom, today);
  const existing = await col.find({ date: { $gte: dayFrom, $lte: today } }).toArray();
  const byDay = new Map(days.map((d) => [d, new Map()]));   // 날짜 → (쿠폰번호 → {issued, used})
  for (const doc of existing) {
    const mp = byDay.get(doc.date);
    if (mp) for (const x of doc.coupons || []) mp.set(x.no, { issued: N(x.issued), used: N(x.used), orders: x.orders || [] });
  }
  const unusedLeft = new Set();
  for (const [d, mp] of byDay) if (d >= from) for (const [no, v] of mp) if (v.issued > v.used) unusedLeft.add(no);

  const rescanFrom = addDays(today, -HIDDEN_RESCAN_DAYS);
  const targets = [...new Set([
    ...all.map((cp) => cp.coupon_no)
      .filter((no) => counts[no] > 0 && (full || prev[no] !== counts[no] || unusedLeft.has(no))),
    // 목록에서 빠진 쿠폰: 빠진 지 HIDDEN_RESCAN_DAYS 일 안이거나 주문으로 새로 찾은 것만(full 이면 전부)
    ...Object.keys(hiddenSince).filter((no) => !missing[no] && (full || found.has(no) || hiddenSince[no] >= rescanFrom)),
  ])];
  const hiddenScan = targets.filter((no) => !listed.has(no)).length;
  log(`  … 쿠폰 발급 ${from}~${today} · 쿠폰 ${all.length}개 중 ${targets.length - hiddenScan}개 훑음${full ? '(전체)' : ''}` +
    (hiddenScan ? ` + 목록에서 빠진 쿠폰 ${hiddenScan}개${found.size ? `(주문으로 새로 찾음 ${found.size} — ${dayFrom}부터)` : ''}` : ''));

  const failed = [];
  await mapPool(targets, async (no) => {
    const s = startOf(no);
    try {
      const issues = await fetchIssues(no, s, today);
      const per = new Map();
      let first = '';
      for (const is of issues) {
        const d = String(is.issued_date || '').slice(0, 10);   // 카페24 가 +09:00(한국 시간)으로 준다
        if (d && (!first || d < first)) first = d;
        if (!byDay.has(d)) continue;
        const v = per.get(d) || { issued: 0, used: 0, orders: [] };
        v.issued++;
        if (is.used_coupon === 'T') { v.used++; if (is.related_order_id) v.orders.push(String(is.related_order_id)); }
        per.set(d, v);
      }
      for (const [d, mp] of byDay) { if (d < s) continue; const v = per.get(d); if (v) mp.set(no, v); else mp.delete(no); }
      // 주문으로 찾은 쿠폰의 첫 발급일 — 날짜 없이 받은 내역은 50쪽에서 잘릴 수 있어 기간 내역의 가장 이른 날과 맞춘다
      const inf = info[no];
      if (first && inf && inf.fromOrders && (!inf.firstIssued || first < inf.firstIssued)) info[no] = { ...inf, firstIssued: first };
    } catch (e) {
      failed.push(`${no}: ${e.message}`);
      // 목록에서 빠진 뒤 발급 내역도 안 읽히는 쿠폰 — 저장본은 그대로 두고 더 안 훑는다
      if (e.status === 404 && !listed.has(no)) missing[no] = today;
      // 다음 갱신 때 다시 훑게 누적 수를 지난번 값으로 둔다(없으면 -1 → 반드시 다름)
      counts[no] = no in prev ? prev[no] : -1;
    }
  }, concurrency);

  const now = new Date().toISOString();
  const had = new Set(existing.map((x) => x.date));
  const ops = [];
  for (const [d, mp] of byDay) {
    const coupons = [...mp].map(([no, v]) => ({ no, issued: v.issued, used: v.used, ...(v.orders && v.orders.length ? { orders: v.orders } : {}) }))
      .sort((a, b) => b.issued - a.issued);
    if (!coupons.length && !had.has(d)) continue;
    ops.push({ updateOne: {
      filter: { date: d },
      update: { $set: { date: d, coupons, issued: coupons.reduce((s, x) => s + x.issued, 0), used: coupons.reduce((s, x) => s + x.used, 0), syncedAt: now } },
      upsert: true,
    } });
  }
  if (ops.length) await col.bulkWrite(ops, { ordered: false });

  await (await store.collection('sync_meta')).updateOne({ _id: META_ID },
    { $set: { counts, info, hiddenSince, missing, coveredFrom, refreshedAt: now, refreshedDate: today } }, { upsert: true });
  return { from, to: today, coupons: all.length, scanned: targets.length, hidden: Object.keys(hiddenSince).length,
    foundFromOrders: [...found.keys()], days: ops.length, failed };
}

// ── 프로모션 이름 → 기간 (전사 프로모션 · 자사몰 행 기준, lib/promoPeriods) ──
const ALIAS = [[/윈터|겨울/g, 'winter'], [/페스타/g, 'festa'], [/크리스마스|성탄/g, 'christ'], [/메리/g, 'merry'],
  [/블랙\s*프라이데이|블프/g, 'blackfriday'], [/블랙/g, 'black'], [/프라이데이/g, 'friday'], [/요기보/g, 'yogibo']];
const STOP = /^(yogibo|프로모션|이벤트|행사|기간|동안|쿠폰|쿠폰들|다운로드|다운|발급|뽑기|쇼핑지원금|할인|전사|온라인|자사몰)$/;
const normName = (s) => String(s || '').toLowerCase().replace(/[^0-9a-z가-힣]/g, '');

async function findPromotion(q) {
  const list = await promoPeriods.listPromos();   // 최신이 앞
  if (!list.length) throw new Error('등록된 전사 프로모션이 없습니다(promo_defs) — 기간(period)으로 물어봐 주세요.');
  const raw = String(q || '');
  const mm = /(\d{1,2})\s*월/.exec(raw);
  const yy = /(20\d{2})\s*년?/.exec(raw);
  let s = raw.toLowerCase().replace(/(\d{1,2})\s*월|20\d{2}\s*년?/g, ' ');
  for (const [re, en] of ALIAS) s = s.replace(re, ` ${en} `);
  const toks = s.split(/[^0-9a-z가-힣]+/).filter((t) => t.length >= 2 && !STOP.test(t));
  let hit = toks.length ? list.filter((p) => toks.some((t) => normName(p.name).includes(t))) : [];
  if (mm) {
    const mon = String(mm[1]).padStart(2, '0');
    hit = (hit.length ? hit : list).filter((p) => p.month.slice(5) === mon && (!yy || p.month.startsWith(yy[1])));
  }
  if (!hit.length) {
    throw new Error(`"${raw}"에 맞는 전사 프로모션을 못 찾았습니다. 최근 등록: ${list.slice(0, 6).map((p) => `${p.name}(${p.start}~${p.end})`).join(' · ')}`);
  }
  return hit[0];
}

const COUPON_ALIAS = [[/무료\s*배송|무배|배송비\s*무료/g, ' 배송비 '],
  [/블랙\s*프라이데이|블프|\bbf\b/g, ' blackfriday ']];   // 쿠폰명이 "[Yogibo Black Friday] …" 처럼 영어
const COUPON_STOP = /^(다운로드|다운|발급|몇장|몇|장|사용|결제|수|건|쿠폰별|알려줘)$/;
const couponMatch = (q) => {
  if (!q) return () => true;
  let s = String(q).toLowerCase();
  for (const [re, to] of COUPON_ALIAS) s = s.replace(re, to);
  const toks = s.split(/[\s/·()\[\]]+/).map(normName).filter((t) => t && !COUPON_STOP.test(t));
  if (!toks.length) return () => true;
  return (no, inf) => {
    const name = normName(inf && inf.name);
    return toks.every((t) => (/^\d{4,}$/.test(t) && String(no).endsWith(t)) || name.includes(t));
  };
};

// 주문번호 → 주문 원장(orders_raw)의 결제 상태·결제 금액
async function orderStatus(ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await (await store.collection('orders_raw')).find({ order_id: { $in: ids } },
    { projection: { _id: 0, order_id: 1, paid: 1, canceled: 1, payment_amount: 1 } }).toArray();
  for (const o of rows) out.set(o.order_id, o);
  return out;
}

/**
 * 기간(또는 프로모션) 동안 받은 쿠폰 — 쿠폰별 받은 장 수·쓴 장 수, 받는 방식별 합계, 날짜별.
 *   promotion 을 주면 그 프로모션 등록 기간을 쓴다(start/end 도 주면 겹치는 구간만).
 */
async function issued({ start, end, label, promotion, coupon } = {}) {
  const today = kstToday();
  let promo = null;
  if (promotion) {
    promo = await findPromotion(promotion);
    start = start && start > promo.start ? start : promo.start;
    end = end && end < promo.end ? end : promo.end;
  }
  if (!start || !end) throw new Error('기간이 필요합니다 — period(예: "12월", "지난주") 또는 promotion(예: "윈터 페스타", "12월 프로모션")을 주세요.');
  const to = end > today ? today : end;
  if (start > to) throw new Error(`아직 시작 전인 기간입니다(${start}~${end}).`);

  const meta = await readMeta();
  if (!meta) throw new Error('쿠폰 발급 저장이 아직 없습니다 — 매일 밤 동기화가 한 번 돈 뒤 조회할 수 있습니다.');
  const info = { ...(meta.info || {}) };
  const match = couponMatch(coupon);
  const col = await store.collection(COLL);
  const docs = await col.find({ date: { $gte: start, $lte: to } }, { projection: { _id: 0 } }).sort({ date: 1 }).toArray();

  const agg = new Map();
  const seen = new Map();   // 기간에 받은 쿠폰 전체(검색어로 못 찾았을 때 이름을 알려 주려고)
  const daily = new Map(daysBetween(start, to).map((d) => [d, { 날짜: d, 받은_장수: 0, 사용_장수: 0 }]));
  for (const doc of docs) {
    const row = daily.get(doc.date);
    for (const x of doc.coupons || []) {
      seen.set(x.no, (seen.get(x.no) || 0) + N(x.issued));
      if (!match(x.no, info[x.no])) continue;
      const a = agg.get(x.no) || { issued: 0, used: 0, live: 0, before: 0, orders: [] };
      a.issued += N(x.issued); a.used += N(x.used);
      if (x.orders) a.orders.push(...x.orders);
      agg.set(x.no, a);
      if (row) { row.받은_장수 += N(x.issued); row.사용_장수 += N(x.used); }
    }
  }

  const notes = [];
  // 오늘이 들어간 기간이면 마지막 저장 뒤에 받은 장 수를 실시간으로 더한다(쿠폰 목록의 누적 발급 수 − 저장 때 누적 수)
  let liveTotal = 0, liveOk = false;
  if (to === today) {
    try {
      const all = await listCoupons();
      liveOk = true;
      const prev = meta.counts || {};
      for (const cp of all) {
        const no = cp.coupon_no;
        const was = (meta.info || {})[no];
        info[no] = infoOf(cp);
        if (prev[no] === -1 || !match(no, info[no])) continue;
        // 주문으로만 찾았던 쿠폰이 목록에 다시 나오면 지난 누적 수를 몰라 차이를 못 낸다 → 다음 저장 때 반영
        if (!(no in prev) && was && was.fromOrders) continue;
        const delta = N(cp.issued_count) - (no in prev ? N(prev[no]) : 0);
        if (delta <= 0) continue;
        const a = agg.get(no) || { issued: 0, used: 0, live: 0, before: 0, orders: [] };
        a.issued += delta; a.live += delta;
        agg.set(no, a);
        liveTotal += delta;
      }
      if (liveTotal && daily.has(today)) daily.get(today).받은_장수 += liveTotal;
      if (liveTotal && meta.refreshedDate !== today) {
        notes.push(`마지막 저장이 ${kst(meta.refreshedAt)}이라 그 뒤 받은 ${liveTotal}장은 날짜를 나누지 못하고 오늘에 넣었습니다.`);
      }
    } catch (e) {
      notes.push(`오늘 실시간 추가분을 못 읽었습니다(${e.message}) — 마지막 저장(${kst(meta.refreshedAt)})까지 숫자입니다.`);
    }
  }

  // 프로모션용 새 쿠폰 = 프로모션 시작 7일 전 ~ 종료 사이에 만든 쿠폰(뽑기·이벤트 쿠폰처럼 그 프로모션에 맞춰 만든 것)
  //   만든 날을 모르는 쿠폰(목록에 한 번도 안 잡혀 주문으로 찾은 쿠폰)은 첫 발급일로 본다
  const madeOn = (no) => info[no] && (info[no].created || info[no].firstIssued);
  const isFresh = (no) => !!(promo && madeOn(no) && madeOn(no) >= addDays(promo.start, -7) && madeOn(no) <= promo.end);
  // 그 쿠폰이 프로모션 시작 전부터 열려 있었으면 시작 전 7일 동안 나간 장 수도 알려 준다(생일·가입처럼 늘 나가는 쿠폰은 빼고)
  if (promo) {
    const pre = await col.find({ date: { $gte: addDays(promo.start, -7), $lte: addDays(promo.start, -1) } }, { projection: { _id: 0 } }).toArray();
    let preTotal = 0;
    for (const doc of pre) for (const x of doc.coupons || []) {
      const a = agg.get(x.no);
      if (a && isFresh(x.no)) { a.before += N(x.issued); preTotal += N(x.issued); }
    }
    if (preTotal) notes.push(`프로모션용 새 쿠폰 중 일부가 시작일(${promo.start}) 전부터 열려 있어 시작 전 7일 동안 ${preTotal}장이 나갔습니다 — 합계에는 넣지 않았고 쿠폰별 '시작_전_7일'에 적었습니다.`);
  }

  if (start < meta.coveredFrom) notes.push(`저장은 ${meta.coveredFrom}부터입니다 — 그 전 발급은 빠져 있습니다.`);
  // 오래된 달은 카페24 에 안 쓴 쿠폰 발급 기록이 안 남아(쓴 것만 남음) 받은 장 수 = 사용 장 수로 나온다(2026-12-14 백필 때 2025-01~2026-02 가 그랬음)
  const busy = docs.filter((d) => N(d.issued) > 0);
  const onlyUsed = busy.filter((d) => N(d.used) === N(d.issued));
  if (busy.length >= 7 && onlyUsed.length >= busy.length * 0.9) {
    notes.push('이 기간은 카페24에 안 쓴 쿠폰의 발급 기록이 남아 있지 않습니다(오래된 미사용 발급 기록이 지워진 것으로 보임) — 받은 장 수가 사용 장 수와 같게 나오며, 실제 받은 장 수는 이보다 많습니다. 받은 장 수·사용률은 말하지 말고 사용 장 수·결제만 말할 것.');
  }
  if (start < addDays(today, -WINDOW_DAYS)) notes.push(`${WINDOW_DAYS}일보다 오래된 날의 사용 장 수는 그때 저장한 숫자입니다(그 뒤 사용은 안 들어감).`);

  const ost = await orderStatus([...new Set([...agg.values()].flatMap((a) => a.orders))]);
  const paidSet = new Map();   // 합계용 — 한 주문에 쿠폰 두 장이면 한 번만
  let unknownOrders = 0;
  const rows = [...agg].filter(([, a]) => a.issued > 0).map(([no, a]) => {
    const inf = info[no] || {};
    let paid = 0, amount = 0, canceled = 0, unpaid = 0, unknown = 0;
    for (const id of new Set(a.orders)) {
      const o = ost.get(id);
      if (!o) { unknown++; continue; }
      if (o.canceled) canceled++;
      else if (!o.paid) unpaid++;
      else { paid++; amount += N(o.payment_amount); paidSet.set(id, N(o.payment_amount)); }
    }
    unknownOrders += unknown;
    const r = {
      쿠폰: inf.name || `(이름 없음 · ${no})`, 쿠폰번호: no, 혜택: inf.benefit || '', 받는_방식: inf.type || '기타',
      받은_장수: a.issued, 사용_장수: a.used, 사용률_pct: pct(a.used, a.issued - a.live),
      결제_완료_주문: paid, 결제_금액: amount,
    };
    if (canceled) r.취소_주문 = canceled;
    if (unpaid) r.입금_전_주문 = unpaid;
    if (unknown) r.주문_확인_전 = unknown;
    if (a.live) r.오늘_실시간_추가 = a.live;
    if (a.before) r.시작_전_7일 = a.before;
    if (inf.stopped) r.발급_중지 = true;
    if (inf.hidden) r.목록에서_빠진_쿠폰 = true;
    if (isFresh(no)) r.프로모션용_새_쿠폰 = true;
    return r;
  }).sort((x, y) => y.받은_장수 - x.받은_장수);

  const byType = {};
  for (const r of rows) {
    const t = byType[r.받는_방식] || (byType[r.받는_방식] = { 쿠폰_수: 0, 받은_장수: 0, 사용_장수: 0 });
    t.쿠폰_수++; t.받은_장수 += r.받은_장수; t.사용_장수 += r.사용_장수;
  }
  const issuedSum = rows.reduce((s, r) => s + r.받은_장수, 0);
  const usedSum = rows.reduce((s, r) => s + r.사용_장수, 0);
  const out = {
    기간: `${start}~${to}${label ? ` (${label})` : ''}${end > today ? ` · 종료 예정 ${end}` : ''}`,
  };
  if (promo) {
    const fresh = rows.filter((r) => r.프로모션용_새_쿠폰);
    const fi = fresh.reduce((t, r) => t + r.받은_장수, 0), fu = fresh.reduce((t, r) => t + r.사용_장수, 0);
    out.프로모션 = {
      이름: promo.name, 등록_기간: `${promo.start}~${promo.end}`, 기준: '전사 프로모션 등록(promo_defs) · 자사몰 행',
      프로모션용_새_쿠폰: { 설명: `프로모션 시작 7일 전(${addDays(promo.start, -7)})부터 종료일 사이에 새로 만든 쿠폰 — 이벤트·뽑기 쿠폰은 여기에 들어간다`,
        쿠폰_수: fresh.length, 받은_장수: fi, 사용_장수: fu, 사용률_pct: pct(fu, fi - fresh.reduce((t, r) => t + (r.오늘_실시간_추가 || 0), 0)) },
    };
  }
  if (coupon) out.쿠폰_검색 = coupon;
  Object.assign(out, {
    기준: '카페24 쿠폰 발급 내역 · 발급일(한국 시간) 기준 · 자사몰 회원이 받은 장 수. 사용_장수 = 이 기간에 받은 쿠폰 중 지금까지 주문에 쓴 장 수(사용일 기준 아님).',
    // 답변에 '몇 시 기준'을 말할 때 이 값을 쓰게 한다 — 받은 장 수는 조회 시각까지 실시간, 사용 장 수만 저장 시각 기준
    기준_시각: liveOk
      ? `${kst(new Date().toISOString())} 조회 — 받은 장 수는 지금까지(실시간), 사용 장 수는 ${kst(meta.refreshedAt)} 저장 기준`
      : `${kst(meta.refreshedAt)} 저장 기준`,
    합계: { 받은_장수: issuedSum, 사용_장수: usedSum, 사용률_pct: pct(usedSum, issuedSum - liveTotal), 쿠폰_수: rows.length,
      결제_완료_주문: paidSet.size, 결제_금액: [...paidSet.values()].reduce((t, v) => t + v, 0) },
    받는_방식별: byType,
    쿠폰별: rows,
  });
  if (daily.size <= MAX_DAILY) out.날짜별 = [...daily.values()];
  out.읽는_법 = [
    "쿠폰을 말할 때는 '쿠폰' 필드의 카페24 등록 쿠폰명을 그대로 쓴다 — 줄이거나 바꿔 부르지 말 것(예: '[신규 가입 웰컴 쿠폰팩] 20만원 이상 구매 시 10,000원 추가 할인 쿠폰'). 번호 끝자리는 괄호로 덧붙여도 된다.",
    "'고객 다운로드' = 고객이 직접 받은 쿠폰(이벤트·뽑기 쿠폰 등). '조건 자동 발급' = 생일·가입·구매감사처럼 조건이 맞으면 자동으로 나가는 쿠폰.",
    "프로모션으로 물었으면 '프로모션.프로모션용_새_쿠폰'(그 프로모션에 맞춰 만든 쿠폰)을 먼저 말하고, 평소에도 나가는 생일·가입 쿠폰은 따로 구분해 말할 것.",
    '장 수 기준이라 한 사람이 여러 장 받을 수 있는 쿠폰(예: 무료배송)은 받은 사람 수보다 많습니다.',
    '사용률은 실시간 추가분(아직 사용 여부를 모름)을 빼고 계산했습니다.',
    '결제_완료_주문·결제_금액 = 그 쿠폰을 쓴 주문 중 결제가 끝나고 취소되지 않은 주문 수와 그 주문의 실제 결제 금액(주문 전체·배송비 포함). 사용_장수와 다르면 취소·입금 전 주문이 있다는 뜻이다.',
    '한 주문에 쿠폰을 두 장 쓰면(예: 무료배송 + 할인 쿠폰) 두 쿠폰 모두에 잡힌다 — 쿠폰별 결제 금액을 더하지 말고 합계의 값(주문 중복 제외)을 쓸 것. 쿠폰별 할인액은 카페24가 주문 단위로만 줘서 나누지 않는다.',
  ];
  if (rows.some((r) => r.목록에서_빠진_쿠폰)) {
    out.읽는_법.push("'목록에서_빠진_쿠폰' = 사용 기간이 끝났거나 삭제돼 카페24 쿠폰 목록에는 더 안 보이는 쿠폰 — 발급 내역은 그대로 읽어 넣었으니 다른 쿠폰과 똑같이 세면 된다. " +
      "받는_방식이 '알 수 없음'이면 목록에 한 번도 안 잡혀 그 쿠폰을 쓴 주문의 쿠폰번호로 찾은 쿠폰이다(받는 방식·만든 날을 모름, 혜택은 주문에 적용된 할인으로 짐작).");
  }
  if (coupon && !rows.length) {
    out.안내 = `"${coupon}"에 맞는 쿠폰이 이 기간에 없습니다. 이 기간에 나간 쿠폰: ` +
      [...seen].sort((x, y) => y[1] - x[1]).slice(0, 15).map(([no]) => `${(info[no] && info[no].name) || no}(…${String(no).slice(-4)})`).join(' · ');
  }
  if (unknownOrders) {
    const om = await (await store.collection('sync_meta')).findOne({ _id: 'orders_meta' }).catch(() => null);
    notes.push(`쓴 쿠폰 중 ${unknownOrders}건은 주문 자료가 아직 안 들어와(마지막 주문 적재 ${kst(om && om.syncedAt)}) 결제 여부를 못 봤습니다.`);
  }
  if (notes.length) out.주의 = notes;
  return out;
}

module.exports = { COLL, refresh, issued, findPromotion };
