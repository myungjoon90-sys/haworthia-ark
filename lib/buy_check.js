// =============================================================
// lib/buy_check.js — 방주 가입: 「지양하월시아 누적 구매 1,500만원 이상」을 아임웹 결제 기록으로 확인
//  v33.7 (2026-12-07 사장님): 가입 화면에서 휴대폰 문자 인증 → 아임웹 주문을 그 번호로 찾아 더함.
//  ★ 손님에게는 금액을 절대 보여 주지 않는다 — 「1,500만원 이상 확인됨 / 확인 안 됨」만 (사장님: 너무 많이 샀나 생각이 들 수 있다)
//  ★ 시트·사장님 알림에도 금액은 적지 않는다 (충족 여부만)
//  - 아임웹 키: Railway 변수 CLUB_IMWEB_KEY · CLUB_IMWEB_SECRET (클럽 「판매 연결」과 같은 키). 없으면 이 기능은 꺼짐(버튼 안 보임)
//  - 아임웹 주문 목록 GET /v2/shop/orders — 주문자 전화번호(orderer_call) · 주문 상태(status) · 기간(order_date_from/to, 안 주면 최근 3개월) 로 거름
//    (출처: old-developers.imweb.me/orders/get.md, 2026-12-07 확인). 「전체 조회」는 초당 1회 제한 → 1.1초 간격
//  - 더하는 주문 상태: 결제완료 · 배송준비 · 배송중 · 배송완료 · 구매확정 (입금대기·취소·반품·교환은 뺌)
//  - 안전장치: 아임웹이 번호 거름을 무시하고 다른 사람 주문까지 줘도, 주문자 번호가 같은 주문만 더한다
//  - 문자 인증: 6자리 · 5분 · 5번 틀리면 끝 · 같은 번호 60초에 1번 · 하루 5번 · 같은 IP 1시간 20번 (팔림 v237 손님 구매내역과 같은 기준)
// =============================================================
const crypto = require('crypto');

const COUNT_STATUS = ['COMPLETE', 'PURCHASE_CONFIRMATION', 'DELIVERING', 'STANDBY', 'PAY_COMPLETE'];
const FROM_TS = Math.floor(Date.UTC(2010, 0, 1) / 1000);   // 아임웹 전 기간 (2010-01-01 부터)

const digits = (s) => String(s || '').replace(/[^0-9]/g, '');
const hyphen = (d) => (d.length === 11 ? `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}` : d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : d);

