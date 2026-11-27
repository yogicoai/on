'use strict';

/**
 * 자사몰 장바구니 담긴 수 일별 저장(cafe24_cart_daily) — 처음 한 번 3년치를 채우거나, 빠진 날을 다시 받을 때.
 *   평소에는 매일 밤 동기화(lib/dailySync.js)가 최근 며칠을 받는다. 규칙은 lib/cartStats.js.
 *
 *   사용법: node scripts/sync-cart-daily.js [시작일] [종료일]
 *     생략하면 카페24에서 받을 수 있는 가장 이른 날(오늘 − 3년 + 1일) ~ 어제
 */

const store = require('../lib/store');
const cartStats = require('../lib/cartStats');

(async () => {
  const start = process.argv[2] || cartStats.retentionStart();
  const end = process.argv[3] || cartStats.addDays(cartStats.kstToday(), -1);
  console.log(`🛒 장바구니 일별 저장 ${start} ~ ${end}`);
  const t = Date.now();
  const r = await cartStats.syncDays(start, end, { log: console.log });
  const cov = await cartStats.coverage();
  console.log(`✅ ${r.from} ~ ${r.to} · 저장 ${r.saved}일 · 실패 ${r.failed.length}일 · ${Math.round((Date.now() - t) / 1000)}초`);
  if (r.failed.length) r.failed.slice(0, 10).forEach((f) => console.log('   ✗', f));
  console.log(`   DB 보유: ${cov.first} ~ ${cov.last} (${cov.days}일)`);
  await store.close();
  setTimeout(() => process.exit(0), 100);
})().catch((e) => { console.error('💥', e.message); process.exit(1); });
