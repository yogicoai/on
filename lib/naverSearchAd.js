'use strict';

/**
 * 네이버 검색광고 API — 조회 전용(GET 만). 캠페인·광고그룹·키워드·쇼핑 상품별 성과, 비즈머니, 키워드 검색량.
 *   환경변수: NAVER_AD_API_KEY(액세스라이선스) · NAVER_AD_SECRET_KEY(비밀키) · NAVER_AD_CUSTOMER_ID
 *   ⚠️ 입찰가·예산·ON/OFF 를 바꾸는 호출은 넣지 않는다.
 *   · /stats 는 ids 100개까지 묶으면 기간 합산값을 준다. 한 번에 92일 이내만 → 길면 나눠 합친다.
 *   · 일부 조회가 실패하면 0원으로 숨기지 않고 "조회실패"에 건수를 남긴다.
 *   · 매체별 하루 합계(adboard)는 lib/adEfficiency — 같은 광고비라 더하면 안 된다.
 */

const crypto = require('crypto');
require('./env').loadEnv();

const BASE = 'https://api.searchad.naver.com';
const FIELDS = JSON.stringify(['impCnt', 'clkCnt', 'salesAmt', 'ccnt', 'convAmt', 'avgRnk']);
const TYPES = { WEB_SITE: '파워링크', SHOPPING: '쇼핑검색', BRAND_SEARCH: '브랜드검색', POWER_CONTENTS: '파워컨텐츠', PLACE: '플레이스' };
const STATUS = { ELIGIBLE: '노출가능', PAUSED: '중지' };
const MAX_DAYS = 90;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const N = (v) => +v || 0;

async function get(uri, query) {
  const env = process.env;
  const miss = ['NAVER_AD_API_KEY', 'NAVER_AD_SECRET_KEY', 'NAVER_AD_CUSTOMER_ID'].filter((k) => !String(env[k] || '').trim());
  if (miss.length) throw new Error(`네이버 검색광고 환경변수 없음: ${miss.join(', ')} — MCP 서버에 등록 후 재배포 필요`);
  for (let i = 0; ; i++) {
    const ts = String(Date.now());
    const sig = crypto.createHmac('sha256', env.NAVER_AD_SECRET_KEY.trim()).update(`${ts}.GET.${uri}`).digest('base64');
    const res = await fetch(BASE + uri + (query ? '?' + new URLSearchParams(query) : ''), {
      headers: { 'X-Timestamp': ts, 'X-API-KEY': env.NAVER_AD_API_KEY.trim(), 'X-Customer': env.NAVER_AD_CUSTOMER_ID.trim(), 'X-Signature': sig },
      signal: AbortSignal.timeout(20000),
    });
    if ((res.status === 429 || res.status === 503) && i < 3) { await sleep(400 * (i + 1) ** 2); continue; }
    const text = await res.text();
    let data; try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok) throw new Error(`네이버 검색광고 API ${res.status} ${uri}${data && (data.message || data.title) ? ' — ' + (data.message || data.title) : ''}`);
    return data;
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } }));
  return out;
}

const shift = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
const kstToday = () => new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
function chunks(start, end) {
  const out = [];
  for (let s = start; s <= end; s = shift(s, MAX_DAYS)) { const e = shift(s, MAX_DAYS - 1); out.push([s, e < end ? e : end]); }
  return out;
}

const zero = () => ({ imp: 0, clk: 0, cost: 0, conv: 0, value: 0, rank: 0 });
function add(a, m) {
  a.imp += N(m.impCnt); a.clk += N(m.clkCnt); a.cost += N(m.salesAmt); a.conv += N(m.ccnt); a.value += N(m.convAmt);
  a.rank += N(m.avgRnk) * N(m.impCnt); // 평균순위는 노출수로 가중
  return a;
}
const merge = (a, b) => { for (const k of Object.keys(a)) a[k] += b[k]; return a; };
const view = (a) => ({
  광고비: Math.round(a.cost), 노출: a.imp, 클릭: a.clk, 전환수: a.conv, 전환매출: Math.round(a.value),
  ROAS: a.cost ? Math.round((a.value / a.cost) * 100) + '%' : null,
  CTR: a.imp ? +((a.clk / a.imp) * 100).toFixed(2) + '%' : null, CPC: a.clk ? Math.round(a.cost / a.clk) : null,
  평균순위: a.imp && a.rank ? +(a.rank / a.imp).toFixed(1) : null,
});

// id 목록의 기간 합산 성과 → { by: Map(id→합계), failed: 실패한 id 수 }
async function statsFor(ids, start, end) {
  const jobs = [];
  for (const [since, until] of chunks(start, end)) for (let i = 0; i < ids.length; i += 100) jobs.push({ ids: ids.slice(i, i + 100), since, until });
  const by = new Map(); const bad = new Set(); let err = '';
  await mapLimit(jobs, 5, async (j) => {
    try {
      const r = await get('/stats', { ids: j.ids.join(','), fields: FIELDS, timeRange: JSON.stringify({ since: j.since, until: j.until }) });
      for (const m of (r && r.data) || []) by.set(m.id, add(by.get(m.id) || zero(), m));
    } catch (e) { j.ids.forEach((x) => bad.add(x)); err = e.message; }
  });
  if (jobs.length && bad.size === ids.length) throw new Error(err);
  return { by, failed: bad.size };
}

