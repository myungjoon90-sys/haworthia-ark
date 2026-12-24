// =============================================================
// v37.18 명예의 전당 (2026-12-24 사장님: 「전체 식물에서 월별로 명예의 전당처럼 메인화면 가장 위에 3개 정도」)
//  v37.19 (12-24 사장님: 「사진이 너무 커 · 한 줄에 2개씩 두 줄로 총 4개 · 누르면 크게 볼 수 있게 명예 전당 코너로」) → 4장
//  고른 안: 뽑는 법 A(지난달 수상작 · 매달 1일 0시 한국 시간 확정 · 운영자가 바꿀 수 있음 · 지난달 기록이 없으면 이번 달 진행 중)
//           모양 A(가로 3칸) · 지난 달 모아보기 화면 · 수상자 온실·글에 배지 · 수상 알림
//  반응 = 다른 회원의 좋아요 + 댓글×2 (인기순과 같은 계산) · 그 달에 올라온 사진 글만 · 한 사람 1장
//  빼는 것: 운영 계정(staff) 글 · 흐린 사진 보류 글(blur=1) · 숨김·삭제 · 게시판 글 · 차단된 회원
//  CLUB_HOF_FROM (기본 2026-12) — 이 달부터 기록 (11월은 오픈 전이라 뺌)
// =============================================================
const KST = 9 * 3600 * 1000;
const pad2 = (n) => String(n).padStart(2, '0');
const monthKey = (ms) => new Date(ms + KST).toISOString().slice(0, 7);
function monthStart(key) { const [y, m] = key.split('-').map(Number); return Date.UTC(y, m - 1, 1) - KST; }
function nextKey(key) { const [y, m] = key.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${pad2(m + 1)}`; }
function prevKey(key) { const [y, m] = key.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${pad2(m - 1)}`; }
const isKey = (k) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(k || ''));
const ym = (key) => { const [y, m] = key.split('-').map(Number); return { y, m }; };

