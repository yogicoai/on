'use strict';

/**
 * 오프라인 좌수(Y리그 실적좌수 = 상담 인원) — 물어본 기간 그대로 집계(MCP offline_jwasu).
 *   원본: yogibo.offline_jwasu — 매장에서 입력한 날짜·매장·매니저별 좌수 한 줄씩(2025-01-01부터).
 *
 *   ⚠️ offorder 좌수 API(/api/jwasu/dashboard)는 끝날(date)만 보고 "그달 1일~끝날 누적"을 준다 — 시작일은 무시(2026-11-27 확인).
 *      11/10~11/12 를 물으면 11/1~11/12(1,213좌)가 오고 실제는 193좌, 10/20~11/5 는 11/1~11/5 만 온다.
 *      그래서 여기서는 DB 를 바로 읽는다. 달 전체 합계는 API 와 같다(2025-01~2026-11 23개월 확인).
 *
 *   매장 = 기록에 적힌 매장이 기본.
 *     ① (매장, 이름)이 매니저 명단(jwasu_managers)에 있으면 명단의 매장 — 매장 이름은 글자 구성으로 비교("대구신세계" = "신세계대구")
 *     ② 명단에 있는 매장이면 사람이 명단에 없어도 그 매장 그대로(다른 매장 사람이 도운 날, 옮기기 전 기록)
 *     ③ 명단에 없는 옛 매장 이름이면 그 매장에 기록이 있는 사람들 대부분이 지금 속한 매장으로("더현대 서울 현대" → "더현대서울")
 *     ④ 그래도 없으면 기록의 매장. 글자 순서만 다른 이름은 한 매장("판교 현대" = "현대판교").
 *     API 는 ①을 공백만 지우고 비교하고 못 찾으면 이름만으로 명단 매장에 넣는다 — 그래서 예전 달은 매장별 합계가 API 와 조금 다를 수 있다
 *     (예: 2026-01 NC강남에 적힌 213좌를 API 는 그 사람의 명단 매장인 신세계본점으로, 2025-12 롯데안산에 적힌 78좌를 현대울산으로 넣음). 사람별 좌수는 같다.
 *   목표 좌수 = 그달 매니저 목표(jwasu_monthly_targets, 기록에 적힌 매장 + 이름) → 기록의 목표 → 명단의 목표(API 와 같은 순서).
 *     그달 목표 표에 같은 사람이 두 줄(0 줄 포함)이면 0보다 큰 줄(2025-06 현대무역센터 등 — API 는 0 줄이 덮어써 0 으로 보임).
 *     매장 목표 = 매니저 목표 합(일일 메일 · 오늘 챙길 것과 같음).
 *     목표는 월 단위라 그달 1일부터 본 기간에만 달성률을 붙인다 — 일주일 좌수를 월 목표로 나누면 낮게 보여 오해한다.
 */

const store = require('./store');

const N = (v) => (Number.isFinite(+v) ? +v : 0);
const norm = (s) => String(s || '').replace(/\s+/g, '');
const canon = (s) => [...norm(s)].sort().join(''); // 글자 구성 — 순서·띄어쓰기만 다른 매장 이름을 같은 매장으로
const pct = (a, b) => (b > 0 ? +((a / b) * 100).toFixed(1) : null);
const avg = (a, n) => (n > 0 ? +(a / n).toFixed(1) : 0);
const WD = ['일', '월', '화', '수', '목', '금', '토'];
const FIRST_DATE = '2025-01-01';
const MAX_DAILY = 62;                          // 이보다 길면 일별 대신 월별(응답 크기)
const PLACEHOLDER = 'system_store_placeholder'; // 목표 표의 매장 자리표시 줄(목표 없음)

