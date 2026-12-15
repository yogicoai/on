'use strict';

/**
 * 윈터페스타 2026 「쇼핑지원금 뽑기」 이벤트 현황 — MCP 도구 winter_event 용.
 *
 *   · 데이터 원본 = adminChat 서버(클라우드타입 adminchat)의 관리 화면 API(/winter-admin.html 이 쓰는 것)를 그대로 읽는다.
 *       뽑기 기록   = adminChat DB. 쿠폰 종류별 뽑힌/받은 인원, 카톡 공유, 2회차 적립금.
 *       카페24 발급 = 카페24 쿠폰 발급내역. 실제로 쿠폰함에 들어간 장 수와 쓴 장 수(무료배송 쿠폰 포함).
 *   · 쿠폰 이름·번호·테스트 계정 빼기 같은 규칙은 adminChat 에만 둔다 — 여기서 다시 정하지 않는다
 *     (12-03 처럼 쿠폰 번호가 바뀌어도 이쪽은 고칠 것이 없다).
 *   · 환경변수
 *       WINTER_DRAW_ADMIN_KEY  관리 화면에 넣는 그 키 (필수). 저장소가 공개라 코드에 두지 않는다.
 *                              adminchat 처럼 없으면 CHUSEOK_ADMIN_KEY → REST_MOMENT_ADMIN_KEY 순서로 쓴다
 *                              (adminchat 에는 2026-12 현재 둘 다 없고, 관리 화면 전부가 쉼 순간 관리 키 REST_MOMENT_ADMIN_KEY 를 같이 쓴다).
 *       WINTER_DRAW_API        이벤트 서버 주소 (기본 = 운영 adminchat)
 *   · 개인정보: 집계만 돌려준다. 회원 아이디 명단은 관리 화면에서만 본다.
 *   · 읽기 전용. 다만 카페24 숫자가 5분보다 오래됐으면 adminChat 에 "카페24 발급내역 다시 불러오기"를 부탁한다
 *     (관리 화면의 '카페24 사용 현황 불러오기' 버튼과 같은 일 — 카페24 조회만 하고 아무것도 바꾸지 않는다).
 */

const EVENT = {
  이름: '윈터페스타 2026 쇼핑지원금 뽑기',
  기간: '2026-12-04 ~ 2026-12-27',
  start: '2026-12-04',
  end: '2026-12-27',
  페이지: 'https://yogibo.kr/event/yogibo/2026/12_promotion.html',
};
const BASE = () => String(process.env.WINTER_DRAW_API || 'https://port-0-admichat-lzgmwhc4d9883c97.sel4.cloudtype.app').replace(/\/+$/, '');
// adminChat(winterDrawAdmin.js)과 같은 순서로 고른다 — adminchat 에 있는 관리 키 줄을 이름·값 그대로 복사해 오면 된다
const KEY = () => String(process.env.WINTER_DRAW_ADMIN_KEY || process.env.CHUSEOK_ADMIN_KEY || process.env.REST_MOMENT_ADMIN_KEY || '').trim();
const CAFE24_FRESH_MS = 5 * 60 * 1000;   // adminChat 이 카페24 발급내역을 다시 쓰는 시간과 같게
const WAIT_MS = 25 * 1000;               // 카페24 발급내역을 기다리는 최대 시간 (MCP 답이 너무 늦지 않게)
const POLL_MS = 2000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kstText = (ms) => (ms ? new Date(Number(ms) + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16) : null);
const pct = (a, b) => (b ? +((a / b) * 100).toFixed(1) : null);

