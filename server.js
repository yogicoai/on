'use strict';

/**
 * Cafe24 판매 분석 대시보드 서버 (무프레임워크 http).
 *   GET /                     대시보드
 *   GET /api/overview         ?start&end&force  — 유입/회원·비회원/프로모션 종합 (DB 캐시)
 *   GET /api/health           상태/설정 확인
 *   GET /api/cache            캐시 목록(디버그)
 * 파라미터 없으면 기본 구간 = 어제(전날).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { loadEnv } = require('./lib/env');
loadEnv();

const report = require('./lib/report');
const store = require('./lib/store');
const cafe24 = require('./lib/cafe24');
const ingest = require('./lib/ingest');
const catalog = require('./lib/catalog');
const promotions = require('./lib/promotions');
const couponsLib = require('./lib/coupons');
const tagPromotions = require('./lib/tagPromotions');
const patterns = require('./lib/patterns');
const productAnalysis = require('./lib/productAnalysis');
const analytics = require('./lib/analytics');
const segments = require('./lib/segments');
const target = require('./lib/target');
const promoPeriods = require('./lib/promoPeriods');
const compare = require('./lib/compare');
const dailySummary = require('./lib/dailySummary');
const dailyReport = require('./lib/dailyReport');
const benefit = require('./lib/benefit');
const smartstore = require('./lib/smartstore');
const smartstoreIngest = require('./lib/smartstoreIngest');
const smartstoreAnalysis = require('./lib/smartstoreAnalysis');
const otherChannels = require('./lib/otherChannels');
const dailySync = require('./lib/dailySync');
const cafe24Products = require('./lib/cafe24Products');
const products = require('./lib/products');
const promoPerformance = require('./lib/promoPerformance');
const cafe24Coupons = require('./lib/cafe24Coupons');
const bizadvisor = require('./lib/bizadvisor');
const ai = require('./lib/ai');
const dataExport = require('./lib/dataExport'); // 외부 제공용 export(매출·광고·재고, 개인정보 없음)
const apiTokens = require('./lib/apiTokens');   // 개인별 토큰 — export 는 EXPORT_TOKENS(+예전 EXPORT_TOKEN)
const exportIdentify = apiTokens.makeIdentify(apiTokens.loadTokens('EXPORT'));
const promoDefs = require('./lib/promoDefs');   // 전사 프로모션 정의(MD 엑셀 적재분) — 성과 계산 기준
const promoIngest = require('./lib/promoIngest'); // 정의 검증·미리보기·적재(엑셀/JSON 공통)
const promoExcel = require('./lib/promoExcel');  // 엑셀 → 표준구조 파싱 + 예제 양식 생성
const funnelDaily = require('./lib/funnelDaily');   // 일일 퍼널 — 화면 데이터 조립(우리 DB + MD 입력분)
const funnelExcel = require('./lib/funnelExcel');   // 퍼널 엑셀 양식·파싱
const funnelIngest = require('./lib/funnelIngest'); // 퍼널 검증·미리보기·적재·되돌리기
const funnelAi = require('./lib/funnelAi');         // 퍼널 일일 AI 분석(Claude) — 날짜별 DB 저장, 저장본 재사용(구버전 — 화면은 v2 카드로 옮김)
const funnelAiCard = require('./lib/funnelAiCard'); // AI 분석 카드 v2(MD 설계) — 숫자는 서버, 문장은 Sonnet · (날짜+채널) 저장 · 기간 종합
const alerts = require('./lib/alerts');             // 경보 스캔("오늘 챙길 것") — dash 홈 카드가 /api/export/alerts 로 받는다

// 경보 스캔 10분 캐시 — 원천 여러 곳(원장·광고·게시판·재고 API)을 도는 무거운 조회라 dash 홈을 열 때마다 돌리지 않는다.
let _alertsCache = null; // { at, data }
// 오늘 챙길 것(매장별 · 프로모션 · 광고) 10분 캐시 — 날짜별. 경보 API 의 팀별 심각이 쓴다.
const _dailyActionsCache = new Map(); // date → { at, data }
async function dailyActionsCached(date, fresh) {
  const y = new Date(Date.now() + 9 * 3600e3 - 86400e3).toISOString().slice(0, 10); // 어제(KST)
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) && date <= y ? date : y;
  const hit = _dailyActionsCache.get(d);
  if (!fresh && hit && Date.now() - hit.at < 10 * 60 * 1000) return { ...hit.data, 캐시: true };
  const data = await dailyActions.build({ date: d, jwasuP: dailyMail.jwasuDay(d) });
  _dailyActionsCache.set(d, { at: Date.now(), data });
  if (_dailyActionsCache.size > 20) _dailyActionsCache.delete(_dailyActionsCache.keys().next().value);
  return { ...data, 캐시: false };
}
//   팀별 심각(오프라인 매장 · 온라인 프로모션 · 광고)도 같이 싣는다 — 일일 모니터링 "오늘 챙길 것"과 같은 계산(lib/dailyActions).
//   dash 카드가 전사 경보와 함께 보인다(사용자 요청 2026-10-12). 이쪽이 실패해도 전사 경보는 그대로 나간다.
async function alertsCached(fresh) {
  if (!fresh && _alertsCache && Date.now() - _alertsCache.at < 10 * 60 * 1000) return { ..._alertsCache.data, 캐시: true };
  const [scan, team] = await Promise.all([
    alerts.scan(),
    dailyActionsCached('', fresh).then((r) => ({ 팀별심각: r.심각목록 || [] }))
      .catch((e) => ({ 팀별심각: [], 팀별심각_오류: String((e && e.message) || e).slice(0, 120) })),
  ]);
  const data = { ...scan, ...team };
  _alertsCache = { at: Date.now(), data };
  return { ...data, 캐시: false };
}
const dailyMail = require('./lib/dailyMail');       // 일일 모니터링 메일 페이지(dashboards/daily_mail.html) 데이터 — KPI·좌수·재고
const dailyActions = require('./lib/dailyActions'); // 오늘 챙길 것(매장별 · 프로모션 · 광고) — 경보 API 의 팀별 심각에도 쓴다
// 메일 페이지 10분 캐시 — 날짜·판매기준별. 캡처 직전 fresh=1 로 한 번 새로 만든다.
const _dailyMailCache = new Map(); // key → { at, data }
async function dailyMailCached(date, basis, fresh) {
  const key = `${date || ''}|${basis || ''}`;
  const hit = _dailyMailCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 10 * 60 * 1000) return { ...hit.data, 캐시: true };
  const data = await dailyMail.build({ date, basis });
  _dailyMailCache.set(key, { at: Date.now(), data });
  return { ...data, 캐시: false };
}
const aiChats = require('./lib/aiChats');

const PORT = Number(process.env.PORT || 5200);
const PUBLIC = path.join(__dirname, 'public');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// CSV 다운로드 (UTF-8 BOM → 엑셀 한글 깨짐 방지)
function sendCsv(res, filename, headers, rows) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [headers.map(esc).join(',')].concat(rows.map((r) => r.map(esc).join(',')));
  const body = '﻿' + lines.join('\r\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
  });
  res.end(body);
}
//업데이트

const Y = () => report.yesterdayStr();

// 바이너리 본문(엑셀 업로드 등) — JSON 파싱 없이 원본 바이트 그대로
function readRawBody(req, limit = 20e6) {
  return new Promise((resolve, reject) => {
    const chunks = []; let len = 0;
    req.on('data', (c) => {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      len += b.length;
      if (len > limit) { req.destroy(); return reject(new Error(`파일이 너무 큽니다(최대 ${Math.round(limit / 1e6)}MB)`)); }
      chunks.push(b);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    // 바이트를 모아 한 번에 UTF-8 디코드 — 한글이 chunk 경계에서 잘려 깨지는(�) 문제 방지.
    //   실 HTTP·Vercel 어댑터(app/api/[...path]/route.js) 모두 Buffer chunk를 준다. 문자열 chunk가 와도 Buffer로 정규화.
    const chunks = []; let len = 0;
    req.on('data', (c) => { const b = Buffer.isBuffer(c) ? c : Buffer.from(c); chunks.push(b); len += b.length; if (len > 1e6) req.destroy(); });
    req.on('end', () => { try { const s = Buffer.concat(chunks).toString('utf8'); resolve(s ? JSON.parse(s) : {}); } catch (_) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

// ── cloudtype 위임(B 방식) ──────────────────────────────────────────────────
//   Vercel 은 고정 IP 가 없고(네이버 커머스 API 차단) 서버리스 60초 제한이 있어
//   스마트스토어 적재·쿠폰 적재 같은 무거운 동기화를 직접 못 한다.
//   → 버튼을 누르면 항상 켜진 cloudtype(MCP HTTP 서버)의 /sync/run 을 호출해 거기서 1회 실행하고,
//     /api/sync-status 로 진행상태를 폴링한다. (모든 사용자 공유 · 중복 클릭은 cloudtype 가 dedup)
const ON_VERCEL = !!process.env.VERCEL;
const SYNC_BASE = (process.env.CLOUDTYPE_SYNC_URL || process.env.SYNC_BASE || '').replace(/\/+$/, '');
// cloudtype /sync/run 을 부르는 열쇠 — cloudtype 의 MCP_TOKENS 에 "이름:이 값:sync" 로 등록돼 있어야 한다.
//   모르는 값이면 401(unauthorized), 조회 전용이면 403 이다. Vercel 에만 있는 값이라 바뀌면 한쪽만 어긋나기 쉽다.
const SYNC_TOKEN = process.env.MCP_TOKEN || '';

function cloudtypeSync(pathname, { method = 'GET', body = null, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!SYNC_BASE) return reject(new Error('CLOUDTYPE_SYNC_URL(또는 SYNC_BASE) 환경변수가 Vercel 에 설정되지 않았습니다'));
    let url; try { url = new URL(SYNC_BASE + pathname); } catch (_) { return reject(new Error('CLOUDTYPE_SYNC_URL 형식 오류: ' + SYNC_BASE)); }
    const lib = url.protocol === 'http:' ? http : require('https');
    const data = body ? JSON.stringify(body) : null;
    const r = lib.request(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(SYNC_TOKEN ? { Authorization: `Bearer ${SYNC_TOKEN}` } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
      timeout,
    }, (r2) => {
      const chunks = []; r2.on('data', (c) => chunks.push(c));
      r2.on('end', () => { const buf = Buffer.concat(chunks).toString('utf8'); try { resolve(JSON.parse(buf)); } catch (_) { resolve({ ok: false, error: 'cloudtype 응답 파싱 실패(HTTP ' + r2.statusCode + ')', raw: String(buf).slice(0, 200) }); } });
    });
    r.on('timeout', () => r.destroy(new Error('cloudtype 응답 시간초과')));
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

// cloudtype 가 거절하면 200 으로 돌려주지 않는다. ok:false 를 200 에 실어 보내면 상태 코드만 보는
//   크론·dash 는 성공으로 읽는다 — 자사몰 당일 수집이 막힌 채로 Actions 가 계속 초록불이었다.
function sendDelegated(res, r) {
  if (r && r.ok === false) {
    const error = r.error === 'unauthorized' ? 'cloudtype 인증 실패(on 프로젝트 MCP_TOKEN 확인)' : r.error;
    return sendJson(res, 502, { ...r, delegated: true, error });
  }
  return sendJson(res, 200, { ok: true, delegated: true, ...r });
}

function serveStatic(res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(file);
    // app.js/style.css/index.html 은 자주 바뀌므로 브라우저 캐시 방지(항상 최신 로드 → stale 화면 방지)
    const noCache = ['.js', '.css', '.html'].includes(ext);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': noCache ? 'no-cache, no-store, must-revalidate' : 'public, max-age=3600',
    });
    res.end(data);
  });
}

async function handle(req, res) {
  const u = new URL(req.url, `http://${req.headers.host}`);

  // 읽기 전용 배포(Vercel)에서는 수집·동기화·설정 변경을 비활성화
  if (process.env.READ_ONLY === '1') {
    const WRITE = new Set(['/api/refresh-week', '/api/refresh-today', '/api/sync-today', '/api/daily-sync', '/api/sync-month', '/api/sync-coupon-names', '/api/cafe24/sync-coupons-from-orders', '/api/cafe24/coupon-by-no', '/api/ingest', '/api/smartstore/sync-month', '/api/smartstore/sync-week', '/api/target/set', '/api/target/mall/set', '/api/promo-periods/set', '/api/promo-periods/delete', '/api/promotions/set', '/api/promotions/delete']);
    if (req.method === 'POST' || WRITE.has(u.pathname)) {
      return sendJson(res, 403, { ok: false, error: '읽기 전용 배포입니다. 수집·동기화·설정 변경은 로컬에서 실행하세요.' });
    }
  }

  // ── 외부 제공용 데이터 export (오너/외부 분석자) ─────────────────────────────
  //   Bearer 인증 필수 — 개인별 토큰(EXPORT_TOKENS) 또는 예전 공유 토큰(EXPORT_TOKEN), lib/apiTokens.js (2026-10-22).
  //   조회라 read 권한이면 된다. 개인정보 없는 집계 원장만 제공. 앞뒤 공백·줄바꿈은 비교 전에 걷어낸다(흔한 설정 실수).
  if (u.pathname === '/api/export' || u.pathname === '/api/export/catalog' || u.pathname === '/api/export/alerts') {
    const who = exportIdentify(req.headers['authorization']);
    if (!who) {
      const sent = /^Bearer\s+\S/i.test(String(req.headers['authorization'] || '').trim());
      return sendJson(res, 401, {
        ok: false,
        error: 'unauthorized — Authorization: Bearer <발급받은 토큰> 필요',
        hint: sent ? '보낸 토큰이 등록된 값과 다릅니다 — 발급받은 개인 토큰을 정확히 넣으세요. 이 API 서버는 정상이며 여기서 재배포할 필요 없습니다.' : '요청에 Authorization 헤더가 없습니다(브라우저 주소창은 헤더를 못 보내므로 curl/코드로 호출하세요)',
      });
    }
    // 누가 무엇을 가져갔는지 — 이름·경로·데이터셋만(토큰 값은 남기지 않는다)
    console.error(`[export auth] ${who.name} → ${u.pathname}${u.searchParams.get('dataset') ? ` ${u.searchParams.get('dataset')}` : ''}`);
    if (u.pathname === '/api/export/catalog') return sendJson(res, 200, { ok: true, ...dataExport.catalog() });
    // 경보 스캔 — dash 홈 "오늘 챙길 것" 카드. fresh=1 이면 캐시를 건너뛰고 다시 스캔.
    if (u.pathname === '/api/export/alerts') {
      try { return sendJson(res, 200, { ok: true, ...(await alertsCached(u.searchParams.get('fresh') === '1')) }); }
      catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
    }
    try {
      const dataset = u.searchParams.get('dataset') || '';
      const data = await dataExport.fetchDataset(dataset, {
        start: u.searchParams.get('start'),
        end: u.searchParams.get('end'),
        period: u.searchParams.get('period'), // 자연어 기간 — 있으면 start/end보다 우선
      });
      if ((u.searchParams.get('format') || 'json').toLowerCase() === 'csv') {
        const rows = data.rows || data.items || [];
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(dataset + '_' + (data.start || 'now') + '.csv')}`,
        });
        return res.end(dataExport.toCsv(rows));
      }
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }

  if (u.pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true, mall: cafe24.MALL, apiVersion: cafe24.API_VERSION,
      tokenSource: cafe24.enabled() ? 'mongo(읽기전용)' : '미설정',
      cacheDb: store.configured() ? store.DB_NAME : '미설정',
      staleMin: report.STALE_MIN, today: report.todayStr(), yesterday: report.yesterdayStr(),
    });
  }

  if (u.pathname === '/api/cache') {
    try { return sendJson(res, 200, { ok: true, items: await store.listCache() }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // 최근 N일(오늘~N일 전) 재취합: 겹치는 캐시 삭제 후 라이브 강제 재집계
  if (u.pathname === '/api/refresh-week') {
    const days = Math.min(Number(u.searchParams.get('days') || report.REFRESH_DAYS), 7); // 최대 1주일
    const t0 = Date.now();
    console.log(`[${new Date().toISOString()}] /api/refresh-week days=${days}`);
    try {
      const data = await report.refreshRecent(days);
      data.elapsedMs = Date.now() - t0;
      console.log(`  → ${data.start}~${data.end} 캐시 ${data.deleted}건 삭제 후 재집계 (${data.elapsedMs}ms)`);
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) {
      console.error('refresh-week 실패:', e);
      return sendJson(res, 500, { ok: false, error: String(e.message) });
    }
  }

  // 오늘만 재취합 — 오늘 주문 적재(Cafe24+SmartStore) + 오늘 포함 구간 빠른 갱신(쿠폰 funnel 은 캐시 유지)
  if (u.pathname === '/api/sync-today' || u.pathname === '/api/refresh-today') {
    if (ON_VERCEL) {
      try {
        const r = await cloudtypeSync('/sync/run', { method: 'POST', body: { task: 'today' } });
        return sendDelegated(res, r);
      } catch (e) { return sendJson(res, 502, { ok: false, delegated: true, error: 'cloudtype 트리거 실패: ' + e.message }); }
    }
    const t0 = Date.now();
    console.log(`[${new Date().toISOString()}] /api/sync-today`);
    try {
      const data = await dailySync.runToday();
      data.elapsedMs = Date.now() - t0;
      console.log(`  → 오늘 재취합 완료 (${data.elapsedMs}ms)`);
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) {
      console.error('sync-today 실패:', e);
      return sendJson(res, 500, { ok: false, error: String(e.message) });
    }
  }

  // cloudtype 동기화 작업 진행상태 폴링(Vercel 버튼이 트리거한 작업의 완료 여부 확인)
  if (u.pathname === '/api/sync-status') {
    try { return sendJson(res, 200, { ok: true, ...(await cloudtypeSync('/sync/status', { method: 'GET' })) }); }
    catch (e) { return sendJson(res, 502, { ok: false, error: 'cloudtype 상태 조회 실패: ' + e.message }); }
  }

  // 수동 일일 동기화(최근 N일 적재 + 워밍) — 스케줄러와 동일 루틴을 즉시 1회 실행
  if (u.pathname === '/api/daily-sync') {
    const days = Math.min(Number(u.searchParams.get('days') || 7), 31);
    if (ON_VERCEL) { // 전체(Cafe24+스마트스토어+traffic+워밍) 무거운 작업 → cloudtype 위임
      try {
        const r = await cloudtypeSync('/sync/run', { method: 'POST', body: { task: 'daily', days } });
        return sendDelegated(res, r);
      } catch (e) { return sendJson(res, 502, { ok: false, delegated: true, error: 'cloudtype 트리거 실패: ' + e.message }); }
    }
    const t0 = Date.now();
    console.log(`[${new Date().toISOString()}] /api/daily-sync days=${days}`);
    try {
      const data = await dailySync.runDaily({ days });
      data.elapsedMs = Date.now() - t0;
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) {
      console.error('daily-sync 실패:', e);
      return sendJson(res, 500, { ok: false, error: String(e.message) });
    }
  }

  if (u.pathname === '/api/overview') {
    const y = report.yesterdayStr();
    const start = u.searchParams.get('start') || y;
    const end = u.searchParams.get('end') || y;
    const force = u.searchParams.get('force') === '1';
    const forceFunnel = u.searchParams.get('funnel') === '1'; // '지금 집계' — 무거운 쿠폰 funnel 즉시 스캔(1~2분)
    const t0 = Date.now();
    console.log(`[${new Date().toISOString()}] /api/overview ${start}~${end}${force ? ' (force)' : ''}${forceFunnel ? ' (funnel)' : ''}`);
    try {
      // 평소 force(↻ 갱신)는 주문만 재집계, funnel 은 캐시 유지. funnel=1 일 때만 쿠폰 스캔까지 강제.
      const data = await report.getOverview(start, end, { force: force || forceFunnel, forceFunnel });
      data.elapsedMs = Date.now() - t0;
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) {
      console.error('overview 실패:', e);
      return sendJson(res, 500, { ok: false, error: String(e.message) });
    }
  }

  // ── 월 목표 달성률 (채널별) ──
  if (u.pathname === '/api/target') {
    try { return sendJson(res, 200, { ok: true, ...(await target.targetStatus(u.searchParams.get('month'))) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/target/list') {
    try { return sendJson(res, 200, { ok: true, items: await target.listTargets() }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/target/set' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const saved = await target.setTarget(b.month, b.cafe24, b.smartstore);
      return sendJson(res, 200, { ok: true, saved });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  // 몰별 목표(달성률 포함) — 자사몰·스마트스토어 + 기타 채널 그룹
  if (u.pathname === '/api/target/mall') {
    try { return sendJson(res, 200, { ok: true, ...(await target.mallTargetStatus(u.searchParams.get('month'), u.searchParams.get('mall'))) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/target/mall/set' && req.method === 'POST') {
    try { const b = await readBody(req); return sendJson(res, 200, { ok: true, saved: await target.setMallTarget(b.month, b.mall, b.amount) }); }
    catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  // ── 통합 비교 ──
  if (u.pathname === '/api/compare/period') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await compare.periodCompare(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/compare/best') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await compare.bestProducts(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/compare/category-promo') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await compare.categoryPromo(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 통합분석 ① 프로모션 매출 — 그 기간 진행 전 몰 프로모션 + 채널·프로모션명별 성과
  if (u.pathname === '/api/compare/promo-performance') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await promoPerformance.allForPeriod(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 카테고리 성과 드릴다운 — 그 카테고리의 상품별 매출(자사몰)
  if (u.pathname === '/api/compare/category-products') {
    const cat = u.searchParams.get('cat') || '';
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    if (!cat) return sendJson(res, 400, { ok: false, error: 'cat 필요' });
    try { return sendJson(res, 200, { ok: true, ...(await compare.categoryProducts(cat, start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/compare/promos') {
    try { return sendJson(res, 200, { ok: true, ...(await compare.promoCompare()) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 트래픽 전환 — 선택 기간 일별(방문/PV/구매/가입) + 요일평균 + Top10
  if (u.pathname === '/api/traffic/daily') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await analytics.trafficDaily(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 일일 점검: 선택일의 '같은 요일 평균' 대비 방문수·일일매출 (평균 미달 시 경고용)
  if (u.pathname === '/api/cafe24/daily-health') {
    try { return sendJson(res, 200, { ok: true, ...(await analytics.dailyHealth(u.searchParams.get('date'), u.searchParams.get('weeks'))) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 자사몰 일일요약+일일점검: 일일매출(전일비)·누적매출(전년/전월/전주)·주문수/객단가·방문수/가입수/구매율
  if (u.pathname === '/api/cafe24/daily-summary') {
    const date = u.searchParams.get('date') || report.yesterdayStr();
    try { return sendJson(res, 200, { ok: true, ...(await dailySummary.dailySummary(date)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 통합분석 리포트 — 일일매출보고 템플릿 + 라이브 데이터(이카운트 4개 채널) 주입한 단일 HTML
  if (u.pathname === '/api/report') {
    const date = u.searchParams.get('date') || report.yesterdayStr();
    try {
      const data = await dailyReport.buildReport(date);
      let tpl = fs.readFileSync(path.join(process.cwd(), 'public', 'report-template.html'), 'utf8');
      tpl = tpl.replace('__DS_MAIN__', () => JSON.stringify(data.main))
        .replace('__DS_PRODUCTS__', () => JSON.stringify(data.products))
        .replace('__DS_PROMO__', () => JSON.stringify(data.promo))
        .replace('__DS_TRAFFIC__', () => JSON.stringify(data.traffic))
        .replace('__DS_TARGET__', () => JSON.stringify(data.targetConfig))
        .replace('__DS_EXT__', () => JSON.stringify(data.extChannels));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(tpl);
    } catch (e) {
      console.error('report 실패:', e);
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<h3>리포트 생성 실패: ' + String(e.message) + '</h3>');
    }
  }
  // 스토어별 '이달 누적' 동기간 비교 (이카운트 출고 기준) — 스마트스토어 등 채널 카드용
  if (u.pathname === '/api/ecount/period-compare') {
    const storeName = u.searchParams.get('store') || '';
    const date = u.searchParams.get('date') || report.yesterdayStr();
    if (!storeName) return sendJson(res, 400, { ok: false, error: 'store 필요' });
    try { return sendJson(res, 200, { ok: true, ...(await dailySummary.storeMtdSummary(storeName, date)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 트래픽 월별 (2025-01~현재) — 방문/가입 전년 동월 비교(YoY)
  if (u.pathname === '/api/traffic/monthly') {
    const start = u.searchParams.get('start') || '2025-01-01';
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await analytics.trafficMonthly(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 월별 매출 시계열 (몰별, 2024-01~현재) — 전년 동월 비교(YoY)용. 2024 백필로 2025 YoY 비교 가능.
  if (u.pathname === '/api/compare/monthly') {
    const start = u.searchParams.get('start') || '2024-01-01';
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await compare.monthlySeries(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 월별 충전재(등급)별 매출 시계열 (2024-01~현재)
  if (u.pathname === '/api/compare/monthly-tier') {
    const start = u.searchParams.get('start') || '2024-01-01';
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await compare.monthlyTierSeries(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // ── 기타 채널(이카운트) — on.orders 직접 집계 ──
  if (u.pathname === '/api/other/overview') {
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    try { return sendJson(res, 200, { ok: true, ...(await otherChannels.overview(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 기타 채널 그룹별 전주/전월/전년 비교 (통합비교 표용)
  if (u.pathname === '/api/other/period-compare') {
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    try { return sendJson(res, 200, { ok: true, ...(await otherChannels.groupsPeriodCompare(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 그룹 카테고리/충전재 → 상품 상세 (드릴다운)
  if (u.pathname === '/api/other/group-breakdown') {
    const group = u.searchParams.get('group') || '';
    const field = u.searchParams.get('field') || 'category';
    const value = u.searchParams.get('value') || '';
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    if (!group) return sendJson(res, 400, { ok: false, error: 'group 필요' });
    try { return sendJson(res, 200, { ok: true, ...(await otherChannels.groupBreakdownProducts(group, field, value, start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/other/group') {
    const group = u.searchParams.get('group') || '';
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    if (!group) return sendJson(res, 400, { ok: false, error: 'group 파라미터 필요' });
    try { return sendJson(res, 200, { ok: true, ...(await otherChannels.groupDetail(group, start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/other/channel') {
    const storeName = u.searchParams.get('store') || '';
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    if (!storeName) return sendJson(res, 400, { ok: false, error: 'store 파라미터 필요' });
    try { return sendJson(res, 200, { ok: true, ...(await otherChannels.channelDetail(storeName, start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // 상품별 판매량 (몰별, 매출순 Top N)
  if (u.pathname === '/api/compare/product-by-channel') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    const limit = Math.max(10, Math.min(100, Number(u.searchParams.get('limit') || 40)));
    try { return sendJson(res, 200, { ok: true, ...(await compare.productByChannel(start, end, limit)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 트래픽 전환 + 충전재별 판매량 (몰별)
  if (u.pathname === '/api/compare/extra') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try {
      const [traffic, tiers] = await Promise.all([compare.traffic(start, end), compare.tierByChannel(start, end)]);
      return sendJson(res, 200, { ok: true, traffic, tiers });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // 성장 Top10 — 전년비/전월비 성장률 상위 상품 (자사+스토어)
  if (u.pathname === '/api/compare/growth') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await compare.growthTop(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 충전재(비즈타입) 현재/전월/전년 3기간 동시 비교
  if (u.pathname === '/api/compare/tier-3period') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await compare.tierPeriods(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 리퍼(refurb) 전용 분석 — Top10 + 월별/일자별 추이
  if (u.pathname === '/api/compare/refurb') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await compare.refurb(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // ── 월별 전사 프로모션 기간 ──
  if (u.pathname === '/api/promo-periods/list') {
    try { return sendJson(res, 200, { ok: true, items: await promoPeriods.listPromos() }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 직접 입력 · 삭제는 폐지(2026-10-15) — 목록은 MD 프로모션 정의(promo_defs)의 전사 프로모션에서 만든다(lib/promoPeriods)
  if ((u.pathname === '/api/promo-periods/set' || u.pathname === '/api/promo-periods/delete') && req.method === 'POST') {
    return sendJson(res, 410, { ok: false, error: promoPeriods.RETIRED });
  }

  // ── 몰별 프로모션 (몰·상품·할인율) — 전사 promo_periods 대체 ──
  // ── 전사 프로모션 정의 — 엑셀 업로드(미리보기 → 적용) ─────────────────────
  //   MD가 정리한 엑셀을 올리면 파싱·검증 후 "신규/수정/삭제"를 먼저 보여주고, 확인 시에만 반영한다.
  //   엑셀이 유일한 진실이라 적용은 전량 교체 + 직전 버전 스냅샷(롤백 가능).
  if (u.pathname === '/api/promo-defs/status') {
    try { return sendJson(res, 200, { ok: true, ...(await promoDefs.status()) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 구간 프로모션 성과(대시보드 KPI·성과 화면) — MCP promotion_performance 와 동일 계산
  if (u.pathname === '/api/promo-defs/perf') {
    try {
      const s = u.searchParams.get('start'), e = u.searchParams.get('end');
      const r = await promoPerformance.allForPeriod(s || undefined, e || undefined);
      const mall = u.searchParams.get('mall');
      return sendJson(res, 200, { ok: true, ...r, promotions: mall ? r.promotions.filter((p) => p.mall === mall) : r.promotions });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/promo-defs/list') {
    try {
      return sendJson(res, 200, { ok: true, items: await promoDefs.listDefs({ mall: u.searchParams.get('mall') || undefined, start: u.searchParams.get('start') || undefined, end: u.searchParams.get('end') || undefined }) });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/promo-defs/upload' && req.method === 'POST') {
    try {
      const buf = await readRawBody(req, 20e6); // 엑셀 바이너리
      if (!buf || !buf.length) throw new Error('업로드된 파일이 비어 있습니다');
      const parsed = await promoIngest.withCurrent(await promoExcel.parse(buf)); // 17열 양식에 없는 칸은 지금 값 유지
      const v = promoIngest.validate(parsed);
      const preview = v.ok ? await promoIngest.diff(parsed) : null;
      const apply = u.searchParams.get('apply') === '1';
      if (!v.ok) return sendJson(res, 400, { ok: false, errors: v.errors.slice(0, 30), warnings: v.warnings.slice(0, 20), counts: v.counts, 안내: '오류를 고쳐 다시 올려주세요 — 반영되지 않았습니다.' });
      if (!apply) return sendJson(res, 200, { ok: true, applied: false, counts: v.counts, warnings: v.warnings.slice(0, 20), preview, 미해석: (parsed._meta && parsed._meta.unresolved) || [], 안내: '미리보기입니다. 확인 후 적용하세요.' });
      const r = await promoIngest.ingest(parsed, { source: 'excel-upload' });
      return sendJson(res, 200, { ok: true, applied: true, counts: r.counts, warnings: r.warnings, preview, syncedAt: r.syncedAt });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/promo-defs/rollback' && req.method === 'POST') {
    try { return sendJson(res, 200, await promoIngest.rollback()); }
    catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/promo-defs/template') {
    try {
      const buf = await promoExcel.template();
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        // 지금 등록분이 들어 있는 양식 — 받은 날짜를 이름에 붙인다(한글 이름은 filename* 로)
        'Content-Disposition': (() => { const d = new Date(Date.now() + 9 * 3600e3).toISOString().slice(2, 10).replace(/-/g, ''); return `attachment; filename="promo-template-${d}.xlsx"; filename*=UTF-8''${encodeURIComponent('전사프로모션_등록양식_' + d + '.xlsx')}`; })(),
      });
      return res.end(buf);
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // 몰별 프로모션 설정(mall_promotions) 편집 — 폐지(2026-10-15). 옛 설정은 백업(promo_backup_20261015) 후 지웠고,
  //   온라인 프로모션은 MD 프로모션 정의(promo_defs, [📣 프로모션 등록])를 기준으로 한다.
  const PROMO_RETIRED = '몰별 프로모션 설정은 폐지됐습니다 — 프로모션은 [📣 프로모션 등록](MD 엑셀)으로 올려 주세요.';
  if (u.pathname === '/api/promotions/list' || ((u.pathname === '/api/promotions/set' || u.pathname === '/api/promotions/delete') && req.method === 'POST')) {
    return sendJson(res, 410, { ok: false, error: PROMO_RETIRED });
  }
  // ── 일일 모니터링 메일 페이지 ─────────────────────────────────────────────
  //   dashboards/daily_mail.html 이 부른다. 기본 = 어제. 어제일 때만 맨 위 경보("오늘 챙길 것")를 붙인다(경보 스캔은 어제 기준).
  //   ?basis=online 이면 재고 예상판매를 온라인만으로(기본은 온+오프 — stockWatch.DEFAULT_BASIS).
  // 원장별 마지막 적재 시각 — 서버 PC 메일 발송이 "적재 사이 빈 시간"을 고를 때 본다(캐시 없음)
  if (u.pathname === '/api/daily-mail/status') {
    try { return sendJson(res, 200, { ok: true, ...(await dailyMail.loadStatus()) }); }
    catch (err) { return sendJson(res, 500, { ok: false, error: String(err.message) }); }
  }
  // 상단 타일만 기간으로 — 화면의 "기간 보기"(시작~종료). 메일 캡처는 기준일 하루라 /api/daily-mail 안의 타일을 쓴다.
  if (u.pathname === '/api/daily-mail/tiles') {
    try {
      const s = u.searchParams.get('start') || '', e = u.searchParams.get('end') || s;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return sendJson(res, 400, { ok: false, error: 'start·end 는 YYYY-MM-DD' });
      return sendJson(res, 200, { ok: true, ...(await dailyMail.tiles(s, e)) });
    } catch (err) { return sendJson(res, 400, { ok: false, error: String(err.message) }); }
  }
  // 좌수 표도 기간으로 — 화면의 "기간 보기"를 누르면 좌수 카드를 이 값으로 바꿔 그린다(메일 캡처는 기준일 하루 그대로)
  if (u.pathname === '/api/daily-mail/jwasu') {
    try {
      const s = u.searchParams.get('start') || '', e = u.searchParams.get('end') || s;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return sendJson(res, 400, { ok: false, error: 'start·end 는 YYYY-MM-DD' });
      return sendJson(res, 200, { ok: true, ...(await dailyMail.jwasuRange(s, e)) });
    } catch (err) { return sendJson(res, 400, { ok: false, error: String(err.message) }); }
  }
  if (u.pathname === '/api/daily-mail') {
    try {
      const fresh = u.searchParams.get('fresh') === '1';
      const date = u.searchParams.get('date') || '';
      const basis = u.searchParams.get('basis') || '';
      const yday = new Date(Date.now() + 9 * 3600e3 - 86400e3).toISOString().slice(0, 10);
      const [data, al] = await Promise.all([
        dailyMailCached(date, basis, fresh),
        !date || date === yday ? alertsCached(fresh).catch((e) => ({ error: String(e.message) })) : Promise.resolve(null),
      ]);
      return sendJson(res, 200, { ok: true, ...data, 경보: al });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // ── 일일 퍼널 점검 ────────────────────────────────────────────────────────
  //   화면 데이터는 우리 DB(방문·주문·순매출·스토어 유입/매출)에 MD 입력분(상품조회·장바구니·주문서)을 얹어 만든다.
  //   업로드는 **날짜 단위 덮어쓰기**(전체 교체 아님) — 이번 주치만 올려도 지난 데이터가 남는다.
  if (u.pathname === '/api/funnel/data') {
    try {
      const r = await funnelDaily.buildDb({ from: u.searchParams.get('from') || undefined, to: u.searchParams.get('to') || undefined });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/funnel/status') {
    try { return sendJson(res, 200, { ok: true, ...(await funnelDaily.status()) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/funnel/template') {
    try {
      const only = u.searchParams.get('only') || ''; // only=targets → 월 목표만
      // 월 목표 양식은 자사몰·스마트스토어 + 지금 운영 중인 외부 몰을 미리 채워 준다(기본 = 이번 달, ?ym=YYYY-MM 로 다른 달)
      const ymQ = u.searchParams.get('ym') || '';
      const ym = /^\d{4}-\d{2}$/.test(ymQ) ? ymQ : new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 7);
      const rows = only === 'targets' ? await funnelIngest.templateRows(ym).catch(() => null) : null;
      const buf = await funnelExcel.template({ only, rows, ym });
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${only === 'targets' ? `target-template-${ym}` : 'funnel-template'}.xlsx"`,
      });
      return res.end(buf);
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 일일 퍼널 AI 분석 — GET=저장본 조회만(Claude 호출 없음), POST=분석 요청(저장본 있으면 그대로, 없을 때만 Claude).
  //   조회와 생성을 나눈 이유: 페이지 열람·링크 미리보기 같은 GET 만으로 토큰이 나가지 않게.
  if (u.pathname === '/api/funnel/ai' && req.method === 'GET') {
    try { return sendJson(res, 200, { ok: true, ...(await funnelAi.get(u.searchParams.get('date') || '')) }); }
    catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/funnel/ai' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      return sendJson(res, 200, { ok: true, ...(await funnelAi.analyze(String(b.date || ''), { regenerate: !!b.regenerate })) });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  // AI 분석 카드 v2 — 일일 매출 대시보드 [🤖 AI 분석 데이터 확인] 화면(public/ai-cards.js).
  //   GET = 기간의 서버 계산 + 저장된 문장(비용 0) · POST analyze = 하루·한 채널 문장 생성(저장본 있으면 그대로) · POST period = 기간 종합
  if (u.pathname === '/api/funnel/cards' && req.method === 'GET') {
    try {
      const q = (k) => u.searchParams.get(k) || '';
      return sendJson(res, 200, { ok: true, ...(await funnelAiCard.list(q('start'), q('end') || q('start'), q('ch') || 'mall')) });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/funnel/cards/analyze' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const fn = b.mode === 'detail' ? funnelAiCard.analyzeDetail : funnelAiCard.analyzeDay; // detail = AI 상세 분석(MD 설계서 방식) · 그 외 = 간략 AI 조언
      return sendJson(res, 200, { ok: true, ...(await fn(String(b.date || ''), String(b.ch || 'mall'), { regenerate: !!b.regenerate })) });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/funnel/cards/period' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const fn = b.mode === 'detail' ? funnelAiCard.analyzePeriodDetail : funnelAiCard.analyzePeriod;
      return sendJson(res, 200, { ok: true, ...(await fn(String(b.start || ''), String(b.end || ''), String(b.ch || 'mall'), { regenerate: !!b.regenerate })) });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/funnel/upload' && req.method === 'POST') {
    try {
      const buf = await readRawBody(req, 20e6);
      if (!buf || !buf.length) throw new Error('업로드된 파일이 비어 있습니다');
      const parsed = await funnelExcel.parse(buf);
      const v = funnelIngest.validate(parsed);
      if (!v.ok) return sendJson(res, 400, { ok: false, errors: v.errors.slice(0, 30), warnings: v.warnings.slice(0, 20), counts: v.counts, 안내: '오류를 고쳐 다시 올려주세요 — 반영되지 않았습니다.' });
      const preview = await funnelIngest.diff(parsed);
      if (u.searchParams.get('apply') !== '1') {
        return sendJson(res, 200, { ok: true, applied: false, counts: v.counts, warnings: v.warnings.slice(0, 20), preview, 안내: '미리보기입니다. 확인 후 적용하세요.' });
      }
      const r = await funnelIngest.ingest(parsed, { source: 'excel-upload' });
      return sendJson(res, 200, { ok: true, applied: true, ...r, preview });
    } catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/funnel/rollback' && req.method === 'POST') {
    try { return sendJson(res, 200, await funnelIngest.rollback()); }
    catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message) }); }
  }

  // 전사 프로모션 목표는 promo_defs.target_sales(MD 엑셀 업로드)로 이관 — /api/promo-targets/* 폐지.
  //   구 UI가 캐시된 브라우저에서 호출할 수 있으니 안내를 주고 410으로 끊는다.
  if (u.pathname.startsWith('/api/promo-targets/')) {
    return sendJson(res, 410, { ok: false, error: '폐지된 API — 프로모션 목표는 엑셀 업로드(/api/promo-defs/upload)로 등록합니다. 화면을 새로고침하세요.' });
  }
  // 프로모션 성과 — 등록 프로모션 상품이 기간 내 실제 얼마나 팔렸는지(몰별 매칭)
  if (u.pathname === '/api/promotions/performance') {
    try { return sendJson(res, 200, { ok: true, ...(await promoPerformance.forMall(u.searchParams.get('mall') || '')) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 자사몰: 그 기간 Cafe24 쿠폰 목록(혜택·대상상품 + 사용 주문수) — 프로모션 편집기 '쿠폰 불러오기'용
  if (u.pathname === '/api/cafe24/coupons') {
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    const all = u.searchParams.get('all') === '1';
    try { return sendJson(res, 200, { ok: true, ...(await cafe24Coupons.listCoupons(start, end, { all })) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 자사몰: 프로모션별 쿠폰기준 성과 — start/end 주면 '프로모션 기간 ∩ 분석구간'으로 집계
  //   폐지(2026-10-15) — 쿠폰 연결은 옛 몰별 프로모션 설정에만 있었다. 판매분석 ④ 프로모션 화면은 /api/promo-defs/perf(대상상품 매칭)를 쓴다
  if (u.pathname === '/api/promotions/coupon-performance' || u.pathname === '/api/promotions/coupon-perf-one') {
    return sendJson(res, 410, { ok: false, error: '쿠폰 연결 기준 프로모션 성과는 폐지됐습니다 — 화면을 새로고침하세요(프로모션 성과는 대상상품 기준으로 봅니다).' });
  }
  // 주문(embed=coupons)에서 쿠폰명을 직접 적재 — 삭제 쿠폰까지 그 기간 사용분 전부 캡처('만료 쿠폰 포함 갱신')
  if (u.pathname === '/api/cafe24/sync-coupons-from-orders') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    if (ON_VERCEL) { // 60초 제한 회피 → cloudtype 위임
      try {
        const r = await cloudtypeSync('/sync/run', { method: 'POST', body: { task: 'coupons', start, end } });
        return sendDelegated(res, r);
      } catch (e) { return sendJson(res, 502, { ok: false, delegated: true, error: 'cloudtype 트리거 실패: ' + e.message }); }
    }
    console.log(`[${new Date().toISOString()}] /api/cafe24/sync-coupons-from-orders ${start}~${end}`);
    try {
      const r = await couponsLib.syncCouponNamesFromOrders(start, end, { onProgress: (p) => { if (p.done % 40 === 0) console.log(`  주문쿠폰 적재 ${p.done}/${p.total} · 매핑 ${p.mapped}`); } });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 쿠폰번호로 발급내역 적재 — /coupons 가 안 주는 '삭제 쿠폰'을 번호로 살려 성과 집계되게
  if (u.pathname === '/api/cafe24/coupon-by-no') {
    const no = u.searchParams.get('no') || '';
    const name = u.searchParams.get('name') || '';
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    if (!no) return sendJson(res, 400, { ok: false, error: '쿠폰번호(no) 필요' });
    try { return sendJson(res, 200, { ok: true, ...(await cafe24Coupons.syncCouponByNo(no, name, start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 단일 쿠폰 — 사용 주문의 상품 순위 + 전체기간 매출 대비 비중 (쿠폰 행 클릭 팝업)
  if (u.pathname === '/api/promotions/coupon-products') {
    const name = u.searchParams.get('name') || '';
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    if (!name) return sendJson(res, 400, { ok: false, error: 'name 필요' });
    try { return sendJson(res, 200, { ok: true, ...(await cafe24Coupons.couponProductBreakdown(name, start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 이카운트 확정 매출(출고 기준) — store별(홈페이지=자사몰, 스마트스토어). 대시보드 API매출 옆 병기용.
  if (u.pathname === '/api/ecount/revenue') {
    const storeName = u.searchParams.get('store') || '';
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    if (!storeName) return sendJson(res, 400, { ok: false, error: 'store 필요' });
    try { return sendJson(res, 200, { ok: true, ...(await otherChannels.storeRevenue(storeName, start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // 마케팅 분석 — 비즈어드바이저 일별×채널 유입수 (on.bizInflow). JSON(도표) + .csv(기간 다운로드).
  if (u.pathname === '/api/bizadvisor/inflow' || u.pathname === '/api/bizadvisor/inflow.csv') {
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    try {
      const s = await bizadvisor.summary(start, end);
      if (u.pathname.endsWith('.csv')) {
        const H = ['날짜', ...s.channels, '총합계'];
        const rows = s.days.map((d) => [d.date, ...s.channels.map((c) => d.ch[c] || 0), d.total]);
        return sendCsv(res, `비즈어드바이저_유입수_${s.from || start || ''}_${s.to || end || ''}.csv`, H, rows);
      }
      return sendJson(res, 200, { ok: true, ...s });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 마케팅 분석 데이터 갱신 — 사용자 cURL(토큰)로 비즈어드바이저 호출 → DB 적재. POST=로컬 전용(READ_ONLY 차단).
  if (u.pathname === '/api/bizadvisor/refresh' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      if (!b.curl) return sendJson(res, 400, { ok: false, error: 'curl(붙여넣은 cURL)이 필요합니다' });
      const opt = {};
      if (b.fromYear) opt.fromYear = +b.fromYear;
      if (b.fromMonth) opt.fromMonth = +b.fromMonth;
      return sendJson(res, 200, await bizadvisor.refresh(b.curl, opt));
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message), partial: e.partial || null }); }
  }

  // ── AI 판매 분석 (Claude API, mkboard 방식) — GET 으로 두어 읽기전용 배포에서도 동작 ──
  if (u.pathname === '/api/ai/status') {
    const out = { ok: true, enabled: ai.enabled(), provider: ai.provider(), model: ai.model() };
    // ?check=1 — 키가 실제로 유효한지까지(토큰 비용 없음) + AI 분석 카드가 쓰는 모델
    if (u.searchParams.get('check') === '1') Object.assign(out, await ai.checkKey(), { funnel_models: { advice: funnelAiCard.MODEL(), detail: funnelAiCard.MODEL_DETAIL() } });
    return sendJson(res, 200, out);
  }
  if (u.pathname === '/api/ai/ask') {
    const q = u.searchParams.get('q') || '';
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    if (!q.trim()) return sendJson(res, 400, { ok: false, error: '질문을 입력하세요' });
    try { return sendJson(res, 200, { ok: true, ...(await ai.ask(q, start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // ── AI 채팅(멀티턴) — 대화 히스토리는 DB(ai_chats)가 source of truth. GET 으로 두어 읽기전용 배포에서도 동작 ──
  if (u.pathname === '/api/ai/chat') {
    const id = u.searchParams.get('id') || '';
    const msg = u.searchParams.get('msg') || '';
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    if (!msg.trim()) return sendJson(res, 400, { ok: false, error: '질문을 입력하세요' });
    try {
      let conv = id ? await aiChats.get(id) : null;
      if (!conv) conv = await aiChats.create(start, end);
      conv.messages = conv.messages || [];
      const now = new Date().toISOString();
      conv.messages.push({ role: 'user', content: msg, ts: now });
      if (!conv.title || conv.title === '새 대화') conv.title = msg.slice(0, 40);
      if (start) conv.start = start;
      if (end) conv.end = end;
      const r = await ai.chat(conv.messages, conv.start, conv.end);
      conv.messages.push({ role: 'assistant', content: r.text, ts: new Date().toISOString(), model: r.model });
      await aiChats.save(conv);
      return sendJson(res, 200, { ok: true, id: conv.id, title: conv.title, text: r.text, model: r.model });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/ai/chats') { // 대화 목록
    try { return sendJson(res, 200, { ok: true, chats: await aiChats.list() }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/ai/chat/get') { // 대화 1건(전체 메시지)
    try { const conv = await aiChats.get(u.searchParams.get('id') || ''); return sendJson(res, conv ? 200 : 404, conv ? { ok: true, chat: conv } : { ok: false, error: '대화 없음' }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/ai/chat/delete') { // 대화 삭제
    try { const n = await aiChats.remove(u.searchParams.get('id') || ''); return sendJson(res, 200, { ok: true, deleted: n }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // ── Cafe24 상품 검색 (프로모션 대상 선택용) ──
  if (u.pathname === '/api/cafe24/products/search') {
    try { return sendJson(res, 200, { ok: true, items: await cafe24Products.search(u.searchParams.get('q') || '', u.searchParams.get('limit')) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // ── 통합 상품 검색 (몰별: Cafe24/스마트스토어 + 카탈로그 누적, offset 페이지네이션) ──
  if (u.pathname === '/api/products/search') {
    try { return sendJson(res, 200, { ok: true, ...(await products.search(u.searchParams.get('q') || '', u.searchParams.get('mall') || '', u.searchParams.get('limit'), u.searchParams.get('offset'))) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // ── MD 데이터: 주문 거울 적재 ──
  if (u.pathname === '/api/ingest') {
    const months = Math.min(Number(u.searchParams.get('months') || 12), 24);
    console.log(`[${new Date().toISOString()}] /api/ingest months=${months}`);
    try {
      const meta = await ingest.syncOrders(months);
      return sendJson(res, 200, { ok: true, ...meta });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 이번 달(또는 ?ym=YYYY-MM) 주문 동기화
  if (u.pathname === '/api/sync-month') {
    const ym = u.searchParams.get('ym') || undefined;
    console.log(`[${new Date().toISOString()}] /api/sync-month ${ym || '(이번 달)'}`);
    try { return sendJson(res, 200, { ok: true, ...(await ingest.syncMonth(ym)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 주문→사용쿠폰명 매핑 적재 (order_coupons) — ⑤ 적립금·쿠폰 드릴다운용
  if (u.pathname === '/api/sync-coupon-names') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    console.log(`[${new Date().toISOString()}] /api/sync-coupon-names ${start}~${end}`);
    try {
      const r = await couponsLib.syncCouponNames(start, end, { onProgress: (p) => { if (p.done % 50 === 0) console.log(`  쿠폰명 적재 ${p.done}/${p.total} · 매핑주문 ${p.orders}`); } });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // ── 스마트스토어(네이버 커머스) ──
  if (u.pathname === '/api/smartstore/status') {
    try {
      const st = await smartstoreIngest.syncStatus();
      return sendJson(res, 200, { ok: true, enabled: smartstore.enabled(), ...st });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/smartstore/analysis') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await smartstoreAnalysis.analyze(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/smartstore/payment') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await smartstoreAnalysis.paymentAnalysis(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/smartstore/detail') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    const kind = u.searchParams.get('kind') || '';
    const value = u.searchParams.get('value') || '';
    try { return sendJson(res, 200, { ok: true, ...(await smartstoreAnalysis.detailOrders(start, end, kind, value)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/smartstore/biz-promote' || u.pathname === '/api/smartstore/biz-promote.csv') {
    const months = Number(u.searchParams.get('months') || 3);
    try {
      const data = await smartstoreAnalysis.bizPromote(months);
      if (u.pathname.endsWith('.csv')) {
        const H = ['주문자ID', '이름', '연락처', '본품구매일', '경과개월', '구매본품'];
        const rows = data.rows.map((r) => [r.orderer_id, r.name, r.tel, r.mainDate, r.monthsSince, (r.products || []).join(' / ')]);
        return sendCsv(res, `스마트스토어_비즈유도_${months}개월_${report.todayStr()}.csv`, H, rows);
      }
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/smartstore/line-tier') {
    const line = u.searchParams.get('line') || '';
    const tier = u.searchParams.get('tier') || '';
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await smartstoreAnalysis.lineTierProducts(start, end, line, tier)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/smartstore/sync-month') {
    if (smartstore.onVercel()) { // 고정IP 필요 → cloudtype 위임(최근 31일 Cafe24+스마트스토어 적재)
      try {
        const r = await cloudtypeSync('/sync/run', { method: 'POST', body: { task: 'daily', days: 31 } });
        return sendDelegated(res, r);
      } catch (e) { return sendJson(res, 502, { ok: false, delegated: true, error: 'cloudtype 트리거 실패: ' + e.message }); }
    }
    if (!smartstore.enabled()) return sendJson(res, 400, { ok: false, error: '네이버 커머스 자격증명 미설정(.env NAVER_COMMERCE_CLIENT_ID/SECRET)' });
    const ym = u.searchParams.get('ym') || undefined;
    console.log(`[${new Date().toISOString()}] /api/smartstore/sync-month ${ym || '(이번 달)'}`);
    try { return sendJson(res, 200, { ok: true, ...(await smartstoreIngest.syncMonth(ym)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 최근 N일(기본 7일) 동기화 — 월 동기화보다 API 호출 적음
  if (u.pathname === '/api/smartstore/sync-week') {
    if (smartstore.onVercel()) { // 고정IP 필요 → cloudtype 위임(최근 N일 Cafe24+스마트스토어 적재 + 워밍)
      try {
        const r = await cloudtypeSync('/sync/run', { method: 'POST', body: { task: 'daily', days: Math.max(1, Math.min(31, Number(u.searchParams.get('days') || 7))) } });
        return sendDelegated(res, r);
      } catch (e) { return sendJson(res, 502, { ok: false, delegated: true, error: 'cloudtype 트리거 실패: ' + e.message }); }
    }
    if (!smartstore.enabled()) return sendJson(res, 400, { ok: false, error: '네이버 커머스 자격증명 미설정(.env NAVER_COMMERCE_CLIENT_ID/SECRET)' });
    const days = Math.max(1, Math.min(31, Number(u.searchParams.get('days') || 7)));
    const endD = new Date();
    const startD = new Date(); startD.setDate(startD.getDate() - (days - 1));
    const pad2 = (n) => String(n).padStart(2, '0');
    const f = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    console.log(`[${new Date().toISOString()}] /api/smartstore/sync-week ${f(startD)}~${f(endD)} (${days}일)`);
    try { return sendJson(res, 200, { ok: true, days, ...(await smartstoreIngest.syncRange(f(startD), f(endD))) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  if (u.pathname === '/api/ingest/status') {
    try { return sendJson(res, 200, { ok: true, ...(await ingest.syncStatus()) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/groups') {
    try { return sendJson(res, 200, { ok: true, groups: await segments.listGroups() }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // ── 프로모션 구매 고객 성과 ──
  if (u.pathname === '/api/promotions') {
    const start = u.searchParams.get('start') || report.todayStr().slice(0, 8) + '01';
    const end = u.searchParams.get('end') || Y();
    try {
      const data = await promotions.couponPerformance(start, end);
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // ── 특정 쿠폰의 구매 고객 명단 (JSON / CSV) ──
  if (u.pathname === '/api/coupon-buyers' || u.pathname === '/api/coupon-buyers.csv') {
    const couponNo = u.searchParams.get('coupon_no');
    const start = u.searchParams.get('start') || report.todayStr().slice(0, 8) + '01';
    const end = u.searchParams.get('end') || Y();
    if (!couponNo) return sendJson(res, 400, { ok: false, error: 'coupon_no 필요' });
    try {
      const data = await promotions.couponBuyers(couponNo, start, end);
      if (u.pathname.endsWith('.csv')) {
        const H = ['회원ID', '이름', '연락처', '이메일', '가입일', '가입개월', '등급', '구분', '주문수', '구매액', '사용일', '구매상품'];
        const rows = data.rows.map((r) => [r.member_id, r.name, r.cellphone, r.email, r.created_date, r.tenureMonths, r.group_no, r.segment, r.orders, r.amount, r.usedDate, (r.products || []).join(' / ')]);
        return sendCsv(res, `프로모션구매고객_${couponNo}_${start}_${end}.csv`, H, rows);
      }
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 자사몰: 쿠폰 사용(coupon_discount>0) 구매 고객 명단 — 사용 쿠폰명 포함 (JSON / CSV)
  if (u.pathname === '/api/cafe24/coupon-used-buyers' || u.pathname === '/api/cafe24/coupon-used-buyers.csv') {
    const start = u.searchParams.get('start') || report.todayStr().slice(0, 8) + '01';
    const end = u.searchParams.get('end') || Y();
    try {
      const data = await promotions.couponUsedBuyers(start, end);
      if (u.pathname.endsWith('.csv')) {
        const H = ['이름', '회원ID', '연락처', '이메일', '가입일', '등급', '구분', '주문수', '구매액', '쿠폰할인', '사용 쿠폰', '구매상품', '최근구매일'];
        const rows = data.rows.map((r) => [r.name, r.member_id, r.cellphone, r.email, r.created_date, r.group_no, r.segment, r.orders, r.amount, r.couponDiscount, (r.coupons || []).join(' | '), (r.products || []).slice(0, 5).join(', '), r.lastDate]);
        return sendCsv(res, `쿠폰사용구매고객_${start}_${end}.csv`, H, rows);
      }
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // ── 상품태그 프로모션 ([클리어런스]/[공동구매]...) 매출 집계 (JSON / CSV) ──
  if (u.pathname === '/api/tag-promotions' || u.pathname === '/api/tag-promotions.csv') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try {
      const data = await tagPromotions.tagPromotionSales(start, end);
      if (u.pathname.endsWith('.csv')) {
        const H = ['프로모션태그', '매출', '수량', '주문수', '기간할인', '쿠폰할인', '총할인', '상품종수'];
        const rows = data.tags.map((t) => [t.tag, t.sales, t.qty, t.orders, t.directDiscount, t.couponDiscount, t.totalDiscount, t.productCount]);
        return sendCsv(res, `상품태그프로모션_${start}_${end}.csv`, H, rows);
      }
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 특정 태그 상세 — 상품별 + 일별 (집계)
  if (u.pathname === '/api/tag-detail') {
    const tag = u.searchParams.get('tag');
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    if (!tag) return sendJson(res, 400, { ok: false, error: 'tag 필요' });
    try { return sendJson(res, 200, { ok: true, ...(await tagPromotions.tagPromotionDetail(tag, start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 특정 태그 구매 고객 명단 (드릴다운, JSON / CSV)
  if (u.pathname === '/api/tag-buyers' || u.pathname === '/api/tag-buyers.csv') {
    const tag = u.searchParams.get('tag');
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    if (!tag) return sendJson(res, 400, { ok: false, error: 'tag 필요' });
    try {
      const data = await tagPromotions.tagPromotionBuyers(tag, start, end);
      if (u.pathname.endsWith('.csv')) {
        const H = ['회원ID', '이름', '연락처', '이메일', '가입일', '가입개월', '등급', '구분', '주문수', '구매액', '구매상품'];
        const rows = data.rows.map((r) => [r.member_id, r.name, r.cellphone, r.email, r.created_date, r.tenureMonths, r.group_no, r.segment, r.orders, r.amount, (r.products || []).join(' / ')]);
        return sendCsv(res, `태그구매고객_${tag}_${start}_${end}.csv`, H, rows);
      }
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  // 상품 분석 — 카테고리/충전재/제품TOP/색상/요일 + CVR
  if (u.pathname === '/api/product-analysis') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try {
      const data = await productAnalysis.analyze(start, end);
      // CVR = 구매건수 / 방문수
      let visits = 0;
      try { const v = await analytics.dailyVisitors(start, end, 'total'); visits = v.reduce((a, r) => a + (r.visits || 0), 0); } catch (_) {}
      data.kpis.visits = visits;
      data.kpis.cvr = visits ? data.kpis.orders / visits : 0;
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // 제품라인 × 충전재 셀 클릭 → 판매 제품 상세
  if (u.pathname === '/api/line-tier') {
    const line = u.searchParams.get('line') || '';
    const tier = u.searchParams.get('tier') || '';
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await productAnalysis.lineTierProducts(start, end, line, tier)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // 적립금/쿠폰 사용 분류 + 공동구매 주문
  if (u.pathname === '/api/benefit') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await benefit.benefitUsage(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/benefit-orders') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    const type = u.searchParams.get('type') || '';
    try { return sendJson(res, 200, { ok: true, ...(await benefit.benefitOrders(start, end, type)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }
  if (u.pathname === '/api/groupbuy') {
    const start = u.searchParams.get('start') || (report.todayStr().slice(0, 8) + '01');
    const end = u.searchParams.get('end') || Y();
    try { return sendJson(res, 200, { ok: true, ...(await benefit.groupBuy(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // 구매 패턴 — 커버 동시구매(attach) / 주문구성(단품·묶음)
  if (u.pathname === '/api/patterns') {
    const start = u.searchParams.get('start') || null;
    const end = u.searchParams.get('end') || null;
    try { return sendJson(res, 200, { ok: true, ...(await patterns.purchasePatterns(start, end)) }); }
    catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // ── 비즈 구매 유도 고객 (본품 구매 후 N개월·비즈 미구매) JSON / CSV ──
  if (u.pathname === '/api/biz-promote' || u.pathname === '/api/biz-promote.csv') {
    const months = Number(u.searchParams.get('months') || 3);
    const force = u.searchParams.get('fresh') === '1';
    try {
      const data = await segments.bizPromote(months, { force });
      if (u.pathname.endsWith('.csv')) {
        const H = ['회원ID', '이름', '연락처', '이메일', '마케팅수신', 'SMS수신', '이메일수신', '가입일', '가입개월', '등급', '본품구매일', '경과개월', '구매본품'];
        const rows = data.rows.map((r) => [r.member_id, r.name, r.cellphone, r.email, r.marketing, r.smsAgree ? 'Y' : 'N', r.mailAgree ? 'Y' : 'N', r.created_date, r.tenureMonths, r.group_no, r.mainDate, r.monthsSince, (r.products || []).join(' / ')]);
        return sendCsv(res, `비즈유도고객_${months}개월_${report.todayStr()}.csv`, H, rows);
      }
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  // ── 상품그룹 세그먼트 (JSON / CSV) ──
  if (u.pathname === '/api/segment' || u.pathname === '/api/segment.csv') {
    const group = u.searchParams.get('group') || '커버';
    const mode = u.searchParams.get('mode') === 'only' ? 'only' : 'bought';
    const tenureMonths = Number(u.searchParams.get('tenure') || 0);
    const start = u.searchParams.get('start') || null;
    const end = u.searchParams.get('end') || null;
    try {
      const data = await segments.segmentByGroup(group, { mode, tenureMonths, start, end, withPII: true });
      if (u.pathname.endsWith('.csv')) {
        const H = ['회원ID', '이름', '연락처', '이메일', '가입일', '가입개월', '등급', '주문수', '총구매액', '첫주문', '최근주문', '구매상품'];
        const rows = data.rows.map((r) => [r.member_id, r.name, r.cellphone, r.email, r.created_date, r.tenureMonths, r.group_no, r.orders, r.spend, r.firstDate, r.lastDate, (r.products || []).join(' / ')]);
        return sendCsv(res, `세그먼트_${group}_${mode}_${tenureMonths}m.csv`, H, rows);
      }
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) { return sendJson(res, 500, { ok: false, error: String(e.message) }); }
  }

  if (u.pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'unknown api route' });
  return serveStatic(res, u.pathname);
}

// 매일 00시(로컬=KST) 자동 동기화 스케줄러 — 의존성 없이 setTimeout 으로 다음 자정까지 대기 후 24h 반복.
//  ENABLE_DAILY_SYNC=1 인 항상 켜진 호스트(ychat 등)에서만 켠다. 배포(Vercel/READ_ONLY)에선 절대 켜지 말 것.
function msUntilNextMidnight() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 10); // 00:00:10
  return next.getTime() - now.getTime();
}
function startDailyScheduler() {
  if (process.env.ENABLE_DAILY_SYNC !== '1') return;
  if (process.env.READ_ONLY === '1') { console.log('[scheduler] READ_ONLY 이므로 자동 동기화 비활성'); return; }
  const days = Number(process.env.DAILY_SYNC_DAYS || 7);
  const run = async () => {
    try { console.log(`[scheduler] 00시 자동 동기화 시작 (최근 ${days}일)`); await dailySync.runDaily({ days }); }
    catch (e) { console.error('[scheduler] 자동 동기화 실패:', e.message); }
  };
  const schedule = () => {
    const wait = msUntilNextMidnight();
    console.log(`[scheduler] 다음 자동 동기화까지 ${(wait / 3600000).toFixed(1)}시간`);
    setTimeout(async () => { await run(); schedule(); }, wait); // 매 자정마다 재예약
  };
  if (process.env.DAILY_SYNC_ON_BOOT === '1') run(); // 기동 직후 1회(옵션)
  schedule();
}

const server = http.createServer(handle);
// 로컬에서 직접 실행할 때만 리슨 (Next/Vercel에서 require 시에는 서버를 띄우지 않음)
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`\n🟢 Cafe24 분석 대시보드  →  http://localhost:${PORT}`);
    console.log(`   mall=${cafe24.MALL} | 캐시DB=${store.configured() ? store.DB_NAME : '미설정'} | 기본구간=어제(${report.yesterdayStr()})\n`);
    startDailyScheduler();
  });
}

module.exports = { handle };