function makeHof({ q, notify, VISIBLE, now }) {
  const FROM = isKey(process.env.CLUB_HOF_FROM) ? process.env.CLUB_HOF_FROM : '2026-12';
  const PER = 4;   // v37.19 3 → 4장

  // 그 달 후보 — 반응 많은 순 (cut = 이 시각 전의 좋아요·댓글만)
  function ranking(key, cut, limit) {
    const s = monthStart(key), e = monthStart(nextKey(key));
    const c = Math.min(cut || e, e);
    const rows = q(`SELECT p.id, p.user_id, u.nick,
        (SELECT COUNT(*) FROM likes l WHERE l.post_id=p.id AND l.user_id<>p.user_id AND l.created_at<?) lk,
        (SELECT COUNT(*) FROM comments m WHERE m.post_id=p.id AND m.user_id<>p.user_id AND m.hidden=0 AND m.deleted=0 AND m.created_at<?) cm,
        (SELECT ph.thumb FROM photos ph WHERE ph.post_id=p.id ORDER BY ph.ord LIMIT 1) thumb
      FROM posts p JOIN users u ON u.id=p.user_id
      WHERE ${VISIBLE} AND COALESCE(p.blur,0)<>1 AND u.blocked=0 AND COALESCE(u.staff,'')=''
        AND p.created_at>=? AND p.created_at<? AND EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id)`).all(c, c, s, e);
    rows.forEach((r) => { r.score = r.lk + 2 * r.cm; });
    rows.sort((a, b) => b.score - a.score || b.lk - a.lk || a.id - b.id);
    return limit ? rows.slice(0, limit) : rows;
  }
  // 수상작 = 반응 1 이상 · 한 사람 1장 · 위에서 3명
  function pick(rows) {
    const out = [], seen = new Set();
    for (const r of rows) {
      if (r.score < 1 || seen.has(r.user_id)) continue;
      seen.add(r.user_id); out.push(r);
      if (out.length >= PER) break;
    }
    return out;
  }
  const done = (key) => !!q('SELECT 1 FROM hof_months WHERE month=?').get(key);
  function tell(key, rank, postId, userId) {
    try { notify.add(userId, 'hof', { post: postId, tag: `${key}#${rank}`, ukey: `hof:${key}:${postId}` }); } catch (e) { console.warn('[명예의 전당] 알림 실패:', e.message); }
  }
  // 수상에서 빠진 글의 알림은 지움 (「1위에 올랐습니다」가 남아 있지 않게)
  function untell(key, postId) { try { notify.remove(`hof:${key}:${postId}`); } catch (e) { /* 알림만 남음 */ } }
  function writeAuto(key) {
    const win = pick(ranking(key));
    win.forEach((r, i) => {
      q("INSERT OR REPLACE INTO hof(month,rank,post_id,user_id,score,how,created_at) VALUES(?,?,?,?,?,'auto',?)").run(key, i + 1, r.id, r.user_id, r.score, now());
    });
    return win;
  }
  function finalize(key) {
    if (done(key)) return;
    const win = writeAuto(key);
    q('INSERT OR REPLACE INTO hof_months(month,done_at,n) VALUES(?,?,?)').run(key, now(), win.length);
    win.forEach((r, i) => tell(key, i + 1, r.id, r.user_id));
    console.log(`[명예의 전당] ${key} 확정 · ${win.length}장`);
  }
  // 달이 바뀐 뒤 첫 요청에서 지난달(들)을 확정
  let ensured = '';
  function ensure() {
    const cur = monthKey(now());
    if (ensured === cur) return;
    for (let k = FROM; k < cur; k = nextKey(k)) if (!done(k)) finalize(k);
    ensured = cur;
  }
  // 화면에 보일 수상작 (그 뒤 숨김·삭제된 글은 뺌)
  function winners(key) {
    return q(`SELECT h.* FROM hof h JOIN posts p ON p.id=h.post_id WHERE h.month=? AND ${VISIBLE} ORDER BY h.rank`).all(key);
  }
  let liveCache = { t: 0, key: '', rows: [] };
  function live() {
    const key = monthKey(now());
    if (key < FROM) return { key, rows: [] };
    if (liveCache.key !== key || now() - liveCache.t > 60 * 1000) liveCache = { t: now(), key, rows: pick(ranking(key, now())) };
    return { key, rows: liveCache.rows };
  }
  // 메인 맨 위 띠: 지난달 수상작 → 없으면 이번 달 진행 중
  function band() {
    ensure();
    const last = prevKey(monthKey(now()));
    if (last >= FROM && done(last)) {
      const w = winners(last);
      if (w.length) return { mode: 'final', key: last, ...ym(last), ids: w.map((x) => x.post_id), ranks: w.map((x) => x.rank) };
    }
    const lv = live();
    if (!lv.rows.length) return null;
    return { mode: 'live', key: lv.key, ...ym(lv.key), ids: lv.rows.map((x) => x.id), ranks: lv.rows.map((x, i) => i + 1) };
  }
  function months() {
    ensure();
    return q('SELECT month FROM hof_months WHERE n>0 ORDER BY month DESC').all().map((x) => x.month)
      .map((key) => { const w = winners(key); return { key, ...ym(key), ids: w.map((x) => x.post_id), ranks: w.map((x) => x.rank) }; })
      .filter((x) => x.ids.length);
  }
  const hasPast = () => !!q('SELECT 1 FROM hof h JOIN hof_months m ON m.month=h.month LIMIT 1').get();
  function winsOfUser(uid) {
    return q(`SELECT h.month, h.rank, h.post_id FROM hof h JOIN posts p ON p.id=h.post_id WHERE h.user_id=? AND ${VISIBLE} ORDER BY h.month DESC, h.rank`).all(uid).map((x) => ({ ...x, ...ym(x.month) }));
  }
  function winsOfPost(pid) {
    return q('SELECT month, rank FROM hof WHERE post_id=? ORDER BY month DESC').all(pid).map((x) => ({ ...x, ...ym(x.month) }));
  }

  // ---- 운영자 ----
  function adminView(sel) {
    ensure();
    const fin = q('SELECT month, n, done_at FROM hof_months ORDER BY month DESC').all();
    const key = isKey(sel) && fin.some((x) => x.month === sel) ? sel : (fin[0] ? fin[0].month : '');
    const lv = monthKey(now());
    const out = { months: fin.map((x) => x.month), key, live: lv >= FROM ? lv : '', from: FROM, firstAt: monthStart(nextKey(lv < FROM ? prevKey(FROM) : lv)) };
    if (key) {
      out.win = q('SELECT h.*, u.nick, (SELECT ph.thumb FROM photos ph WHERE ph.post_id=h.post_id ORDER BY ph.ord LIMIT 1) thumb FROM hof h JOIN users u ON u.id=h.user_id WHERE h.month=? ORDER BY h.rank').all(key);
      out.cands = ranking(key, 0, 12);
    }
    if (out.live) out.liveCands = ranking(out.live, now(), 6);
    return out;
  }
  function setRank(key, rank, postId) {
    if (!isKey(key) || !done(key)) throw new Error('확정된 달만 바꿀 수 있습니다.');
    if (!(rank >= 1 && rank <= PER)) throw new Error(`순위는 1~${PER}위입니다.`);
    const cur = new Map(q('SELECT rank, post_id, user_id FROM hof WHERE month=?').all(key).map((x) => [x.rank, x]));
    if (!postId) { const o = cur.get(rank); q('DELETE FROM hof WHERE month=? AND rank=?').run(key, rank); q('UPDATE hof_months SET n=(SELECT COUNT(*) FROM hof WHERE month=?) WHERE month=?').run(key, key); if (o) untell(key, o.post_id); return; }
    const s = monthStart(key), e = monthStart(nextKey(key));
    const p = q(`SELECT p.id, p.user_id FROM posts p WHERE p.id=? AND ${VISIBLE} AND p.created_at>=? AND p.created_at<?`).get(postId, s, e);
    if (!p) throw new Error('그 달에 올라온 사진 글이 아닙니다.');
    const at = [...cur.values()].find((x) => x.post_id === postId);
    if (at && at.rank === rank) return;
    const old = cur.get(rank);
    if (at) {
      if (old) q("UPDATE hof SET post_id=?, user_id=?, how='admin' WHERE month=? AND rank=?").run(old.post_id, old.user_id, key, at.rank);
      else q('DELETE FROM hof WHERE month=? AND rank=?').run(key, at.rank);
    }
    q("INSERT OR REPLACE INTO hof(month,rank,post_id,user_id,score,how,created_at) VALUES(?,?,?,?,0,'admin',?)").run(key, rank, p.id, p.user_id, now());
    if (old && !at) untell(key, old.post_id);   // 자리를 바꾼 게 아니라 밀려난 글
    q('UPDATE hof_months SET n=(SELECT COUNT(*) FROM hof WHERE month=?) WHERE month=?').run(key, key);
    tell(key, rank, p.id, p.user_id);
  }
  function reset(key) {
    if (!isKey(key) || !done(key)) throw new Error('확정된 달만 되돌릴 수 있습니다.');
    const before = q('SELECT post_id FROM hof WHERE month=?').all(key).map((x) => x.post_id);
    q('DELETE FROM hof WHERE month=?').run(key);
    const win = writeAuto(key);
    before.filter((id) => !win.some((r) => r.id === id)).forEach((id) => untell(key, id));
    q('UPDATE hof_months SET n=? WHERE month=?').run(win.length, key);
    win.forEach((r, i) => tell(key, i + 1, r.id, r.user_id));
  }

  return { PER, band, months, live, hasPast, winsOfUser, winsOfPost, adminView, setRank, reset, ensure, monthKey, FROM, _ranking: ranking };
}
module.exports = { makeHof, monthKey, monthStart, nextKey, prevKey };
