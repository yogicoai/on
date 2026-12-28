'use strict';

/**
 * 자사몰(Cafe24) 주문 세부 상태 — 배송준비중·배송중·배송완료·취소·반품·교환.
 *   상태는 주문이 아니라 상품(item)마다 붙는다(한 주문에서 일부만 반품될 수 있다) → 상품별로 뽑고, 주문은 겹치지 않게 모아서 본다.
 *   상태 이름은 Cafe24 응답의 status_text 를 그대로 쓴다(N20 배송준비중 · N30 배송중 · C40 취소완료 · R00 반품신청 · E40 교환완료 …).
 *   네이버페이로 들어온 취소·반품도 같은 상태값에 반영된다(실제 응답 확인).
 *   ⚠️ fields 로 필요한 칸만 받는다 — 주문자 이름·연락처·주소는 아예 받지 않는다.
 */

const c = require('./cafe24');

const DAY_MS = 86400000;
const CHUNK_DAYS = 30;
const LIST_FIELDS = 'order_id,order_date,paid,canceled,items';
const ONE_FIELDS = 'order_id,order_date,member_id,paid,canceled,first_order,payment_amount,actual_order_amount,items';
// 저장할 날짜 — 값이 있는 것만 남긴다
const DATES = ['shipped_date', 'delivered_date', 'cancel_request_date', 'cancel_date', 'return_request_date', 'return_collected_date',
  'return_confirmed_date', 'exchange_request_date', 'exchange_date', 'refund_date'];
// 진행 중이거나 끝난 취소·반품·교환에서 보여 줄 날짜 (상태 코드 첫 글자별)
const CLAIM_DATES = {
  C: [['취소신청일', 'cancel_request_date'], ['취소일', 'cancel_date'], ['환불일', 'refund_date']],
  R: [['반품신청일', 'return_request_date'], ['수거완료일', 'return_collected_date'], ['환불일', 'refund_date']],
  E: [['교환신청일', 'exchange_request_date'], ['교환완료일', 'exchange_date']],
};

// '2026-12-24T15:50:45+09:00' → '2026-12-24 15:50'
const kst = (v) => String(v || '').slice(0, 16).replace('T', ' ');

// Cafe24 주문 → orders_raw 에 넣을 상태 필드
function statusFields(order) {
  const items = (order.items || []).map((i) => {
    const out = { product_no: i.product_no != null ? String(i.product_no) : '', quantity: Number(i.quantity) || 0, code: i.order_status || '', text: i.status_text || '' };
    for (const k of DATES) if (i[k]) out[k] = i[k];
    return out;
  });
  return { status: [...new Set(items.map((i) => i.text).filter(Boolean))], status_items: items, statusAt: new Date().toISOString() };
}

// 취소·반품·교환 진행 날짜 — 없으면 null
function claimProgress(statusItems) {
  const out = {};
  for (const i of statusItems || []) {
    for (const [label, key] of CLAIM_DATES[String(i.code || '')[0]] || []) if (i[key] && !out[label]) out[label] = kst(i[key]);
  }
  return Object.keys(out).length ? out : null;
}

// 송장 — 출고 전이면 null (상품마다 송장이 다르면 모두 적는다)
function delivery(order) {
  const sent = (order.items || []).filter((i) => i.tracking_no);
  if (!sent.length) return null;
  const uniq = (key) => [...new Set(sent.map((i) => i[key]).filter(Boolean))].join(', ');
  return { 택배사: uniq('shipping_company_name'), 송장번호: uniq('tracking_no'), 발송일: kst(sent[0].shipped_date), 배송완료일: kst(sent[0].delivered_date) };
}

// 주문 1건 실시간 조회
async function fetchOne(orderId) {
  const j = await c.adminGet('/orders/' + orderId, { shop_no: 1, embed: 'items', fields: ONE_FIELDS });
  return j.order;
}

// 주문일 [start,end] 실시간 조회 — 90일이 약 2초(30일씩 나눠 동시에)
async function fetchRange(start, end) {
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  const last = Date.parse(end + 'T00:00:00Z'), parts = [];
  for (let s = Date.parse(start + 'T00:00:00Z'); s <= last; s += CHUNK_DAYS * DAY_MS) {
    const e = Math.min(s + (CHUNK_DAYS - 1) * DAY_MS, last);
    parts.push(c.adminPaginate('/orders',
      { shop_no: 1, start_date: iso(s), end_date: iso(e), date_type: 'order_date', embed: 'items', fields: LIST_FIELDS },
      'orders', { limit: 500, maxPages: 50 }));
  }
  return (await Promise.all(parts)).flat();
}

// 상태별 주문 수 — rows: [{ status:[…], status_items:[…] }]. 배송 → 취소 → 반품 → 교환 순으로 정렬.
function countByStatus(rows) {
  const by = new Map(); let mixed = 0;
  for (const r of rows) {
    const list = r.status || [];
    if (list.length > 1) mixed++;
    for (const text of list) {
      const code = ((r.status_items || []).find((i) => i.text === text) || {}).code || '';
      const cur = by.get(text) || { n: 0, code };
      cur.n++; by.set(text, cur);
    }
  }
  const rank = (code) => 'NCRE'.indexOf(code[0] || 'N') * 100 + (Number(code.slice(1)) || 0);
  const counts = Object.fromEntries([...by].sort((a, b) => rank(a[1].code) - rank(b[1].code)).map(([text, v]) => [text, v.n]));
  return { counts, mixed };
}

module.exports = { statusFields, claimProgress, delivery, fetchOne, fetchRange, countByStatus };