const typeName = (c) => TYPES[c.campaignTp] || c.campaignTp;
async function campaigns(q) {
  const all = await get('/ncc/campaigns');
  const k = String(q || '').replace(/\s+/g, '').toLowerCase();
  return k ? all.filter((c) => (c.name + typeName(c)).replace(/\s+/g, '').toLowerCase().includes(k)) : all;
}

// 캠페인들의 하위 목록(광고그룹 → 키워드/소재). 실패 건수를 함께 돌려준다.
async function children(camps, leaf) {
  let failed = 0;
  const list = async (uri, query) => { try { return (await get(uri, query)) || []; } catch (_) { failed++; return []; } };
  const groups = (await mapLimit(camps, 5, async (c) => (await list('/ncc/adgroups', { nccCampaignId: c.nccCampaignId })).map((g) => ({ ...g, camp: c })))).flat();
  if (!leaf) return { groups, items: [], failed };
  const items = (await mapLimit(groups, 5, async (g) => (await list('/ncc/' + leaf, { nccAdgroupId: g.nccAdgroupId })).map((x) => ({ ...x, group: g })))).flat();
  return { groups, items, failed };
}

const NOTE = '네이버 검색광고 API 실시간 조회(네이버 집계). 전환수에는 구매 외에 장바구니 등 다른 전환도 들어간다. 전환매출은 실제 매출(이카운트·Cafe24)과 다른 집계라 더하지 말 것. ' +
  'ad_efficiency 의 네이버 광고비와 겹치므로 합산 금지. ADVoost·GFA 등 디스플레이 광고는 여기에 없다. ' +
  '브랜드검색은 기간 정액 계약이라 광고비가 0원으로 나온다 — 브랜드검색이 섞인 합계 ROAS 는 실제보다 높으니 유형별로 볼 것.';

