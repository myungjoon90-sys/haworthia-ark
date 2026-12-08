// v36.4 휴대폰 인증번호 (가입 화면 「내 골드·로얄골드 넘버 불러오기」) — 누적 구매 확인(lib/buy_check.js)과 같은 규칙
//  · 같은 번호 1분에 1번 · 하루 5번 · 같은 IP 1시간 20번 · 5분 안에 · 5번 틀리면 무효
//  · 맞으면 서명한 표(2시간)를 돌려줌 → 다시 불러올 때 문자 없이
//  v37.0 이메일도 (해외 손님) — 받는 곳에 @ 가 있으면 messaging.sendText 가 메일로 보냄
const crypto = require('crypto');
const { contactOf } = require('./contact');
function makePhoneCode({ sendText, sign, now = Date.now, subject = '방주 인증', label = '인증번호', allowEmail = true } = {}) {
  const codes = new Map(), sends = new Map(), ips = new Map();
  const digits = (p) => { const c = contactOf(p); return c.kind === 'email' && !allowEmail ? '' : c.value; };
  const hash = (d, c) => crypto.createHash('sha256').update(d + ':' + c).digest('hex');
  function recent(map, k, ms) { const a = (map.get(k) || []).filter((t) => now() - t < ms); map.set(k, a); return a; }
  async function send(phone, ip) {
    const d = digits(phone);
    if (!d) throw new Error(allowEmail ? '휴대폰 번호(또는 해외 손님은 이메일)를 정확히 입력해 주세요.' : '휴대폰 번호를 정확히 입력해 주세요.');
    const day = recent(sends, d, 24 * 3600 * 1000);
    if (day.length && now() - day[day.length - 1] < 60 * 1000) throw new Error('인증번호를 방금 보냈습니다. 1분 뒤에 다시 받아 주세요.');
    if (day.length >= 5) throw new Error('오늘은 인증번호를 더 받을 수 없습니다. 내일 다시 해 주세요.');
    const ipa = recent(ips, String(ip || ''), 3600 * 1000);
    if (ipa.length >= 20) throw new Error('잠시 뒤에 다시 해 주세요.');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    codes.set(d, { h: hash(d, code), exp: now() + 5 * 60 * 1000, tries: 0 });
    day.push(now()); ipa.push(now());
    await sendText({ to: d, subject, text: `[지양하월시아 · 방주]\n${label} ${code}\n5분 안에 입력해 주세요.` + (d.includes('@') ? `\n\nVerification code: ${code} (valid 5 min)\n验证码：${code}（5分钟内有效）\n驗證碼：${code}（5分鐘內有效）` : '') });
    return true;
  }
  function verify(phone, code) {
    const d = digits(phone);
    const c = codes.get(d);
    if (!c || now() > c.exp) throw new Error('인증번호가 만료되었습니다. 다시 받아 주세요.');
    if (c.tries >= 5) { codes.delete(d); throw new Error('5번 틀려서 인증번호가 무효가 되었습니다. 다시 받아 주세요.'); }
    if (hash(d, String(code || '').trim()) !== c.h) { c.tries++; throw new Error(`인증번호가 맞지 않습니다. (${c.tries}/5)`); }
    codes.delete(d);
    const payload = Buffer.from(JSON.stringify({ p: d, t: now(), k: 'phone' })).toString('base64url');
    return payload + '.' + sign(payload);
  }
  function readToken(tok, phone) {
    const [payload, k] = String(tok || '').split('.');
    if (!payload || !k || sign(payload) !== k) return false;
    try { const o = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); return o.p === digits(phone) && now() - o.t <= 2 * 3600 * 1000; } catch (e) { return false; }
  }
  return { send, verify, readToken };
}
module.exports = { makePhoneCode };
