// =============================================================
// club/event.js — 🏆 활동왕 이벤트 (사장님 결정 2026-11-17)
//  - 점수: 사진 글 3점(하루 3개까지) + 남의 글 댓글 1점(5글자 이상, 하루 10개까지, 같은 글엔 하루 1개)
//  - 지운 글·숨긴 글·숨긴 댓글은 빠짐 · 운영자가 고른 회원·차단 회원 빠짐
//  - 같은 점수면 그 점수에 먼저 닿은 사람이 앞
//  - 마감 때 1등 점수가 150점 미만이면 앞의 상품 2개(마성·마카롱)는 없고, 1위부터 한 칸씩 내려 받음
//  - 시작 = 공지하는 날 0시 (운영자가 켜는 날, 운영자 화면에서 고칠 수 있음)
//  - 설정은 kv 표 'event', 마감 뒤 결과는 kv 'event_final' 에 한 번 고정 (운영자 「다시 계산」으로만 바뀜)
// =============================================================
const KST = 9 * 3600 * 1000;
const DAY = 24 * 3600 * 1000;

// KST 날짜 'YYYY-MM-DD' ↔ ms
function kstDayStart(ymd) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) - KST : 0; }
function kstYmd(ms) { return ms ? new Date(ms + KST).toISOString().slice(0, 10) : ''; }
const dayNo = (ms) => Math.floor((ms + KST) / DAY);

// 2026-12-07 사장님: 기간을 2027년 3월 말까지로 (처음엔 2026-12-31 · 「연말 활동왕」 · 발표 1월 2일)
const OLD_DEFAULTS = { title: '연말 활동왕', end: kstDayStart('2026-12-31') + DAY - 1, announce: '1월 2일' };
const DEFAULTS = {
  on: false,
  title: '오픈 기념 활동왕',
  start: 0,
  end: kstDayStart('2027-03-31') + DAY - 1,
  announce: '4월 2일',
  prizes: ['마성', '마카롱', '미스틱', '적립금 20만원', '적립금 10만원', '적립금 10만원', '적립금 10만원', '적립금 10만원', '적립금 10만원', '적립금 10만원'],
  minTop: 150,
  voidN: 2,
  postPt: 3, cmtPt: 1, postDay: 3, cmtDay: 10, cmtMin: 5,
  exclude: [],
};

// 댓글이 점수가 되는지: 띄어쓰기 빼고 5글자 이상, 한 글자만 되풀이(ㅋㅋㅋㅋㅋ, !!!!!)는 안 됨
function goodComment(body, min) {
  const s = Array.from(String(body || '').replace(/\s+/g, ''));
  if (s.length < min) return false;
  return new Set(s).size > 1;
}