async function call(method, path) {
  const key = KEY();
  if (!key) {
    throw new Error('MCP 서버에 윈터 이벤트 관리 키가 없습니다 — 클라우드타입 adminchat 환경변수의 관리 키 줄(REST_MOMENT_ADMIN_KEY)을 이름·값 그대로 MCP 서비스(yogibo-onmcp) 환경변수에 넣고 다시 시작해 주세요.');
  }
  let res;
  try {
    res = await fetch(BASE() + path, {
      method,
      headers: { 'x-winter-admin-key': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    const why = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? '20초 동안 응답 없음' : (e && e.message) || String(e);
    throw new Error(`이벤트 서버(adminchat)에 연결하지 못했습니다: ${why}`);
  }
  let body = null;
  try { body = await res.json(); } catch (_) { /* 게이트웨이 에러 페이지 등 JSON 이 아닌 답 */ }
  if (res.status === 401) throw new Error('관리 키가 맞지 않습니다 — MCP 서비스(yogibo-onmcp)에 넣은 관리 키 값을 adminchat 의 관리 키(REST_MOMENT_ADMIN_KEY)와 같게 맞춰 주세요.');
  if (res.status === 403 && body && body.notConfigured) throw new Error('이벤트 서버(adminchat)에 관리 키가 설정돼 있지 않습니다.');
  if (!res.ok || !body || body.ok === false) {
    throw new Error(`이벤트 서버 응답 오류 (${res.status})${body && body.message ? ': ' + body.message : ''}`);
  }
  return body;
}

const getStats = () => call('GET', '/api/winter-draw/admin/stats');

// 카페24 숫자를 새로 불러와야 하나 — 한 번도 안 불렀거나 5분이 지났거나 지난번에 실패한 쿠폰이 있으면
function cafe24Stale(s) {
  return (s.coupons || []).some((c) => {
    const k = c.cafe24 || {};
    if (k.loading) return false;
    return !k.at || Date.now() - Number(k.at) > CAFE24_FRESH_MS;
  });
}

function shape(s, { cafe24, note }) {
  const t = s.totals || {};
  const perPoint = t.pointMembers ? Math.round(t.pointTotal / t.pointMembers) : null;

  const coupons = (s.coupons || []).map((c) => {
    const k = c.cafe24 || {};
    const row = {
      쿠폰: c.label,
      쿠폰번호: c.couponNo,
      받는_사람: c.target,
      뽑힌_인원: c.drawn,           // 무료배송 쿠폰은 뽑기와 상관없어서 null
      쿠폰_받은_인원: c.issued,
    };
    if (cafe24) {
      row.카페24_발급 = k.issued == null ? null : k.issued;
      row.카페24_사용 = k.used == null ? null : k.used;
      row.카페24_사용률_pct = k.issued ? pct(k.used, k.issued) : null;
      if (k.loading) row.카페24_상태 = `불러오는 중 (${k.progress || 0}장까지 셈)`;
      if (k.error) row.카페24_오류 = k.error;
      if (k.truncated) row.카페24_주의 = '발급이 8,000장을 넘어 뒤쪽은 세지 못했습니다';
      if (k.at) row.카페24_기준 = kstText(k.at);
    }
    return row;
  });

  const draws = coupons.filter((c) => c.뽑힌_인원 != null);
  const out = {
    이벤트: EVENT.이름,
    이벤트_기간: EVENT.기간,
    페이지: EVENT.페이지,
    기준시각: kstText(Date.now()),
    합계: {
      뽑기_참여: t.participants || 0,
      쿠폰_받음: t.issued || 0,
      쿠폰_아직_못받음: t.waiting || 0,
      카톡_공유: t.shared || 0,
      적립금_받은_인원: t.pointMembers || 0,
      적립금_총액: t.pointTotal || 0,
      ...(perPoint ? { 적립금_1인: perPoint } : {}),
      적립금_확인필요: t.problem || 0,
    },
    쿠폰별: coupons,
  };
  if (cafe24) {
    const loaded = draws.filter((c) => c.카페24_발급 != null);
    out.뽑기쿠폰_카페24_합계 = loaded.length
      ? { 발급: loaded.reduce((n, c) => n + c.카페24_발급, 0), 사용: loaded.reduce((n, c) => n + c.카페24_사용, 0), 집계한_쿠폰: `${loaded.length}/${draws.length}종` }
      : null;
  }
  out.날짜별 = (s.days || []).map((d) => ({
    날짜: d.day, 뽑기: d.drawn, 쿠폰_받음: d.issued, 카톡_공유: d.shared, 적립금_지급: d.point,
    ...(d.day < EVENT.start ? { 비고: '이벤트 시작 전 — 사내 시험일 수 있음' } : {}),
  }));
  out.읽는_법 = [
    '뽑기 숫자(뽑힌·받은 인원, 공유, 적립금)는 이벤트 페이지 기록이다. 테스트 계정은 빠져 있다.',
    '카페24 발급·사용은 카페24 쿠폰 발급내역의 장 수다. 같은 쿠폰을 다른 경로로 받은 사람과 한 사람이 여러 장 받은 것까지 들어가서 뽑기 숫자와 다를 수 있다.',
    '무료배송 쿠폰은 뽑기와 상관없이 버튼으로 받는 쿠폰이라 카페24 숫자로만 본다.',
    '적립금_확인필요 = 카페24 지급 결과를 못 받은 건. 관리 화면(winter-admin.html)의 확인 필요 목록에서 본다.',
    '회원 아이디 명단은 이 도구에 없다(관리 화면에서만 본다).',
  ];
  if (note) out.안내 = note;
  return out;
}

/**
 * 이벤트 전체 현황.
 *   cafe24=true(기본)면 카페24 발급·사용 수까지. 5분보다 오래됐으면 새로 불러오게 하고 최대 25초 기다린다.
 */
async function summary({ cafe24 = true } = {}) {
  let s = await getStats();
  let note = null;
  if (cafe24) {
    const stale = cafe24Stale(s);
    if (stale && !s.loadingAll) await call('POST', '/api/winter-draw/admin/cafe24/load');
    if (stale || s.loadingAll) {
      const until = Date.now() + WAIT_MS;
      do {
        await sleep(POLL_MS);
        s = await getStats();
      } while (s.loadingAll && Date.now() < until);
      if (s.loadingAll) note = '카페24 발급내역을 아직 불러오는 중입니다. 1~2분 뒤 다시 물어보면 전체 숫자가 나옵니다(그때까지 카페24 칸은 비어 있거나 지난 숫자).';
    }
  }
  return shape(s, { cafe24, note });
}

// 날짜별 표를 기간으로 자르고 기간 합계를 붙인다. 쿠폰 종류별·카페24 숫자는 날짜로 나뉘지 않아 전체 누적 그대로.
function clip(out, start, end, label) {
  const rows = out.날짜별.filter((d) => d.날짜 >= start && d.날짜 <= end);
  const sum = (k) => rows.reduce((n, d) => n + (Number(d[k]) || 0), 0);
  return {
    ...out,
    조회_기간: `${start} ~ ${end}${label ? ` (${label})` : ''}`,
    기간_합계: { 뽑기: sum('뽑기'), 쿠폰_받음: sum('쿠폰_받음'), 카톡_공유: sum('카톡_공유'), 적립금_지급: sum('적립금_지급') },
    날짜별: rows,
    기간_주의: '합계·쿠폰별·카페24 숫자는 이벤트 전체 누적이다. 기간으로 나뉘는 것은 기간_합계와 날짜별뿐.',
  };
}

module.exports = { summary, clip, EVENT };