function makeBuyCheck({ env = process.env, sendText, sign, log = console, now = Date.now, sleep } = {}) {
  const KEY = env.CLUB_IMWEB_KEY || env.IMWEB_KEY || '';
  const SECRET = env.CLUB_IMWEB_SECRET || env.IMWEB_SECRET || '';
  const API = String(env.CLUB_IMWEB_API || 'https://api.imweb.me').replace(/\/$/, '');
  const GAP = env.BUY_CHECK_GAP_MS !== undefined ? Number(env.BUY_CHECK_GAP_MS) : 1100;
  // v34.3 (2026-12-07 사장님): 팔림(라이브 방송) 장부 탭 구매이력도 같은 휴대폰 번호로 더함 — 팔림 서버에 번호를 물어 합계만 받음
  //  Railway 변수: PALLIM_ARK_KEY (팔림 쪽 ARK_PURCHASE_KEY 와 같은 값) · PALLIM_URL (기본 https://www.pallim.co.kr)
  //  팔림은 아임웹 카드결제로 들어온 주문은 빼고 보내 줌 (아임웹 쪽에서 이미 세므로 두 번 세지 않게)
  const PALLIM_KEY = env.PALLIM_ARK_KEY || '';
  const PALLIM_URL = String(env.PALLIM_URL || 'https://www.pallim.co.kr').replace(/\/$/, '');
  const imwebOn = !!(KEY && SECRET), pallimOn = !!PALLIM_KEY;
  const enabled = !!((imwebOn || pallimOn) && sendText && sign);
  const SALT = crypto.randomBytes(16).toString('hex');
  sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  // ---- 아임웹 ----
  let tok = null, tokAt = 0, lastCall = 0;
  async function getJson(url, headers) {
    const wait = lastCall + GAP - now(); if (wait > 0) await sleep(wait);
    lastCall = now();
    const res = await fetch(url, { headers: Object.assign({ Accept: 'application/json' }, headers || {}), signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    try { return JSON.parse(text); } catch (e) { throw new Error('아임웹 응답을 읽지 못함 (' + res.status + ')'); }
  }
  async function token(force) {
    if (!force && tok && now() - tokAt < 50 * 60 * 1000) return tok;
    const j = await getJson(`${API}/v2/auth?key=${encodeURIComponent(KEY)}&secret=${encodeURIComponent(SECRET)}`);
    if (j.code !== 200 || !j.access_token) throw new Error('아임웹 토큰 실패: ' + (j.msg || j.code || ''));
    tok = j.access_token; tokAt = now(); return tok;
  }
  async function listOrders(params) {
    const out = []; let first = null;
    for (let page = 1; page <= 30; page++) {
      const qs = new URLSearchParams(Object.assign({}, params, { order_date_from: FROM_TS, order_date_to: Math.floor(now() / 1000), limit: 100, offset: page, page }));
      let j = await getJson(`${API}/v2/shop/orders?${qs}`, { 'access-token': await token() });
      if (j && (j.code === -1 || /token/i.test(String(j.msg || ''))) && page === 1) j = await getJson(`${API}/v2/shop/orders?${qs}`, { 'access-token': await token(true) });
      if (j && j.code !== undefined && j.code !== 200) throw new Error('아임웹 주문 조회 실패: ' + (j.msg || j.code));
      const d = j && j.data;
      const lst = (d && !Array.isArray(d) ? d.list : d) || [];
      if (!Array.isArray(lst) || !lst.length) break;
      const k0 = lst[0] && (lst[0].order_no || lst[0].order_code);
      if (first !== null && k0 === first) break;                       // 같은 쪽이 되풀이됨
      if (first === null) first = k0;
      out.push(...lst);
      const pg = (d && (d.pagenation || d.pagination)) || {};
      const tp = parseInt(pg.total_page, 10) || 0;
      if ((tp && page >= tp) || (!tp && lst.length < 100)) break;
    }
    return out;
  }
  const one = (x) => (Array.isArray(x) ? x[0] || {} : x || {});
  const callOf = (o) => { const r = one(o.orderer); return [digits(r.call), digits(r.call2)]; };
  const amountOf = (o) => { const p = one(o.payment); const n = Number(String(p.payment_amount != null ? p.payment_amount : p.total_price || 0).replace(/[^0-9.-]/g, '')); return Number.isFinite(n) ? n : 0; };

  const cache = new Map();   // 번호 → { at, met, found }
  // 누적 결제가 min 이상인지만 돌려준다 (금액은 밖으로 안 냄)
  async function check(phone, min) {
    const d = digits(phone);
    const c = cache.get(d);
    if (c && now() - c.at < 6 * 3600 * 1000) return { met: c.met, found: c.found };
    const mine = (o) => callOf(o).includes(d);
    let sum = 0, found = false;
    // ① 팔림(라이브 방송) — 한 번 물으면 합계가 옴
    if (pallimOn) {
      try { const p = await pallimTotal(d); sum += p.total; if (p.n) found = true; }
      catch (e) { log.warn && log.warn('[구매 확인] 팔림 조회 실패:', e.message); if (!imwebOn) throw new Error('아임웹·팔림 기록을 지금 읽지 못했습니다'); }
    }
    // ② 아임웹 — 아직 모자랄 때만. 번호를 아임웹이 어떤 모양으로 쓰는지 몰라서 010-1234-5678 → 01012345678 순서로 찾아봄
    let fmt = null;
    const seen = new Set();
    if (imwebOn && sum < min) {
      for (const f of [hyphen(d), d]) { const l = (await listOrders({ orderer_call: f })).filter(mine); if (l.length) { fmt = f; break; } }
      if (fmt) found = true;
    }
    if (fmt) {
      for (const st of COUNT_STATUS) {
        for (const o of (await listOrders({ orderer_call: fmt, status: st })).filter(mine)) {
          const k = o.order_no || o.order_code; if (k && seen.has(k)) continue; if (k) seen.add(k);
          sum += amountOf(o);
        }
        if (sum >= min) break;
      }
    }
    const met = sum >= min;
    if (found && !seen.size) log.warn && log.warn('[구매 확인] 주문은 있는데 상태별 조회가 비어 있음 — 아임웹 status 값 확인 필요');
    cache.set(d, { at: now(), met, found });
    return { met, found };
  }

  async function pallimTotal(d) {
    const res = await fetch(`${PALLIM_URL}/api/ext/ark-purchase?phone=${encodeURIComponent(d)}`, { headers: { 'X-Ark-Key': PALLIM_KEY, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    const j = await res.json().catch(() => null);
    if (!res.ok || !j || !j.ok) throw new Error('팔림 응답 ' + res.status + (j && j.error ? ' ' + j.error : ''));
    const t = Number(j.total); return { total: Number.isFinite(t) && t > 0 ? t : 0, n: parseInt(j.n, 10) || 0 };
  }

  // ---- 문자 인증 ----
  const codes = new Map();    // 번호 → { h, exp, tries }
  const sends = new Map();    // 번호 → [보낸 시각…]
  const ips = new Map();      // ip → [보낸 시각…]
  const hash = (d, code) => crypto.createHash('sha256').update(d + ':' + code + ':' + SALT).digest('hex');
  function recent(map, k, ms) { const a = (map.get(k) || []).filter((t) => now() - t < ms); map.set(k, a); return a; }

  async function sendCode(phone, ip) {
    if (!enabled) throw new Error('지금은 자동 확인을 쓸 수 없습니다. 요건에 체크만 하시면 관리자가 확인합니다.');
    if (String(phone || '').includes('@')) throw new Error('누적 구매 자동 확인은 한국 휴대폰 번호로만 됩니다. 해외 손님은 요건에 체크만 하시면 운영자가 확인합니다.');   // v37.0
    const d = digits(phone);
    if (!/^01[0-9]{8,9}$/.test(d)) throw new Error('휴대폰 번호를 정확히 입력해 주세요.');
    const day = recent(sends, d, 24 * 3600 * 1000);
    if (day.length && now() - day[day.length - 1] < 60 * 1000) throw new Error('인증번호를 방금 보냈습니다. 1분 뒤에 다시 받아 주세요.');
    if (day.length >= 5) throw new Error('오늘은 인증번호를 더 받을 수 없습니다. 내일 다시 해 주세요.');
    const ipa = recent(ips, String(ip || ''), 3600 * 1000);
    if (ipa.length >= 20) throw new Error('잠시 뒤에 다시 해 주세요.');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    codes.set(d, { h: hash(d, code), exp: now() + 5 * 60 * 1000, tries: 0 });
    day.push(now()); ipa.push(now());
    await sendText({ to: d, subject: '방주 구매 확인', text: `[지양하월시아 · 방주]\n누적 구매 확인 인증번호 ${code}\n5분 안에 입력해 주세요.` });
    return true;
  }

  // 인증번호 확인 → 아임웹 확인 → 서명된 표(신청서에 붙여 보냄)
  async function verify(phone, code, min) {
    if (!enabled) throw new Error('지금은 자동 확인을 쓸 수 없습니다.');
    const d = digits(phone);
    const c = codes.get(d);
    if (!c || now() > c.exp) throw new Error('인증번호가 만료되었습니다. 다시 받아 주세요.');
    if (c.tries >= 5) { codes.delete(d); throw new Error('5번 틀려서 인증번호가 무효가 되었습니다. 다시 받아 주세요.'); }
    if (hash(d, String(code || '').trim()) !== c.h) { c.tries++; throw new Error(`인증번호가 맞지 않습니다. (${c.tries}/5)`); }
    codes.delete(d);
    const r = await check(d, min);
    const payload = Buffer.from(JSON.stringify({ p: d, m: r.met ? 1 : 0, t: now() })).toString('base64url');
    return { met: r.met, token: payload + '.' + sign(payload) };
  }

  // 신청서에 붙은 표 읽기 (2시간 안 · 같은 번호만)
  function readToken(tokenStr, phone) {
    const [payload, k] = String(tokenStr || '').split('.');
    if (!payload || !k || sign(payload) !== k) return null;
    try {
      const o = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (o.p !== digits(phone) || now() - o.t > 2 * 3600 * 1000) return null;
      return { met: !!o.m };
    } catch (e) { return null; }
  }

  // v34.5 (2026-12-07 사장님): 손님 화면에는 「(아임웹)」 같은 플랫폼 이름을 빼고 → 「라이브 방송·쇼핑몰」. 관리자 메모에는 그대로 남김
  const sources = [pallimOn ? '라이브 방송' : '', imwebOn ? '쇼핑몰' : ''].filter(Boolean).join('·');
  const sourcesAdmin = [pallimOn ? '라이브 방송(팔림)' : '', imwebOn ? '쇼핑몰(아임웹)' : ''].filter(Boolean).join('·');
  return { enabled, sources, sourcesAdmin, sendCode, verify, readToken, check, _codes: codes };
}

module.exports = { makeBuyCheck, digits, hyphen, COUNT_STATUS };
