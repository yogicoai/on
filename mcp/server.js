'use strict';

/**
 * Yogibo 판매분석 MCP 서버 — 기존 lib/ 분석 함수들을 MCP 도구로 노출.
 *   Claude(Desktop/웹 커넥터)가 이 도구들을 호출해 MongoDB 집계 데이터를 직접 조회·분석한다.
 *   ※ 고객 개인정보(이름·연락처 등)는 노출하지 않음 — 집계/성과 데이터만.
 *
 *   실행:
 *     - stdio(로컬 Claude Desktop): node mcp/server.js
 *     - HTTP(원격 호스팅):          node mcp/server.js --http   (PORT, MCP_TOKEN 환경변수)
 */

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const { parsePeriod } = require('../lib/period'); // 기간 자연어 파서("지난달","최근 7일" 등) — 날짜 도구 공용

const productAnalysis = require('../lib/productAnalysis');
const smartstoreAnalysis = require('../lib/smartstoreAnalysis');
const promoPerformance = require('../lib/promoPerformance');
const bizadvisor = require('../lib/bizadvisor');
const otherChannels = require('../lib/otherChannels');
const compare = require('../lib/compare');
const target = require('../lib/target');
const productPrices = require('../lib/productPrices');
const forecast = require('../lib/forecast');
const adEfficiency = require('../lib/adEfficiency'); // 광고효율 (adboard, 별도 클러스터 MONGODB_URI)
const naverSearchAd = require('../lib/naverSearchAd'); // 네이버 검색광고 API 실시간 조회(캠페인·광고그룹·키워드·상품, 조회 전용)
const dailyReport = require('../lib/dailyReport');    // 온라인 매출(이카운트) — ad_vs_sales 교차용
const marketing = require('../lib/marketing');        // 통합 마케팅 개요(매출+광고+트래픽 교차)
const orders = require('../lib/orders');               // 자사몰 회원/비회원 결제 분석
const tagPromotions = require('../lib/tagPromotions'); // 자사몰 상품태그별 매출
const benefit = require('../lib/benefit');             // 자사몰 적립금·쿠폰 사용 분석
const analytics = require('../lib/analytics');         // 자사몰 유입경로 상세(광고소스·검색어·도메인)
const returns = require('../lib/returns');             // 반품/취소·순매출(자사몰+스토어)
const retention = require('../lib/retention');         // 고객 재구매/LTV/리텐션(자사몰)
const offline = require('../lib/offline');             // 오프라인 매장 판매(off.orders) + 온·오프 비교
const jwasuLeague = require('../lib/jwasuLeague');     // Y리그(좌수왕·캐스트·스토어)
const workSchedule = require('../lib/workSchedule');   // 매니저 근무 스케줄(오프라인 매장)
const briefing = require('../lib/briefing');           // 일일 브리핑(온+오프+광고+목표 요약)
const delivery = require('../lib/delivery');           // 매장 택배 배송 조회(PII 마스킹)
const stockTrend = require('../lib/stockTrend');       // 재고 일별 스냅샷 추이
const segments = require('../lib/segments');           // 비즈 충전 유도 대상(본품 N개월 경과·비즈 미구매)
const voc = require('../lib/voc');                     // 자사몰 게시판 VOC(리뷰·Q&A·A/S)
const cafe24api = require('../lib/cafe24');            // 진행중 혜택 등 Admin API 직접 조회용
const ssExtra = require('../lib/smartstoreExtra');     // 스마트스토어 상품/재고·정산(네이버 커머스 API)
const couponUsage = require('../lib/couponUsage');     // 쿠폰 사용 현황·쿠폰별 구매 주문 리스트
const csTools = require('../lib/csTools');             // CS: 주문 통합조회·게시판 미답변 체크
const csKnowledge = require('../lib/csKnowledge');     // CS: 정책/FAQ 지식·과거 답변 사례(응답 초안용)
const csSelfGuide = require('../lib/csSelfGuide');     // CS 셀프가이드 FAQ 검색(cs-self-guide 앱 DB)
const reviews = require('../lib/reviews');             // 리뷰 분석 — 마케팅팀 지식 문서·카피 은행·리뷰 원문(scripts/import-reviews.js 적재)
const alerts = require('../lib/alerts');               // 경보 스캔 — "오늘 챙길 것"(이상신호 자동 감지)
const cafe24Stock = require('../lib/cafe24Stock');     // 자사몰 옵션별 진열 재고/품절
const dailyBreakdown = require('../lib/dailyBreakdown'); // 일별 온·오프 + 날짜별 최다판매(원샷)
const jwasuSales = require('../lib/jwasuSales');        // 좌수(상담)↔매출 상관·매장별 효율(원샷)
const jwasuStats = require('../lib/jwasuStats');        // 좌수 조회 — 기간 그대로·일별·매장별·매니저 전원(DB 원본)
const productCatalog = require('../lib/productCatalog'); // 제품/색상 카탈로그(이름·hex·이미지) 마스터
const imageAssets = require('../lib/imageAssets');       // 이미지 자료 — imgCreate DB 읽기 전용("이미지" 키워드 전용, 정보·링크만)
const yoyAnalysis = require('../lib/yoyAnalysis'); // 전사 기간 대 기간 비교(연월 원샷)
const b2bCsSales = require('../lib/b2bCsSales');   // B2B·CS 매출(이카운트 거래처그룹 B2B·샐리필_B2B·CS) — 온·오프 원장에 없는 별도 매출
const skuSales = require('../lib/skuSales');       // 품번(품목코드)별 판매 — 온+오프 전 채널, 커버 소진 환산
const winterEvent = require('../lib/winterEvent'); // 윈터페스타 2026 쇼핑지원금 뽑기 현황 — adminChat 관리 화면 API 읽기(WINTER_DRAW_ADMIN_KEY)
const couponIssued = require('../lib/couponIssued'); // 자사몰 쿠폰 받은(다운로드·발급) 장 수 — 카페24 발급 내역 일별 저장(cafe24_coupon_issued_daily)

const ok = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });
const fail = (e) => ({ content: [{ type: 'text', text: 'ERROR: ' + ((e && e.message) || String(e)) }], isError: true });
const wrap = (fn) => async (args) => { try { return ok(await fn(args)); } catch (e) { return fail(e); } };
const num = (v, d) => (Number.isFinite(+v) && +v > 0 ? +v : d);

// 재고 도구의 수요 기준 표기 — 계산은 그대로 두고 응답에 기준만 밝힌다(오프라인 제외 사실을 모르면 부족 발주를 알아채기 어렵다).
//   기준 변경(오프라인 포함 등)은 MD 결정 사항 — 요청이 올 때만 바꾼다.
const FORECAST_BASIS = '온라인 판매만(자사몰·스마트스토어·외부채널, 이카운트 출고일) · 상품명×색상 그대로 · 오프라인 판매 제외. '
  + '전 채널(오프라인 포함) 품번별 판매는 sku_sales 로 확인.';
const REORDER_BASIS = '월평균 수요 = 온라인 판매만(자사몰·스마트스토어·외부채널, 최근 완료월) · 커버·이너는 같은 색 본품 판매 포함(등급·EPP 통합) · 오프라인 판매 제외. '
  + '오프라인 포함 수요는 sku_sales(family=true, 커버 소진 환산)로 확인 — 기준 변경은 MD 결정 사항.';

// ── 기간 입력 처리 (period 자연어 → start/end) ──────────────────────────────
// period가 있으면 파서로 풀고, 없으면 start/end 그대로. 순수 날짜 도구는 wrapR, mode 도구는 withPeriod 사용.
const hasPeriod = (a) => a && a.period != null && String(a.period).trim() !== '';
const RANGE = (a = {}) => {
  if (hasPeriod(a)) { const p = parsePeriod(a.period); return { start: p.start, end: p.end, label: p.label }; }
  if (a.start && a.end) return { start: a.start, end: a.end, label: null };
  throw new Error('기간이 필요합니다 — period(예: "지난달","최근 7일","2026년 7월","6월부터") 또는 start·end(YYYY-MM-DD)를 주세요.');
};
// 순수 (start,end) 도구용: RANGE로 풀어 fn(start,end,args) 호출 + 응답에 실제 해석 구간 표기
const wrapR = (fn) => wrap(async (a) => {
  const r = RANGE(a);
  const out = await fn(r.start, r.end, a);
  return (r.label && out && typeof out === 'object' && !Array.isArray(out)) ? { 기간: `${r.start}~${r.end} (${r.label})`, ...out } : out;
});
// mode 도구용: period가 있으면 start/end를 채워 넣고 기존 핸들러 로직을 그대로 태움
const withPeriod = (a) => { if (hasPeriod(a)) { const p = parsePeriod(a.period); return { ...a, start: p.start, end: p.end, _periodLabel: p.label }; } return a || {}; };
// 기간 스키마 조각 — inputSchema에 ...RANGE_SCHEMA 로 펴 넣음
const PERIOD_FIELD = z.string().optional().describe('자연어 기간 — "지난달"·"최근 7일"·"이번달"·"2026년 7월"·"6월부터"·"2026-07-01~2026-07-15" 등. 지정하면 start/end 대신 사용(권장).');
const RANGE_SCHEMA = {
  start: z.string().optional().describe('시작일 YYYY-MM-DD (period 지정 시 생략 가능)'),
  end: z.string().optional().describe('종료일 YYYY-MM-DD (period 지정 시 생략 가능)'),
  period: PERIOD_FIELD,
};

