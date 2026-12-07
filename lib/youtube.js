// =============================================================
// lib/youtube.js — 방주 갤러리 동영상 (v33.9, 2026-12-07 사장님 A안: 유튜브 링크 · 「자세히 보기」에서 재생)
//  유튜브 주소 모양: youtu.be/ID · youtube.com/watch?v=ID · /shorts/ID · /embed/ID · /live/ID · m.youtube.com · music.youtube.com
//  영상 파일은 우리 서버에 두지 않는다 (저장 공간 5GB) — 링크만 시트 「방주리스트」 J열(동영상)에 적는다
// =============================================================
const ID = /^[A-Za-z0-9_-]{11}$/;

function parseYoutube(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  if (ID.test(s)) return { id: s, shorts: false };
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch (e) { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./i, '').toLowerCase();
  let id = '', shorts = false;
  if (host === 'youtu.be') id = u.pathname.split('/')[1] || '';
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const p = u.pathname.split('/').filter(Boolean);
    if (p[0] === 'watch') id = u.searchParams.get('v') || '';
    else if (p[0] === 'shorts') { id = p[1] || ''; shorts = true; }
    else if (p[0] === 'embed' || p[0] === 'live' || p[0] === 'v') id = p[1] || '';
  }
  return ID.test(id) ? { id, shorts } : null;
}

// 화면에 넣을 주소 (쿠키 덜 쓰는 youtube-nocookie · 관련 영상은 같은 채널만 · 폰에서 화면 안에서 재생)
function embedUrl(v) {
  return v ? `https://www.youtube-nocookie.com/embed/${v.id}?rel=0&playsinline=1&modestbranding=1` : '';
}

module.exports = { parseYoutube, embedUrl };
