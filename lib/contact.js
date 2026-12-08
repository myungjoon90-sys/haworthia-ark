// =============================================================
// lib/contact.js — 방주 손님 연락처: 한국 휴대폰 또는 이메일 (v37.0)
//  2026-12-08 사장님: 「중국 계통 손님이 메인」 → 중국 본토는 한국 문자가 안 감(솔라피 +86 중단) → 이메일로 보증서·안내
//  · kr    : 01012345678 (시트에 숫자로 들어가 앞 0 이 빠진 1012345678 · +82 도 되살림)
//  · email : 소문자로 (wangli@qq.com)
// =============================================================
const mailer = require('./mailer');
function contactOf(s) {
  const t = String(s == null ? '' : s).normalize('NFKC').trim();
  if (t.includes('@')) { const e = mailer.normEmail(t); return e ? { kind: 'email', value: e } : { kind: '', value: '' }; }
  let d = t.replace(/[^0-9]/g, '');
  if (/^8210[0-9]{7,8}$/.test(d)) d = '0' + d.slice(2);
  if (/^1[0-9]{8,9}$/.test(d)) d = '0' + d;
  return /^01[0-9]{8,9}$/.test(d) ? { kind: 'kr', value: d } : { kind: '', value: '' };
}
const isEmail = (s) => contactOf(s).kind === 'email';
module.exports = { contactOf, isEmail };