// who = 요청한 토큰({ name, scope }) — 리뷰 회의 원문처럼 토큰별로 보는 범위가 다른 도구가 쓴다. 로컬 stdio 는 undefined.
function build(who) {
  const server = new McpServer({ name: 'yogibo-sales', version: '1.0.0' }, {
    // 클라이언트(Claude)에게 전달되는 전역 지침 — 통화·표기 규칙
    instructions: '이 서버의 모든 금액 수치는 대한민국 원(KRW)이다. 숫자 표기 규칙(반드시 준수): ' +
      '① "$", "₩" 등 통화 기호 금지 ② "9.3M", "70K", "1.2K" 같은 영문 축약(K/M/B) 절대 금지 — 금액이든 수량이든 모든 숫자에 적용 ③ 환율 환산 금지. ' +
      '모든 숫자는 천단위 콤마가 있는 전체 숫자로 쓴다: "70K~275K"(X) → "70,000원~275,000원"(O), "₩9.3M"(X) → "9,300,000원"(O). ' +
      '아주 큰 금액은 전체 숫자를 기본으로 하되 필요 시 "1.2억원" 같은 한국식 표현을 괄호로 보조 병기만 허용: "120,000,000원(1.2억원)". ' +
      '날짜/시간은 한국 시간(KST) 기준. 데이터는 매일 오전 9시(매출)·9시 30분(광고) 자동 갱신된다. ' +
      '기간 지정 규칙: 날짜 도구는 대부분 period 파라미터로 자연어 기간을 받는다("지난달","최근 7일","이번달","2026년 7월","6월부터","2026-07-01~2026-07-15" 등). ' +
      '사용자가 상대적 기간("지난달","이번 주" 등)을 말하면 start/end를 직접 계산하지 말고 period에 그 표현을 그대로 넘겨라 — 도구가 KST 기준으로 정확히 해석하고 응답의 "기간" 필드에 실제 조회 구간을 표기한다(오늘 날짜 오산·하루 밀림 방지). 특정 날짜를 아는 경우엔 start/end를 써도 된다. ' +
      '답변 분량 규칙: 도구가 반환한 목록/일별 데이터를 전부 옮겨 적지 말 것 — 핵심 요약 + 상위 5~10개만 표로 보여주고, ' +
      '나머지는 "전체 N건 중 상위만 표시, 더 필요하면 말씀하세요"로 안내한다. 한 답변이 과도하게 길어질 것 같으면 요약을 우선한다. ' +
      '라우팅 규칙: 사용자가 "오늘 챙길 것", "챙길 거 있어", "일일 점검", "이상 없어?"라고 하면 캘린더/일정/할일이 아니라 alerts 도구(업무 데이터 경보 스캔)를 호출한다. ' +
      '"어제 브리핑/어제 어땠어"는 daily_briefing. ' +
      '좌수 라우팅(중요): 좌수(상담 인원)를 보여 달라는 질문 — "좌수 보여줘", "일별 좌수", "매장별 좌수", "○○매장 좌수", "매니저별 좌수", "지난주 좌수", "좌수 목표·달성률", "좌수 추이" — 은 도구 이름을 말하지 않아도 offline_jwasu 를 호출한다(물어본 기간 그대로 · 매니저 전원 · 일별). ' +
      '좌수와 매출의 관계(상관·상담당 매출)는 jwasu_sales_analysis, Y리그 순위(좌수왕·캐스트·스토어)는 y_league. offline_sales 에는 좌수가 없다. ' +
      '매출·재고·광고·CS 등 업무 질문에 개인 메모리·외부 파일(엑셀/Drive)로 답하지 말고 반드시 이 서버 도구로 조회한다. ' +
      '기간 대 기간 비교 라우팅(중요): "2025년 8월 2026년 8월 성과분석", "작년 대비", "전년 동월 비교", "○월 어땠어" 처럼 두 기간(또는 전년 대비)을 비교하는 질문은 ' +
      'yoy_analysis 한 도구만 호출한다 — 전 채널(온·오프)·수량·객단가·상품기여·프로모션·광고를 한 번에 주고 데이터 결손까지 경고한다. sales_trend로 대체하지 말 것(자사몰+스토어만, 원장도 다름). ' +
      '품번(SKU) 라우팅: "품번/품목코드 ○○ 판매량", "이 상품 온·오프 합산 월평균", "커버 소진·ADS(일평균 판매)", "품번별 판매 TOP" 질문은 sku_sales 를 쓴다(전 채널·품번 기준). ' +
      '커버 재고 소진·ADS 는 family=true(커버 단품 + 같은 색 본품 합산). inventory 의 forecast/reorder 월평균은 온라인·상품명 기준이라 sku_sales 와 값이 다르다. ' +
      '원장 기준 규칙(중요): 자사몰 매출은 원장이 둘이다 — sales_trend·자사몰 상품분석은 Cafe24 주문일 기준, 그 외 대부분(yoy_analysis·marketing_*·promotion_performance·offline_*)은 이카운트 출고일 기준이다. ' +
      '두 기준의 숫자를 한 답변에서 합산·혼용하지 말고, 수치를 제시할 때 어느 기준인지 밝힌다. 출고 시차 때문에 최근 달은 출고 기준이 주문 기준보다 작게 나오는 것이 정상이다. ' +
      'CS 라우팅(중요): 반품·교환·환불·배송·세탁·쿠폰·회원·A/S·품절 등 정책/규정/FAQ성 질문("~하면 어떻게 돼?", "~ 규정/방법 알려줘" 포함)은 되묻지 말고 먼저 cs_self_guide(셀프가이드 FAQ) 또는 cs_reference(mode:policy 공식 정책)로 조회해 원문 근거로 답한다. 원문에 없을 때만 "공식 정책 없음"으로 안내하고 추측하지 않는다. 주문번호가 나오면 cs_order_lookup, "미답변/답변 놓친" 은 cs_unanswered. ' +
      '주문 상태 라우팅: "배송준비중 몇 건", "지금 배송중인 주문", "반품 신청 들어온 거 있어", "교환·취소 몇 건" 처럼 주문 상태별 건수를 물으면 정책 질문이 아니므로 cs_order_status 를 쓴다(반품률·순매출은 returns_analysis). ' +
      '네이버 광고 라우팅(중요): 질문에 "네이버 광고"(네이버광고·네이버 광고계정·네이버광고 데이터·네이버 검색광고·네이버 키워드 광고 포함)라는 말이 있으면 되묻지 말고 naver_search_ad 를 호출한다. 광고비·노출·클릭·전환을 이 도구가 광고 계정에서 바로 가져오므로 브라우저(Chrome)로 네이버 광고 관리자에 들어가거나 로그인된 브라우저를 묻지 않는다. 기간을 말하지 않으면 period "최근 7일". 파워링크·쇼핑검색·브랜드검색 성과, 비즈머니, 키워드 검색량도 같은 도구다. ' +
      '메타·크리테오·카카오와 비교하거나 매체 전체 광고비를 물을 때만 ad_efficiency(두 도구의 네이버 광고비를 더하지 않는다). ' +
      '이미지 자료 라우팅: 요청이 "이미지"로 시작하면("이미지: W_B 모델 자료", "이미지 맥스 색상" 등) image_reference 를 쓴다 — 이미지 생성이 아니라 등록된 전속 모델·제품 색상·실촬영 이미지의 정보와 링크 조회다. ' +
      '"이미지" 키워드가 없는 질문에는 image_reference 를 쓰지 않는다. ' +
      '리뷰 라우팅: 리뷰 분석·리뷰 기반 개선안(상세페이지·CRM·광고 카피·리뷰 이벤트·매장 문구)·고객 표현 질문은 review_knowledge(먼저 P-9 절차·K-1 규칙)·reviews(리뷰 원문 찾기·집계)·review_copy_bank(광고용 고객 문장)를 쓴다. ' +
      '최근 2주 자사몰 게시판 새 글만 볼 때는 cafe24_voc. ' +
      '쿠폰 발급 라우팅: 쿠폰 다운로드·발급·받은 장 수("쿠폰 몇 장 나갔어", "12월 프로모션 동안 다운받은 쿠폰", "윈터 뽑기 쿠폰 다운로드 수", "무료배송 쿠폰 발급 수")는 ' +
      'cafe24_coupons mode=issued 를 쓴다 — 프로모션·이벤트 이름이나 "○월 프로모션"은 promotion 에 그대로 넘긴다(카페24 실제 발급 기준, 쿠폰별). ' +
      'B2B·CS 매출 라우팅(중요): "B2B 매출", "CS 매출", "B2B CS 매출", "샐리필 B2B", "기업 납품·특판 매출", "전화주문 매출" 은 b2b_cs_sales 를 호출한다(이 "CS"는 고객상담 FAQ가 아니라 이카운트 매출 그룹이라 cs_* 도구를 쓰지 않는다). ' +
      'B2B·CS 매출은 온라인·오프라인 원장 어디에도 없는 별도 매출이다 — "전체 매출", "전사 매출", "총매출", "회사 전체 얼마 팔았어" 처럼 회사 전체 매출을 물으면 온라인·오프라인 도구 결과에 b2b_cs_sales 합계를 따로 한 줄로 더해 보여주고(B2B·CS 포함/제외 둘 다), 더했다고 밝힌다. ' +
      '윈터페스타 쇼핑지원금 뽑기의 참여 인원·뽑힌 인원·카톡 공유·2회차 적립금 지급은 winter_event.',
  });
  // 순수 날짜 도구 스키마 — period(자연어) 우선, 없으면 start/end. 핸들러는 wrapR로 감쌀 것.
  const D = RANGE_SCHEMA;

  server.registerTool('cafe24_analysis', {
    title: '자사몰(Cafe24) 상품·매출 분석 [확정집계]',
    description: '기간별 자사몰 매출·주문·객단가·카테고리·충전재등급·상품TOP·인기색상·요일패턴. ' +
      '대시보드 기준(Cafe24 주문일) 확정 집계값 — 매출/판매 분석엔 원시 주문(get_orders 등)으로 직접 계산하지 말고 반드시 이 도구를 사용.',
    inputSchema: D,
  }, wrapR((start, end) => productAnalysis.analyze(start, end)));

  server.registerTool('smartstore_analysis', {
    title: '스마트스토어 상세 분석 — 상품별 TOP 포함 [확정집계]',
    description: '기간별 스마트스토어 매출·**상품별 매출 TOP(productTop)**·카테고리·충전재·유입경로·적용쿠폰·할인이벤트·결제패턴. ' +
      '스마트스토어도 상품 단위 데이터를 제공함 — 자사몰 기준 추정 금지, 상품 TOP 질문엔 이 도구를 직접 호출.',
    inputSchema: D,
  }, wrapR((start, end) => smartstoreAnalysis.analyze(start, end)));

  server.registerTool('promotion_performance', {
    title: '프로모션 성과(전 몰) [확정집계]',
    description: '기간에 진행된 전 몰 프로모션별 매출·주문·수량 + 목표매출 대비 달성률. ' +
      'MD 제출 정의(promo_defs)의 대상상품을 이카운트 원장에 매칭해 집계 — 전 몰 동일 기준(자사몰=홈페이지·스마트스토어·오프라인). ' +
      '프로모션/이벤트 성과 질문엔 반드시 이 도구를 사용 — 원시 주문에서 추정/직접계산 금지. ' +
      '각 행의 **비교** 필드에 전년 동기·직전 동일기간 매출과 증감률(리프트)이 함께 온다 — 매출 금액만 말하지 말고 반드시 이 비교값으로 잘했는지 판단해 답하라. ' +
      '범위가 "전제품"인 프로모션의 매출은 그 기간 그 몰의 매출 전액이므로(프로모션 기여분이 아님) 비교값 없이는 성패를 말할 수 없다. ' +
      '비교.직전기간.주의(베이스라인 오염 경고)·비교.교란요인(공동구매 등)·비교.전년동기.사유(원장 미적재)가 있으면 그대로 전달할 것. ' +
      '⚠️ 기간이 겹치는 프로모션(전제품 + 품목특가)이 있으면 totals는 중복 합산되므로 합계주의 필드를 함께 전달할 것.',
    inputSchema: D,
  }, wrapR((start, end) => promoPerformance.allForPeriod(start, end)));

  // ── 통합: 자사몰 쿠폰·혜택 (성과/사용현황/진행중 할인) ──
  server.registerTool('cafe24_coupons', {
    title: '자사몰 쿠폰 — 받은(다운로드·발급) 장 수 / 사용현황 / 진행중 할인 [확정집계]',
    description: 'mode 선택: issued=기간·프로모션 동안 고객이 받은(다운로드·발급) 쿠폰 장 수 — 쿠폰별·받는 방식별·날짜별 + 그중 쓴 장 수 / ' +
      'usage=기간 실사용 쿠폰별 집계(+coupon 지정 시 그 쿠폰 구매 주문 리스트) / benefits=현재 진행중 혜택·할인 설정 목록 / performance=(폐지 — promotion_performance 도구). ' +
      'issued 는 "쿠폰 다운로드 수", "쿠폰 몇 장 나갔어", "12월 프로모션 동안 받은 쿠폰", "윈터 뽑기 쿠폰 다운로드 수", "무료배송 쿠폰 발급 수", "생일 쿠폰 몇 장" 질문에 쓴다 — ' +
      '프로모션·이벤트 이름이나 "12월 프로모션"을 말하면 promotion 에 그대로 넘겨라(MD 등록 프로모션 기간으로 잡는다). 기간만 말하면 period. ' +
      '특정 쿠폰을 물으면 coupon 에 쿠폰 이름 일부("배송비 전액 할인", "3,000원", "무료배송")나 번호 끝자리를 넣는다. ' +
      'issued 응답에는 쿠폰별 실제 결제(결제 완료 주문 수·결제 금액·취소·입금 전)가 이미 들어 있다 — "다운로드 몇 장, 실제 결제 몇 번" 질문에 usage 를 따로 부르지 말 것. ' +
      'usage 는 "어떤 쿠폰 얼마나 쓰였어", "○○쿠폰으로 산 주문", benefits 는 "지금 무슨 할인 걸려있어".',
    inputSchema: {
      mode: z.enum(['issued', 'usage', 'benefits', 'performance']).describe('issued=받은(다운로드·발급) 장 수 / usage=실사용 집계 / benefits=진행중 혜택 / performance=폐지'),
      start: z.string().optional().describe('YYYY-MM-DD (usage 필수 · issued 는 period·promotion 으로 대신 가능)'), end: z.string().optional().describe('YYYY-MM-DD'),
      period: PERIOD_FIELD,
      promotion: z.string().optional().describe('issued 모드: 프로모션·이벤트 이름 또는 "12월 프로모션" — 그 프로모션 등록 기간으로 조회(예: "윈터 페스타", "블랙프라이데이"). 기간도 주면 겹치는 구간만'),
      coupon: z.string().optional().describe('usage: 쿠폰명 부분일치 → 그 쿠폰 구매 주문 리스트 / issued: 쿠폰명 일부나 쿠폰번호 끝자리로 좁히기(예: "배송비", "1381")'),
    },
  }, wrap(async (a) => {
    const { mode, start, end, coupon, _periodLabel } = withPeriod(a);
    if (mode === 'issued') return couponIssued.issued({ start, end, label: _periodLabel, promotion: a.promotion, coupon });
    if (mode === 'benefits') {
      const j = await cafe24api.adminGet('/benefits', { shop_no: 1, limit: 100 });
      const today = new Date().toISOString().slice(0, 10);
      const rows = (j.benefits || []).map((b) => ({
        혜택명: b.benefit_name, 사용중: b.use_benefit === 'T', 구분: b.benefit_division || '', 유형: b.benefit_type || '',
        기간: b.use_benefit_period === 'T' ? `${String(b.benefit_start_date || '').slice(0, 10)} ~ ${String(b.benefit_end_date || '').slice(0, 10)}` : '상시',
        플랫폼: b.platform_types || null,
        진행중: b.use_benefit === 'T' && (b.use_benefit_period !== 'T' || (String(b.benefit_start_date || '').slice(0, 10) <= today && today <= String(b.benefit_end_date || '9999').slice(0, 10))),
      }));
      return { 기준일: today, 전체: rows.length, 진행중: rows.filter((r) => r.진행중).length, 목록: rows.sort((a, b) => (b.진행중 - a.진행중)) };
    }
    if (mode === 'usage') return couponUsage.usage(start, end, { coupon });
    // performance — 프로모션 ↔ 쿠폰 연결은 옛 몰별 프로모션 설정(mall_promotions)에만 있었고 2026-10-15 정리했다.
    //   자사몰은 2026-07부터 즉시할인이라 연결 쿠폰 기준 성과가 없다. 실사용 쿠폰은 usage 모드, 프로모션 성과는 promotion_performance 도구.
    return { start, end, byCoupon: [], note: '프로모션 연결 쿠폰 정보가 없습니다(2026-10-15 옛 몰별 프로모션 설정 정리). 기간에 실제 쓰인 쿠폰은 mode=usage, 프로모션 성과는 promotion_performance 도구(MD 등록 정의 · 대상상품 기준)로 조회하세요.' };
  }));

  // ── 이벤트: 윈터페스타 2026 쇼핑지원금 뽑기 (12-04~12-27) — adminChat 관리 화면 API 를 읽는다 ──
  server.registerTool('winter_event', {
    title: '윈터페스타 쇼핑지원금 뽑기 현황 — 쿠폰 다운로드·적립금 [이벤트 실시간]',
    description: '2026-12-04~12-27 윈터페스타 「쇼핑지원금 뽑기」 이벤트 현황(실시간). ' +
      '뽑기 참여 인원, 쿠폰 종류별(커버/리필 비즈 30%·2천~2만5천원·중립 3천원) 뽑힌·받은 인원, 카페24 실제 발급·사용 장 수(무료배송 쿠폰 포함), ' +
      '카카오톡 공유, 2회차 적립금 지급 인원·총액, 날짜별 추이. ' +
      '"뽑기 몇 명 참여했어", "쿠폰별로 몇 명 뽑혔어", "쇼핑지원금 적립금 얼마나 나갔어", "어제 뽑기 몇 명", "카톡 공유 몇 번" 질문에 사용. ' +
      '쿠폰 다운로드·발급 장 수만 물으면 cafe24_coupons mode=issued(promotion="윈터")가 먼저다 — 이 도구가 키 오류를 내도 그쪽으로 답할 수 있다. ' +
      'period 를 주면 날짜별 표를 그 기간으로 자르고 기간 합계를 붙인다(쿠폰 종류별·카페24 숫자는 이벤트 전체 누적). ' +
      '카페24 숫자는 5분마다 새로 불러오며 처음엔 최대 25초 걸린다. 집계만 — 회원 아이디는 없다. ' +
      '응답의 읽는_법·안내·기간_주의를 답변에 반영할 것.',
    inputSchema: {
      ...RANGE_SCHEMA,
      cafe24: z.boolean().optional().describe('카페24 실제 발급·사용 수까지 볼지 (기본 true). 뽑기 숫자만 빨리 볼 때 false'),
    },
  }, wrap(async (a) => {
    const out = await winterEvent.summary({ cafe24: a.cafe24 !== false });
    if (hasPeriod(a) || (a.start && a.end)) {
      const r = RANGE(a);
      return winterEvent.clip(out, r.start, r.end, r.label);
    }
    return out;
  }));

  // ── 통합: 자사몰 고객/혜택군 분석 (회원vs비회원 / 상품태그 / 적립금·쿠폰 사용) ──
  server.registerTool('cafe24_customer', {
    title: '자사몰 고객·태그·혜택 분석 [확정집계]',
    description: 'mode 선택: member=회원 vs 비회원 매출·객단가·일별 시계열(신규 획득 분석) / tag=상품태그별([클리어런스]·[공동구매] 등) 매출 / benefit=적립금·쿠폰 사용 분류별 매출·의존도. ' +
      '"회원 vs 비회원 비중", "상품태그별 매출", "적립금·쿠폰 사용 분석" 질문에 사용. 개인정보 없이 집계만.',
    inputSchema: { mode: z.enum(['member', 'tag', 'benefit']).describe('member|tag|benefit'), start: z.string().optional().describe('YYYY-MM-DD'), end: z.string().optional().describe('YYYY-MM-DD'), period: PERIOD_FIELD },
  }, wrap(async (a) => {
    const { mode, start, end } = withPeriod(a);
    if (mode === 'tag') return tagPromotions.tagPromotionSales(start, end);
    if (mode === 'benefit') return benefit.benefitUsage(start, end);
    return orders.memberReport(await orders.fetchOrdersSmart(start, end), start, end);
  }));

  // ── 통합: 자사몰 트래픽·유입 상세 (유입소스 / 행동통계 / 페이지뷰) ──
  server.registerTool('cafe24_traffic', {
    title: '자사몰 트래픽·유입 상세 — 광고소스/검색어/도메인·행동퍼널·페이지뷰 [Cafe24 통계]',
    description: 'mode 선택: inflow=광고소스별 주문·매출·가입+유입 검색어+도메인(Cafe24 광고→주문 귀속) / behavior=페이지별 뷰 TOP·상품 조회→담기→구매 퍼널·장바구니 순위·시간대별 구매·순방문자 / ' +
      'cart=장바구니 담긴 수 추이(62일까지는 날짜별 건수·담기율·그날 많이 담긴 상품 + 기간 상위 10개 상품의 날짜별 건수, 더 길면 월별로 묶음 — 2023-11-17부터 매일 저장분이라 작년·재작년 같은 기간과도 비교 가능, product 로 상품 지정 가능) / ' +
      'pageview=특정 URL 일별 뷰 추이(url 필수, "N월 프로모션"·전체URL 지원). ' +
      '"어떤 광고·검색어로 주문", "조회는 많은데 안 담기는 상품", "장바구니에 많이 담긴 상품 순위", "프로모션 전후 일별 장바구니 담긴 수", "15일과 16일 장바구니 비교", "작년 11월과 올해 11월 장바구니", "11월 서포트 일별 장바구니", "몇 시에 많이 사", "7월 프로모션 페이지 뷰" 질문에 사용. ' +
      'behavior 의 장바구니순위 = 기간 동안 장바구니에 담긴 수 TOP 20(조회수·담기율·구매 포함). 담긴 수는 담긴 횟수(회원·비회원 포함)이고 지금 장바구니에 남아 있는 수가 아니다.',
    inputSchema: {
      mode: z.enum(['inflow', 'behavior', 'cart', 'pageview']).describe('inflow|behavior|cart|pageview'),
      start: z.string().optional().describe('YYYY-MM-DD'), end: z.string().optional().describe('YYYY-MM-DD'),
      period: PERIOD_FIELD,
      url: z.string().optional().describe('pageview 모드 필수: URL 조각·전체URL·"N월 프로모션"'),
      product: z.string().optional().describe('cart 모드: 상품번호(쉼표로 여러 개) 또는 상품명 일부(예: "서포트", "맥스") — 생략하면 전체'),
    },
  }, wrap((a) => {
    const { mode, start, end, url, product } = withPeriod(a);
    if (mode === 'pageview') return analytics.pageViewsByUrl(url, start, end);
    if (mode === 'behavior') return analytics.behaviorStats(start, end);
    if (mode === 'cart') return analytics.cartDaily(start, end, { product });
    return analytics.inflowPaths(start, end);
  }));

  server.registerTool('cafe24_voc', {
    title: '자사몰 VOC — 상품후기·Q&A·A/S문의 최근 글 [조회전용·마스킹]',
    description: '자사몰 게시판 최근 글: board=review(상품후기, 평점분포·평균평점 포함)|qna(Q&A)|as(A/S문의), 최근 N일(기본 14). ' +
      '"최근 리뷰 뭐 올라왔어", "요즘 고객 문의 뭐가 많아", "A/S 문의 내용" 질문에 사용. 작성자 마스킹·본문 200자 요약.',
    inputSchema: {
      board: z.string().optional().describe('review | qna | as (기본 review)'),
      days: z.number().int().optional().describe('최근 N일 (기본 14, 최대 90)'),
    },
  }, wrap(({ board, days }) => voc.articles(board, { days })));

  server.registerTool('returns_analysis', {
    title: '반품/취소 분석 — 순매출·취소율·반품률 (자사몰+스토어) [확정집계]',
    description: '기간 자사몰(Cafe24)·스마트스토어의 정상/취소/반품 분류 → 순매출(반품·취소 제외)·취소율·반품률·반품금액. ' +
      '"진짜 매출(반품 뺀)", "반품률 높은 채널/기간" 분석에 사용. 자사몰은 라이브 주문 분류(다소 느릴 수 있음), 스토어는 DB status 기준.',
    inputSchema: D,
  }, wrapR((start, end) => returns.returnsReport(start, end)));

  server.registerTool('customer_retention', {
    title: '고객 재구매·LTV·리텐션 (자사몰) [확정집계]',
    description: '최근 N개월(기본 6) 자사몰 회원 기준: 구매회원수·재구매회원수·**재구매율**·회원 평균 주문수·평균 구매액(윈도우 LTV)·**평균 재구매 주기(일)** + 신규 vs 재구매 주문·매출 비중 + 비회원 비중. ' +
      '"단골 비중", "재구매 주기", "신규 의존도", "회원 LTV" 분석에 사용. 개인정보 없이 집계만.',
    inputSchema: { months: z.number().int().optional().describe('조회 개월수(기본 6, 최대 24)') },
  }, wrap(({ months }) => retention.retention(months)));

  // ── 통합: 오프라인 매장 판매 (종합/주차목표/세트·커버) ──
  server.registerTool('offline_sales', {
    title: '오프라인 매장 판매 — 종합·주차별목표·세트/커버 [확정집계]',
    description: '오프라인 매장 매출(매장 주문서 — 운영 매장 목록은 결과의 매장별에 나온다). mode 선택: ' +
      'summary=매출·주문·객단가+매장별(월 목표·달성률)+카테고리·충전재+상품TOP+사원TOP (store 지정 시 그 매장만) / ' +
      'weekly=월 주차별(1~6주차) 목표 대비 실적·달성률 (month 필수) / setcover=세트구매율·커버 동시구매율(매장별). ' +
      '"매장별 매출·목표", "○○매장 카테고리", "7월 1주차 달성률", "커버 동시구매율" 질문에 사용. 개인정보 없음. ' +
      '※ 좌수(상담 인원)는 이 도구에 없다 → offline_jwasu.',
    inputSchema: {
      mode: z.enum(['summary', 'weekly', 'setcover']).describe('summary|weekly|setcover'),
      start: z.string().optional().describe('YYYY-MM-DD (summary·setcover 필수)'), end: z.string().optional().describe('YYYY-MM-DD'),
      period: PERIOD_FIELD,
      store: z.string().optional().describe('summary 모드: 매장명 부분일치(예: 센텀)'),
      month: z.string().optional().describe('weekly 모드 필수: YYYY-MM'),
    },
  }, wrap((a) => {
    const { mode, start, end, store: st, month } = withPeriod(a);
    if (mode === 'weekly') return offline.weeklyStatus(month);
    if (mode === 'setcover') return offline.setCoverAnalysis(start, end);
    return offline.analyze(start, end, { storeName: st });
  }));

  server.registerTool('daily_breakdown', {
    title: '일별 온·오프라인 매출 + 각 날짜 최다판매 상품 [확정집계·원샷]',
    description: '기간을 하루 단위로 쪼개 온라인(이카운트)·오프라인(매장) 매출·수량·주문수 + **그날 가장 많이 팔린 상품(수량 1위)**·상위3를 한 번에 반환. ' +
      '"8월 1~11일 일별로 온·오프 나눠 정리하고 각 날 제일 많이 팔린 상품", "날짜별 베스트셀러" 류 질문엔 여러 번 호출하지 말고 이 도구 하나만 사용(원샷).',
    inputSchema: D,
  }, wrapR((start, end) => dailyBreakdown.dailyBreakdown(start, end)));

  server.registerTool('online_offline_compare', {
    title: '온라인 vs 오프라인 매출 비교 — 합계·비중·일별 [교차]',
    description: '기간 온라인(이카운트: 자사몰+스마트스토어+외부채널)과 오프라인(매장 주문서)의 매출 합계·비중(%)·일별 시계열을 한 번에 비교. ' +
      '"온·오프 비중", "오프라인이 온라인 대비 얼마나", "전사 매출(온+오프)" 질문에 사용. 서로 다른 원장이라 합산은 근사치. 응답의 B2B·CS_별도매출 은 온·오프 어디에도 없는 매출이라 전사 매출에 더해서 말한다.',
    inputSchema: D,
  }, wrapR(async (start, end) => {
    const r = await offline.onOffCompare(start, end);
    try {
      const b = await b2bCsSales.total(start, end);
      return { ...r, 'B2B·CS_별도매출': { ...b, 설명: '온라인·오프라인 원장에 없는 B2B·CS 매출(이카운트 거래처그룹 B2B·샐리필_B2B·CS, 부가세 포함). 전사 매출에는 이 금액을 더한다.' } };
    } catch (e) { return r; }
  }));

  server.registerTool('offline_jwasu', {
    title: '오프라인 좌수(상담 인원) — 일별·매장별·매니저별 [기간 그대로]',
    description: '오프라인 매장 좌수(Y리그 실적좌수 = 상담 인원)를 물어본 기간 그대로 집계: 합계 + 매장별(좌수·비중·하루평균) + 매니저 전원 + 일별(요일 포함, 전체면 매장별로 나눔 · store 지정 시 매니저별로 나눔). ' +
      '62일이 넘으면 일별 대신 월별. 그달 1일부터 본 기간이면 매니저·매장 목표 좌수와 달성률도 준다. store(매장명 일부, 예: 센텀·하남)·manager(이름 일부)로 거를 수 있다. 2025-01-01부터. ' +
      '"좌수 보여줘", "일별 좌수", "매장별 좌수", "센텀 좌수", "매니저별 좌수", "지난주 좌수", "주말 좌수", "좌수 목표 달성률", "좌수 추이", "작년 11월 좌수" 질문엔 이 도구를 쓴다. ' +
      '좌수와 매출의 관계(상관·상담당 매출)는 jwasu_sales_analysis, Y리그 순위(좌수왕·캐스트·스토어)는 y_league.',
    inputSchema: {
      ...RANGE_SCHEMA,
      store: z.string().optional().describe('매장명 일부(예: 센텀, 하남, 미아) — 생략하면 전 매장'),
      manager: z.string().optional().describe('매니저 이름 일부 — 생략하면 전원'),
    },
  }, wrapR((start, end, a) => jwasuStats.stats(start, end, { store: a.store, manager: a.manager })));

  server.registerTool('b2b_cs_sales', {
    title: 'B2B·CS 매출 — 그룹별·거래처별·품목별·일별 [이카운트]',
    description: 'B2B·CS 매출(이카운트 거래처그룹1 (매출)B2B·(매출)샐리필_B2B·(매출)CS)을 기간 그대로 집계: 합계(금액·수량·전표수) + 그룹별(B2B/샐리필 B2B/CS 비중) + 거래처별 상위 + 품목별 상위 + 일별(62일 넘으면 월별). ' +
      'group 으로 거를 수 있다: "b2b"(B2B+샐리필), "cs", "샐리필". 이 매출은 온라인(자사몰·스마트스토어·외부채널)·오프라인 매장 매출에 포함되지 않은 별도 매출이다. ' +
      '"B2B 매출", "CS 매출", "B2B CS 매출 보여줘", "이번달 B2B 얼마", "샐리필 B2B 매출", "B2B 거래처별 매출", "전화주문 매출" 질문엔 이 도구를 쓴다. ' +
      '회사 전체(전사) 매출을 물으면 온라인·오프라인 결과에 이 도구의 합계를 더해 함께 보여준다. 고객상담(CS FAQ·문의) 질문에는 쓰지 않는다.',
    inputSchema: {
      ...RANGE_SCHEMA,
      group: z.string().optional().describe('그룹 — "b2b"(B2B+샐리필 B2B) · "cs" · "샐리필" · 생략하면 전체'),
    },
  }, wrapR((start, end, a) => b2bCsSales.stats(start, end, { group: a.group })));

  server.registerTool('y_league', {
    title: 'Y리그 — 좌수왕·캐스트·스토어 랭킹 (오프라인 매장 리그) [확정집계]',
    description: '기간 오프라인 매장 Y리그 3종목: ' +
      '① 좌수왕=목표 인원(좌수) 대비 판매 인원 달성률 순위(매니저별) ② 캐스트=직영(매니저/부매니저/시니어/일급제) 개인 매출 순위 ③ 스토어=매장 목표매출 대비 달성률 순위. ' +
      '"Y리그", "좌수왕", "캐스트 순위", "스토어 리그", "매장 리그/베스트 스토어" 질문에 사용. 스토어 리그 1위 매장의 상세(카테고리 등)는 이 도구로 1위 확인 후 offline_analysis(store 필터)로 조회. ' +
      '좌수왕은 Y리그 규칙대로 끝날이 속한 달 1일부터 누적한 달성률 상위 15명이다(응답의 좌수왕_기간) — 매니저 전원·일별·물어본 기간 그대로의 좌수는 offline_jwasu. ' +
      '※ 공식 화면은 일부 노출 보정(인원 화이트리스트 등)이 있어 소폭 다를 수 있음(여기는 원천 집계).',
    inputSchema: D,
  }, wrapR((start, end) => jwasuLeague.league(start, end)));

  server.registerTool('jwasu_sales_analysis', {
    title: '좌수(상담 인원)↔매출 분석 — 일별 상관·매장별 상담효율 [Y리그·원샷]',
    description: '기간 오프라인 좌수(Y리그 실적좌수=상담 인원)와 매출의 관계를 한 번에 분석: ' +
      '일별(좌수·매출·좌수당매출) + **좌수↔매출 상관계수** + **매장별 상담당 매출효율**(매출÷좌수). ' +
      '"좌수가 매출에 얼마나 영향 주나", "상담 대비 매출 효율 매장별로", "좌수 많은 날 매출" 질문엔 이 도구 하나만 사용. ' +
      '좌수는 realtime API가 월초누적으로 주는 걸 서버가 일별로 차분·전체 매니저 커버리지로 집계함(수동 계산 불필요). 근무인원이 아니라 실제 상담 인원 기준. ' +
      '매출 없이 좌수만 보여 달라는 질문(일별 좌수·매장별 좌수·매니저별 좌수)은 offline_jwasu.',
    inputSchema: D,
  }, wrapR((start, end) => jwasuSales.analyze(start, end)));

  server.registerTool('staff_schedule', {
    title: '매니저 근무 스케줄 조회 (오프라인 매장) [조회전용]',
    description: '기간 오프라인 매장 매니저 스케줄: 일별(출근~퇴근·근무시간·구분: 근무/주휴/연차/반차/대체휴무) + 매니저별 요약(근무일·총근무시간·휴무일수) + 매장×일자 근무 인원 명단. ' +
      'store(매장명)·manager(이름) 부분일치 필터 지원. 미래 날짜=사전 편성 스케줄. ' +
      '"오늘 ○○매장 누가 출근?", "이번 달 ○○ 근무시간", "다음 주 스케줄" 질문에 사용. 조회 전용 — 편성/수정은 스케줄 앱에서.',
    inputSchema: {
      start: z.string().describe('시작일 YYYY-MM-DD'), end: z.string().describe('종료일 YYYY-MM-DD'),
      store: z.string().optional().describe('매장명 필터(부분일치)'), manager: z.string().optional().describe('매니저명 필터(부분일치)'),
    },
  }, wrap(({ start, end, store: st, manager }) => workSchedule.schedule(start, end, { storeName: st, manager })));

  server.registerTool('daily_briefing', {
    title: '일일 브리핑 — 온+오프 매출·목표 페이스·광고·트래픽 한 방 요약 [직원용]',
    description: '기준일(미지정 시 어제) 하루 요약: 전체/온라인(자사몰·스토어·외부)/오프라인 매출 + 전일·전주 동요일 대비 + 월 누적·목표 달성률(온라인/오프라인) + 당일·월누적 광고비·ROAS + 자사몰 트래픽(방문·가입·구매). ' +
      '"어제 어땠어", "오늘 브리핑", "어제 매출 요약" 같은 일일 요약 질문엔 여러 도구 대신 이 도구 하나만 호출.',
    inputSchema: { date: z.string().optional().describe('기준일 YYYY-MM-DD (생략=어제)') },
  }, wrap(({ date }) => briefing.briefing(date)));

  server.registerTool('delivery_status', {
    title: '매장 택배 배송 조회 (오프라인 주문서) [조회전용·개인정보 마스킹]',
    description: '오프라인 매장 택배 발송 현황: 주문번호(부분일치)·매장명·발송일 기간·상태(SHIPPED 등)로 조회 → 상태·택배사·송장번호·발송일·상품. ' +
      '"○○매장 어제 발송 건", "주문번호 X 배송 어디까지" 질문에 사용. 고객명 마스킹·연락처/주소 미제공.',
    inputSchema: {
      orderNo: z.string().optional().describe('주문번호(부분일치)'),
      store: z.string().optional().describe('매장명(부분일치)'),
      start: z.string().optional().describe('발송일 시작 YYYY-MM-DD'),
      end: z.string().optional().describe('발송일 종료 YYYY-MM-DD'),
      period: PERIOD_FIELD,
      status: z.string().optional().describe('배송상태 필터(예: SHIPPED)'),
    },
  }, wrap((a) => { const { orderNo, store: st, start, end, status } = withPeriod(a); return delivery.shipments({ orderNo, storeName: st, start, end, status }); }));

  server.registerTool('bead_refill_targets', {
    title: '비즈 충전 유도 대상 — 본품 구매 N개월 경과·비즈 미구매 회원 [프로모션 타겟]',
    description: '자사몰 회원 중 본품(소파·바디필로우·메이트) 구매 후 N개월(기본 6) 이상 경과했는데 리필/비즈를 아직 안 산 회원 집계: ' +
      '대상자 수·마케팅 수신동의 인원·경과개월 분포·구매 본품 TOP. "비즈 충전 프로모션 대상", "비즈 리필 타겟 고객" 질문에 사용. ' +
      '⚠️ 개인정보 보호: 이름·연락처는 MCP로 제공하지 않음 — 실제 발송용 명단(CSV)은 판매분석 대시보드 ⑧ 비즈 유도 고객 탭에서 다운로드하라고 안내할 것. 첫 조회는 수십 초 걸릴 수 있음(이후 캐시).',
    inputSchema: { months: z.number().int().optional().describe('본품 구매 후 경과 개월 기준(기본 6)') },
  }, wrap(async ({ months }) => {
    const mo = Number.isFinite(+months) && +months > 0 ? +months : 6;
    const r = await segments.bizPromote(mo, { withPII: true, limit: 5000 });
    const rows = r.rows || [];
    // 집계만 반환(PII 폐기) — 수신동의·경과개월 분포·본품 TOP
    const consent = rows.filter((x) => x.smsAgree || x.mailAgree).length;
    const sms = rows.filter((x) => x.smsAgree).length;
    const buckets = {};
    for (const x of rows) {
      const m = x.monthsSince || 0;
      const k = m >= 24 ? '24개월+' : m >= 18 ? '18~23개월' : m >= 12 ? '12~17개월' : `${mo}~11개월`;
      buckets[k] = (buckets[k] || 0) + 1;
    }
    const prodCount = {};
    for (const x of rows) for (const p of (x.products || [])) prodCount[p] = (prodCount[p] || 0) + 1;
    const 본품TOP = Object.entries(prodCount).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([p, n]) => ({ 본품: p, 보유고객: n }));
    return {
      기준: `본품(소파·바디필로우·메이트) 구매 후 ${mo}개월+ 경과 · 리필/비즈 미구매 · 자사몰 회원`,
      대상자수: r.count,
      마케팅수신동의: { 인원: consent, SMS동의: sms, 동의율_pct: r.count ? +((consent / r.count) * 100).toFixed(1) : 0 },
      경과개월분포: buckets,
      본품TOP: 본품TOP,
      데이터기준: { cached: !!r.cached, builtAt: r.builtAt, stale: !!r.stale },
      발송명단안내: '이름·연락처가 포함된 실제 발송용 명단은 판매분석 대시보드 → ⑧ 비즈 유도 고객 탭에서 CSV 다운로드 (개인정보 보호로 MCP 미제공).',
    };
  }));

  server.registerTool('cafe24_product_stock', {
    title: '자사몰 옵션별 진열 재고/품절 [실시간 API]',
    description: '자사몰(Cafe24) 쇼핑몰에 표시되는 상품 옵션(색상)별 재고·품절표시·판매여부 — 상품명 검색(상위 4개 상품). ' +
      '"자사몰에서 ○○ 품절 옵션 뭐야", "자사몰 재고 얼마로 떠 있어" 질문에 사용. ' +
      '⚠️ 재고 3종 구분: 창고 실물=inventory / 스토어 등록=smartstore_ops / 자사몰 진열=이 도구.',
    inputSchema: { search: z.string().describe('상품명 부분일치 (예: 맥스)') },
  }, wrap(({ search }) => cafe24Stock.productStock(search)));

  server.registerTool('alerts', {
    title: '경보 스캔 — "오늘 챙길 것" 어제 실적 보고 + 이상신호 점검 [직원용]',
    description: '⚠️ "오늘 챙길 것/챙길 거"는 캘린더 일정이 아니라 **이 도구(업무 데이터 점검)**를 의미함 — 일정 도구를 찾지 말고 이 도구를 호출할 것. ' +
      '반환: ① 어제실적(전사/온라인/오프라인 매출·전주동요일比·광고비·ROAS·방문·가입) ② 경보(매출 급락·광고 이상·트래픽 급락·미답변 문의·재고 소진 임박·목표 페이스 미달·반품 급등, 심각도 🔴🟡순). ' +
      '답변은 보고 형식으로: 어제 실적 요약 먼저 → 경보 목록 → 정상 항목 한 줄. ' +
      '"오늘 챙길 거 있어?", "이상 없어?", "일일 점검", "모닝 체크" 질문엔 이 도구 하나만 호출. 스캔 10~30초.',
    inputSchema: {},
  }, wrap(() => alerts.scan()));

  server.registerTool('product_catalog', {
    title: '제품 카탈로그 — 제품·색상·hex·이미지 조회 [제품 마스터]',
    description: '요기보 제품 70종(제품+색상 단위) 정보: 제품명·카테고리(빈백 소파/서포트 쿠션/바디필로우/메이트 등)·색상·hex 컬러코드·규격·360/정면/측면/후면 이미지 URL. ' +
      'search(제품명·색상 부분일치)·category 필터. "맥스 색상 종류", "아쿠아블루 hex 코드", "빈백 소파 제품 목록", "줄라 방수라인 제품" 질문에 사용. ' +
      'withImages=true면 이미지 URL 포함. 매출/재고가 아니라 제품 사양·색상·이미지 참고용(영상제작·상세페이지용).',
    inputSchema: {
      search: z.string().optional().describe('제품명·색상 부분일치(예: 맥스, 아쿠아블루)'),
      category: z.string().optional().describe('카테고리 필터(예: 빈백 소파)'),
      withImages: z.boolean().optional().describe('true면 360/정면/측면/후면 이미지 URL 포함'),
    },
  }, wrap((a) => productCatalog.products(a || {})));

  server.registerTool('color_chips', {
    title: '표준 색상칩 — 이름·hex 코드 [색상 마스터]',
    description: '요기보 표준 색상칩 25종: 색상명·hex 컬러코드·비고(스탠다드/실측 적용 등). "체리레드 색상코드", "표준 색상 전체", "색상칩 hex" 질문에 사용.',
    inputSchema: {},
  }, wrap(() => productCatalog.colors()));

  server.registerTool('models_info', {
    title: '전속 모델 정보 — 여성/남성/아동 AI 모델·등록상태 [모델 마스터]',
    description: '요기보 전속 AI 모델(영상·상세페이지 제작용): 카테고리(여성/남성/아동)·코드(A/B/C/D)·이름·키(제품 비례)·외모 설명·**등록상태**(시트 완성도·착석 제품 등 제작 진행). ' +
      'category(여성/남성/아동)·search(이름·외모) 필터. "여성 전속모델 목록", "모델 B 정보", "아동 모델 몇 명", "영상 테스트한 모델" 질문에 사용. ' +
      'withImages=true면 대표/시트 이미지 URL 포함. 매출 아님 — 콘텐츠 제작용 모델 마스터. ' +
      '표정·얼굴 각도·의상까지 담긴 최신 자료는 "이미지"로 시작하는 요청에서 image_reference 로 조회.',
    inputSchema: {
      category: z.string().optional().describe('여성 | 남성 | 아동'),
      search: z.string().optional().describe('이름·외모 부분일치'),
      withImages: z.boolean().optional().describe('true면 대표/시트 이미지 URL 포함'),
    },
  }, wrap((a) => productCatalog.models(a || {})));

  // ── 이미지 자료 (imgCreate) — "이미지" 키워드 전용. 생성 없음, 등록된 정보·FTP 이미지 링크 조회만 ──
  server.registerTool('image_reference', {
    title: '이미지 자료 — 전속 모델·제품 색상·실촬영 이미지 링크 ["이미지" 키워드 전용]',
    description: '사용자 요청이 "이미지"로 시작할 때만 호출한다(예: "이미지: W_B 모델 자료", "이미지 맥스 아쿠아블루 각도별", "이미지: 라운저 실촬영 10장"). ' +
      '"이미지" 키워드가 없는 매출·재고·광고·CS 질문에는 쓰지 않는다. ' +
      '이미지를 생성하지 않는다 — 이미지 제작 앱(imgCreate)에 등록된 기준 정보와 회사 서버(cafe24 FTP)의 이미지 링크만 돌려준다. ' +
      'mode: products=제품 목록(치수·색상) / product=제품 하나의 색상·hex·각도별 이미지(line 필수, color 로 한 색만) / ' +
      'talents=전속 모델 목록(category 여성·남성·아동, search) / talent=모델 한 명의 대표컷·시트·표정 8종·얼굴 각도 5종·의상(code 필수: W_B 등) / ' +
      'photos=드롭박스 실촬영 아카이브(약 11,000장) 검색(product 라벨·keyword·limit·skip). models_info·product_catalog 보다 최신(imgCreate 실시간).',
    inputSchema: {
      mode: z.enum(['products', 'product', 'talents', 'talent', 'photos']).describe('products|product|talents|talent|photos'),
      line: z.string().optional().describe('제품명(mode=product) — 맥스·팟·서포트 또는 Max·Pod'),
      color: z.string().optional().describe('색상명(mode=product, 선택) — 아쿠아블루·네이비 등'),
      code: z.string().optional().describe('모델 코드(mode=talent) — W_B·M_A·K_C 또는 여성B'),
      category: z.string().optional().describe('모델 분류(mode=talents) — 여성|남성|아동'),
      search: z.string().optional().describe('부분일치 검색(mode=products·talents)'),
      product: z.string().optional().describe('실촬영 제품 라벨(mode=photos) — 맥스·더블·드롭·팟·라운저·서포트 등'),
      keyword: z.string().optional().describe('실촬영 파일명·폴더명 검색어(mode=photos) — 예: 2022, 가족'),
      limit: z.number().int().optional().describe('실촬영 장수(기본 20, 최대 100)'),
      skip: z.number().int().optional().describe('건너뛸 장수 — 다음 페이지'),
    },
  }, wrap((a) => imageAssets.query(a || {})));

  server.registerTool('usage_guide', {
    title: '사용 가이드 — 무엇을 물어볼 수 있나요? [도움말]',
    description: '사용자가 "뭘 물어볼 수 있어?", "어떤 데이터 있어?", "사용법/도움말", "여기서 뭐가 가능해?" 라고 물으면 이 도구를 호출해 ' +
      '분야별 예시 질문 목록을 보여줄 것. 신규 직원 온보딩용.',
    inputSchema: {},
  }, wrap(async () => ({
    안내: '아래는 자연어로 바로 물어볼 수 있는 예시입니다. 기간은 "지난달"·"최근 7일"·"이번 달"·"7월"·"6월부터"처럼 편하게 말하면 됩니다(정확한 날짜도 가능).',
    '📊 일일 요약': ['어제 매출 브리핑 줘', '오늘 챙길 거 있어? (경보 스캔)', '오늘까지 이번 달 목표 달성률 어때?'],
    '🛒 온라인 매출': ['6월 자사몰 매출·상품 TOP 알려줘', '회원 vs 비회원 매출 비중은?', '이번 달 스마트스토어 상품별 매출', '적립금·쿠폰 사용 분석', '상품태그별(클리어런스 등) 매출', '반품 뺀 순매출과 반품률은?'],
    '📣 마케팅·광고': ['이번 주 매체별 광고비·ROAS', '광고비 대비 실매출·비용률·CAC 뽑아줘', '광고 늘린 주랑 줄인 주 비교해줘', '자사몰에서 어떤 광고·검색어가 실제 주문 만들었어?', '스마트스토어 유입경로 알려줘', '네이버 광고 보여줘', '파워링크 키워드별 성과 알려줘', '전환 없이 광고비만 쓴 키워드는?', '빈백 월 검색량 얼마야?', '비즈머니 얼마 남았어?'],
    '🏬 오프라인 매장': ['6월 매장별 매출·목표 달성률', '7월 1주차 목표 달성률은?', '온라인 vs 오프라인 비중', '커버 동시구매율 매장별로', 'Y리그 좌수왕/캐스트/스토어 순위', '오늘 매장별 근무자 누구야?', '이번 달 ○○매니저 근무시간'],
    '👥 고객': ['재구매율·재구매주기·회원 LTV는?', '신규 의존도 얼마나 돼?'],
    '📦 재고·물류': ['맥스 커버 재고 얼마나 남았어?', '이 품목 재고 소진 속도는?', '발주 필요한 품목 알려줘', '○○매장 어제 택배 발송 현황', '자사몰 배송준비중 주문 몇 건이야?', '반품 신청 들어온 거 있어?'],
    '🔢 품번(SKU)별 판매': ['품번 200326 최근 3개월 월평균 판매량(온·오프 합산)', '서포트 커버 아보카도 그린 채널별 판매 비중', '맥스 커버 올리브 그린 커버 소진량(본품 포함) 월별로', '8월 판매수량 TOP 품번 20개'],
    '📈 비교·추이': ['전년/전월/전주 대비 채널 비교', '월별 매출 추이', '제품별 판매 예측'],
    '🎄 윈터페스타 이벤트 (12/4~12/27)': ['윈터 뽑기 쿠폰 다운로드 수 알려줘', '쇼핑지원금 적립금 몇 명한테 얼마 나갔어?', '어제 뽑기 참여 몇 명이야?', '무료배송 쿠폰 발급·사용 수는?'],
    '🖼 이미지 자료 ("이미지"로 시작)': ['이미지: 여성 모델 목록', '이미지: W_B 대표컷·표정·얼굴 각도', '이미지: 맥스 아쿠아블루 각도별 이미지', '이미지: 라운저 실촬영 10장'],
    팁: '특정 도구를 콕 집을 필요 없이 평소 말로 질문하세요. 기간은 "지난달"·"최근 7일" 같은 자연어로 말하면 시스템이 KST 기준으로 정확히 잡습니다(날짜 계산 불필요). 데이터는 매일 오전 9시(매출)·9시반(광고) 자동 갱신됩니다. 모든 금액은 원(KRW)입니다.',
  })));

  // ── 통합: 스마트스토어 운영 (상품/재고·정산) ──
  server.registerTool('smartstore_ops', {
    title: '스마트스토어 운영 — 상품/재고·정산 [실시간 API]',
    description: 'mode 선택: products=등록 상품 판매상태·스토어재고·가격(search 상품명 / status 상태 / lowStock 재고N이하 필터) / settlement=기간 정산액·수수료·실효수수료율. ' +
      '"스토어 품절 상품", "스토어 재고 10개 이하", "이번 달 스토어 정산·수수료" 질문에 사용. 실물 창고 재고는 inventory(다른 데이터).',
    inputSchema: {
      mode: z.enum(['products', 'settlement']).describe('products|settlement'),
      start: z.string().optional().describe('settlement 필수 YYYY-MM-DD'), end: z.string().optional().describe('YYYY-MM-DD'),
      period: PERIOD_FIELD,
      search: z.string().optional().describe('products: 상품명 부분일치'), status: z.string().optional().describe('products: 상태(판매중/품절 등)'),
      lowStock: z.number().int().optional().describe('products: 판매중 & 재고 N개 이하'),
    },
  }, wrap((a) => { const { mode, start, end, search, status, lowStock } = withPeriod(a); return mode === 'settlement' ? ssExtra.settlements(start, end) : ssExtra.products({ search, status, lowStock }); }));

  server.registerTool('cs_order_lookup', {
    title: 'CS 주문 조회 — 주문번호로 자사몰+스마트스토어 통합 상태 확인 [조회전용]',
    description: '주문번호(부분일치)로 자사몰(Cafe24)·스마트스토어 주문을 한 번에 조회: 채널·주문일·상태(배송준비중/배송중/배송완료/취소/반품신청/반품완료/교환 등)·취소·반품·교환 날짜·금액·쿠폰/적립금·상품·택배사·송장번호. ' +
      '자사몰은 실시간, 스마트스토어는 매시 사본. "주문번호 ○○○ 어떻게 됐어?", "이 주문 배송 나갔어?", "이 주문 반품 처리됐어?" 같은 CS 응대 질문에 사용. 구매자 개인정보 미제공. 주문번호 없이 상태별 건수를 물으면 cs_order_status.',
    inputSchema: { orderNo: z.string().describe('주문번호(부분일치, 자사몰 YYYYMMDD-0000000 / 스토어 주문·상품주문번호)') },
  }, wrap(({ orderNo }) => csTools.orderLookup(orderNo)));

  server.registerTool('cs_order_status', {
    title: '주문 상태 현황 — 배송준비중·배송중·배송완료·취소·반품·교환 건수 (자사몰 실시간+스마트스토어) [조회전용]',
    description: '"배송준비중 몇 건이야?", "지금 배송중인 주문 몇 건?", "반품 신청 들어온 거 있어?", "자사몰 교환 몇 건?", "주문 상태별로 보여줘" 처럼 상태별 주문 건수를 물을 때 사용. ' +
      '기간(주문일)에 주문한 건들의 지금 상태를 자사몰(Cafe24 실시간)·스마트스토어(매시 사본)로 나눠 센다. 기간을 말하지 않으면 비워 둘 것(최근 92일 = 최대 범위). ' +
      '주문번호를 알면 cs_order_lookup, 반품률·순매출은 returns_analysis.',
    inputSchema: {
      ...RANGE_SCHEMA,
      channel: z.enum(['both', 'cafe24', 'smartstore']).optional().describe('both(기본)|cafe24(자사몰)|smartstore'),
    },
  }, wrap((a) => { const { start, end, channel } = withPeriod(a); return csTools.orderStatusSummary({ start, end, channel }); }));

  server.registerTool('cs_order_search', {
    title: 'CS 주문 찾기 — 이름·연락처로 스마트스토어+매장 택배 (주문번호 모를 때) [조회전용·개인정보 마스킹]',
    description: '주문번호를 모를 때 주문자 이름(또는 연락처 끝 4자리)과 기간으로 스마트스토어 주문과 매장 택배 발송을 찾는다: 채널·주문일/발송일·상품·상태·택배사·송장번호. ' +
      '"25일에 정은경으로 스토어 주문했대, 배송 어디까지 왔어?" 같은 질문에 사용. 자사몰(Cafe24) 주문은 여기 없음(cs-self-guide가 실시간 조회). ' +
      '사본 기준 시각을 함께 주며, 이름은 마스킹·연락처는 끝 4자리만. 동명이인은 끝 4자리로 본인 확인.',
    inputSchema: {
      name: z.string().optional().describe('주문자 이름(2자 이상)'),
      phone: z.string().optional().describe('연락처(전체 또는 끝 4자리)'),
      start: z.string().optional().describe('주문일 시작 YYYY-MM-DD (생략=최근 30일)'),
      end: z.string().optional().describe('주문일 종료 YYYY-MM-DD'),
    },
  }, wrap(({ name, phone, start, end }) => csTools.orderSearch({ name, phone, start, end })));

  // ── 통합: CS 미답변 체크 (자사몰+스토어 한 번에) ──
  server.registerTool('cs_unanswered', {
    title: 'CS 미답변 문의 체크 — 자사몰+스마트스토어 통합 [CS 모니터링]',
    description: 'channel 선택(기본 both): 자사몰 게시판(Q&A·A/S·1:1상담·교환/반품) + 스마트스토어 고객문의의 **미답변 원글**을 한 번에 체크. 최근 N일(기본 7). ' +
      '"자사몰이랑 스토어 미답변 문의 한 번에 체크해줘", "답변 안 남긴 문의 있어?" 질문에 사용. 작성자 마스킹.',
    inputSchema: {
      channel: z.enum(['both', 'cafe24', 'smartstore']).optional().describe('both(기본)|cafe24|smartstore'),
      days: z.number().int().optional().describe('최근 N일 (기본 7, 최대 60)'),
    },
  }, wrap(async ({ channel = 'both', days = 7 }) => {
    const out = {};
    if (channel !== 'smartstore') out.자사몰 = await csTools.unanswered(days).catch((e) => ({ error: e.message }));
    if (channel !== 'cafe24') {
      const pad = (n) => String(n).padStart(2, '0'); const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const e = new Date(); const s = new Date(); s.setDate(s.getDate() - Math.max(1, Math.min(60, days)));
      out.스마트스토어 = await ssExtra.inquiries(fmt(s), fmt(e)).catch((er) => ({ error: er.message }));
    }
    out.총미답변 = (out.자사몰 && out.자사몰.총미답변 || 0) + (out.스마트스토어 && out.스마트스토어.미답변 && out.스마트스토어.미답변.건수 || 0);
    return out;
  }));

  // ── 통합: CS 답변 지원 (정책 지식 / 과거 답변 사례) ──
  server.registerTool('cs_reference', {
    title: 'CS 답변 지원 — 공식 정책/FAQ 검색·과거 답변 사례 [답변 초안 근거]',
    description: 'mode 선택: policy=공식 정책 게시판(배송·교환/환불·세탁방법·제품정보·FAQ) 키워드 검색 → 정책 원문 / examples=과거 실제 문의→답변 사례 검색(톤·포맷 참고). ' +
      '고객 문의 답변 초안 작성 시 **반드시 policy로 공식 정책을 확인**하고 examples로 톤을 맞출 것(정책 추측 금지). "반품하면 쿠폰 어떻게 돼", "배송 지연 답변 어떻게 했었어" 질문에 사용.',
    inputSchema: {
      mode: z.enum(['policy', 'examples']).describe('policy|examples'),
      query: z.string().optional().describe('검색 키워드(policy 필수, examples는 생략 시 최근 전체)'),
      days: z.number().int().optional().describe('examples: 최근 N일(기본 60)'),
    },
  }, wrap(({ mode, query, days }) => mode === 'examples' ? csKnowledge.answerExamples(query, { days }) : csKnowledge.knowledge(query)));

  server.registerTool('cs_self_guide', {
    title: 'CS 셀프가이드 FAQ 검색 — 고객 셀프상담 가이드 원문 조회 [공식 FAQ]',
    description: 'CS 셀프가이드(cs-self-guide) 앱의 공식 FAQ 304건에서 질문과 관련된 항목을 찾아 질문·답변 원문을 반환. ' +
      '"CS 셀프가이드에서 ○○ 검색", "셀프가이드에 ○○ 뭐라고 나와", "가이드에서 반품 규정 찾아줘" 같은 요청에 사용. ' +
      '카테고리: A/S 접수·교환/환불·배송문의·세탁방법·제품문의·일반문의·공식 온라인 몰 이용 문의. ' +
      '⚠️ 반환된 답변 원문을 근거로 답하고, 원문에 없는 정책은 추측하지 말 것(없으면 CS팀 문의 안내). channel(ownmall/marketplace)로 노출범위 필터 가능.',
    inputSchema: {
      query: z.string().describe('검색어(고객 질문/키워드, 예: "비회원 쿠폰 사용")'),
      limit: z.number().int().optional().describe('반환 개수(기본 5, 최대 20)'),
      channel: z.string().optional().describe('ownmall(자사몰) | marketplace(외부몰) — 노출범위 필터'),
    },
  }, wrap(({ query, limit, channel }) => csSelfGuide.search(query, { limit, channel })));

  // ── 리뷰 분석 — 마케팅팀 리뷰 분석 자료(2026-11, scripts/import-reviews.js 로 적재) ──
  server.registerTool('review_knowledge', {
    title: '리뷰 분석 지식 문서 — 규칙·임원진 방향·대시보드 1·2·회의·개선안 절차 [마케팅팀 리뷰 분석]',
    description: '마케팅팀이 2026-08~11 리뷰 분석으로 만든 지식 문서를 조각 ID 단위로 조회. id 없이 부르면 목차, query 로 찾기, id 로 본문(긴 조각은 part). ' +
      '리뷰 기반 개선안(상세페이지·CRM·광고 카피·리뷰 이벤트·매장 문구)을 "우리 리뷰 분석 방식대로" 만들 때는 먼저 P-9-01~04(절차·출력 형식), K-1(용어·숫자 규칙), K-2(임원진 방향성)를 읽고 그 순서를 따른다. ' +
      '리뷰 작성률·언급률·점수 같은 숫자는 이 문서 조각에서 가져와 조각 ID([D2-…] 등)를 근거로 달고, 같은 조각에 적힌 기준(기간·채널·분모)과 함께 쓴다. ' +
      '용어 규칙: 공식몰→자사몰, 실리뷰→자사몰 고객 리뷰, 자연유입→직접 작성, 카카오톡 리뷰 요청→크리마 리뷰 챗봇(K-1-01).',
    inputSchema: {
      query: z.string().optional().describe('찾을 말(예: "냄새", "작성률", "임원 리뷰 발언", "CRM")'),
      id: z.string().optional().describe('조각 ID(예: P-9-02, D2-07, K-1-05)'),
      part: z.number().int().optional().describe('긴 조각의 몇 번째 부분(기본 1)'),
    },
  }, wrap((a) => reviews.knowledge(a, who)));

  server.registerTool('review_copy_bank', {
    title: '리뷰 카피 은행 — 광고·상세페이지에 쓸 고객 원문 문장 4,048개 [마케팅팀 리뷰 분석]',
    description: 'AI가 카피 가치 2점 이상으로 고른 고객 리뷰 원문(3점 = 헤드라인감). 상품군·모델·채널·연도·코드(예: "냄새", "독서", "아이")·문장 키워드로 고른다. ' +
      '"광고 헤드라인 후보", "아이 있는 집 대상 고객 문장", "맥스 상세페이지에 쓸 후기 문장" 질문에 사용. 원문 그대로 쓰고 출처(연도·채널)를 함께 밝힌다.',
    inputSchema: {
      query: z.string().optional().describe('문장에 들어간 말(쉼표·띄어쓰기로 여러 개 = 하나라도)'),
      fam: z.string().optional().describe('상품군: 빈백·커버·비즈·서포트·롤·필로우·인형·트레이보·기타'),
      model: z.string().optional().describe('모델(예: 맥스, 미디, 서포트, 롤)'),
      ch: z.string().optional().describe('자사몰 | 스마트스토어'),
      year: z.number().int().optional().describe('리뷰 연도'),
      code: z.string().optional().describe('분류 코드 일부(예: 냄새, 독서, 편안함, 아이)'),
      minScore: z.number().int().optional().describe('카피 점수 하한 2~3(기본 2)'),
      limit: z.number().int().optional().describe('개수(기본 20, 최대 50)'),
    },
  }, wrap((a) => reviews.copyBank(a)));

  server.registerTool('reviews', {
    title: '리뷰 원문 찾기·집계 — 자사몰(크리마) 2016-10~·스마트스토어 2020-02~, AI 감정·불만 유형 포함 [마케팅팀 리뷰 분석 자료]',
    description: 'mode=search: 기간·채널·상품군·모델·별점·감정·불만 유형·칭찬한 점·아쉬운 점·키워드로 리뷰 원문 찾기(대시보드 2 분석 대상 14,663건 기준 — 반복 등록·연동분·관리자 글·블라인드 제외). ' +
      'mode=stats: 월·연도·상품군·모델별 리뷰 수(게시판기준·분석기준)·5점/1~2점 비율·사진·영상 포함 비율·감정 비율(채널은 항상 따로). ' +
      '"냄새 불만 리뷰 보여줘", "커버 리뷰 월별 추이", "맥스 1~2점 리뷰" 질문에 사용. 외부몰(쿠팡 등) 리뷰는 없다. ' +
      '규칙(문서 K-1-14): 불만·칭찬은 키워드만으로 세지 않는다("냄새 거의 없어요"는 칭찬) — 불만은 complaint(불만 유형) 또는 sentiment=부정·섞임으로, 칭찬은 praise 로 거른다. ' +
      '언급률·감정 비율·속성 점수는 원문을 다시 세지 말고 review_knowledge 의 대시보드 2(D2) 숫자를 쓰고, 원문 검색은 고객 문장 예시를 찾는 데 쓴다. ' +
      '상품군은 마케팅팀 분류(DD-8-05 v2) 값이다. 평균 별점은 쓰지 않는다. ' +
      '리뷰 작성률(문서 K-1-02) = 그달 리뷰수_게시판기준 ÷ 같은 달 판매수량 — 자사몰은 cafe24_analysis 의 totalQty, 스마트스토어는 smartstore_analysis 의 totalQty 로 나누고, ' +
      '스마트스토어 분자는 구매 후 리뷰만(kind). 채널별로 따로 계산한다.',
    inputSchema: {
      mode: z.enum(['search', 'stats']).describe('search | stats'),
      ...RANGE_SCHEMA,
      ch: z.string().optional().describe('자사몰 | 스마트스토어'),
      fam: z.string().optional().describe('상품군: 빈백·커버·비즈·서포트·롤·필로우·인형·트레이보·기타'),
      model: z.string().optional().describe('모델(예: 맥스, 미디, 슬림, 서포트)'),
      rating: z.string().optional().describe('별점 하나("1") 또는 범위("1-2")'),
      kind: z.string().optional().describe('스마트스토어 리뷰 종류: 구매 후 리뷰 | 한 달 사용 후기'),
      buyer: z.string().optional().describe('자사몰 구매자: 자사몰 회원 | 네이버페이 결제 고객'),
      sentiment: z.string().optional().describe('AI 전체 감정: 긍정 | 섞임 | 부정 (여러 개는 쉼표, 예: "부정,섞임" = 불만이 섞인 리뷰)'),
      complaint: z.string().optional().describe('불만 유형 일부(예: 냄새, 불량·파손, 크기 예상과 다름, 비즈 부족)'),
      praise: z.string().optional().describe('칭찬한 점 일부(예: 편안함, 디자인, 허리)'),
      regret: z.string().optional().describe('아쉬운 점 일부(예: 냄새, 크기, 세탁)'),
      code: z.string().optional().describe('세부 코드 일부(예: C_smell, F_comfort+, U_kid)'),
      keyword: z.string().optional().describe('본문 키워드(쉼표·띄어쓰기로 여러 개 = 하나라도) — 불만·칭찬 구분은 감정·불만 유형으로'),
      media: z.boolean().optional().describe('true = 사진·영상 있는 리뷰만'),
      by: z.string().optional().describe('stats 묶음: month(기본) | year | fam | model'),
      sort: z.string().optional().describe('search 정렬: new(기본) | old | long | helpful'),
      limit: z.number().int().optional().describe('search 개수(기본 20, 최대 50)'),
    },
  }, wrap(async (a) => {
    const p = withPeriod(a);
    const out = p.mode === 'stats' ? await reviews.stats(p) : await reviews.search(p);
    return p._periodLabel ? { 기간: `${p.start}~${p.end} (${p._periodLabel})`, ...out } : out;
  }));

  server.registerTool('marketing_inflow', {
    title: '마케팅채널 유입수 — 일별 제공(10/29까지 비즈어드바이저 실측, 10/30부터 스토어분석 방문수 환산 추정)',
    description: '기간 스마트스토어 유입수: 일별 총유입 + 채널별 합계 + (기간 짧으면)일별×채널 상세. ' +
      'on.bizInflow에 일별 데이터가 적재돼 있음 — "일별 유입은 월합산만" 같은 추정 금지, 일별까지 이 도구로 제공. 10/30부터는 추정값이고 채널명이 경로(네이버 광고 > 검색 광고 …)로 바뀌며 하루 오차가 10% 안팎이다.',
    inputSchema: D,
  }, wrapR(async (start, end) => {
    const s = await bizadvisor.summary(start, end);
    const days = s.days || [];
    const out = {
      from: s.from, to: s.to, 합계유입: s.grandTotal,
      채널별합계: s.channels.map((c) => ({ 채널: c, 유입수: s.totalsByChannel[c] })),
      일별총유입: days.map((d) => ({ 날짜: d.date, 총유입: d.total })),
    };
    if (days.length <= 62) out.일별채널별 = days; // 날짜×채널 상세(기간 짧을 때)
    else out.안내 = '기간이 길어 일별×채널 상세는 생략(일별총유입·채널합계만). 한 달 이내로 좁히면 일별×채널도 제공.';
    return out;
  }));

  // ── 통합: 기타채널(쿠팡·롯데·현대·신세계·오늘의집 등) 매출 — 그룹 지정 시 상품 상세 ──
  server.registerTool('other_channels', {
    title: '기타채널 매출 (쿠팡·롯데·현대·신세계·오늘의집 등) [확정집계]',
    description: '기간 기타채널 매출(이카운트). group 미지정 → 채널 그룹별 매출·주문 요약. group 지정(쿠팡·롯데홈쇼핑·현대 이지웰·현대 M포인트몰·신세계몰·오늘의집·29CM 등) → 그 채널 상품별 매출·카테고리·충전재·색상·입점몰별 상세. ' +
      '"기타채널 매출", "쿠팡에서 뭐 팔렸어" 질문에 사용.',
    inputSchema: { start: z.string().optional().describe('YYYY-MM-DD'), end: z.string().optional().describe('YYYY-MM-DD'), period: PERIOD_FIELD, group: z.string().optional().describe('채널 그룹명(지정 시 상품 상세)') },
  }, wrap(async (a) => {
    const { start, end, group } = withPeriod(a);
    if (!group) return otherChannels.overview(start, end);
    const d = await otherChannels.groupDetail(group, start || '', end || '');
    return { group, totals: d.totals, 상품TOP: (d.products || []).slice(0, 15), 카테고리: d.byCategory, 충전재등급: d.byBead, 색상: (d.byColor || []).slice(0, 20), 입점몰별: d.subs };
  }));

  // ── 통합: 매출 비교·추이·할인율 ──
  server.registerTool('sales_trend', {
    title: '매출 비교·추이·할인율 — 전년/전월/전주·월별추이·할인분석 [확정집계]',
    description: 'mode 선택: compare=선택 기간 자사몰·스마트스토어 매출을 전년/전월/전주 동기간과 비교(start/end) / monthly=채널별 월 매출 시계열(2024~현재) / discount=자사몰 품목별 실판매단가 vs 정상가 → 할인율·가중평균(start/end). ' +
      '"월별 추이", "할인율 분석" 질문에 사용. ' +
      '⚠️ **원장 주의**: 이 도구의 자사몰 수치는 **Cafe24 주문일(결제일) 기준**이고 오프라인·외부채널이 빠져 있다(자사몰+스마트스토어만). ' +
      '다른 도구(yoy_analysis·marketing_*·promotion_performance·offline_*)는 **이카운트 출고일 기준**이라 값이 다르다 — 예: 2026-08 자사몰이 여기선 +1.4%, 출고 기준으로는 -20.4%. ' +
      '두 원장의 숫자를 한 답변에서 섞지 말고, 어느 기준인지 반드시 밝혀라. ' +
      '**전사(온·오프 전 채널) 전년 대비 분석은 이 도구가 아니라 yoy_analysis 를 사용**하라(출고 기준 4채널 + 수량·객단가 분해 + 결손일 경고 포함).',
    inputSchema: { mode: z.enum(['compare', 'monthly', 'discount']).describe('compare|monthly|discount'), start: z.string().optional().describe('compare·discount 필수 YYYY-MM-DD'), end: z.string().optional(), period: PERIOD_FIELD },
  }, wrap((a) => {
    const { mode, start, end } = withPeriod(a);
    if (mode === 'monthly') return compare.monthlySeries('2024-01-01');
    if (mode === 'discount') return productPrices.discountAnalysis(start, end);
    return compare.periodCompare(start, end);
  }));

  // ── 통합: 재고·발주·예측 (현재재고/소진추이/발주판단/판매예측) ──
  server.registerTool('inventory', {
    title: '재고·발주·예측 — 현재재고/소진추이/발주판단/판매예측 [확정집계]',
    description: 'mode 선택: current=지금 현재 재고 수량("○○ 재고 얼마나 남았어", 품절, 남은개수 — 기본값) / trend=일별 소진 추이·소진 예상일(search 필수) / reorder=발주 필요 품목·제안수량 / forecast=제품×색상 월평균 판매량. ' +
      '재고·발주·판매예측 질문엔 반드시 이 도구를 사용. search로 품목명 필터(예: "맥스 커버"). 스토어 등록재고는 smartstore_ops. ' +
      '※ forecast·reorder 의 월평균은 **온라인 판매·상품명 기준**(오프라인 제외)이다 — 전 채널 품번별 판매·커버 소진(본품 포함)은 sku_sales 로 확인하라.',
    inputSchema: {
      mode: z.enum(['current', 'trend', 'reorder', 'forecast']).optional().describe('current(기본)|trend|reorder|forecast'),
      search: z.string().optional().describe('품목명/색상 필터(trend는 필수)'),
      days: z.number().int().optional().describe('trend: 조회 일수(기본 14)'),
      months: z.number().int().optional().describe('reorder·forecast: 기준 완료월 수(기본 3)'),
      target: z.number().optional().describe('reorder: 발주 목표 개월수(기본 1)'),
      all: z.boolean().optional().describe('reorder: true면 발주불필요 포함 전체'),
    },
  }, wrap(async ({ mode, search, days, months, target, all }) => {
    if (mode === 'trend') return stockTrend.trend(search, { days });
    if (mode === 'forecast') {
      const m = num(months, 3);
      const r = await forecast.salesForecast({ months: m });
      let items = r.items || [];
      if (search) items = items.filter((x) => (x.name || '').includes(search) || (x.color || '').includes(search));
      return { mode: 'forecast', months: m, 기준: FORECAST_BASIS, total: r.count, count: items.length, items: items.slice(0, 30).map((x) => ({ 품목: x.name, 색상: x.color, 월평균: x.monthlyAvg, 누적: x.total })) };
    }
    if (mode === 'reorder') {
      const m = num(months, 3), tg = num(target, 1);
      const r = await forecast.reorderPlan({ months: m, targetMonths: tg });
      const allItems = Array.isArray(r) ? r : (r.items || r.rows || []);
      let items = allItems;
      if (search) items = items.filter((x) => (x.name || '').includes(search) || (x.color || '').includes(search));
      else if (!all) items = items.filter((x) => x.needOrder);
      items = [...items].sort((a, b) => (a.monthsLeft == null ? 999 : a.monthsLeft) - (b.monthsLeft == null ? 999 : b.monthsLeft));
      return { mode: 'reorder', months: m, targetMonths: tg, 기준: REORDER_BASIS, 발주필요_품목수: allItems.filter((x) => x.needOrder).length, count: items.length, items: items.slice(0, 40) };
    }
    // current (기본)
    const [rows, updatedAt] = await Promise.all([forecast.stockList(), forecast.stockUpdatedAt().catch(() => null)]);
    const items = Array.isArray(rows) ? rows : [];
    const base = { mode: 'current', total: items.length, 재고기준시각: updatedAt, 주의: '재고는 약 10분 주기 동기화 — 재고기준시각 기준 수량.' };
    if (search) { const f = items.filter((x) => (x.name || '').includes(search) || (x.color || '').includes(search)); return { ...base, count: f.length, items: f.slice(0, 40) }; }
    const low = [...items].sort((a, b) => (a.qty || 0) - (b.qty || 0)).slice(0, 25);
    return { ...base, 안내: '품목명으로 search하면 정확히 조회됩니다. 아래는 재고 적은 순 상위 40.', 재고적은순: low };
  }));

  server.registerTool('target_status', {
    title: '월 목표 달성률 [확정집계]',
    description: '해당 월(YYYY-MM) 자사몰·스마트스토어 목표 대비 실적·달성률·월말예상. 대시보드 확정값 — 직접 계산 금지.',
    inputSchema: { month: z.string().describe('YYYY-MM') },
  }, wrap(async ({ month }) => {
    const [ca, ss] = await Promise.all([
      target.mallTargetStatus(month, '자사몰').catch(() => null),
      target.mallTargetStatus(month, '스마트스토어').catch(() => null),
    ]);
    return { month, 자사몰: ca, 스마트스토어: ss };
  }));

  // ── 광고효율 (adboard.daily_stats — 매체 API 적재본) ──
  server.registerTool('ad_efficiency', {
    title: '광고효율 — 매체별 ROAS·CTR·CPC·CPA [adboard]',
    description: '기간별 광고 매체 효율. 벤더(네이버·메타·크리테오·카카오)별 + 상세매체별 광고비·전환·전환매출·ROAS·CTR·CPC·CVR·CPA + 전체 합계. ' +
      '데이터 출처: ad-dashboard(mkboard)가 각 매체 API에서 적재한 일별 광고 데이터. 매출(이카운트)과는 다른 집계라 직접 합산하지 말 것.',
    inputSchema: D,
  }, wrapR((start, end) => adEfficiency.efficiency(start, end)));

  server.registerTool('ad_campaigns', {
    title: '광고 캠페인별 성과 — 캠페인 단위 광고비·ROAS [adboard·CSV]',
    description: '기간 캠페인 단위 광고 성과(ADVoost 쇼핑_샐리필/요기보·카탈로그·트래픽·전환 등 7종): 캠페인별 광고비·노출·클릭·전환·전환매출·장바구니·ROAS·CTR·CPC + 합계. ' +
      '"캠페인별 광고 성과", "ADVoost 요기보 캠페인 ROAS", "어떤 캠페인이 잘됐어", "샐리필 광고" 질문에 사용. ' +
      '⚠️ CSV 업로드분(수기 갱신)이라 매체별 ad_efficiency와 별개 소스 — 네이버 ADVoost/커뮤니케이션애드 위주, 최신성은 업로드 시점 기준. 매체 전체 광고비는 ad_efficiency.',
    inputSchema: D,
  }, wrapR(async (start, end) => {
    const rows = await adEfficiency.campaigns(start, end);
    if (!rows.length) return { 캠페인수: 0, 안내: '이 기간 업로드된 캠페인 데이터 없음(CSV 미업로드 구간일 수 있음).' };
    const byC = {};
    for (const r of rows) { const c = byC[r.campaign] = byC[r.campaign] || { campaign: r.campaign, spend: 0, imp: 0, clk: 0, conv: 0, convValue: 0, cart: 0 }; c.spend += r.spend; c.imp += r.imp; c.clk += r.clk; c.conv += r.conv; c.convValue += r.convValue; c.cart += r.cart; }
    const 캠페인별 = Object.values(byC).map((c) => ({ ...c, roas: c.spend ? +(c.convValue / c.spend).toFixed(2) : null, ctr: c.imp ? +((c.clk / c.imp) * 100).toFixed(2) : null, cpc: c.clk ? Math.round(c.spend / c.clk) : null, cpa: c.conv ? Math.round(c.spend / c.conv) : null })).sort((a, b) => b.spend - a.spend);
    const 합계 = 캠페인별.reduce((t, c) => ({ spend: t.spend + c.spend, convValue: t.convValue + c.convValue, conv: t.conv + c.conv }), { spend: 0, convValue: 0, conv: 0 });
    return { 캠페인수: 캠페인별.length, 합계: { ...합계, roas: 합계.spend ? +(합계.convValue / 합계.spend).toFixed(2) : null }, 캠페인별, 주의: 'CSV 업로드분(네이버 ADVoost·커뮤니케이션애드 위주 7종, 수기 갱신). 매체별 전체 광고비/ROAS는 ad_efficiency 사용.' };
  }));

  server.registerTool('naver_search_ad', {
    title: '네이버 광고(검색광고) — 캠페인·광고그룹·키워드·쇼핑 상품별 성과, 비즈머니, 키워드 검색량 [실시간·조회전용]',
    description: '질문에 "네이버 광고"가 들어가면 이 도구를 쓴다("네이버 광고 보여줘", "네이버광고계정 1주일치 데이터 확인", "네이버 광고 어때"). 광고 관리자에 로그인하거나 브라우저를 열 필요 없이 광고비·노출·클릭·전환·ROAS 를 API 로 바로 준다. 네이버 검색광고(파워링크·쇼핑검색·브랜드검색)를 광고 계정에서 바로 조회. "파워링크 키워드별 성과", "네이버 키워드 광고비 TOP", "전환 없이 돈만 쓴 키워드", "쇼핑검색 상품별 ROAS", ' +
      '"검색광고 캠페인별 광고비", "비즈머니 얼마 남았어", "빈백 검색량 얼마야" 질문에 사용. ' +
      'mode: campaigns(캠페인별+유형별, 기본) | adgroups(광고그룹별) | keywords(파워링크 등 등록 키워드별) | products(쇼핑검색 상품별) | daily(일별) | bizmoney(잔액, 기간 불필요) | volume(키워드 월 검색수·연관키워드, query 에 키워드, 기간 불필요). ' +
      '메타·크리테오·카카오까지 매체를 비교하는 질문은 ad_efficiency, ADVoost 는 ad_campaigns. 입찰가·예산 변경 기능은 없다.',
    inputSchema: {
      ...D,
      mode: z.enum(['campaigns', 'adgroups', 'keywords', 'products', 'daily', 'bizmoney', 'volume']).optional(),
      campaign: z.string().optional().describe('캠페인 이름 또는 유형 일부 — 예: "샐리필", "파워링크", "쇼핑검색"'),
      query: z.string().optional().describe('키워드·상품·그룹 이름 일부. volume 은 조회할 키워드(쉼표로 최대 5개)'),
      sort: z.enum(['cost', 'value', 'clicks', 'conv', 'waste']).optional().describe('cost 광고비(기본)|value 전환매출|clicks|conv 전환수|waste 전환 0건인데 광고비 쓴 순'),
      limit: z.number().optional().describe('목록 개수(기본 30, 최대 100)'),
    },
  }, wrap((a) => {
    const limit = Math.min(num(a.limit, 30), 100);
    if (a.mode === 'bizmoney') return naverSearchAd.bizmoney();
    if (a.mode === 'volume') return naverSearchAd.volume(a.query, limit);
    const { start, end } = RANGE(a);
    return naverSearchAd.performance({ ...a, start, end, limit });
  }));

  server.registerTool('marketing_overview', {
    title: '통합 마케팅 개요 — 광고+온라인+오프라인+트래픽 한 번에 (전사매출·비용률·CAC) [교차]',
    description: '기간 하나로 전사매출(온라인+오프라인 매장)·채널별 매출·광고(매체별 광고비·ROAS)·트래픽(방문·신규가입·구매)을 한 번에 조합. ' +
      '실질 마케팅비용률(온라인 기준+전사 기준)·신규가입당 광고비(CAC)·오프라인 비중까지 제공. ' +
      '"광고 대비 매출", "전사 매출과 광고", "이 기간 마케팅 종합" 질문엔 여러 도구 대신 이 도구 하나로 답할 것. ' +
      '⚠️ 주문 단위 귀속 없음 → 집계 수준 대조. convValue(광고기여)와 실매출은 다른 수치라 합산 금지.',
    inputSchema: D,
  }, wrapR((start, end) => marketing.overview(start, end)));

  server.registerTool('marketing_sales_series', {
    title: '일별 마케팅↔매출 시계열 (광고×온라인×오프라인×회원/비회원×트래픽) [교차·관계분석]',
    description: '기간을 "하루=한 줄"로 정렬한 통합 표. 각 날짜: 매체별 광고비(네이버·메타·크리테오·카카오)·온라인 매출(자사몰·스토어·외부)·**오프라인 매장 매출·전사 합계**·자사몰 회원/비회원·방문·신규가입·구매. ' +
      '광고와 매출(온·오프)의 관계·상관·추세·시차 분석엔 이 도구를 사용 — 여러 도구를 따로 부르지 말 것(날짜 정렬은 서버가 끝냄). ' +
      '⚠️ 주문 단위 광고 귀속 없음 → 상관관계(인과 아님).',
    inputSchema: D,
  }, wrapR((start, end) => marketing.series(start, end)));

  server.registerTool('marketing_period_compare', {
    title: '두 구간 마케팅↔매출 비교 (프로모션 전/중/후·광고 늘린 주 등) [교차]',
    description: '두 기간(A·B)의 광고비·온라인/오프라인/전사 매출·회원/비회원·트래픽을 "일평균 기준"으로 비교(기간 길이 달라도 됨) + 증감률 + 증분ROAS(온라인 매출증분÷광고비증분). ' +
      '"광고 늘린 주 vs 안 늘린 주", "프로모션 기간 vs 평소" 같은 비교 질문에 이 도구를 사용. ' +
      '⚠️ 순서 규약: A=비교 기준(평소·직전·전년), B=관심 구간(프로모션·광고 늘린 주). ' +
      '증감률·증분ROAS는 "A→B 변화"이므로 거꾸로 넣으면 프로모션 성공을 실패로 읽게 된다.',
    inputSchema: {
      aStart: z.string().describe('A=비교 기준 구간 시작 YYYY-MM-DD (평소·직전·전년)'), aEnd: z.string().describe('A구간 종료 YYYY-MM-DD'),
      bStart: z.string().describe('B=관심 구간 시작 YYYY-MM-DD (프로모션·광고 늘린 주)'), bEnd: z.string().describe('B구간 종료 YYYY-MM-DD'),
    },
  }, wrap(({ aStart, aEnd, bStart, bEnd }) => marketing.periodCompare(aStart, aEnd, bStart, bEnd)));

  // ── 전사 기간 비교(YoY) — "2025년 8월 vs 2026년 8월" 한 방 ─────────────────
  server.registerTool('yoy_analysis', {
    title: '전사 기간 비교 분석 — 전년 대비/연월 대 연월 [확정집계·원샷]',
    description: '두 기간을 **전 채널(자사몰·스마트스토어·외부채널·오프라인)** 로 한 번에 비교한다. ' +
      '연월만 적으면 되는 원샷 도구 — "2025년 8월 2026년 8월 성과분석", "작년 8월 대비 올해 8월", "전년 대비 어때", "2026년 8월 어땠어" 류 질문엔 ' +
      '**여러 도구를 따로 부르지 말고 이 도구 하나만** 사용하라(sales_trend는 자사몰+스토어만 보고 원장도 다르다). ' +
      '반환: 전사·채널별 매출/수량/주문수/객단가 증감 + 구조진단(매출·수량·객단가 방향이 엇갈릴 때 해석) + 제품군별 + 상품 증감기여 TOP(품목코드 기준·온+오프 전 채널) + ' +
      '신규·소멸 외부채널 + 프로모션 진행현황 + 광고·트래픽 + **데이터경고(원장 결손일·출고시차·신규채널)**. ' +
      '기준은 이카운트 출고일·상품매출(반품 차감 순매출). 자사몰은 Cafe24 주문일 기준도 참고로 병기한다. ' +
      '⚠️ 답변할 때 데이터경고를 반드시 함께 전달하라 — 결손일이나 출고시차를 빼고 증감률만 말하면 오독이 된다.',
    inputSchema: {
      period: z.string().optional().describe('두 기간을 한 번에: "2025년 8월 vs 2026년 8월", "작년 8월 대비 올해 8월". 한 기간만 주면("2026년 8월") 전년 동기와 자동 비교. "작년 8월"·"전년 동월"·"재작년 8월" 모두 인식.'),
      aStart: z.string().optional().describe('A(비교 기준·이전) 시작 YYYY-MM-DD — period 대신 직접 지정할 때'),
      aEnd: z.string().optional().describe('A 종료 YYYY-MM-DD'),
      bStart: z.string().optional().describe('B(관심 구간·이후) 시작 YYYY-MM-DD'),
      bEnd: z.string().optional().describe('B 종료 YYYY-MM-DD'),
      light: z.boolean().optional().describe('true면 상품·프로모션·광고 섹션 생략(빠른 요약). 기본 false'),
    },
  }, wrap(async (a) => {
    const opts = { light: !!a.light };
    if (a.aStart && a.aEnd && a.bStart && a.bEnd) {
      return yoyAnalysis.compare({ start: a.aStart, end: a.aEnd, label: `${a.aStart}~${a.aEnd}` },
        { start: a.bStart, end: a.bEnd, label: `${a.bStart}~${a.bEnd}` }, opts);
    }
    if (!a.period) throw new Error('period(예: "2025년 8월 vs 2026년 8월", "2026년 8월") 또는 aStart/aEnd/bStart/bEnd 를 주세요.');
    return yoyAnalysis.fromText(a.period, opts);
  }));

  // ── 품번(품목코드)별 판매 — 온+오프 전 채널 ───────────────────────────────
  server.registerTool('sku_sales', {
    title: '품번(품목코드)별 판매 — 온라인+오프라인 전 채널 [확정집계]',
    description: '이카운트 품목코드(품번) 기준 판매수량·매출을 **전 채널(자사몰·스마트스토어·외부채널·오프라인)** 로 합산한다. 상품명이 채널마다 달라도 품번으로 정확히 합쳐진다. ' +
      '"품번 200326 월평균 판매량", "서포트 커버 아보카도 온·오프 합산 판매", "8월 판매수량 TOP 품번", "이 품목 오프라인 비중" 류 질문에 사용. ' +
      '입력: codes(품번 목록) 또는 q(상품명·색상 검색어) — 둘 다 없으면 기간 내 판매수량 TOP. by: month(기본)·day(92일 이하)·none. ' +
      '**커버 재고 소진·ADS(일평균 판매)** 를 볼 때는 family=true — 커버 단품 품번(예: 200326)에 같은 색 본품(200326S·SPre·SPre+·SHPre, 본품 1개에 커버 1장)을 합산한다. ' +
      '품번 그대로면 커버 단품만 세어 소진량보다 훨씬 작다(예: 2025-09~2026-08 월평균 200326 단품 6.4 / 계열 41.6). ' +
      '기준: 이카운트 출고일, 반품 음수 차감(순수량). 응답의 데이터경고(품번 누락 달)를 반드시 함께 전달하라. ' +
      '재고 도구(inventory forecast/reorder)의 월평균은 온라인 판매·상품명 기준이라 이 도구와 값이 다르다.',
    inputSchema: {
      ...D,
      codes: z.union([z.array(z.string()), z.string()]).optional().describe('품번 목록 — ["200326","200108"] 또는 "200326, 200108"'),
      q: z.string().optional().describe('상품명·색상 검색어(공백으로 여러 단어, 모두 포함) — 예: "서포트 커버 아보카도", "맥스 올리브"'),
      family: z.boolean().optional().describe('true = 커버 소진 환산(같은 숫자 품번으로 시작하는 커버 단품 + 같은 색 본품 합산). 재고 소진·ADS 확인용'),
      by: z.enum(['month', 'day', 'none']).optional().describe('추이 단위 — month(기본)·day(92일 이하)·none'),
      limit: z.number().int().optional().describe('표시 줄 수(기본 20, 최대 50)'),
    },
  }, wrapR((start, end, a) => skuSales.sales({ start, end, codes: a.codes, q: a.q, family: a.family, by: a.by, limit: a.limit })));

  return server;
}