async function performance({ mode = 'campaigns', start, end, campaign, query, sort = 'cost', limit = 30 }) {
  const today = kstToday();
  if (end > today) end = today;
  if (start > end) throw new Error('기간이 올바르지 않습니다.');
  const camps = await campaigns(campaign);
  if (!camps.length) return { 안내: `"${campaign}" 이 들어간 캠페인이 없습니다. mode=campaigns 로 이름을 확인하세요.` };
  const head = { 기간: `${start} ~ ${end}`, ...(campaign ? { 캠페인조건: campaign } : {}) };
  const tail = (failed) => ({ ...(failed ? { 조회실패: `${failed}건 — 합계가 실제보다 작을 수 있음` } : {}), ...(end === today ? { 오늘포함: '오늘 수치는 아직 집계 중' } : {}), 주의: NOTE });

  if (mode === 'daily') { // 일별은 id 하나씩만 준다
    const days = new Map(); let failed = 0, err = '';
    const jobs = camps.flatMap((c) => chunks(start, end).map((r) => [c, r]));
    await mapLimit(jobs, 5, async ([c, [since, until]]) => {
      try {
        const r = await get('/stats', { id: c.nccCampaignId, fields: FIELDS, timeRange: JSON.stringify({ since, until }), timeIncrement: '1' });
        for (const m of (r && r.data) || []) days.set(m.dateStart, add(days.get(m.dateStart) || zero(), m));
      } catch (e) { failed++; err = e.message; }
    });
    if (failed === jobs.length) throw new Error(err);
    const rows = [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return { ...head, 합계: view(rows.reduce((t, [, v]) => merge(t, v), zero())), 일별: rows.map(([d, v]) => ({ 날짜: d, ...view(v) })), ...tail(failed) };
  }

  const cs = await statsFor(camps.map((c) => c.nccCampaignId), start, end);
  const total = [...cs.by.values()].reduce((t, v) => merge(t, v), zero());
  let rows, failed = cs.failed, extra = {};
  if (mode === 'campaigns') {
    const types = {};
    for (const c of camps) { const v = cs.by.get(c.nccCampaignId); if (v) merge(types[typeName(c)] = types[typeName(c)] || zero(), v); }
    extra = { 유형별: Object.fromEntries(Object.entries(types).map(([k, v]) => [k, view(v)])) };
    rows = camps.map((c) => ({ label: { 캠페인: c.name, 유형: typeName(c), 상태: STATUS[c.status] || c.status, 하루예산: c.useDailyBudget ? c.dailyBudget : '제한없음' }, v: cs.by.get(c.nccCampaignId) }));
  } else {
    // 노출이 있던 캠페인만 내려간다. 키워드는 쇼핑검색에 없고, 상품은 쇼핑검색에만 있다.
    const want = camps.filter((c) => (cs.by.get(c.nccCampaignId) || zero()).imp > 0 && (mode !== 'keywords' || c.campaignTp !== 'SHOPPING') && (mode !== 'products' || c.campaignTp === 'SHOPPING'));
    const ch = await children(want, mode === 'keywords' ? 'keywords' : mode === 'products' ? 'ads' : null);
    const src = mode === 'adgroups' ? ch.groups : ch.items;
    const idOf = (x) => (mode === 'keywords' ? x.nccKeywordId : mode === 'products' ? x.nccAdId : x.nccAdgroupId);
    const st = await statsFor(src.map(idOf), start, end);
    failed += ch.failed + st.failed;
    const merged = new Map();
    for (const x of src) {
      const v = st.by.get(idOf(x)); if (!v) continue;
      const rd = x.referenceData || {};
      const name = mode === 'keywords' ? x.keyword : mode === 'products' ? (rd.productTitle || rd.productName || x.nccAdId) : x.name;
      const c = (x.group || x).camp, camp = c.name, type = typeName(c);
      const key = mode === 'adgroups' ? x.nccAdgroupId : `${type}|${name}`; // 브랜드검색은 광고비가 0원으로 와서 파워링크와 섞으면 ROAS 가 부풀려진다
      const o = merged.get(key) || { name, type, camps: new Set(), v: zero() };
      o.camps.add(camp); merge(o.v, v); merged.set(key, o);
    }
    const label = { keywords: '키워드', products: '상품', adgroups: '광고그룹' }[mode];
    rows = [...merged.values()].map((o) => ({ label: { [label]: o.name, 유형: o.type, 캠페인: [...o.camps].join(', ') }, v: o.v }));
    if (mode === 'keywords') {
      const all = want.reduce((t, c) => t + cs.by.get(c.nccCampaignId).cost, 0), reg = rows.reduce((t, r) => t + r.v.cost, 0);
      extra = { 범위: '파워링크·브랜드검색 등 등록 키워드만. 쇼핑검색은 등록 키워드가 없어 빠진다(mode=products).', 등록키워드에_안잡힌_광고비: Math.max(0, Math.round(all - reg)) };
    }
  }
  const k = String(query || '').replace(/\s+/g, '').toLowerCase();
  if (k) rows = rows.filter((r) => Object.values(r.label)[0].replace(/\s+/g, '').toLowerCase().includes(k));
  const shown = rows.filter((r) => r.v && (r.v.imp > 0 || r.v.cost > 0));
  const key = { cost: (v) => v.cost, value: (v) => v.value, clicks: (v) => v.clk, conv: (v) => v.conv, waste: (v) => (v.conv ? -1 : v.cost) }[sort] || ((v) => v.cost);
  const list = (sort === 'waste' ? shown.filter((r) => !r.v.conv && r.v.cost > 0) : shown).sort((a, b) => key(b.v) - key(a.v));
  const listTotal = shown.reduce((t, r) => merge(t, r.v), zero());
  return {
    ...head, 합계: view(mode === 'campaigns' && !k ? total : listTotal), ...extra,
    전체건수: list.length, 표시: Math.min(list.length, limit), 목록: list.slice(0, limit).map((r) => ({ ...r.label, ...view(r.v) })),
    ...(mode === 'campaigns' ? { 노출없는_캠페인: rows.length - shown.length } : {}), ...tail(failed),
  };
}

async function bizmoney() {
  const d = await get('/billing/bizmoney');
  return { 비즈머니잔액: Math.floor(N(d.bizmoney)), 예산잠금: !!d.budgetLock, 기준: '실시간' };
}

// 키워드 검색량(최근 30일, 네이버 키워드도구) — 힌트 최대 5개, 공백 없이
async function volume(words, limit = 20) {
  const hints = String(words || '').split(/[,\n]/).map((s) => s.replace(/\s+/g, '')).filter(Boolean);
  if (!hints.length) throw new Error('query 에 키워드를 주세요(쉼표로 최대 5개).');
  const used = hints.slice(0, 5);
  const d = await get('/keywordstool', { hintKeywords: used.join(','), showDetail: '1' });
  const row = (k) => ({ 키워드: k.relKeyword, PC_월검색수: k.monthlyPcQcCnt, 모바일_월검색수: k.monthlyMobileQcCnt, 경쟁정도: k.compIdx, 월평균클릭_PC: k.monthlyAvePcClkCnt, 월평균클릭_모바일: k.monthlyAveMobileClkCnt });
  const all = d.keywordList || [], up = new Set(used.map((s) => s.toUpperCase()));
  const sum = (k) => N(k.monthlyPcQcCnt) + N(k.monthlyMobileQcCnt);
  return {
    기준: '최근 30일(네이버 키워드도구). "< 10" 은 10회 미만', 요청키워드: all.filter((k) => up.has(k.relKeyword.toUpperCase())).map(row),
    연관키워드수: all.length, 연관키워드: all.filter((k) => !up.has(k.relKeyword.toUpperCase())).sort((a, b) => sum(b) - sum(a)).slice(0, limit).map(row),
    ...(hints.length > 5 ? { 안내: '한 번에 5개까지 — 앞 5개만 조회했습니다.' } : {}),
  };
}

module.exports = { performance, bizmoney, volume, chunks };
