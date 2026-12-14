// v37.9 로얄골드 번식 인증 — 계산만 모아 둔 곳 (시트 읽기·쓰기와 문자는 server.js)
//  2026-12-10 사장님 결정: C+D안
//   · 번식한 로얄골드는 모체 넘버 뒤에 번식 순번을 붙인 「번식 인증 넘버」로 — 예) JY-OC-C22-25-RG0506-P01
//   · 직접 판매: 팔릴 때 발행하면서 판매가의 20% 를 로열티로 받음 (정액 아님)
//   · 지양 위탁 판매: 로열티 없이 발행 (위탁 수수료로 대신)
//   · 모체 1개당 1년에 10개까지 (1월 1일 기준 · 반려된 신청은 안 셈)
//  숫자는 Railway 변수 BREED_PCT · BREED_CAP 로 바꿀 수 있음 (없으면 20 · 10)
const envInt = (k, d) => { const n = parseInt(process.env[k], 10); return Number.isFinite(n) && n >= 0 ? n : d; };
const PCT = envInt('BREED_PCT', 20);
const CAP = envInt('BREED_CAP', 10);
const nfkc = (s) => String(s == null ? '' : s).normalize('NFKC');
const METHODS = { cut: '자구·분주', leaf: '잎꽂이', etc: '기타 영양번식' };
const ROUTES = { direct: '직접 판매', consign: '지양 위탁 판매' };

// 로열티 = 판매가(1개당) × 수량 × 20% — 10원 아래는 버림
function royalty(price, qty, pct = PCT) {
  const p = Math.max(0, Math.round(Number(String(price == null ? '' : price).replace(/[^0-9.]/g, '')) || 0));
  const q = Math.max(0, parseInt(qty, 10) || 0);
  return Math.floor((p * q * pct) / 100 / 10) * 10;
}
const won = (n) => (Math.round(Number(n) || 0)).toLocaleString('ko-KR');
function yearOf(stamp) { const m = /^(\d{4})/.exec(String(stamp || '').trim()); return m ? parseInt(m[1], 10) : 0; }
// 올해 이 모체로 신청한 수 (발행 기다림 · 발행 완료 모두 · 반려·취소는 뺌)
function usedThisYear(apps, code, year) {
  return (apps || []).filter((a) => a.모체번호 === code && !/반려|취소/.test(a.상태 || '') && yearOf(a.신청일시) === year)
    .reduce((n, a) => n + (parseInt(a.수량, 10) || 1), 0);
}
// 다음 번식 순번 — 이 모체로 이미 나간 번호(신청 장부 · 발급 대장) 중 가장 큰 것 + 1
function nextSeq(apps, code, plantNums) {
  let mx = 0;
  for (const a of apps || []) if (a.모체번호 === code) for (const m of String(a.번식번호 || '').matchAll(/-P(\d{1,3})/gi)) mx = Math.max(mx, parseInt(m[1], 10));
  for (const n of plantNums || []) mx = Math.max(mx, n);
  return mx + 1;
}
const pcode = (n) => 'P' + String(n).padStart(2, '0');
// 짧은 번식 넘버 「RG0506-P01」 · 「rg 506 p1」 → { mother: 'RG0506', p: 1 } (전체 넘버 JY-… 는 null — 그대로 찾으면 됨)
function parseBreedShort(text) {
  const t = nfkc(text).trim();
  if (/^JYH?-/i.test(t)) return null;
  const m = /^(RG)[\s\-_.]*(\d{1,5})[\s\-_.]*P[\s\-_.]*(\d{1,3})$/i.exec(t);
  return m ? { mother: 'RG' + String(parseInt(m[2], 10)).padStart(4, '0'), p: parseInt(m[3], 10) } : null;
}
// 번식 인증 넘버처럼 생겼는지 (짧은 것 · 전체 넘버 둘 다)
const isBreedNumber = (text) => /RG[\s\-_.]*\d{1,5}[\s\-_.]*P[\s\-_.]*\d{1,3}\s*$/i.test(nfkc(text).trim());
// 발급 대장 한 줄이 번식 인증인지
const isBreedPlant = (plant) => !!plant && (/번식/.test(String(plant['등급'] || '')) || /-RG\d{1,5}-P\d{1,3}$/i.test(String(plant['고유번호'] || '').trim()));

module.exports = { PCT, CAP, METHODS, ROUTES, royalty, won, yearOf, usedThisYear, nextSeq, pcode, parseBreedShort, isBreedNumber, isBreedPlant };