// ── 실행: stdio (로컬 Claude Desktop) ───────────────────────────────────────
async function runStdio() {
  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  await build().connect(new StdioServerTransport());
  console.error('[mcp] yogibo-sales stdio 서버 시작');
}

// ── 인증 — 개인별 토큰 (2026-10-22, lib/apiTokens.js) ─────────────────────
//   MCP_TOKENS = "이름:토큰[:권한], …" — 권한 read = 조회(/mcp·CS 미답변·동기화 상태) · sync = 조회 + 동기화 실행(/sync/run).
//   MCP_TOKEN(예전 공유)은 모두 옮길 때까지 같이 받는다. MCP_LEGACY=read → 조회만, off → 거절.
//   요청마다 누가 썼는지 이름만 로그에 남긴다(토큰 값은 남기지 않는다).
const apiTokens = require('../lib/apiTokens');

// ── 실행: Streamable HTTP (원격 호스팅 · 여러 사람 공유) ──────────────────────
//   인증: 위의 개인별 토큰(MCP_TOKENS) 또는 예전 공유 토큰(MCP_TOKEN). 엔드포인트 /mcp
async function runHttp() {
  const http = require('http');
  const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const PORT = Number(process.env.PORT || process.env.MCP_PORT || 8787);
  const TOKENS = apiTokens.loadTokens('MCP');
  const AUTH_ON = TOKENS.length > 0;

  const readBody = (req) => new Promise((resolve) => {
    // 바이트를 모아 한 번에 UTF-8 디코드 — 한글 인자("맥스 커버" 등)가 chunk 경계에서 깨지는 문제 방지.
    //   Buffer/문자열 chunk 둘 다 Buffer로 정규화(어댑터 호환).
    const chunks = []; let len = 0;
    req.on('data', (c) => { const b = Buffer.isBuffer(c) ? c : Buffer.from(c); chunks.push(b); len += b.length; if (len > 4e6) req.destroy(); });
    req.on('end', () => { try { const s = Buffer.concat(chunks).toString('utf8'); resolve(s ? JSON.parse(s) : undefined); } catch (_) { resolve(undefined); } });
    req.on('error', () => resolve(undefined));
  });

  const syncJobs = require('../lib/syncJobs');
  const byHeader = apiTokens.makeIdentify(TOKENS);
  const identify = (req) => byHeader(req.headers && req.headers['authorization']);
  const authed = (req) => !!identify(req);
  const sendJson = (res, code, obj) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));

  const httpServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://${req.headers.host}`);
    if (u.pathname === '/health') {
      // nightlySync: 야간 동기화 켜짐 여부·다음 실행·마지막 결과 (배포·동작 확인용, 비밀값 없음)
      return sendJson(res, 200, { ok: true, server: 'yogibo-sales-mcp', nightlySync: require('./nightlySync').status() });
    }

    // ── CS 미답변 문의 체크 (REST) — cs-self-guide 어드민 배지/모달용 ─────────
    //   MCP 툴 cs_unanswered 와 동일 로직을 REST(JSON)로 노출. Bearer MCP_TOKEN 인증.
    //   channel=both|cafe24|smartstore (기본 both), days=1~60 (기본 7).
    if (u.pathname === '/api/cs/unanswered') {
      if (!authed(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      try {
        const channel = u.searchParams.get('channel') || 'both';
        const days = Math.min(60, Math.max(1, parseInt(u.searchParams.get('days') || '7', 10) || 7));
        const out = { ok: true, channel, days };
        if (channel !== 'smartstore') {
          out.자사몰 = await csTools.unanswered(days).catch((e) => ({ error: e.message }));
        }
        if (channel !== 'cafe24') {
          const pad = (n) => String(n).padStart(2, '0');
          const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
          const e = new Date();
          const s = new Date();
          s.setDate(s.getDate() - days);
          out.스마트스토어 = await ssExtra.inquiries(fmt(s), fmt(e)).catch((er) => ({ error: er.message }));
        }
        out.총미답변 =
          ((out.자사몰 && out.자사몰.총미답변) || 0) +
          ((out.스마트스토어 && out.스마트스토어.미답변 && out.스마트스토어.미답변.건수) || 0);
        return sendJson(res, 200, out);
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
    }

    // ── CS 주문 찾기 (REST) — cs-self-guide AI 도우미용 ─────────────────────
    //   MCP 툴 cs_order_search 와 같은 로직. Bearer MCP_TOKEN 인증. ?name=&phone=&start=&end=
    if (u.pathname === '/api/cs/orders') {
      if (!authed(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      try {
        const p = u.searchParams;
        const out = await csTools.orderSearch({ name: p.get('name'), phone: p.get('phone'), start: p.get('start'), end: p.get('end') });
        return sendJson(res, 200, { ok: true, ...out });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String((e && e.message) || e) });
      }
    }

    // ── 게시판 관리(REST) — cs-self-guide 의 스마트스토어 고객문의 목록·답변 등록 ─────────
    //   네이버는 허용 IP 에서만 불리므로 cs-self-guide(Vercel)는 여기를 거친다.
    //   목록은 조회 토큰이면 되고, 답변 등록은 고객에게 바로 보이는 쓰기라 answer(또는 all) 권한 토큰만.
    if (u.pathname === '/api/cs/smartstore/inquiries') {
      if (!authed(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      try {
        const { from, to } = csTools.searchRange(u.searchParams.get('start'), u.searchParams.get('end'));
        return sendJson(res, 200, { ok: true, start: from, end: to, items: await ssExtra.inquiryList(from, to) });
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: String((e && e.message) || e) });
      }
    }
    const inquiryAnswer = u.pathname.match(/^\/api\/cs\/smartstore\/inquiries\/(\d+)\/answer$/);
    if (inquiryAnswer) {
      const who = identify(req);
      if (!who) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (!apiTokens.allows(who, 'answer')) return sendJson(res, 403, { ok: false, error: 'forbidden — 답변 등록(answer) 권한 토큰이 아닙니다' });
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
      const body = (await readBody(req)) || {};
      console.error(`[mcp auth] ${who.name} → 스마트스토어 고객문의 ${inquiryAnswer[1]} 답변 등록`);
      try {
        return sendJson(res, 200, { ok: true, ...(await ssExtra.answerInquiry(inquiryAnswer[1], body.answer, body.date)) });
      } catch (e) {
        return sendJson(res, e.httpStatus || 502, { ok: false, error: String((e && e.message) || e), ...(e.inquiry ? { inquiry: e.inquiry } : {}) });
      }
    }
    // 상품문의(Q&A) — 목록(조회 토큰) · 답변 등록 POST / 고치기 PUT …/qnas/{questionId}/answer { answer, date }(answer 권한)
    if (u.pathname === '/api/cs/smartstore/qnas') {
      if (!authed(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      try {
        const { from, to } = csTools.searchRange(u.searchParams.get('start'), u.searchParams.get('end'));
        return sendJson(res, 200, { ok: true, start: from, end: to, items: await ssExtra.qnaList(from, to) });
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: String((e && e.message) || e) });
      }
    }
    const qnaAnswer = u.pathname.match(/^\/api\/cs\/smartstore\/qnas\/(\d+)\/answer$/);
    if (qnaAnswer) {
      const who = identify(req);
      if (!who) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (!apiTokens.allows(who, 'answer')) return sendJson(res, 403, { ok: false, error: 'forbidden — 답변 등록(answer) 권한 토큰이 아닙니다' });
      if (req.method !== 'POST' && req.method !== 'PUT') return sendJson(res, 405, { ok: false, error: 'POST·PUT only' });
      const mode = req.method === 'POST' ? 'answer' : 'edit';
      const body = (await readBody(req)) || {};
      console.error(`[mcp auth] ${who.name} → 스마트스토어 상품문의 ${qnaAnswer[1]} 답변 ${mode === 'answer' ? '등록' : '고치기'}`);
      try {
        return sendJson(res, 200, { ok: true, ...(await ssExtra.saveQnaAnswer(qnaAnswer[1], body.answer, body.date, mode)) });
      } catch (e) {
        return sendJson(res, e.httpStatus || 502, { ok: false, error: String((e && e.message) || e), ...(e.qna ? { qna: e.qna } : {}) });
      }
    }
    // 등록된 답변 고치기 — PUT …/answer/{answerContentId} { answer, date }
    const inquiryAnswerEdit = u.pathname.match(/^\/api\/cs\/smartstore\/inquiries\/(\d+)\/answer\/(\d+)$/);
    if (inquiryAnswerEdit) {
      const who = identify(req);
      if (!who) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (!apiTokens.allows(who, 'answer')) return sendJson(res, 403, { ok: false, error: 'forbidden — 답변 등록(answer) 권한 토큰이 아닙니다' });
      if (req.method !== 'PUT') return sendJson(res, 405, { ok: false, error: 'PUT only' });
      const body = (await readBody(req)) || {};
      console.error(`[mcp auth] ${who.name} → 스마트스토어 고객문의 ${inquiryAnswerEdit[1]} 답변 고치기`);
      try {
        return sendJson(res, 200, { ok: true, ...(await ssExtra.updateInquiryAnswer(inquiryAnswerEdit[1], inquiryAnswerEdit[2], body.answer, body.date)) });
      } catch (e) {
        return sendJson(res, e.httpStatus || 502, { ok: false, error: String((e && e.message) || e), ...(e.inquiry ? { inquiry: e.inquiry } : {}) });
      }
    }

    // ── 무거운 동기화 트리거(Vercel 버튼 → cloudtype 1회 실행) ──────────────
    //   Vercel 은 고정IP 없음·60초 제한이라 직접 못 하는 적재를 여기서 백그라운드로 실행한다.
    if (u.pathname === '/sync/run') {
      const who = identify(req);
      if (!who) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      // 동기화 실행은 쓰기 — 조회용(read) 개인 토큰으로는 못 한다
      if (!apiTokens.allows(who, 'sync')) return sendJson(res, 403, { ok: false, error: 'forbidden — 이 토큰은 조회 전용입니다' });
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
      console.error(`[mcp auth] ${who.name} → /sync/run`);
      const body = (await readBody(req)) || {};
      const task = body.task || u.searchParams.get('task') || 'today';
      const params = {
        days: body.days || u.searchParams.get('days'),
        start: body.start || u.searchParams.get('start'),
        end: body.end || u.searchParams.get('end'),
      };
      const r = syncJobs.start(task, params);
      return sendJson(res, 200, { ok: r.started || !!r.already, ...r });
    }
    if (u.pathname === '/sync/status') {
      if (!authed(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return sendJson(res, 200, { ok: true, ...syncJobs.status() });
    }
    // 진단: 이 서버(cloudtype)의 아웃바운드(egress) IP — 네이버 커머스 IP 허용목록에 등록해야 SmartStore 동기화가 됨.
    //   (egress IP 는 비밀이 아니라 진단용 → 브라우저로 바로 확인하도록 인증 없이 공개)
    if (u.pathname === '/sync/egress-ip') {
      try {
        const ip = await new Promise((resolve, reject) => {
          require('https').get('https://checkip.amazonaws.com', (r2) => { let b = ''; r2.on('data', (c) => { b += c; }); r2.on('end', () => resolve(b.trim())); }).on('error', reject);
        });
        return sendJson(res, 200, { ok: true, egressIp: ip, hint: '이 IP를 네이버 커머스 API 허용목록(최대 3개)에 등록하세요. cloudtype egress 는 회전할 수 있으니 여러 번 호출해 확인.' });
      } catch (e) { return sendJson(res, 502, { ok: false, error: 'IP 조회 실패: ' + e.message }); }
    }

    // 내 토큰이 맞는지 확인용 — 이름과 권한만 돌려준다(토큰을 받은 사람이 설정 뒤 바로 확인할 수 있게)
    if (u.pathname === '/whoami') {
      const who = identify(req);
      if (!who) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return sendJson(res, 200, { ok: true, name: who.name, scope: who.scope });
    }

    if (u.pathname !== '/mcp') { res.writeHead(404).end('not found'); return; }
    const who = identify(req);
    if (!who) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' })); return;
    }
    try {
      if (req.method === 'POST') {
        // 무상태(stateless): 요청마다 새 transport+server 를 만들어 처리한다. 세션을 메모리에 들지 않으므로
        // cloudtype 재시작/재배포로 세션 맵이 비워져 "세션 없음" 400 이 나던 문제를 원천 차단.
        // enableJsonResponse: SSE 대신 순수 JSON 응답(프록시 호환). sessionIdGenerator 미지정 = 무상태 모드.
        const body = await readBody(req);
        // 누가 어떤 도구를 불렀는지 — 이름·도구만(인자·토큰은 남기지 않는다)
        if (body && body.method === 'tools/call') console.error(`[mcp auth] ${who.name} → ${(body.params && body.params.name) || '?'}`);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on('close', () => { try { transport.close(); } catch (_) {} });
        await build(who).connect(transport);
        await transport.handleRequest(req, res, body);
      } else if (req.method === 'GET' || req.method === 'DELETE') {
        // 무상태 모드 — 독립 SSE 스트림/세션 종료 불필요. 스펙대로 405(요청/응답은 POST로만).
        res.writeHead(405, { Allow: 'POST' }).end('Method Not Allowed (stateless)');
      } else {
        res.writeHead(405).end('method not allowed');
      }
    } catch (e) {
      console.error('[mcp http] error:', e.message);
      if (!res.headersSent) res.writeHead(500).end('server error');
    }
  });
  httpServer.listen(PORT, () => console.error(`[mcp] yogibo-sales HTTP 서버 :${PORT}/mcp (auth ${AUTH_ON ? `ON · ${TOKENS.map((t) => `${t.name}(${t.scope})`).join(', ')}` : 'OFF'})`));

  // 야간 동기화(매일 00:05 KST) — 예전엔 yChat이 돌렸다. ENABLE_ONLINE_SYNC=1 일 때만 켜진다
  require('./nightlySync').start();
}

if (require.main === module) {
  (process.argv.includes('--http') ? runHttp() : runStdio()).catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { build };
