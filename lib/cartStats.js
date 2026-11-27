'use strict';

/**
 * 자사몰 장바구니 담긴 수 일별 저장 — 카페24 통계 API(/carts/action)를 하루 한 문서로 DB(cafe24_cart_daily)에 쌓는다.
 *   카페24 통계는 3년치만 보관한다(2026-11-16 확인: 가장 이른 날 = 오늘 − 3년 + 1일, 장바구니·상품 조회·판매·방문 모두 같음).
 *   하루가 지날 때마다 가장 오래된 하루가 사라지므로 저장해 둔다(사용자 요청 2026-11-16). 매일 밤 동기화(lib/dailySync.js)가 최근 며칠을 다시 받는다.
 *
 *   ⚠️ 통계 API는 같은 상품을 두 줄로 줄 때가 많다 — 실제 상품명 줄 + 쇼핑몰 제목("기분 좋은 휴식, Yogibo") 줄.
 *      조회수(count)는 두 줄에 나뉘어 있어 더하고, 담긴 수(add_cart_count)는 두 줄에 똑같이 중복돼 있어 한 번만 센다.
 *      (2026-11-14: 줄을 다 더하면 167, 상품별 한 번만 세면 97 — 62개 상품 모두 담긴 수가 두 줄에 같았다)
 *   담긴 수 = 그날 장바구니에 담긴 횟수(회원·비회원 포함). 지금 장바구니에 남아 있는 수가 아니다.
 *
 *   저장 문서: { date, adds, views, products: [{ no, name, adds, views }], syncedAt }
 *     products 는 그날 담긴 기록이 있는 상품만(2026-11-18 용량 정리 — 조회만 된 상품까지 두면 약 3배). views 는 그날 전체 상품 조회수 합계.
 */

const c = require('./cafe24');
const store = require('./store');

const COLL = 'cafe24_cart_daily';
const N = (v) => Number(v) || 0;
const SITE_TITLE = /기분 좋은 휴식/;

// 개별 결제용 상품명에는 고객 이름이 들어 있다("고객결제(○○○ 님)" 꼴) — MCP 로 나가지 않게 이름 부분을 지운다.
const scrubName = (s) => String(s || '').replace(/\(\s*[가-힣A-Za-z○*]{1,5}\s*님\s*\)/g, '(고객)');

// 상품번호 → 상품명(Admin API). 통계 API 의 product_name 은 쇼핑몰 제목으로 오는 경우가 많아 이걸로 바꾼다.
async function productNames(nos) {
  const out = {};
  const list = [...new Set(nos.map(String).filter(Boolean))];
  for (let i = 0; i < list.length; i += 100) {
    const pr = await c.adminGet('/products', { product_no: list.slice(i, i + 100).join(','), fields: 'product_no,product_name', limit: 100 }).catch(() => null);
    for (const p of (pr && pr.products) || []) out[String(p.product_no)] = scrubName(p.product_name);
  }
  return out;
}

// /carts/action 행 → 상품별 한 줄(담긴 수는 한 번만, 조회수는 합산)
function dedupe(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const no = String(r.product_no || '');
    if (!no) continue;
    const a = by.get(no) || { no, statName: '', adds: 0, views: 0 };
    a.adds = Math.max(a.adds, N(r.add_cart_count));
    a.views += N(r.count);
    if (!a.statName && r.product_name && !SITE_TITLE.test(r.product_name)) a.statName = scrubName(r.product_name);
    by.set(no, a);
  }
  return [...by.values()];
}

const fetchDay = async (d) => dedupe(await c.caPaginate('/carts/action', { start_date: d, end_date: d }, 'action'));

const pad = (n) => String(n).padStart(2, '0');
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
function addDays(d, n) { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
function daysBetween(s, e) { const out = []; for (let d = s; d <= e; d = addDays(d, 1)) out.push(d); return out; }
// 카페24에서 아직 받을 수 있는 가장 이른 날(오늘 − 3년 + 1일)
function retentionStart() { const t = kstToday(); return addDays(`${Number(t.slice(0, 4)) - 3}-${t.slice(5)}`, 1); }

async function coll() { return store.collection(COLL); }

// start~end 를 하루씩 받아 저장한다. 오늘은 하루가 안 끝나서 넣지 않는다(어제까지).
async function syncDays(start, end, { log = () => {}, concurrency = 3 } = {}) {
  const yesterday = addDays(kstToday(), -1);
  const from = start < retentionStart() ? retentionStart() : start;
  const to = end > yesterday ? yesterday : end;
  if (from > to) return { from, to, saved: 0, failed: [] };
  const col = await coll();
  try { await col.createIndex({ date: 1 }, { unique: true }); } catch (_) {}
  const names = {};
  const failed = [];
  let saved = 0;
  const days = daysBetween(from, to);
  for (let i = 0; i < days.length; i += concurrency) {
    const part = await Promise.all(days.slice(i, i + concurrency).map(async (d) => {
      try { return { d, list: await fetchDay(d) }; } catch (e) { return { d, err: e.message }; }
    }));
    const missing = [...new Set(part.flatMap((p) => (p.list || []).map((x) => x.no)).filter((no) => !(no in names)))];
    if (missing.length) {
      const got = await productNames(missing);
      for (const no of missing) names[no] = got[no] || null; // 못 찾은 상품(삭제 등)은 다시 묻지 않게 null 로 기억
    }
    for (const p of part) {
      if (p.err) { failed.push(`${p.d}: ${p.err}`); continue; }
      // 상품은 그날 담긴 기록이 있는 것만 남긴다(용량 — 조회만 된 상품까지 두면 약 3배). 그날 전체 조회수는 views 에 합계로 둔다.
      const products = p.list.filter((x) => x.adds > 0)
        .map((x) => ({ no: x.no, name: names[x.no] || x.statName || null, adds: x.adds, views: x.views }))
        .sort((a, b) => b.adds - a.adds || b.views - a.views);
      await col.updateOne({ date: p.d }, { $set: {
        date: p.d, adds: products.reduce((s, x) => s + x.adds, 0), views: p.list.reduce((s, x) => s + x.views, 0),
        products, syncedAt: new Date().toISOString(),
      } }, { upsert: true });
      saved++;
    }
    if (days.length > 30 && (i / concurrency) % 30 === 0) log(`  … 장바구니 ${days[Math.min(i + concurrency, days.length) - 1]}까지`);
  }
  return { from, to, saved, failed };
}

// 저장된 날 → Map(date → 문서)
async function readDays(start, end) {
  const col = await coll();
  const docs = await col.find({ date: { $gte: start, $lte: end } }, { projection: { _id: 0 } }).toArray();
  return new Map(docs.map((d) => [d.date, d]));
}

async function coverage() {
  const col = await coll();
  const [first, last, count] = await Promise.all([
    col.find({}, { projection: { date: 1 } }).sort({ date: 1 }).limit(1).toArray(),
    col.find({}, { projection: { date: 1 } }).sort({ date: -1 }).limit(1).toArray(),
    col.countDocuments(),
  ]);
  return { first: first[0] ? first[0].date : null, last: last[0] ? last[0].date : null, days: count };
}

module.exports = { COLL, dedupe, fetchDay, syncDays, readDays, coverage, retentionStart, productNames, scrubName, kstToday, addDays, daysBetween };
