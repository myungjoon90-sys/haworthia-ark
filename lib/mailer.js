// =============================================================
// lib/mailer.js — 이메일 보내기 (v37.0, 2026-12-08 사장님: 「중국 계통 손님이 메인 — 이메일 로그인」)
//  · Railway Hobby 요금제는 메일 서버 포트(SMTP 25·465·587)가 막혀 있어서 HTTPS API 로 보냄 → Resend (https://resend.com)
//  · Railway 변수
//      MAIL_API_KEY  : Resend 「API Keys」에서 만든 키 (re_ 로 시작) — 이 값은 채팅에 쓰지 말고 Railway 에 직접
//      MAIL_FROM     : 보내는 사람 — 예) Haworthia Club <no-reply@mail.haworthia.co.kr> (Resend 에서 인증한 도메인 주소여야 함 · 이름은 영어로)
//      MAIL_REPLY_TO : (선택) 손님이 「답장」 누르면 갈 주소
//      MAIL_API_URL  : (시험용) 기본 https://api.resend.com
//  · 무료 요금제: 하루 100통 · 한 달 3,000통 — 넘을 것 같으면 club 쪽 CLUB_MAIL_DAILY_MAX 로 하루 상한
// =============================================================
const API = () => String(process.env.MAIL_API_URL || 'https://api.resend.com').replace(/\/$/, '');
function mailReady() { return !!(process.env.MAIL_API_KEY && process.env.MAIL_FROM); }
const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
function normEmail(s) {
  const e = String(s || '').normalize('NFKC').trim().toLowerCase();
  return e.length <= 120 && EMAIL_RE.test(e) ? e : '';
}
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 글자만 적으면 간단한 HTML 도 같이 만들어 보냄 (줄바꿈 유지 · 주소는 눌러지게)
function textToHtml(text) {
  const body = esc(text).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replace(/\n/g, '<br>');
  return `<div style="font-family:-apple-system,'Malgun Gothic','PingFang SC','Microsoft YaHei',sans-serif;font-size:15px;line-height:1.7;color:#222">${body}</div>`;
}
async function sendMail({ to, subject, text, html }) {
  if (!mailReady()) throw new Error('이메일 발송 설정이 아직 없습니다 (MAIL_API_KEY · MAIL_FROM).');
  const addr = normEmail(to);
  if (!addr) throw new Error('이메일 주소가 올바르지 않습니다.');
  const body = { from: process.env.MAIL_FROM, to: [addr], subject: String(subject || '').slice(0, 200), text: String(text || ''), html: html || textToHtml(text) };
  if (process.env.MAIL_REPLY_TO) body.reply_to = process.env.MAIL_REPLY_TO;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(API() + '/emails', {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: 'Bearer ' + process.env.MAIL_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.id) throw new Error('메일 발송 실패 ' + r.status + ' ' + (j.message || j.name || ''));
    return { id: j.id };
  } finally { clearTimeout(t); }
}
module.exports = { sendMail, mailReady, normEmail, textToHtml };