const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
function addDays(d, n) { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
const weekday = (d) => WD[new Date(`${d}T00:00:00Z`).getUTCDay()];
function daysBetween(s, e) { const out = []; for (let d = s; d <= e; d = addDays(d, 1)) out.push(d); return out; }
function monthsBetween(s, e) {
  const out = [];
  let y = +s.slice(0, 4), m = +s.slice(5, 7);
  const ey = +e.slice(0, 4), em = +e.slice(5, 7);
  while (y < ey || (y === ey && m <= em)) { out.push(`${y}-${String(m).padStart(2, '0')}`); if (++m > 12) { m = 1; y++; } }
  return out;
}

// 매니저 명단 + 옛 매장 이름 → 지금 매장. 명단·옛 기록은 자주 안 바뀌어 10분 기억한다.
let masterCache = null;
async function loadMaster() {
  if (masterCache && Date.now() - masterCache.at < 10 * 60e3) return masterCache.v;
  const [mcol, jcol] = await Promise.all([store.namedCollection('yogibo', 'jwasu_managers'), store.namedCollection('yogibo', 'offline_jwasu')]);
  const [rows, pairs] = await Promise.all([
    mcol.find({}, { projection: { storeName: 1, managerName: 1, role: 1, targetCount: 1 } }).toArray(),
    jcol.aggregate([{ $group: { _id: { s: '$storeName', m: '$managerName' } } }]).toArray(),
  ]);
  const byKey = {}, byName = {}, stores = new Map();
  for (const s of rows) {
    byKey[`${canon(s.storeName)}_${norm(s.managerName)}`] = s;
    (byName[norm(s.managerName)] = byName[norm(s.managerName)] || new Set()).add(canon(s.storeName));
    stores.set(canon(s.storeName), String(s.storeName).trim());
  }
  // ③ 명단에 없는 매장 이름 — 그 이름으로 기록한 사람들이 명단에서 속한 매장을 세어 가장 많은 곳(동점이면 옮기지 않음)
  const votes = {};
  for (const p of pairs) {
    const sc = canon(p._id.s);
    if (stores.has(sc)) continue;
    for (const to of byName[norm(p._id.m)] || []) { const v = (votes[sc] = votes[sc] || {}); v[to] = (v[to] || 0) + 1; }
  }
  const renamed = new Map();
  for (const [sc, v] of Object.entries(votes)) {
    const top = Object.entries(v).sort((a, b) => b[1] - a[1]);
    if (top.length === 1 || top[0][1] > top[1][1]) renamed.set(sc, top[0][0]);
  }
  const v = { byKey, stores, renamed };
  masterCache = { at: Date.now(), v };
  return v;
}

// 기록(또는 목표) 한 줄 → { sid: 매장(글자 구성), info: 명단 줄 }
function attribute(rec, master) {
  const nm = norm(rec.managerName || '미지정');
  const sc = canon(rec.storeName);
  const info = master.byKey[`${sc}_${nm}`];
  if (info) return { sid: sc, info };                              // ①
  if (master.stores.has(sc)) return { sid: sc, info: null };       // ②
  const to = master.renamed.get(sc);
  if (to) return { sid: to, info: master.byKey[`${to}_${nm}`] || null }; // ③
  return { sid: sc, info: null };                                  // ④
}

/**
 * start~end 좌수. opts.store(매장명 일부)·opts.manager(이름 일부)로 거른다.
 *   일별은 62일까지(전체면 매장별, store 지정 시 매니저별로 나눔), 더 길면 월별.
 */
async function stats(start, end, { store: storeQ, manager: mgrQ } = {}) {
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  if (!ok(start) || !ok(end) || start > end) throw new Error('기간이 올바르지 않습니다 — YYYY-MM-DD, 시작일 ≤ 끝날');
  const today = kstToday();
  const to = end > today ? today : end;
  const from = start < FIRST_DATE ? FIRST_DATE : start;
  if (from > to) throw new Error(`좌수 기록이 없는 기간입니다(기록은 ${FIRST_DATE}부터 오늘 ${today}까지)`);

  const months = monthsBetween(from, to);
  const [jcol, tcol, master] = await Promise.all([
    store.namedCollection('yogibo', 'offline_jwasu'), store.namedCollection('yogibo', 'jwasu_monthly_targets'), loadMaster(),
  ]);
  const [recs, trows] = await Promise.all([
    jcol.find({ date: { $gte: from, $lte: to } },
      { projection: { _id: 0, date: 1, storeName: 1, managerName: 1, role: 1, count: 1, targetCount: 1 } }).toArray(),
    tcol.find({ month: { $in: months } }, { projection: { _id: 0, month: 1, storeName: 1, managerName: 1, targetCount: 1 } }).toArray(),
  ]);

  // 매장 이름 — 명단 이름, 명단에 없는 매장은 기록에서 가장 최근 이름
  const seen = new Map();
  const see = (sid, raw, date) => { if (!master.stores.has(sid)) { const c = seen.get(sid); if (!c || date > c.last) seen.set(sid, { name: String(raw || '(미상)').trim(), last: date }); } return sid; };
  const storeName = (sid) => master.stores.get(sid) || (seen.get(sid) || {}).name || '(미상)';

  const sq = norm(storeQ), mq = norm(mgrQ);
  const keep = (sid, mg) => (!sq || norm(storeName(sid)).includes(sq)) && (!mq || norm(mg).includes(mq));
  const split = mq ? null : sq ? '매니저별' : '매장별'; // 일별·월별을 무엇으로 나눌지

  // 그달 목표 표 — month → (적힌 매장 글자 구성 + 이름) → 목표. 같은 사람 두 줄이면 0보다 큰 값 중 큰 값.
  //   목표는 매장과 이름이 함께 맞을 때만 쓴다 — 이름만 같으면 동명이인·매장 이동일 수 있다.
  const tRaw = {};
  for (const t of trows) {
    if (!t.managerName || t.managerName === PLACEHOLDER || !(N(t.targetCount) > 0)) continue;
    const key = `${canon(t.storeName)}_${norm(t.managerName)}`;
    const m = (tRaw[t.month] = tRaw[t.month] || {});
    if (!m[key] || N(t.targetCount) > m[key].targetCount) m[key] = { targetCount: N(t.targetCount), storeName: t.storeName, 매니저: String(t.managerName).trim() };
  }

  // 매니저별 합계(+ 월별) · 날짜별 합계(+ 나눔)
  const mgr = new Map();
  const day = new Map();
  const newMgr = (key, sid, 매니저, 역할, info) => ({ key, sid, 매니저, 역할, 좌수: 0, 월: {}, 기록매장: {}, 기록목표: {}, 표목표: {}, info });
  for (const r of recs) {
    const a = attribute(r, master);
    const sid = see(a.sid, r.storeName, r.date);
    const name = String(r.managerName || '미지정').trim();
    if (!keep(sid, name)) continue;
    const key = `${sid}_${norm(name)}`, ym = r.date.slice(0, 7), cnt = N(r.count);
    let m = mgr.get(key);
    if (!m) { m = newMgr(key, sid, name, r.role || (a.info && a.info.role) || '', a.info); mgr.set(key, m); }
    m.좌수 += cnt;
    m.월[ym] = (m.월[ym] || 0) + cnt;
    (m.기록매장[ym] = m.기록매장[ym] || new Set()).add(canon(r.storeName));
    if (N(r.targetCount) > 0) m.기록목표[ym] = Math.max(m.기록목표[ym] || 0, N(r.targetCount));
    const d = day.get(r.date) || { 좌수: 0, by: {} };
    d.좌수 += cnt;
    if (split) { const k = split === '매니저별' ? name : sid; d.by[k] = (d.by[k] || 0) + cnt; }
    day.set(r.date, d);
  }
  // 그달 목표는 있는데 그달 좌수 기록이 없는 매니저도 0좌로 넣는다(입력 누락 · 미근무 확인용)
  for (const ym of months) {
    for (const t of Object.values(tRaw[ym] || {})) {
      const a = attribute({ storeName: t.storeName, managerName: t.매니저 }, master);
      const sid = see(a.sid, t.storeName, `${ym}-01`);
      if (!keep(sid, t.매니저)) continue;
      const key = `${sid}_${norm(t.매니저)}`;
      const m = mgr.get(key);
      if (m && ym in m.월) continue; // 그달 기록이 있으면 아래 목표 찾기에서 같은 표를 본다
      const x = m || newMgr(key, sid, t.매니저, (a.info && a.info.role) || '', a.info);
      x.표목표[ym] = Math.max(x.표목표[ym] || 0, t.targetCount);
      mgr.set(key, x);
    }
  }

  // 목표 — 그달 목표 표(기록에 적힌 매장·귀속 매장 + 이름) → 기록의 목표 → 명단의 목표
  const monthTarget = (m, ym) => {
    let best = m.표목표[ym] || 0;
    for (const rs of new Set([...(m.기록매장[ym] || []), m.sid])) {
      const t = tRaw[ym] && tRaw[ym][`${rs}_${norm(m.매니저)}`];
      if (t && t.targetCount > best) best = t.targetCount;
    }
    if (best > 0) return best;
    if (m.기록목표[ym] > 0) return m.기록목표[ym];
    return m.info && N(m.info.targetCount) > 0 ? N(m.info.targetCount) : 0;
  };
  // 월마다 이 기간이 그달 1일부터 시작하는지(그래야 달성률을 붙인다)
  const fromFirst = (ym) => (ym === months[0] ? from === `${ym}-01` : true);
  const oneMonth = months.length === 1 && fromFirst(months[0]);

  const days = daysBetween(from, to);
  // 0좌 매니저는 기간 마지막 달에 기록이나 목표가 있을 때만 남긴다(긴 기간에서 예전 목표 표에만 있는 사람 · 매장이 끼지 않게)
  const lastYm = months[months.length - 1];
  const list = [...mgr.values()].filter((m) => m.좌수 > 0 || lastYm in m.월 || m.표목표[lastYm]);
  const total = list.reduce((s, m) => s + m.좌수, 0);
  const label = (k) => (split === '매장별' ? storeName(k) : k);
  const sortedBy = (by) => Object.fromEntries(Object.entries(by).map(([k, v]) => [label(k), v]).sort((a, b) => b[1] - a[1]));

  // 매장별
  const st = new Map();
  for (const m of list) {
    const s = st.get(m.sid) || { 매장: storeName(m.sid), 좌수: 0, 매니저수: 0, 목표좌수: 0 };
    s.좌수 += m.좌수;
    if (m.좌수 > 0) s.매니저수++;
    if (oneMonth) s.목표좌수 += monthTarget(m, months[0]);
    st.set(m.sid, s);
  }
  const 매장별 = [...st.values()].sort((a, b) => b.좌수 - a.좌수).map((s) => ({
    매장: s.매장, 좌수: s.좌수, 비중_pct: pct(s.좌수, total) || 0, 하루평균: avg(s.좌수, days.length), 매니저수: s.매니저수,
    ...(oneMonth ? { 목표좌수: s.목표좌수, 달성률_pct: pct(s.좌수, s.목표좌수) } : {}),
  }));

  // 매니저 전원
  const 매니저별 = list.map((m) => ({ m, 매장: storeName(m.sid) }))
    .sort((a, b) => b.m.좌수 - a.m.좌수 || a.매장.localeCompare(b.매장))
    .map(({ m, 매장 }) => {
      const tg = oneMonth ? monthTarget(m, months[0]) : 0;
      return { 매장, 매니저: m.매니저, 역할: m.역할, 좌수: m.좌수, ...(oneMonth ? { 목표좌수: tg, 달성률_pct: pct(m.좌수, tg) } : {}) };
    });

  const out = {
    start: from, end: to,
    기준: '좌수 = Y리그 실적좌수(상담 인원) — 매장에서 입력한 날짜별 좌수를 물어본 기간 그대로 합산(원본 yogibo.offline_jwasu). 매장은 기록에 적힌 매장(옛 매장 이름은 지금 이름으로).',
    ...(storeQ || mgrQ ? { 필터: { ...(storeQ ? { 매장: storeQ } : {}), ...(mgrQ ? { 매니저: mgrQ } : {}) } } : {}),
    합계: {
      좌수: total, 일수: days.length, 하루평균: avg(total, days.length), 매장수: 매장별.filter((s) => s.좌수 > 0).length,
      좌수있는_매니저: 매니저별.filter((m) => m.좌수 > 0).length,
      ...(oneMonth ? (() => { const tg = 매장별.reduce((a, s) => a + s.목표좌수, 0); return { 목표좌수: tg, 달성률_pct: pct(total, tg) }; })() : {}),
    },
    매장별,
    매니저별,
  };

  if (days.length <= MAX_DAILY) {
    out.일별 = days.map((d) => {
      const x = day.get(d) || { 좌수: 0, by: {} };
      const row = { 날짜: d, 요일: weekday(d), 좌수: x.좌수 };
      if (split) row[split] = sortedBy(x.by);
      return row;
    });
  }
  if (months.length > 1) {
    out.월별 = months.map((ym) => {
      const inMonth = days.filter((d) => d.startsWith(ym));
      const cnt = list.reduce((s, m) => s + (m.월[ym] || 0), 0);
      const row = { 월: ym, 좌수: cnt, 일수: inMonth.length, 하루평균: avg(cnt, inMonth.length) };
      if (fromFirst(ym)) {
        // 그달 좌수 기록이 있거나(0좌 포함) 그달 목표만 있는 매니저의 목표 합
        const tg = list.filter((m) => ym in m.월 || m.표목표[ym]).reduce((s, m) => s + monthTarget(m, ym), 0);
        row.목표좌수 = tg; row.달성률_pct = pct(cnt, tg);
      }
      if (split) {
        const by = {};
        for (const m of list) { if (!m.월[ym]) continue; const k = split === '매니저별' ? m.매니저 : m.sid; by[k] = (by[k] || 0) + m.월[ym]; }
        row[split] = sortedBy(by);
      }
      return row;
    });
  }

  const notes = [];
  if (start < FIRST_DATE) notes.push(`좌수 기록은 ${FIRST_DATE}부터라 그날부터 셌습니다.`);
  if (end > today) notes.push(`끝날을 오늘(${today})로 맞췄습니다.`);
  if (to === today) notes.push('오늘 좌수는 매장에서 입력 중이라 더 늘어날 수 있습니다.');
  if (days.length > MAX_DAILY) notes.push(`${MAX_DAILY}일이 넘어 일별 대신 월별로 묶었습니다 — 일별이 필요하면 ${MAX_DAILY}일 이내로 나눠 조회하세요.`);
  if (oneMonth) notes.push('목표 좌수는 그달 매니저 목표이고 달 중간이면 달성률은 그날까지 누적 기준입니다. 매장 목표는 매니저 목표 합인데, 매장마다 목표 입력 방식이 달라 실제 매장 목표보다 클 수 있으니 매니저별 달성률을 먼저 보세요.');
  else if (months.length === 1) notes.push('목표 좌수는 월 단위라 그달 1일부터 본 기간에만 달성률을 붙입니다(이 기간은 달 중간부터라 생략).');
  else notes.push('기간이 여러 달이라 목표·달성률은 월별에만 붙였습니다(그달 1일부터 본 달만).');
  notes.push('목표가 있는데 좌수 기록이 없는 매니저는 0좌로 넣었습니다. 공식 Y리그 화면은 일부 수기 보정이 있어 그달은 소폭 다를 수 있습니다.');
  out.주의 = notes;
  return out;
}

module.exports = { stats, attribute, loadMaster, FIRST_DATE };