function makeEvent({ q, now }) {
  now = now || Date.now;
  let cache = null; // { key, at, rows }

  function cfg() {
    let c = {};
    try { c = JSON.parse((q("SELECT v FROM kv WHERE k='event'").get() || {}).v || '{}'); } catch (e) { c = {}; }
    return Object.assign({}, DEFAULTS, c);
  }
  function save(c) {
    q("INSERT OR REPLACE INTO kv(k,v) VALUES('event',?)").run(JSON.stringify(c));
    cache = null;
  }
  function clearFinal() { q("DELETE FROM kv WHERE k='event_final'").run(); cache = null; }

  // 운영 DB 에 옛 기본값(12-31 · 연말 활동왕 · 1월 2일)이 저장돼 있으면 한 번만 새 기본값으로 — 사장님이 직접 바꾼 값은 그대로 둠
  try {
    if (!q("SELECT 1 FROM kv WHERE k='event_mig_202703'").get()) {
      const raw = (q("SELECT v FROM kv WHERE k='event'").get() || {}).v;
      if (raw) {
        const c = JSON.parse(raw); let ch = false;
        if (c.end === OLD_DEFAULTS.end) { c.end = DEFAULTS.end; ch = true; }
        if (c.title === OLD_DEFAULTS.title) { c.title = DEFAULTS.title; ch = true; }
        if (c.announce === OLD_DEFAULTS.announce) { c.announce = DEFAULTS.announce; ch = true; }
        if (ch) { save(c); clearFinal(); }
      }
      q("INSERT OR REPLACE INTO kv(k,v) VALUES('event_mig_202703','1')").run();
    }
  } catch (e) { /* kv 표가 아직 없으면 다음에 */ }

  // 점수 계산 (start ~ min(end, 지금))
  function compute(c) {
    const t1 = Math.min(c.end, now());
    if (!c.start || t1 < c.start) return [];
    const excl = new Set((c.exclude || []).map(Number));
    for (const u of q("SELECT id FROM users WHERE blocked=1 OR staff<>''").all()) excl.add(u.id);   // v35.9 🌱 브리더(운영 계정)는 순위에서 빠짐
    const S = new Map();
    const get = (id) => { let s = S.get(id); if (!s) { s = { userId: id, pts: 0, posts: 0, cmts: 0, lastAt: 0, dp: new Map(), dc: new Map(), dpc: new Set() }; S.set(id, s); } return s; };
    const posts = q(`SELECT p.id, p.user_id, p.created_at FROM posts p
                     WHERE p.deleted=0 AND p.hidden=0 AND p.board='' AND p.blur<>1 AND p.created_at>=? AND p.created_at<=?   -- v35.8 게시판 글은 게시물 점수 없음 · v37.14 흐린 사진 보류 글 빼고
                       AND EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id) ORDER BY p.created_at, p.id`).all(c.start, t1);
    const cmts = q(`SELECT c.id, c.user_id, c.post_id, c.body, c.created_at FROM comments c JOIN posts p ON p.id=c.post_id
                    WHERE c.deleted=0 AND c.hidden=0 AND p.deleted=0 AND p.hidden=0 AND p.user_id<>c.user_id
                      AND c.created_at>=? AND c.created_at<=? ORDER BY c.created_at, c.id`).all(c.start, t1);
    // 글과 댓글을 시간 순서로 섞어서 (같은 점수에 먼저 닿은 사람을 가리려고)
    const evs = posts.map((p) => ({ t: p.created_at, kind: 'p', x: p })).concat(cmts.map((m) => ({ t: m.created_at, kind: 'c', x: m })))
      .sort((a, b) => a.t - b.t || (a.kind === b.kind ? a.x.id - b.x.id : a.kind === 'p' ? -1 : 1));
    for (const e of evs) {
      if (excl.has(e.x.user_id)) continue;
      const s = get(e.x.user_id), d = dayNo(e.t);
      if (e.kind === 'p') {
        const n = s.dp.get(d) || 0; if (n >= c.postDay) continue;
        s.dp.set(d, n + 1); s.posts++; s.pts += c.postPt; s.lastAt = e.t;
      } else {
        if (!goodComment(e.x.body, c.cmtMin)) continue;
        const n = s.dc.get(d) || 0; if (n >= c.cmtDay) continue;
        const k = d + ':' + e.x.post_id; if (s.dpc.has(k)) continue;
        s.dc.set(d, n + 1); s.dpc.add(k); s.cmts++; s.pts += c.cmtPt; s.lastAt = e.t;
      }
    }
    const rows = [...S.values()].filter((s) => s.pts > 0).sort((a, b) => b.pts - a.pts || a.lastAt - b.lastAt || a.userId - b.userId);
    const nick = new Map();
    if (rows.length) {
      const ids = rows.map((r) => r.userId), ph = ids.map(() => '?').join(',');
      for (const u of q(`SELECT id, nick FROM users WHERE id IN (${ph})`).all(...ids)) nick.set(u.id, u.nick);
    }
    return rows.map((r, i) => ({ rank: i + 1, userId: r.userId, nick: nick.get(r.userId) || '', pts: r.pts, posts: r.posts, cmts: r.cmts, lastAt: r.lastAt }));
  }

  // v37.5 (2026-12-08 사장님: 「프로필 숫자와 순위 숫자가 달라 — 데이터 연동이 안 되는 것 같아」)
  //  → 연동 문제가 아니라 프로필은 「전체」, 순위는 「점수에 인정된 것」만 셈 · 한 사람의 전체 글·댓글이 왜 빠졌는지 이유별로 셈
  //  compute() 와 똑같은 순서로 걸러서, ok 합계가 순위표 숫자와 같아야 함 (시험으로 확인)
  //  posts 전체 = 프로필 「게시물」(숨김·삭제 아닌 글 · 게시판 글 포함) · cmts 전체 = 프로필 「댓글」(남의 글에 단 것)
  function breakdown(userId) {
    const c = cfg(), t1 = Math.min(c.end, now());
    const P = { total: 0, ok: 0, before: 0, after: 0, board: 0, nophoto: 0, blur: 0, cap: 0, excluded: 0 };
    const C = { total: 0, ok: 0, before: 0, after: 0, hiddenPost: 0, short: 0, cap: 0, samePost: 0, excluded: 0 };
    if (!userId) return { P, C, cmtMin: c.cmtMin };
    const u = q('SELECT id, blocked, staff FROM users WHERE id=?').get(userId);
    const excl = !u || u.blocked === 1 || (u.staff && u.staff !== '') || (c.exclude || []).map(Number).includes(userId);
    const posts = q(`SELECT p.id, p.created_at, p.board, p.blur, EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id) hasPh FROM posts p
                     WHERE p.user_id=? AND p.hidden=0 AND p.deleted=0 ORDER BY p.created_at, p.id`).all(userId);
    const cmts = q(`SELECT c.id, c.post_id, c.body, c.created_at, p.hidden ph FROM comments c JOIN posts p ON p.id=c.post_id
                    WHERE c.user_id=? AND c.hidden=0 AND c.deleted=0 AND p.deleted=0 AND p.user_id<>c.user_id ORDER BY c.created_at, c.id`).all(userId);
    const dp = new Map(), dc = new Map(), dpc = new Set();
    for (const x of posts) {
      P.total++;
      if (!c.start || x.created_at < c.start) { P.before++; continue; }
      if (x.created_at > t1) { P.after++; continue; }
      if (x.board) { P.board++; continue; }
      if (!x.hasPh) { P.nophoto++; continue; }
      if (x.blur === 1) { P.blur++; continue; }   // v37.14 compute() 처럼 하루 개수도 안 씀
      if (excl) { P.excluded++; continue; }
      const d = dayNo(x.created_at), n = dp.get(d) || 0;
      if (n >= c.postDay) { P.cap++; continue; }
      dp.set(d, n + 1); P.ok++;
    }
    for (const x of cmts) {
      C.total++;
      if (!c.start || x.created_at < c.start) { C.before++; continue; }
      if (x.created_at > t1) { C.after++; continue; }
      if (x.ph) { C.hiddenPost++; continue; }
      if (excl) { C.excluded++; continue; }
      if (!goodComment(x.body, c.cmtMin)) { C.short++; continue; }
      const d = dayNo(x.created_at), n = dc.get(d) || 0;
      if (n >= c.cmtDay) { C.cap++; continue; }
      const k = d + ':' + x.post_id; if (dpc.has(k)) { C.samePost++; continue; }
      dc.set(d, n + 1); dpc.add(k); C.ok++;
    }
    return { P, C, cmtMin: c.cmtMin };
  }

  // 상품 붙이기: 1등 점수가 minTop 미만이면 앞의 voidN 개 상품은 없음 → 1위부터 한 칸씩 내려 받음
  function award(rows, c) {
    const top = rows[0] ? rows[0].pts : 0;
    const voided = c.minTop > 0 && c.voidN > 0 && top < c.minTop;
    const prizes = voided ? c.prizes.slice(c.voidN) : c.prizes.slice();
    return { top, voided, prizes, rows: rows.map((r, i) => Object.assign({}, r, { prize: prizes[i] || '' })) };
  }

  function state() {
    const c = cfg();
    const t = now();
    const phase = !c.start || t < c.start ? 'soon' : t <= c.end ? 'live' : 'done';
    let rows, at;
    if (phase === 'done') {
      let f = null;
      try { f = JSON.parse((q("SELECT v FROM kv WHERE k='event_final'").get() || {}).v || 'null'); } catch (e) { f = null; }
      if (!f || f.end !== c.end || f.start !== c.start) {
        f = { start: c.start, end: c.end, at: t, rows: compute(c) };
        q("INSERT OR REPLACE INTO kv(k,v) VALUES('event_final',?)").run(JSON.stringify(f));
      }
      rows = f.rows; at = f.at;
    } else {
      const key = JSON.stringify(c);
      if (!cache || cache.key !== key || t - cache.at > 60 * 1000) cache = { key, at: t, rows: compute(c) };
      rows = cache.rows; at = cache.at;
    }
    const a = award(rows, c);
    return Object.assign({ cfg: c, phase, at, daysLeft: Math.max(0, dayNo(c.end) - dayNo(t)) }, a);   // 달력 날짜로 D-day (마감일 당일 = 0)
  }

  // 내 자리 + 선물 받는 자리까지 몇 점
  function mine(st, userId) {
    if (!userId) return null;
    const me = st.rows.find((r) => r.userId === userId) || null;
    const slots = st.prizes.length;
    const last = st.rows[slots - 1] || null;
    if (me && me.rank <= slots) return { me, inPrize: true, need: 0 };
    const need = last ? last.pts - (me ? me.pts : 0) + 1 : Math.max(1, st.cfg.cmtPt);
    const ps = Math.floor(need / st.cfg.postPt), cs = need - ps * st.cfg.postPt;
    return { me, inPrize: false, need, ps, cs, slots };
  }

  // 같은 상품끼리 묶어서 보여주기: [{from,to,label}]
  function groups(prizes) {
    const out = [];
    prizes.forEach((p, i) => { const g = out[out.length - 1]; if (g && g.label === p) g.to = i + 1; else out.push({ from: i + 1, to: i + 1, label: p }); });
    return out;
  }

  return { cfg, save, clearFinal, state, mine, groups, compute, award, goodComment, kstDayStart, kstYmd, DEFAULTS, breakdown };
}

module.exports = { makeEvent, goodComment, kstDayStart, kstYmd };
