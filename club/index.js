// =============================================================
// club/index.js — 하월시아 클럽 (club.haworthia.co.kr)
//  커뮤니티 = 바깥의 큰 집 / 방주 = 그 안의 특별한 방
//  - 누구나 휴대폰 문자 인증으로 가입 → 사진 올리기 · #품종 해시태그 · ♥ · 댓글
//  - 태그마다 대표 게시물: 📌 운영자 지정이 먼저, 없으면 최근 30일 점수(좋아요 1 + 댓글 2) 1위
//  - 내 온실: 내 식물별 성장 기록 / 방주 보증서를 연결하면 🛡정품 배지 + 족보(모본×부본)
//  - 같은 서버(방주)에서 돈다. club. 으로 들어오면 /club 아래로 보낸다.
//  - 데이터는 SQLite(/data/club/club.db). 방주 구글 시트는 읽기만 한다.
// =============================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { openDb, tx, DAY } = require('./db');
const T = require('./text');
const I18N = require('./i18n');
const mailer = (() => { try { return require('../lib/mailer'); } catch (e) { return { mailReady: () => false, normEmail: (x) => '', sendMail: async () => { throw new Error('no mailer'); } }; } })();   // v37.0 이메일 로그인
const { makeNotify } = require('./notify');
const { makeShop } = require('./shop');
const { makeEvent } = require('./event');
const { makeHof } = require('./hof');   // v37.18 명예의 전당
const I18N_DICT = require('./i18n_dict');
const qrcode = require('qrcode-generator');

const VIEWS = path.join(__dirname, 'views');
const PUBLIC = path.join(__dirname, 'public');
const VERSION = 'club-39';  // v37.20 닉네임 검색 · club-38 v37.18 명예의 전당 · v37.17 페이지 번호 (화면 글꼴·모양 파일을 새로 받게) · v37.14 흐린 사진 거르기·점수 보류·기존 사진 검사 · v37.13 club-36 사진 보며 댓글 보기(폰: 댓글 창 · PC: 나란히) · v37.12 club-35 구글 심사 전용 번호 · v37.11 club-34 태그 검색 · v37.10 club-33 글쓰기 화면에선 글쓰기 단추 끔 (v37.9 club-32 목록 위치 기억 · 사진 편집 · v37.8 club-31 댓글 좋아요)
// (예전) const VERSION = 'club-14';  // v33.7 방주 화면 숫자 줄(품종 수 → 방주 갤러리 버튼) — 폰이 새 css 를 받도록 (v33.6: 이용약관·차단·저장 공간·백업 창고)

// ---- 활동 등급 (사장님 결정 2026-11-15 보석형 · 2026-11-16 기준 바꿈: 실버 10/20 · 골드 30/60 · 플래티넘 70/140 · 다이아 150/300) ----
//  글 = 숨김·삭제 안 된 내 글 / 댓글 = 남의 글에 단 댓글 (내 글에 단 것·숨김·삭제 제외)
//  💎 다이아 = 방주 가입 요건 1개 충족 (방주 /join 에서 휴대폰 번호로 자동 확인)
const TIERS = [
  { key: 'bronze', name: '브론즈', icon: '🥉', posts: 0, comments: 0 },
  { key: 'silver', name: '실버', icon: '🥈', posts: 10, comments: 20 },
  { key: 'gold', name: '골드', icon: '🥇', posts: 30, comments: 60 },
  { key: 'platinum', name: '플래티넘', icon: '💠', posts: 70, comments: 140 },
  { key: 'diamond', name: '다이아', icon: '💎', posts: 150, comments: 300, ark: true },
];
// v35.9 (2026-12-08 사장님: 「운영자는 관리자 느낌이 나지 않도록 등급을 좀 다르게」 → A안 🌱 브리더)
// v36.0 (사장님: 「브리더 등급은 방주에 식물을 한 번이라도 출품한 사람만」 → 방주 갤러리(방주리스트)에 작출자로 등재된 사람 · 활동 등급 옆에 나란히)
//  · 연결: 방주 회원이면 방주 닉네임·성함이 작출자 이름과 같을 때 자동(maker_auto) / 이름이 다르면 운영자가 직접 연결(maker_name)
//  · 운영 계정(users.staff): 활동 등급 숨김 + 활동왕 순위에서 빠짐 — 브리더 표시는 작출자 연결이 있어야 붙음
const BREEDER = { key: 'breeder', name: '브리더', icon: '🌱', desc: '공식 품종 갤러리에 품종이 등재된 작출자입니다' };   // 손님 화면에는 「방주」 말을 쓰지 않음 (사장님 원칙)
const makerKey = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/\s+/g, '');
function tierOf(a) {
  let t = TIERS[0];
  for (const x of TIERS) if ((a.posts || 0) >= x.posts && (a.comments || 0) >= x.comments) t = x;
  const i = TIERS.indexOf(t);
  return { ...t, idx: i, next: TIERS[i + 1] || null };
}

function mountClub(app, deps) {
  const sheets = deps.sheets || {};
  const messaging = deps.messaging || {};
  const certToken = deps.certToken || (() => '');
  const ADMIN_PASSWORD = deps.adminPassword || process.env.ADMIN_PASSWORD || '';
  const SECRET = deps.sessionSecret || process.env.SESSION_SECRET || 'jiyang-ark-secret';
  const ARK_URL = (deps.arkUrl || process.env.ARK_URL || 'https://ark.haworthia.co.kr').replace(/\/$/, '');
  const DATA_DIR = deps.dataDir || process.env.CLUB_DATA_DIR || (fs.existsSync('/data') ? '/data/club' : path.join(__dirname, '..', 'club_data'));
  const DEV = process.env.CLUB_DEV === '1';
  const PHOTO_DIR = path.join(DATA_DIR, 'photos');
  fs.mkdirSync(PHOTO_DIR, { recursive: true });

  const db = openDb(DATA_DIR);
  const _st = new Map();
  const q = (sql) => { let s = _st.get(sql); if (!s) { s = db.prepare(sql); _st.set(sql, s); } return s; };
  // v35.6 (2026-12-07 「해커가 뚫었대」): 운영자 비밀번호를 바꾸면 켜 둔 운영자 로그인을 모두 풀어 버림 (비밀번호 표식만 저장, 비밀번호는 저장 안 함)
  try {
    const tag = crypto.createHash('sha256').update('club-admin:' + ADMIN_PASSWORD).digest('hex').slice(0, 16);
    const was = (q("SELECT v FROM kv WHERE k='admin_pw_tag'").get() || {}).v;
    if (was !== tag) {
      if (was) { const n = q('UPDATE sessions SET admin=0 WHERE admin=1').run().changes; console.log('[club] 운영자 비밀번호가 바뀌어 운영자 로그인 ' + n + '개를 풀었습니다.'); }
      q("INSERT OR REPLACE INTO kv(k,v) VALUES('admin_pw_tag',?)").run(tag);
    }
  } catch (e) { console.warn('[club] 운영자 로그인 정리 실패:', e.message); }
  const now = () => Date.now();
  // 알림·폰 알림 (notify.js) · 「지양에서 판매 중」 (shop.js) — v29
  const notify = makeNotify({ db, q, T, I18N, DEV });
  const shop = makeShop({ q, T, DEV });
  const ev = makeEvent({ q, now });
  // 운영자가 적은 글(이벤트 이름·상품)은 번역표에 있을 때만 바꿈 — 나머지는 적은 그대로
  const tfOf = (t) => (x) => (I18N_DICT[x] ? t(x) : x);
  // 피드 맨 위 이벤트 띠 (켜져 있고 시작한 뒤에만)
  // v34.6 (2026-12-07 사장님: 「클럽 들어오는 사람들이 클릭하면 볼 수 있도록」 · 시안 C): 클럽에 들어오면 한 번 뜨는 활동왕 안내 창
  //  - 이벤트가 켜져 있고 진행 중(시작~마감)일 때만 · 이벤트 화면·글쓰기·운영·로그인·약관 같은 화면에서는 안 뜸
  //  - 「오늘 하루 안 보기」 = 그 기기에서 오늘은 안 뜸 · ✕/바깥 누르기 = 이번 방문 동안 안 뜸 (폰 저장칸 · 서버에 안 적음)
  const EVPOP_SKIP = /^\/(event|admin|login|write|settings|leave|terms|privacy|msg|api|static|_)/;
  function eventPop(req) {
    if (req.method !== 'GET' || EVPOP_SKIP.test(req.path)) return null;
    const c = ev.cfg();
    if (!c.on || !c.start) return null;
    const t = now();
    if (t < c.start || t > c.end) return null;
    return { key: 'club_evpop_' + c.start, cfg: c, groups: ev.groups(c.prizes), endYmd: ev.kstYmd(c.end) };
  }
  function eventBand(req) {
    const c = ev.cfg();
    if (!c.on) return null;
    const st = ev.state();
    if (st.phase === 'soon') return null;
    const my = req.user ? ev.mine(st, req.user.id) : null;
    return { phase: st.phase, cfg: c, groups: ev.groups(st.cfg.prizes), myRank: my && my.me ? my.me.rank : 0, endYmd: ev.kstYmd(c.end) };
  }

  app.set('trust proxy', 1);

  // ---- 커뮤니티 주소(community. / club.)로 들어오면 /club 아래로 ----
  //  CLUB_HOSTS: 커뮤니티로 볼 주소 앞부분 (기본 community., club.)
  //  CLUB_URL  : 대표 주소 (예: https://community.haworthia.co.kr). 넣으면 방주 주소의 /club 은 그리로 넘긴다
  const CLUB_HOSTS = String(process.env.CLUB_HOSTS || 'community.,club.').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const CLUB_URL = String(process.env.CLUB_URL || '').replace(/\/$/, '');
  app.use((req, res, next) => {
    const host = String(req.headers.host || '').toLowerCase();
    req.clubHost = CLUB_HOSTS.some((p) => host.startsWith(p));
    const inClub = req.url === '/club' || req.url.startsWith('/club/') || req.url.startsWith('/club?');
    if (req.clubHost && !inClub) {
      req.url = '/club' + (req.url === '/' ? '' : req.url);
    } else if (!req.clubHost && inClub && CLUB_URL && req.method === 'GET' && !req.url.startsWith('/club/media/') && !req.url.startsWith('/club/static/')) {
      return res.redirect(301, CLUB_URL + (req.url.slice(5) || '/'));
    }
    next();
  });

  const r = express.Router();
  app.use('/club', r);

  r.use(express.json({ limit: '200kb' }));
  r.use(express.urlencoded({ extended: true, limit: '200kb' }));
  // v35.7 (2026-12-07 보안 점검: 「관리자 페이지가 외부에 노출 · 비밀번호만으로 확인 · ACL 불가 → 버튼 삭제 · 경로 'admin' 변경 · 오로지 URL로만」)
  //  클럽 운영자 주소 = Railway 변수 CLUB_ADMIN_PATH (없으면 방주와 같은 ADMIN_PATH, 둘 다 없으면 예전 /admin) — 공개 저장소라 실제 주소는 코드에 안 적음
  //  새 주소로만 열리고, 예전 /admin·/admin/… 은 다른 없는 주소와 똑같은 「페이지가 없습니다」
  const ADMIN_SEG = '/' + String(process.env.CLUB_ADMIN_PATH || process.env.ADMIN_PATH || 'admin').trim().replace(/^\/+|\/+$/g, '');
  const ADMIN_HIDDEN = ADMIN_SEG !== '/admin' && /^\/[A-Za-z0-9_-]{4,64}$/.test(ADMIN_SEG);
  const ADMIN_URL = ADMIN_HIDDEN ? ADMIN_SEG : '/admin';
  r.use((req, res, next) => {
    res.locals.ADMIN_URL = ADMIN_URL;
    res.locals.BLUR = BLUR;   // v37.14 흐린 사진 기준 (글쓰기 화면이 씀)
    if (!ADMIN_HIDDEN) return next();
    const p = req.path;
    if (p === ADMIN_SEG || p.startsWith(ADMIN_SEG + '/')) { res.set('X-Robots-Tag', 'noindex, nofollow'); res.set('Referrer-Policy', 'no-referrer'); req.url = '/admin' + req.url.slice(ADMIN_SEG.length); return next(); }
    if (p === '/admin' || p.startsWith('/admin/')) { req.url = '/__no_such_page__'; return next(); }   // 맨 아래 「페이지가 없습니다」로 (없는 주소와 똑같이)
    next();
  });
  r.use('/media', express.static(PHOTO_DIR, { maxAge: '365d', immutable: true, fallthrough: false }));
  r.use('/static', express.static(PUBLIC, { maxAge: '1h' }));

  // ---- 쿠키·로그인 ----
  function cookies(req) {
    const out = {};
    String(req.headers.cookie || '').split(';').forEach((p) => {
      const i = p.indexOf('=');
      if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
    });
    return out;
  }
  function setCookie(req, res, token, maxAgeSec) {
    const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https');
    res.append('Set-Cookie', `club_s=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`);
  }
  const SESSION_DAYS = 180;

  r.use((req, res, next) => {
    req.B = req.clubHost ? '' : '/club';
    const tok = cookies(req).club_s;
    req.user = null; req.isAdmin = false; req.sess = null;
    if (tok && /^[0-9a-f]{64}$/.test(tok)) {
      const s = q('SELECT * FROM sessions WHERE token=?').get(tok);
      if (s && now() - s.last_at < SESSION_DAYS * DAY) {
        req.sess = s;
        req.isAdmin = !!s.admin;
        if (s.user_id) {
          const u = q('SELECT * FROM users WHERE id=?').get(s.user_id);
          if (u) req.user = u;
        }
        if (now() - s.last_at > 3600 * 1000) q('UPDATE sessions SET last_at=? WHERE token=?').run(now(), tok);
      }
    }
    // ---- 화면 언어: ?lang= → 쿠키 → 폰·브라우저 언어 ----
    const ql = String(req.query.lang || '');
    if (req.method === 'GET' && I18N.CODES.includes(ql)) {
      const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https');
      res.append('Set-Cookie', `club_lang=${ql}; Path=/; SameSite=Lax; Max-Age=${365 * 24 * 3600}${secure ? '; Secure' : ''}`);
      const u = new URL(req.originalUrl, 'http://x'); u.searchParams.delete('lang');
      return res.redirect((u.pathname + (u.search || '')) || '/');
    }
    const cl = cookies(req).club_lang;
    req.lang = I18N.CODES.includes(cl) ? cl : I18N.fromAcceptLanguage(req.headers['accept-language']);
    req.t = I18N.makeT(req.lang, MISSING);
    res.locals.t = req.t;
    if (req.user && req.user.lang !== req.lang && req.method === 'GET') { q('UPDATE users SET lang=? WHERE id=?').run(req.lang, req.user.id); req.user.lang = req.lang; }
    res.locals.notiN = req.user ? notify.unreadCount(req.user.id) : 0;
    Object.assign(res.locals, {
      B: req.B, me: req.user, isAdmin: req.isAdmin, ARK_URL, T, VERSION,
      // v36.0 동그라미(아바타): 사진이 있으면 사진, 없으면 닉네임 첫 글자 — AVI(회원번호, 닉네임) 안쪽 · AVC(회원번호) 붙일 class
      AVI: (id, nick) => { const f = avIds.get(id); return f ? `<img src="${req.B}/media/${f}" alt="" loading="lazy">` : T.esc(String(nick || '?').slice(0, 1)); },
      AVC: (id) => (avIds.has(id) ? ' img' : ''),
      level: userLevel, path: req.path, dev: DEV,
      lang: req.lang, LANGS: I18N.LANGS, COUNTRIES: I18N.COUNTRIES,
      ago: (ms) => I18N.timeAgo(ms, req.lang, T.ymd),
      spLabel: (x) => spLabel(x, req.lang),
      jsDict: jsDict(req.lang),
      kakaoOn: kakaoOn(), lineOn: oauthOn('line'), googleOn: oauthOn('google'), mailOn: mailer.mailReady() || DEV,   // v37.0
    });
    try { res.locals.evPop = eventPop(req); res.locals.tfEv = tfOf(req.t); } catch (e) { res.locals.evPop = null; }
    next();
  });
  // 번역이 빠진 문장 모으기 (시험 모드에서 /club/_missing 으로 확인)
  const MISSING = DEV ? new Set() : null;
  // 화면 스크립트(club.js)에서 쓰는 문장
  const JS_KEYS = ['예전: {n}', '글 {n}', '흐림', '초점이 맞지 않은 것 같습니다', '{n}번 사진이 많이 흐립니다. 잎 무늬가 보이도록 다시 찍어 주세요.', '{n}번 사진이 흐리거나 작습니다. 올릴 수는 있지만, 이벤트 점수는 운영자가 확인한 뒤에 들어갑니다.', '다시 고르기', '그래도 올리기', '오늘 다른 사람 사진을 {n}개 더 올릴 수 있습니다.', '다른 사람 사진은 출처를 적어 주세요. (예: @닉네임 · 인스타그램)', '메일이 오지 않으면', '문자가 오지 않으면', '번호 다시 입력', '주소 다시 입력', '이메일 주소를 확인해 주세요.', '인증번호를 보냈습니다. 메일함(스팸함 포함)을 확인해 주세요.', '중국(+86) 번호로는 인증 문자를 보낼 수 없습니다. 「이메일」로 로그인해 주세요.', '댓글을 입력해 주세요.', '사진을 열 수 없습니다.', '내용이 너무 깁니다. 2,000자까지 쓸 수 있습니다.', '이용약관 동의', '게시물과 댓글을 등록하려면 이용약관에 동의해 주세요. 다른 사람의 사진·욕설·광고·불법 게시물은 올릴 수 없으며, 위반 시 삭제·이용 제한될 수 있습니다.', '이용약관 보기', '취소', '동의합니다',
    '불러오는 중…', '더 보기', '주소를 복사했습니다.', '실패했습니다.', '사진은 10장까지 올릴 수 있습니다.', '대표', '삭제',
    '{n}/10장', '새 식물 이름을 입력해 주세요.', '저장하는 중…', '저장', '사진 또는 내용을 입력해 주세요.', '올리는 중… {p}%', '등록', '서버 응답 오류',
    '인터넷 연결을 확인해 주세요.', '올리는 중…', '보내는 중…', '인증번호 받기', '시험 모드: 인증번호 {code}', '방주 멤버로 확인되었습니다 ✦',
    '보증서 확인 중…', '보증서 연결하기', '🛡 정품으로 연결되었습니다 ({how})', '연결 신청이 접수되었습니다. 운영자 확인 후 🛡 배지가 붙습니다.',
    '아래 공유 버튼 → 「홈 화면에 추가」', '새 태그로 입력', '내 온실', '제목을 2자 이상 입력해 주세요.', '내용을 입력해 주세요.', '태그', '태그가 없습니다', '빼기', '국가를 먼저 선택해 주세요.', '게시물 {n}개', '품종명', '휴대폰 번호', '구매자 전용 링크', '정품 등록 번호 일치',
    '＋ 팔로우', '팔로잉', '휴대폰 알림이 설정되었습니다.', '휴대폰 알림이 해제되었습니다.', '이 기기는 알림을 지원하지 않습니다.', '알림을 받으려면 권한 허용이 필요합니다. 휴대폰 설정에서 허용해 주세요.',
    '켜기', '끄기', '켜는 중…', '만드는 중…', '사진이 저장되었습니다.', '주소를 복사했습니다.', '사진을 만들지 못했습니다.',
    '{n}일 성장일기', '{n}일의 변화', '▼ {n}일 뒤', '기록 {n}개', '사진으로 보는 하월시아 성장 기록', '하월시아 클럽', '닫기',
    '자르기', '사진 자르기 {i}/{n}', '다음', '완료', '원래대로', '사진 편집', '사진 편집 {i}/{n}', '자유 비율', '원본 전체', '밝기·대비·감마', '밝기', '대비', '감마', '모든 사진에 똑같이', '모든 사진에 같은 밝기·대비·감마를 넣었습니다.', '사진 전체를 자르지 않고 올립니다', '모서리를 끌어 자를 크기 조정 · 두 손가락으로 확대', '모서리를 끌어 자를 크기 조정 · 휠로 확대', '글을 다 쓰셨으면 아래 「{b}」을 눌러 주세요.', '지우기', '{n}장', '아직 사진 없음', '끌어서 위치 조정 · 두 손가락으로 크기 조정', '끌어서 위치 조정 · 휠로 크기 조정',
    '이전 사진', '다음 사진', '확인란에 「탈퇴」를 입력해 주세요.', '정말 탈퇴하시겠습니까? 삭제된 정보는 복구할 수 없습니다.', '탈퇴'];
  const _jsCache = {};
  function jsDict(lang) {
    if (lang === 'ko') return {};
    if (_jsCache[lang]) return _jsCache[lang];
    const t = I18N.makeT(lang, null); const o = {};
    for (const k of JS_KEYS) { const v = t(k); if (v !== k) o[k] = v; }
    return (_jsCache[lang] = o);
  }

  function newSession(req, res, userId, admin) {
    const token = crypto.randomBytes(32).toString('hex');
    q('INSERT INTO sessions(token,user_id,admin,created_at,last_at) VALUES(?,?,?,?,?)').run(token, userId || null, admin ? 1 : 0, now(), now());
    if (req.sess) q('DELETE FROM sessions WHERE token=?').run(req.sess.token);
    setCookie(req, res, token, SESSION_DAYS * 24 * 3600);
    return token;
  }

  // 다른 사이트에서 몰래 보내는 요청 막기
  r.use((req, res, next) => {
    if (req.method !== 'POST') return next();
    const origin = req.headers.origin || req.headers.referer || '';
    if (origin) {
      try { if (new URL(origin).host !== req.headers.host) return res.status(403).json({ ok: false, error: req.t ? req.t('잘못된 요청입니다.') : '잘못된 요청입니다.' }); }
      catch (e) { return res.status(403).json({ ok: false, error: '잘못된 요청입니다.' }); }
    }
    next();
  });

  function page(res, view, data) {
    data = data || {};
    const t = res.locals.t;
    if (t) { if (data.title && !data.rawTitle) data.title = t(data.title); if (data.msg) data.msg = t(data.msg); }
    res.render(path.join(VIEWS, view + '.ejs'), data);
  }
  // 오류 문구도 손님 언어로 (번역표에 있으면)
  function fail(res, code, msg) { const t = res.locals.t; res.status(code).json({ ok: false, error: t ? t(msg) : msg }); }
  function needUser(req, res) {
    if (!req.user) { fail(res, 401, '로그인이 필요합니다.'); return false; }
    if (req.user.blocked) { fail(res, 403, '이용이 제한된 계정입니다. 운영자에게 문의해 주세요.'); return false; }
    return true;
  }
  function needAdmin(req, res) { if (!req.isAdmin) { fail(res, 403, '운영자만 할 수 있습니다.'); return false; } return true; }
  // v33.6 이용약관: 처음 글·댓글을 등록할 때 동의를 받는다 (가입할 때 동의한 분은 바로 통과)
  function needTerms(req, res) {
    if (req.user.terms_at) return true;
    const t = res.locals.t, m = '이용약관에 동의해 주세요.';
    res.status(428).json({ ok: false, need: 'terms', error: t ? t(m) : m });
    return false;
  }
  // v33.6 회원 차단: 내가 차단한 회원 / 나를 차단한 회원
  // v36.0 운영 계정·작출자 연결 (몇 명 안 되니 기억해 두고, 바뀔 때 다시 읽음)
  let linkIds = new Map();
  function loadLinks() { try { linkIds = new Map(q("SELECT id, staff, maker_name, maker_auto FROM users WHERE staff<>'' OR maker_name<>'' OR maker_auto<>''").all().map((x) => [x.id, { op: !!x.staff, maker: x.maker_name || x.maker_auto || '', manual: !!x.maker_name }])); } catch (e) { linkIds = new Map(); } }
  loadLinks();
  function isOp(id) { const l = linkIds.get(id); return !!(l && l.op); }
  // v36.0 프로필 아이콘 사진 (사장님: 「아이콘 사진을 넣을 수 있게」) — 회원 번호 → 파일 이름 (바뀔 때 다시 읽음)
  let avIds = new Map();
  function loadAv() { try { avIds = new Map(q("SELECT id, avatar FROM users WHERE avatar<>'' AND blocked=0").all().map((x) => [x.id, x.avatar])); } catch (e) { avIds = new Map(); } }
  loadAv();
  // 브리더 = 연결된 작출자 이름이 지금 방주 갤러리에 있을 때 (방주를 아직 못 읽었으면 연결만 믿음)
  function breederOf(id) {
    const l = linkIds.get(id); if (!l || !l.maker) return null;
    const m = ark.makers.get(makerKey(l.maker));
    if (!m) return ark.t ? null : { ...BREEDER, maker: l.maker, n: 0 };
    return { ...BREEDER, maker: m.name, n: m.n };
  }
  function blockedIds(uid) { return uid ? new Set(q('SELECT blocked_id FROM blocks WHERE blocker_id=?').all(uid).map((x) => x.blocked_id)) : new Set(); }
  function isBlocked(blocker, blocked) { return !!(blocker && blocked && q('SELECT 1 FROM blocks WHERE blocker_id=? AND blocked_id=?').get(blocker, blocked)); }
  function loginRedirect(req, res) { return res.redirect(req.B + '/login?next=' + encodeURIComponent(req.B + req.url)); }

  // ---- 간단한 횟수 제한 (메모리) ----
  const _hits = new Map();
  function limited(key, max, windowMs) {
    const t = now();
    const arr = (_hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= max) { _hits.set(key, arr); return true; }
    arr.push(t); _hits.set(key, arr);
    return false;
  }
  setInterval(() => { const t = now(); for (const [k, v] of _hits) if (!v.some((x) => t - x < 3600 * 1000)) _hits.delete(k); }, 10 * 60 * 1000).unref();

  // =============================================================
  // v37.7 (2026-12-09 사장님: 「AI로 올리는 사람이 많아진 것 같다 — A 속도 제한 진행」)
  //  AI 인지 가려낼 수는 없으니, 사람이 하기 힘든 속도만 막음 (기록은 DB 에서 셈 → 서버를 다시 켜도 그대로)
  //  · 게시물: 앞 글과 2분 간격 · 1시간 20개   · 댓글: 15초 간격 · 1시간 60개   (Railway 변수로 바꿀 수 있음)
  //  · 운영 계정(브리더 연결·운영)·운영자 로그인은 제외 · 게시판 글·답글도 같이 셈 · 지운 글도 셈(지우고 다시 올려 피하지 못하게)
  // =============================================================
  const envInt = (k, d) => { const v = parseInt(process.env[k], 10); return Number.isFinite(v) && v >= 0 ? v : d; };
  const PACE = {
    post: { gap: envInt('CLUB_POST_GAP_SEC', 120), hour: envInt('CLUB_POST_HOUR_MAX', 20), table: 'posts' },
    cmt: { gap: envInt('CLUB_CMT_GAP_SEC', 15), hour: envInt('CLUB_CMT_HOUR_MAX', 60), table: 'comments' },
    srcDay: envInt('CLUB_SRC_DAY_MAX', 10),   // v37.7 다른 사람 사진(퍼온 글) 하루 개수
  };
  const paceExempt = (req) => !!(req.isAdmin || (req.user && req.user.staff));
  function paceWait(req, kind) {
    const P = PACE[kind]; if (!P || !req.user || paceExempt(req)) return 0;
    const t = now(); let wait = 0;
    if (P.gap) {
      const last = q(`SELECT MAX(created_at) t FROM ${P.table} WHERE user_id=?`).get(req.user.id).t || 0;
      wait = Math.max(wait, Math.ceil((last + P.gap * 1000 - t) / 1000));
    }
    if (P.hour) {
      const rows = q(`SELECT created_at FROM ${P.table} WHERE user_id=? AND created_at>? ORDER BY created_at DESC LIMIT ?`).all(req.user.id, t - 3600 * 1000, P.hour);
      if (rows.length >= P.hour) wait = Math.max(wait, Math.ceil((rows[rows.length - 1].created_at + 3600 * 1000 - t) / 1000));
    }
    return Math.max(0, wait);
  }
  function paceMsg(res, sec) {
    const t = res.locals.t || ((k, o) => k.replace(/\{(\w+)\}/g, (m, x) => (o && o[x] != null ? o[x] : m)));
    const m = Math.floor(sec / 60), s2 = sec % 60;
    const w = m ? (s2 ? t('{m}분 {s}초', { m, s: s2 }) : t('{m}분', { m })) : t('{s}초', { s: s2 });
    return t('조금 천천히 올려 주세요 — {w} 뒤에 다시 올릴 수 있습니다.', { w });
  }
  // 퍼온 글(다른 사람 사진) 오늘 몇 개 — 한국 날짜 기준 · 지운 글도 셈
  function srcToday(uid) {
    const k = new Date(now() + 9 * 3600 * 1000), day0 = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate()) - 9 * 3600 * 1000;
    return q("SELECT COUNT(*) n FROM posts WHERE user_id=? AND src<>'' AND created_at>=?").get(uid, day0).n;
  }
  const srcFull = (req) => !paceExempt(req) && PACE.srcDay && srcToday(req.user.id) >= PACE.srcDay;
  const SRC_FULL_MSG = '다른 사람 사진(퍼온 글)은 하루 {n}개까지 올릴 수 있습니다. 내일 다시 올려 주세요.';
  // 글쓰기 화면이 사진을 올리기 전에 먼저 물어봄 (기다리는 동안 사진을 다 올렸다가 거절당하지 않게)
  r.get('/api/me/pace', (req, res) => {
    if (!req.user) return res.json({ ok: true, wait: 0 });
    const kind = req.query.kind === 'cmt' ? 'cmt' : 'post';
    const wait = paceWait(req, kind);
    const out = { ok: true, wait, msg: wait ? paceMsg(res, wait) : '' };
    if (kind === 'post') { out.srcLeft = paceExempt(req) ? 99 : Math.max(0, PACE.srcDay - srcToday(req.user.id)); out.srcMsg = res.locals.t ? res.locals.t(SRC_FULL_MSG, { n: PACE.srcDay }) : SRC_FULL_MSG; }
    res.json(out);
  });

  // =============================================================
  // 방주 시트에서 품종명 가져오기 (10분 기억, 시트가 느리거나 실패해도 화면은 뜬다)
  // =============================================================
  const ark = { t: 0, official: new Map(), names: new Map(), makers: new Map(), loading: null };
  function withTimeout(p, ms) { return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]); }
  async function refreshArk() {
    const official = new Map(); const names = new Map(); const makers = new Map();
    try {
      const groups = sheets.getArkList ? await sheets.getArkList() : [];
      // v36.0 작출자 이름 → 등재 품종 수 (🌱 브리더 판단)
      for (const g of groups || []) { const mk = makerKey(g.작출자); if (!mk) continue; const o = makers.get(mk) || { name: String(g.작출자).trim(), n: 0 }; o.n += (g.품종 || []).length; makers.set(mk, o); }
      for (const g of groups || []) for (const v of g.품종 || []) {
        const k = T.tagKey(v.품종명); if (!k) continue;
        official.set(k, { name: v.품종명, maker: g.작출자, 모본: v.모본, 부본: v.부본, 영문명: v.영문명, 연도: v.작출연도, 등급: v.등급, photo: v.사진URL || '' });
        names.set(k, v.품종명);
      }
    } catch (e) { console.warn('[club] 방주리스트 읽기 실패:', e.message); }
    try {
      const keys = Object.keys(sheets.GRADE_TABS || {});
      for (const g of keys) {
        const list = await sheets.listVarieties(g).catch(() => []);
        for (const n of list) { const k = T.tagKey(n); if (k && !names.has(k)) names.set(k, n); }
      }
    } catch (e) { console.warn('[club] 품종명 목록 읽기 실패:', e.message); }
    if (official.size || names.size || !ark.t) { ark.official = official; ark.names = names; }
    if (makers.size || !ark.t) ark.makers = makers;
    ark.t = now();
    // 방주 등재 품종 태그는 방주 이름(띄어쓰기 포함)으로 맞춘다
    try { for (const [k, v] of ark.official) q("UPDATE tags SET label=? WHERE key=? AND merged_into=''").run(v.name, k); } catch (e) {}
  }
  async function arkData(waitMs) {
    if (now() - ark.t > 10 * 60 * 1000 && !ark.loading) {
      ark.loading = refreshArk().finally(() => { ark.loading = null; });
    }
    if (ark.loading && !ark.t && waitMs) { await withTimeout(ark.loading, waitMs).catch(() => {}); }
    return ark;
  }
  setTimeout(() => arkData(0), 20 * 1000).unref?.();

  // =============================================================
  // 태그
  // =============================================================
  function resolveTag(key) {
    let k = key; let guard = 0;
    while (k && guard++ < 10) {
      const t = q('SELECT merged_into FROM tags WHERE key=?').get(k);
      if (!t || !t.merged_into) break;
      k = t.merged_into;
    }
    return k;
  }
  function ensureTag(key, label) {
    const k = resolveTag(key);
    const ex = q('SELECT key FROM tags WHERE key=?').get(k);
    if (!ex) {
      const off = ark.names.get(k);
      q('INSERT INTO tags(key,label,created_at) VALUES(?,?,?)').run(k, off || label || k, now());
    }
    return k;
  }
  // 띄어 쓴 품종명 알아보기용: 방주 품종명이거나 이미 있는 태그
  // v34.8 (2026-12-07 사장님: 「태그를 띄어 쓰면 다르게 인식된다 → 같이 인식되도록」): 회원 온실 식물 이름도 포함
  //  → 「#나이트 오브갤럭시」 = 「#나이트오브갤럭시」 (전엔 처음 쓰는 이름이면 「#나이트」만 태그가 됐음)
  T.setKnown((k) => ark.names.has(k) || !!q('SELECT 1 FROM tags WHERE key=?').get(k) || !!q('SELECT 1 FROM plants WHERE tag_key=? AND deleted=0 LIMIT 1').get(k));
  // v34.8: 예전 글 다시 읽기 (한 번만) — 띄어 써서 앞 낱말만 태그가 된 글을 온실 식물 이름 기준으로 바로잡음
  //  태그 묶음이 달라지는 글만 고침 · 아는 이름은 늘기만 하므로 이미 붙은 태그가 떨어지는 일은 없음
  function rejoinOldTags() {
    if (q("SELECT 1 FROM kv WHERE k='tag_rejoin_v348'").get()) return 0;
    let n = 0;
    for (const p of q('SELECT id, body, plant_id FROM posts WHERE deleted=0').all()) {
      const plant = p.plant_id ? q('SELECT tag_key, name FROM plants WHERE id=?').get(p.plant_id) : null;
      const want = new Set(T.parseTags(p.body).map((t) => resolveTag(t.key)));
      if (plant && plant.tag_key) want.add(resolveTag(plant.tag_key));
      const have = new Set(q('SELECT tag_key FROM post_tags WHERE post_id=?').all(p.id).map((x) => x.tag_key));
      if (want.size === have.size && [...want].every((k) => have.has(k))) continue;
      setPostTags(p.id, p.body, plant); n++;
    }
    q("INSERT OR REPLACE INTO kv(k,v) VALUES('tag_rejoin_v348',?)").run(String(now()));
    if (n) console.log('[club] 띄어 쓴 태그 다시 읽기: 글 ' + n + '개 고침 (v34.8)');
    return n;
  }
  setTimeout(() => { arkData(8000).catch(() => {}).finally(() => { try { rejoinOldTags(); } catch (e) { console.warn('[club] 태그 다시 읽기 실패:', e.message); } }); }, 30 * 1000).unref?.();
  // 보이는 이름: 방주 등재 품종은 방주 이름(띄어쓰기 포함) → 운영자가 정한 이름 → 처음 쓰인 이름
  function tagLabel(key) {
    const off = ark.official.get(key);
    if (off) return off.name;
    const t = q('SELECT label FROM tags WHERE key=?').get(key);
    return (t && t.label) || ark.names.get(key) || key;
  }
  function setPostTags(postId, body, plant) {
    q('DELETE FROM post_tags WHERE post_id=?').run(postId);
    const keys = new Set();
    for (const t of T.parseTags(body)) keys.add(ensureTag(t.key, t.label));
    if (plant && plant.tag_key) keys.add(ensureTag(plant.tag_key, plant.name));
    for (const k of keys) q('INSERT OR IGNORE INTO post_tags(post_id,tag_key) VALUES(?,?)').run(postId, k);
    // 종: 글쓴이·운영자가 직접 고른 글이 아니면 품종 태그→종 연결로 자동
    const row = q('SELECT species_src FROM posts WHERE id=?').get(postId);
    if (!row || row.species_src !== 'user') {
      q("UPDATE posts SET species=?, species_src='auto' WHERE id=?").run(autoSpecies([plant && plant.tag_key, ...keys]), postId);
    }
    return [...keys];
  }

  // =============================================================
  // 종 (만상·옥선·바디아·스프링복스 … + ETC) — 사장님 결정 2026-11-16
  //  - 품종 태그마다 종을 운영자가 한 번 정해 두면 글의 종이 자동으로 정해진다
  //  - 글쓴이가 직접 고를 수도 있다 (species_src='user' 는 자동으로 안 바뀜)
  //  - 종이 없는 글 = ETC
  // =============================================================
  function speciesList() { return q('SELECT * FROM species ORDER BY ord, id').all(); }
  function speciesName(id) { const x = id ? q('SELECT name FROM species WHERE id=?').get(id) : null; return x ? x.name : 'ETC'; }
  function spLabel(x, lang) {
    if (!x) return lang === 'ko' || !lang ? 'ETC' : I18N.makeT(lang)('ETC');
    const v = lang === 'en' ? x.name_en : lang === 'zh-Hans' ? x.name_zhs : lang === 'zh-Hant' ? x.name_zht : '';
    return v || x.name;
  }
  function spLabelById(id, lang) { return spLabel(id ? q('SELECT * FROM species WHERE id=?').get(id) : null, lang); }
  function autoSpecies(keys) {
    for (const k of keys) {
      if (!k) continue;
      const t = q('SELECT species FROM tags WHERE key=?').get(resolveTag(k));
      if (t && t.species && q('SELECT 1 FROM species WHERE id=?').get(t.species)) return t.species;
    }
    return null;
  }
  function postTagKeys(postId) {
    const p = q('SELECT plant_id FROM posts WHERE id=?').get(postId);
    const pl = p && p.plant_id ? q('SELECT tag_key FROM plants WHERE id=?').get(p.plant_id) : null;
    return [pl && pl.tag_key, ...q('SELECT tag_key FROM post_tags WHERE post_id=?').all(postId).map((x) => x.tag_key)];
  }
  // 글쓰기 화면에서 고른 종: species_pick='user' 일 때만 그대로 쓴다 ('auto' 면 서버가 다시 계산)
  function applyPickedSpecies(postId, body) {
    if (String(body.species_pick || '') !== 'user') return;
    const v = String(body.species || '');
    if (v === 'etc') return q("UPDATE posts SET species=NULL, species_src='user' WHERE id=?").run(postId);
    const n = parseInt(v, 10);
    if (n && q('SELECT 1 FROM species WHERE id=?').get(n)) q("UPDATE posts SET species=?, species_src='user' WHERE id=?").run(n, postId);
  }
  // 품종→종 연결을 바꾸면, 직접 고르지 않은 예전 글도 다시 계산
  function recomputeSpeciesForTag(key) {
    const ids = q("SELECT p.id FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE pt.tag_key=? AND p.species_src<>'user' AND p.deleted=0").all(key).map((x) => x.id);
    const viaPlant = q("SELECT p.id FROM posts p JOIN plants pl ON pl.id=p.plant_id WHERE pl.tag_key=? AND p.species_src<>'user' AND p.deleted=0").all(key).map((x) => x.id);
    const all = [...new Set([...ids, ...viaPlant])];
    for (const id of all) q("UPDATE posts SET species=?, species_src='auto' WHERE id=?").run(autoSpecies(postTagKeys(id)), id);
    return all.length;
  }

  // 점수: 최근 30일 좋아요 1점 + 댓글 2점 (본인이 누른 것·단 것은 빼고)
  const SCORE_SQL = `(
      (SELECT COUNT(*) FROM likes l WHERE l.post_id=p.id AND l.created_at>=? AND l.user_id<>p.user_id)
    + 2*(SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.created_at>=? AND c.user_id<>p.user_id AND c.hidden=0 AND c.deleted=0)
  )`;
  const VISIBLE = "p.hidden=0 AND p.deleted=0 AND p.board=''";   // v35.8 게시판 글은 사진 피드·태그·인기에 안 섞임
  const hof = makeHof({ q, notify, VISIBLE, now });   // v37.18 명예의 전당
  // 수상작 카드 3장 (cards() 를 거쳐 사진·태그·닉네임) — 실패해도 화면은 그대로
  function hofCards(b, viewer) {
    if (!b || !b.ids.length) return null;
    const by = new Map(cards(b.ids, viewer).map((c) => [c.id, c]));
    const items = b.ids.map((id, i) => ({ c: by.get(id), rank: b.ranks[i] })).filter((x) => x.c && x.c.photos.length);
    return items.length ? { ...b, items } : null;
  }
  const BOARDS = [['free', '자유'], ['qna', '질문'], ['info', '정보'], ['share', '나눔']];
  const BOARD_NAME = Object.fromEntries(BOARDS);
  function since30() { return now() - 30 * DAY; }

  // 태그 대표 게시물: 📌 지정 → 30일 점수 1위 → 최신
  function tagRep(key) {
    const t = q('SELECT * FROM tags WHERE key=?').get(key);
    if (t && t.pinned_post) {
      const p = q(`SELECT p.id FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE p.id=? AND pt.tag_key=? AND ${VISIBLE}`).get(t.pinned_post, key);
      if (p) return { id: p.id, why: 'pin' };
    }
    const s = since30();
    const top = q(`SELECT p.id, ${SCORE_SQL} AS score FROM posts p JOIN post_tags pt ON pt.post_id=p.id
                   WHERE pt.tag_key=? AND ${VISIBLE} AND EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id)
                   ORDER BY score DESC, p.id DESC LIMIT 1`).get(s, s, key);
    if (top && top.score > 0) return { id: top.id, why: 'hot', score: top.score };
    const last = q(`SELECT p.id FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE pt.tag_key=? AND ${VISIBLE}
                    ORDER BY EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id) DESC, p.id DESC LIMIT 1`).get(key);
    return last ? { id: last.id, why: 'new' } : null;
  }

  // 모든 태그의 대표 + 글 수 (도감용) — 한 번에 계산
  function allTagReps() {
    const s = since30();
    const rows = q(`
      WITH sc AS (
        SELECT pt.tag_key k, p.id pid, ${SCORE_SQL} s,
               EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id) hasph
        FROM post_tags pt JOIN posts p ON p.id=pt.post_id WHERE ${VISIBLE}
      ), rk AS (
        SELECT k, pid, s, ROW_NUMBER() OVER (PARTITION BY k ORDER BY hasph DESC, s DESC, pid DESC) rn,
               COUNT(*) OVER (PARTITION BY k) n,
               MAX(pid) OVER (PARTITION BY k) lastpid
        FROM sc
      )
      SELECT t.key, t.label, t.pinned_post, rk.pid, rk.s, rk.n, rk.lastpid
      FROM rk JOIN tags t ON t.key=rk.k WHERE rk.rn=1 AND t.merged_into=''`).all(s, s);
    for (const row of rows) {
      if (row.pinned_post) {
        const ok = q(`SELECT 1 FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE p.id=? AND pt.tag_key=? AND ${VISIBLE}`).get(row.pinned_post, row.key);
        if (ok) { row.pid = row.pinned_post; row.why = 'pin'; continue; }
      }
      row.why = row.s > 0 ? 'hot' : 'new';
    }
    return rows;
  }

  // =============================================================
  // 화면용 카드 만들기
  // =============================================================
  function userLevel(u) {
    if (!u) return '';
    if (u.ark_no) return 'ark';
    if (u.cert_n === undefined) {
      const c = q("SELECT COUNT(*) n FROM plants WHERE user_id=? AND cert_status='ok' AND deleted=0").get(u.id);
      u.cert_n = c ? c.n : 0;
    }
    return u.cert_n > 0 ? 'cert' : '';
  }
  // 회원별 활동 수 (등급 계산용) — 한 번에 여러 명
  function activity(userIds) {
    const ids = [...new Set(userIds.filter(Boolean))];
    const out = new Map(ids.map((id) => [id, { posts: 0, comments: 0 }]));
    if (!ids.length) return out;
    const ph = ids.map(() => '?').join(',');
    for (const x of q(`SELECT user_id, COUNT(*) n FROM posts WHERE hidden=0 AND deleted=0 AND user_id IN (${ph}) GROUP BY user_id`).all(...ids)) out.get(x.user_id).posts = x.n;
    for (const x of q(`SELECT c.user_id, COUNT(*) n FROM comments c JOIN posts p ON p.id=c.post_id
                       WHERE c.hidden=0 AND c.deleted=0 AND p.deleted=0 AND p.user_id<>c.user_id AND c.user_id IN (${ph}) GROUP BY c.user_id`).all(...ids)) out.get(x.user_id).comments = x.n;
    return out;
  }
  function withTiers(users) {
    const act = activity(users.map((u) => u && u.id));
    for (const u of users) if (u && u.id) { u.act = act.get(u.id); u.tier = tierOf(u.act); u.op = isOp(u.id); u.breeder = breederOf(u.id); }
    return users;
  }

  // =============================================================
  // 성장일기 — 같은 사람이 같은 품종 태그로 올린 사진을 날짜순으로 이어 붙인다 (사장님 요청 2026-11-16)
  //  · 사진 있는 글만 · 숨긴 글은 본인·운영자만
  //  · 지금 글이 「내 식물」에 연결돼 있으면, 다른 개체(다른 식물)에 연결된 글은 뺀다 (같은 품종 여러 개 키우는 경우)
  // =============================================================
  function diaryOf(userId, key, viewer, opt) {
    opt = opt || {};
    const seeHidden = !!(viewer && (viewer.id === userId || opt.admin));
    const args = [userId, key];
    let plantCond = '';
    if (opt.plantId) { plantCond = 'AND (p.plant_id IS NULL OR p.plant_id=?)'; args.push(opt.plantId); }
    const rows = q(`SELECT p.id, p.created_at, p.body, p.hidden FROM posts p JOIN post_tags pt ON pt.post_id=p.id
                    WHERE p.user_id=? AND pt.tag_key=? AND p.deleted=0 ${seeHidden ? '' : 'AND p.hidden=0'} ${plantCond}
                      AND EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id)
                    ORDER BY p.created_at, p.id LIMIT 300`).all(...args);
    if (!rows.length) return [];
    const first = rows[0].created_at;
    const ph = rows.map(() => '?').join(',');
    const ids = rows.map((x) => x.id);
    const photos = q(`SELECT post_id, file, thumb, w, h, ord FROM photos WHERE post_id IN (${ph}) ORDER BY post_id, ord`).all(...ids);
    const likeN = new Map(q(`SELECT post_id, COUNT(*) n FROM likes WHERE post_id IN (${ph}) GROUP BY post_id`).all(...ids).map((x) => [x.post_id, x.n]));
    const cmtN = new Map(q(`SELECT post_id, COUNT(*) n FROM comments WHERE post_id IN (${ph}) AND hidden=0 AND deleted=0 GROUP BY post_id`).all(...ids).map((x) => [x.post_id, x.n]));
    let prev = null;
    return rows.map((x) => {
      const ps = photos.filter((y) => y.post_id === x.id);
      const e = {
        id: x.id, created_at: x.created_at, body: x.body, hidden: x.hidden,
        day: Math.floor((dayStart(x.created_at) - dayStart(first)) / DAY),
        gap: prev === null ? null : Math.floor((dayStart(x.created_at) - dayStart(prev)) / DAY),
        photos: ps, likes: likeN.get(x.id) || 0, comments: cmtN.get(x.id) || 0,
      };
      prev = x.created_at;
      return e;
    });
  }
  // 한국 날짜 기준 하루 시작 (D+ 셈을 날짜로)
  function dayStart(ms) { const k = ms + 9 * 3600 * 1000; return k - (k % DAY); }
  // 핀에 붙이는 「🌱 기록 N」 숫자 — 같은 사람 · 첫 태그 · 사진 있는 글 수
  function diaryCount(userId, key) {
    return (q(`SELECT COUNT(*) n FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE p.user_id=? AND pt.tag_key=? AND ${VISIBLE}
               AND EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id)`).get(userId, key) || {}).n || 0;
  }

  function cards(ids, viewer) {
    if (!ids.length) return [];
    const ph = ids.map(() => '?').join(',');
    const posts = q(`SELECT * FROM posts WHERE id IN (${ph})`).all(...ids);
    const byId = new Map(posts.map((p) => [p.id, p]));
    const photos = q(`SELECT * FROM photos WHERE post_id IN (${ph}) ORDER BY post_id, ord`).all(...ids);
    const likeN = q(`SELECT post_id, COUNT(*) n FROM likes WHERE post_id IN (${ph}) GROUP BY post_id`).all(...ids);
    const cmtN = q(`SELECT post_id, COUNT(*) n FROM comments WHERE post_id IN (${ph}) AND hidden=0 AND deleted=0 GROUP BY post_id`).all(...ids);
    const mine = viewer ? q(`SELECT post_id FROM likes WHERE user_id=? AND post_id IN (${ph})`).all(viewer.id, ...ids) : [];
    const tags = q(`SELECT pt.post_id, t.key, t.label FROM post_tags pt JOIN tags t ON t.key=pt.tag_key WHERE pt.post_id IN (${ph})`).all(...ids);
    const users = new Map();
    const plants = new Map();
    for (const p of posts) {
      if (!users.has(p.user_id)) users.set(p.user_id, q('SELECT id,nick,ark_no,blocked FROM users WHERE id=?').get(p.user_id) || { id: 0, nick: '(탈퇴)' });
      if (p.plant_id && !plants.has(p.plant_id)) plants.set(p.plant_id, q('SELECT id,name,cert_status,cert_no,tag_key,deleted FROM plants WHERE id=?').get(p.plant_id));
    }
    withTiers([...users.values()]);
    const blk = blockedIds(viewer && viewer.id);   // v33.6 내가 차단한 회원의 글은 안 보임
    const out = [];
    for (const id of ids) {
      const p = byId.get(id); if (!p) continue;
      if (blk.has(p.user_id)) continue;
      const u = users.get(p.user_id);
      const pl = p.plant_id ? plants.get(p.plant_id) : null;
      out.push({
        id: p.id, body: p.body, created_at: p.created_at, hidden: p.hidden, user: u, lv: userLevel(u), src: p.src || '',   // v37.7 다른 사람 사진 출처
        photos: photos.filter((x) => x.post_id === id),
        likes: (likeN.find((x) => x.post_id === id) || {}).n || 0,
        comments: (cmtN.find((x) => x.post_id === id) || {}).n || 0,
        liked: mine.some((x) => x.post_id === id),
        tags: tags.filter((x) => x.post_id === id),
        plant: pl && !pl.deleted ? pl : null,
        species: p.species || null, speciesName: speciesName(p.species),
        mineOwn: !!(viewer && viewer.id === p.user_id),
      });
      const last = out[out.length - 1];
      last.diaryN = last.tags.length && last.photos.length ? diaryCount(p.user_id, last.tags[0].key) : 0;
    }
    return out;
  }
  const PER = 20;
  function canSeeHidden(req) { return req.isAdmin; }

  // =============================================================
  // 화면들
  // =============================================================
  r.get('/healthz', (req, res) => res.send('ok'));
  r.get('/certificate/:id', (req, res) => res.redirect(ARK_URL + '/certificate/' + encodeURIComponent(req.params.id) + (req.query.k ? '?k=' + encodeURIComponent(req.query.k) : '')));

  // v37.17 (2026-12-24 사장님: 「더보기 말고 페이지로도 볼 수 있게」 → A안 더 보기 + 페이지 번호)
  //  보이는 주소는 ?p=3 (1부터) · 더 보기가 부르는 조각은 예전처럼 ?page=2&frag=1 (0부터)
  function pageOf(req) {
    if (req.query.p != null && req.query.p !== '') return Math.max(0, (parseInt(req.query.p, 10) || 1) - 1);
    return Math.max(0, parseInt(req.query.page, 10) || 0);
  }
  //  ‹ 1 … 3 4 5 … 12 › — 지금 칸 앞뒤 1칸 · 처음·끝 근처면 4칸 · 한 칸만 빠지면 「…」 대신 그 번호
  function pagerOf(pg, total, per, href) {
    const last = Math.max(1, Math.ceil((total || 0) / per));
    if (last <= 1) return null;
    const cur = pg + 1;
    let lo = Math.max(1, cur - 1), hi = Math.min(last, cur + 1);
    if (cur <= 3) { lo = 1; hi = Math.min(last, 4); }
    if (cur >= last - 2) { hi = last; lo = Math.max(1, Math.min(lo, last - 3)); }
    const nums = [1]; for (let i = lo; i <= hi; i++) if (i > 1 && i < last) nums.push(i); nums.push(last);
    const items = []; let prev = 0;
    for (const n of nums) {
      if (n - prev === 2) items.push({ n: n - 1, href: href(n - 1) });
      else if (n - prev > 2) items.push({ gap: true });
      items.push({ n, href: href(n), cur: n === cur });
      prev = n;
    }
    return { cur, last, items, prev: cur > 1 ? href(Math.min(cur - 1, last)) : '', next: cur < last ? href(cur + 1) : '' };
  }
  const urlQ = (path, o) => { const s = Object.entries(o).filter(([, v]) => v !== '' && v != null).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&'); return path + (s ? '?' + s : ''); };

  // 피드 — 핀터레스트형 사진 벽돌판 (사장님 결정 2026-11-16)
  //  위 칩: 전체 + 인기 품종 → 누르면 그 품종만 (?t=열쇠) · 정렬 최신/인기(30일)
  const PIN_PER = 30;
  r.get('/', async (req, res) => {
    await arkData(1500);
    const sort = ['new', 'hot', 'cert', 'follow'].includes(req.query.sort) ? req.query.sort : 'new';
    if (sort === 'follow' && !req.user) return loginRedirect(req, res);
    const pg = pageOf(req);
    const tk = req.query.t ? resolveTag(T.tagKey(req.query.t)) : '';
    const spList = speciesList();
    const sq = String(req.query.s || '');
    const sp = sq === 'etc' ? 'etc' : (spList.find((x) => String(x.id) === sq) ? parseInt(sq, 10) : '');
    const s = since30();
    const J = tk ? 'JOIN post_tags pt ON pt.post_id=p.id AND pt.tag_key=?' : '';
    const jp = tk ? [tk] : [];
    let W = '';
    if (sp === 'etc') W = ' AND p.species IS NULL';
    else if (sp) { W = ' AND p.species=?'; jp.push(sp); }
    let rows;
    if (sort === 'hot') rows = q(`SELECT p.id, ${SCORE_SQL} sc FROM posts p ${J} WHERE ${VISIBLE}${W} ORDER BY sc DESC, p.id DESC LIMIT ? OFFSET ?`).all(s, s, ...jp, PIN_PER + 1, pg * PIN_PER);
    else if (sort === 'follow') rows = q(`SELECT p.id FROM posts p ${J} WHERE ${VISIBLE}${W} AND p.user_id IN (SELECT followee_id FROM follows WHERE follower_id=?) ORDER BY p.id DESC LIMIT ? OFFSET ?`).all(...jp, req.user.id, PIN_PER + 1, pg * PIN_PER);
    else if (sort === 'cert') rows = q(`SELECT p.id FROM posts p ${J} JOIN plants pl ON pl.id=p.plant_id WHERE ${VISIBLE}${W} AND pl.cert_status='ok' AND pl.deleted=0 ORDER BY p.id DESC LIMIT ? OFFSET ?`).all(...jp, PIN_PER + 1, pg * PIN_PER);
    else rows = q(`SELECT p.id FROM posts p ${J} WHERE ${VISIBLE}${W} ORDER BY p.id DESC LIMIT ? OFFSET ?`).all(...jp, PIN_PER + 1, pg * PIN_PER);
    const more = rows.length > PIN_PER;
    const list = cards(rows.slice(0, PIN_PER).map((x) => x.id), req.user);
    res.locals.navFrom = ['f', sort, tk, sp].join(':');   // v35.4 윗글·아랫글: 피드 순서
    const qs = (o) => '?' + Object.entries(Object.assign({ sort, t: tk, s: sp }, o)).filter(([k, v]) => v !== '' && v != null && !(k === 'sort' && v === 'new')).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
    const next = `${req.B}/${qs({ page: pg + 1, frag: 1 })}`;
    // v37.17 페이지 번호 — 전체 개수
    let total;
    if (sort === 'follow') total = q(`SELECT COUNT(*) n FROM posts p ${J} WHERE ${VISIBLE}${W} AND p.user_id IN (SELECT followee_id FROM follows WHERE follower_id=?)`).get(...jp, req.user.id).n;
    else if (sort === 'cert') total = q(`SELECT COUNT(*) n FROM posts p ${J} JOIN plants pl ON pl.id=p.plant_id WHERE ${VISIBLE}${W} AND pl.cert_status='ok' AND pl.deleted=0`).get(...jp).n;
    else total = q(`SELECT COUNT(*) n FROM posts p ${J} WHERE ${VISIBLE}${W}`).get(...jp).n;
    const pager = pagerOf(pg, total, PIN_PER, (n) => (`${req.B}/${qs({ p: n > 1 ? n : '' })}`).replace(/\?$/, ''));
    res.locals.pager = pager;
    if (req.query.frag) return page(res, '_pins', { list, more, next, target: 'feedlist' });
    // 위 칩: 종 (만상·옥선…) + ETC
    const followN = req.user ? (q('SELECT COUNT(*) n FROM follows WHERE follower_id=?').get(req.user.id) || {}).n || 0 : 0;
    const evBand = !tk && !sp && pg === 0 ? eventBand(req) : null;
    let hofBand = null;   // v37.18 명예의 전당 — 피드 첫 화면 맨 위 (종·태그 고르면 안 보임)
    if (!tk && !sp && pg === 0) { try { hofBand = hofCards(hof.band(), req.user); if (hofBand) hofBand.past = hof.hasPast(); } catch (e) { console.warn('[명예의 전당] 띠 실패:', e.message); } }
    page(res, 'feed', { list, more, sort, tk, followN, tkLabel: tk ? tagLabel(tk) : '', sp, spList, spName: sp ? spLabelById(sp === 'etc' ? null : sp, req.lang) : '', next, title: '', evBand, hofBand, tf: tfOf(res.locals.t) });
  });

  // v37.18 명예의 전당 모아보기 — 이번 달 진행 중 + 지난 달들
  r.get('/hof', (req, res) => {
    const lv = hof.live();
    const live = hofCards({ key: lv.key, ...{ y: +lv.key.slice(0, 4), m: +lv.key.slice(5, 7) }, ids: lv.rows.map((x) => x.id), ranks: lv.rows.map((x, i) => i + 1) }, req.user);
    const months = hof.months().map((x) => hofCards(x, req.user)).filter(Boolean);
    page(res, 'hof', { live, liveKey: lv.key, months, title: '명예의 전당' });
  });

  // 글 하나
  // 조회수 — 같은 사람이 같은 날 여러 번 열어도 1번. 글쓴이 본인·검색 로봇·링크 미리보기는 세지 않음
  const viewSeen = new Set(); let viewDay = '';
  const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|kakaotalk-scrap|Slackbot|Twitterbot|WhatsApp|TelegramBot|Discordbot|HeadlessChrome|Lighthouse|curl|wget|python|node-fetch|axios/i;
  function countView(req, p) {
    try {
      const ua = String(req.get('user-agent') || '');
      if (!ua || BOT_UA.test(ua)) return;
      if (req.user && req.user.id === p.user_id) return;
      const day = T.ymd(now());
      if (day !== viewDay) { viewSeen.clear(); viewDay = day; }
      const who = req.user ? 'u' + req.user.id : 'a' + crypto.createHash('sha1').update(String(req.ip || '') + '|' + ua).digest('base64').slice(0, 12);
      const k = p.id + ':' + who;
      if (viewSeen.has(k)) return;
      if (viewSeen.size > 200000) viewSeen.clear();
      viewSeen.add(k);
      q('UPDATE posts SET views=views+1 WHERE id=?').run(p.id);
    } catch (e) { /* 조회수는 실패해도 화면은 그대로 */ }
  }

  // v35.4 (2026-12-07 사장님: 「글에 들어가 댓글 쓰고 아래 글, 윗글 이런 식으로 정주행」 · 시안 A · 들어온 목록 그대로)
  //  from = f:<정렬>:<태그>:<종> (피드) · t:<태그>:<정렬> (태그 화면·글 아래 더 보기) · u:<회원번호> (온실) — 없거나 이상하면 피드 최신순
  function navIds(from, req) {
    const parts = String(from || '').split(':');
    const s = since30(), LIM = 1000;
    try {
      if (parts[0] === 'u') {
        const uid = parseInt(parts[1], 10); if (!uid) return null;
        const own = req.user && req.user.id === uid;
        return q(`SELECT p.id FROM posts p WHERE p.user_id=? AND p.deleted=0 AND p.board='' ${own || req.isAdmin ? '' : 'AND p.hidden=0'} ORDER BY p.id DESC LIMIT ?`).all(uid, LIM).map((x) => x.id);
      }
      if (parts[0] === 'b') {   // 게시판 순서
        const bc = BOARD_NAME[parts[1]] ? parts[1] : '';
        return q(`SELECT p.id FROM posts p WHERE p.deleted=0 AND p.hidden=0 AND p.board<>'' ${bc ? 'AND p.board=?' : ''} ORDER BY p.id DESC LIMIT ?`).all(...(bc ? [bc, LIM] : [LIM])).map((x) => x.id);
      }
      if (parts[0] === 't') {
        const key = resolveTag(T.tagKey(parts[1] || '')); if (!key) return null;
        return (parts[2] === 'hot'
          ? q(`SELECT p.id, ${SCORE_SQL} sc FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE pt.tag_key=? AND ${VISIBLE} ORDER BY sc DESC, p.id DESC LIMIT ?`).all(s, s, key, LIM)
          : q(`SELECT p.id FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE pt.tag_key=? AND ${VISIBLE} ORDER BY p.id DESC LIMIT ?`).all(key, LIM)).map((x) => x.id);
      }
      if (parts[0] === 'f') {
        const sort = ['new', 'hot', 'cert', 'follow'].includes(parts[1]) ? parts[1] : 'new';
        const tk = parts[2] ? resolveTag(T.tagKey(parts[2])) : '';
        const spList = speciesList(), sq = String(parts[3] || '');
        const sp = sq === 'etc' ? 'etc' : (spList.find((x) => String(x.id) === sq) ? parseInt(sq, 10) : '');
        const J = tk ? 'JOIN post_tags pt ON pt.post_id=p.id AND pt.tag_key=?' : '';
        const jp = tk ? [tk] : [];
        let W = '';
        if (sp === 'etc') W = ' AND p.species IS NULL';
        else if (sp) { W = ' AND p.species=?'; jp.push(sp); }
        let rows;
        if (sort === 'hot') rows = q(`SELECT p.id, ${SCORE_SQL} sc FROM posts p ${J} WHERE ${VISIBLE}${W} ORDER BY sc DESC, p.id DESC LIMIT ?`).all(s, s, ...jp, LIM);
        else if (sort === 'follow') rows = req.user ? q(`SELECT p.id FROM posts p ${J} WHERE ${VISIBLE}${W} AND p.user_id IN (SELECT followee_id FROM follows WHERE follower_id=?) ORDER BY p.id DESC LIMIT ?`).all(...jp, req.user.id, LIM) : [];
        else if (sort === 'cert') rows = q(`SELECT p.id FROM posts p ${J} JOIN plants pl ON pl.id=p.plant_id WHERE ${VISIBLE}${W} AND pl.cert_status='ok' AND pl.deleted=0 ORDER BY p.id DESC LIMIT ?`).all(...jp, LIM);
        else rows = q(`SELECT p.id FROM posts p ${J} WHERE ${VISIBLE}${W} ORDER BY p.id DESC LIMIT ?`).all(...jp, LIM);
        return rows.map((x) => x.id);
      }
    } catch (e) { console.warn('[club] 윗글·아랫글 목록 실패:', e.message); }
    return null;
  }
  function postNav(id, from, req) {
    const blk = blockedIds(req.user && req.user.id);
    let ids = navIds(from, req);
    let ctx = from;
    const isBoard = !!(q('SELECT board FROM posts WHERE id=?').get(id) || {}).board;
    if (isBoard && (!ids || ids.indexOf(id) < 0)) { ids = navIds('b:all', req); ctx = 'b:all'; }
    if (!ids || ids.indexOf(id) < 0) {   // 들어온 목록에 없으면 피드 최신순
      ctx = 'f:new::';
      const newer = q(`SELECT p.id, p.user_id FROM posts p WHERE ${VISIBLE} AND p.id>? ORDER BY p.id ASC LIMIT 30`).all(id).filter((x) => !blk.has(x.user_id));
      const older = q(`SELECT p.id, p.user_id FROM posts p WHERE ${VISIBLE} AND p.id<? ORDER BY p.id DESC LIMIT 30`).all(id).filter((x) => !blk.has(x.user_id));
      const pick = (a) => (a[0] ? cards([a[0].id], req.user)[0] : null);
      return { prev: pick(newer), next: pick(older), from: ctx };
    }
    if (blk.size) {
      const owner = new Map(q(`SELECT id, user_id FROM posts WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((x) => [x.id, x.user_id]));
      ids = ids.filter((x) => x === id || !blk.has(owner.get(x)));
    }
    const i = ids.indexOf(id);
    const one = (x) => (x ? cards([x], req.user)[0] || null : null);
    return { prev: one(ids[i - 1]), next: one(ids[i + 1]), from: ctx };
  }

  r.get('/p/:id', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const p = q('SELECT * FROM posts WHERE id=? AND deleted=0').get(id);
    if (!p || (p.hidden && !canSeeHidden(req) && !(req.user && req.user.id === p.user_id))) return res.status(404), page(res, 'msg', { title: '게시물을 찾을 수 없습니다', msg: '삭제되었거나 숨김 처리된 게시물입니다.' });
    if (req.user && isBlocked(req.user.id, p.user_id)) {
      const bu = q('SELECT nick FROM users WHERE id=?').get(p.user_id) || { nick: '' };
      return page(res, 'msg', { title: '차단한 회원의 게시물입니다', msg: req.t('{nick}님을 차단하여 이 게시물이 보이지 않습니다. 차단은 설정 화면에서 해제할 수 있습니다.', { nick: bu.nick }) });
    }
    if (!p.hidden) countView(req, p);
    const [c] = cards([id], req.user);
    const blk = blockedIds(req.user && req.user.id);
    // v36.0 대댓글: 맨 위 댓글 아래에 답글(1단)을 붙여서 보냄 · 지운 댓글도 답글이 남아 있으면 「삭제된 댓글입니다」 자리로
    const all = q(`SELECT c.*, u.nick, u.ark_no, u.avatar, tu.nick to_nick FROM comments c LEFT JOIN users u ON u.id=c.user_id LEFT JOIN users tu ON tu.id=c.to_user_id
                   WHERE c.post_id=? ${req.isAdmin ? '' : 'AND c.hidden=0'} ORDER BY c.id`).all(id).filter((x) => !blk.has(x.user_id));
    const live = all.filter((x) => !x.deleted);
    // v37.8 댓글 좋아요 (2026-12-09 사장님: 「댓글에 좋아요를 누를 수 있게」)
    {
      const ln = new Map(q('SELECT cl.comment_id id, COUNT(*) n FROM comment_likes cl JOIN comments c ON c.id=cl.comment_id WHERE c.post_id=? GROUP BY cl.comment_id').all(id).map((x) => [x.id, x.n]));
      const mineL = req.user ? new Set(q('SELECT cl.comment_id id FROM comment_likes cl JOIN comments c ON c.id=cl.comment_id WHERE c.post_id=? AND cl.user_id=?').all(id, req.user.id).map((x) => x.id)) : new Set();
      for (const x of live) { x.likes = ln.get(x.id) || 0; x.liked = mineL.has(x.id); }
    }
    const ws = live.map((x) => ({ id: x.user_id, ref: x }));
    withTiers(ws).forEach((w) => { w.ref.tier = w.tier; w.ref.op = w.op; w.ref.breeder = w.breeder; });
    const kids = new Map();
    for (const x of live) if (x.parent_id) { if (!kids.has(x.parent_id)) kids.set(x.parent_id, []); kids.get(x.parent_id).push(x); }
    const tops = all.filter((x) => !x.parent_id && (!x.deleted || kids.has(x.id))).map((x) => Object.assign(x, { replies: kids.get(x.id) || [] }));
    const shown = new Set(tops.map((x) => x.id));
    for (const x of live) if (x.parent_id && !shown.has(x.parent_id)) { tops.push(Object.assign(x, { replies: [], orphan: true })); }   // 맨 위 댓글이 숨김·차단으로 안 보이면 답글을 그냥 댓글처럼
    tops.sort((a, b) => a.id - b.id);
    const cmts = live;   // 개수·옛 화면용
    const pins = req.isAdmin ? c.tags.map((t) => ({ key: t.key, label: t.label, pinned: (q('SELECT pinned_post FROM tags WHERE key=?').get(t.key) || {}).pinned_post === id })) : [];
    const base = `${req.protocol}://${req.get('host')}`;
    // 아래에 같은 품종 사진 더 (핀터레스트의 「비슷한 사진」)
    let moreTag = null, moreList = [];
    if (c.tags.length) {
      moreTag = c.tags[0];
      const ids = q(`SELECT p.id FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE pt.tag_key=? AND p.id<>? AND ${VISIBLE}
                     AND EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id) ORDER BY p.id DESC LIMIT 12`).all(moreTag.key, id).map((x) => x.id);
      moreList = cards(ids, req.user);
    }
    c.speciesLabel = spLabelById(c.species, req.lang);
    c.board = p.board || ''; c.btitle = p.title || ''; c.catName = BOARD_NAME[p.board] || ''; c.rich = p.board ? (p.rich || '') : ''; c.mine = !!(req.user && req.user.id === p.user_id);
    // 성장일기: 이 글의 태그마다 같은 사람 기록이 2개 이상이면 붙인다 (기록 많은 태그 먼저, 최대 2개)
    const diaries = c.photos.length ? c.tags.map((tg) => {
      const entries = diaryOf(p.user_id, tg.key, req.user, { plantId: p.plant_id || 0, admin: req.isAdmin });
      return { key: tg.key, label: tg.label, entries, cur: entries.findIndex((e) => e.id === id) };
    }).filter((d) => d.entries.length >= 2 && d.cur >= 0).sort((a, b) => b.entries.length - a.entries.length).slice(0, 2) : [];
    const followingAuthor = !!(req.user && q('SELECT 1 FROM follows WHERE follower_id=? AND followee_id=?').get(req.user.id, p.user_id));
    const nav = postNav(id, req.query.from, req);
    res.locals.navFrom = nav.from;   // 윗글·아랫글로 넘어가도 같은 목록 순서 그대로
    const blurHold = !!(req.user && req.user.id === p.user_id && p.blur === 1 && ev.cfg().on);   // v37.14
    let hofWins = []; try { hofWins = p.board ? [] : hof.winsOfPost(id); } catch (e) { /* 없으면 안 보임 */ }   // v37.18
    page(res, 'post', { blurHold, hofWins, c, cmts, tops, pins, moreTag, moreList, diaries, followingAuthor, nav, spList: speciesList(), ogImage: c.photos[0] ? `${base}${req.B}/media/${c.photos[0].file}` : '',
      title: req.t('{nick}님의 사진', { nick: c.user.nick }), rawTitle: true });
  });

  // 글쓰기
  r.get('/write', async (req, res) => {
    if (!req.user) return loginRedirect(req, res);
    await arkData(1500);
    const plants = q('SELECT * FROM plants WHERE user_id=? AND deleted=0 ORDER BY id DESC').all(req.user.id);
    const popular = q(`SELECT t.key, t.label, COUNT(*) n FROM post_tags pt JOIN tags t ON t.key=pt.tag_key JOIN posts p ON p.id=pt.post_id
                       WHERE ${VISIBLE} AND t.merged_into='' GROUP BY t.key ORDER BY n DESC LIMIT 10`).all();
    if (popular.length < 6) for (const [k, v] of ark.official) { if (popular.length >= 10) break; if (!popular.some((x) => x.key === k)) popular.push({ key: k, label: v.name, n: 0 }); }
    let edit = null;
    if (req.query.edit) {
      edit = q('SELECT * FROM posts WHERE id=? AND user_id=? AND deleted=0').get(parseInt(req.query.edit, 10), req.user.id);
      if (edit) edit.photos = q('SELECT * FROM photos WHERE post_id=? ORDER BY ord').all(edit.id);
      if (edit) {   // v34.9 태그 칸: 내용 속 #태그(띄어 쓴 것 포함) → [{key, word, raws}]
        const by = new Map();
        for (const sp of T.hashSpans(edit.body)) {
          if (!sp.key || sp.num) continue;
          const k = resolveTag(sp.key), raw = String(edit.body).slice(sp.start, sp.end);
          if (!by.has(k)) by.set(k, { key: k, word: T.tagWord(tagLabel(k)), raws: [] });
          if (!by.get(k).raws.includes(raw)) by.get(k).raws.push(raw);
        }
        edit.tagList = [...by.values()].slice(0, 10);
      }
    }
    const preTag = req.query.tag ? T.tagWord(tagLabel(T.tagKey(req.query.tag))) : '';
    const spMap = {};
    for (const t of q('SELECT key, species FROM tags WHERE species IS NOT NULL').all()) spMap[t.key] = t.species;
    for (const t of q("SELECT key, merged_into FROM tags WHERE merged_into<>''").all()) { const to = resolveTag(t.key); if (spMap[to]) spMap[t.key] = spMap[to]; }
    const board = edit ? (edit.board || '') : (BOARD_NAME[req.query.board] ? req.query.board : (req.query.board ? 'free' : ''));
    page(res, 'write', { tab: 'write', srcDay: PACE.srcDay, board, boards: BOARDS, plants, popular, spList: speciesList(), spMap, pick: parseInt(req.query.plant, 10) || (edit ? edit.plant_id : 0), preTag, edit, title: edit ? '게시물 수정' : '사진 등록' });
  });

  // v35.8 게시판 목록 (/board?c=free|qna|info|share)
  r.get('/board', (req, res) => {
    const c = BOARD_NAME[req.query.c] ? req.query.c : '';
    const pg = pageOf(req);
    const blk = blockedIds(req.user && req.user.id);
    const rows = q(`SELECT p.id, p.user_id, p.board, p.title, p.body, p.created_at, u.nick,
                      (SELECT COUNT(*) FROM comments m WHERE m.post_id=p.id AND m.deleted=0 AND m.hidden=0) cm,
                      (SELECT COUNT(*) FROM likes l WHERE l.post_id=p.id) lk,
                      (SELECT COUNT(*) FROM photos ph WHERE ph.post_id=p.id) phn
                    FROM posts p JOIN users u ON u.id=p.user_id
                    WHERE p.deleted=0 AND p.hidden=0 AND p.board<>'' ${c ? 'AND p.board=?' : ''}
                    ORDER BY p.id DESC LIMIT ? OFFSET ?`).all(...(c ? [c, 31, pg * 30] : [31, pg * 30])).filter((x) => !blk.has(x.user_id));
    const more = rows.length > 30;
    const list = rows.slice(0, 30).map((x) => ({ ...x, catName: BOARD_NAME[x.board] || '', breeder: breederOf(x.user_id) }));
    res.locals.navFrom = 'b:' + (c || 'all');
    const next = `${req.B}/board?${c ? 'c=' + c + '&' : ''}page=${pg + 1}&frag=1`;
    // v37.17 페이지 번호
    const bl = [...blk];
    const total = q(`SELECT COUNT(*) n FROM posts p WHERE p.deleted=0 AND p.hidden=0 AND p.board<>'' ${c ? 'AND p.board=?' : ''} ${bl.length ? `AND p.user_id NOT IN (${bl.map(() => '?').join(',')})` : ''}`).get(...(c ? [c] : []), ...bl).n;
    res.locals.pager = pagerOf(pg, total, 30, (n) => urlQ(`${req.B}/board`, { c, p: n > 1 ? n : '' }));
    if (req.query.frag) return page(res, '_brows', { list, more, next });
    page(res, 'board', { list, more, next, cat: c, boards: BOARDS, title: '게시판' });
  });

  // 태그 페이지
  r.get('/t/:key', async (req, res) => {
    await arkData(1500);
    const raw = T.tagKey(req.params.key);
    if (!raw) return res.redirect(req.B + '/dex');
    const key = resolveTag(raw);
    if (key !== raw) return res.redirect(req.B + '/t/' + encodeURIComponent(key));
    const sort = req.query.sort === 'hot' ? 'hot' : 'new';
    const pg = pageOf(req);
    const s = since30();
    const n = (q(`SELECT COUNT(*) n FROM post_tags pt JOIN posts p ON p.id=pt.post_id WHERE pt.tag_key=? AND ${VISIBLE}`).get(key) || {}).n || 0;
    res.locals.pager = pagerOf(pg, n, 30, (k) => urlQ(`${req.B}/t/${encodeURIComponent(key)}`, { sort: sort === 'hot' ? 'hot' : '', p: k > 1 ? k : '' }));   // v37.17
    const rows = sort === 'hot'
      ? q(`SELECT p.id, ${SCORE_SQL} sc FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE pt.tag_key=? AND ${VISIBLE} ORDER BY sc DESC, p.id DESC LIMIT ? OFFSET ?`).all(s, s, key, 30 + 1, pg * 30)
      : q(`SELECT p.id FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE pt.tag_key=? AND ${VISIBLE} ORDER BY p.id DESC LIMIT ? OFFSET ?`).all(key, 30 + 1, pg * 30);
    const more = rows.length > 30;
    const list = cards(rows.slice(0, 30).map((x) => x.id), req.user);
    res.locals.navFrom = ['t', key, sort].join(':');   // v35.4 윗글·아랫글: 이 태그 안 순서
    const rep = tagRep(key);
    const repCard = rep ? cards([rep.id], req.user)[0] : null;
    const official = ark.official.get(key) || null;
    const certN = (q(`SELECT COUNT(DISTINCT pl.id) n FROM plants pl WHERE pl.tag_key=? AND pl.cert_status='ok' AND pl.deleted=0`).get(key) || {}).n || 0;
    const growers = (q(`SELECT COUNT(DISTINCT p.user_id) n FROM posts p JOIN post_tags pt ON pt.post_id=p.id WHERE pt.tag_key=? AND ${VISIBLE}`).get(key) || {}).n || 0;
    const label = tagLabel(key);
    if (req.query.frag) return page(res, '_pins', { list, more, target: 'gridlist', next: `${req.B}/t/${encodeURIComponent(key)}?sort=${sort}&page=${pg + 1}&frag=1` });
    const tagSp = (q('SELECT species FROM tags WHERE key=?').get(key) || {}).species || null;
    const shopOff = !!(q('SELECT shop_off FROM tags WHERE key=?').get(key) || {}).shop_off;
    const forSale = shop.enabled && !shopOff ? shop.match(key) : { list: [], n: 0 };
    forSale.list.forEach((x) => { x.url = shop.link(x.no); });
    page(res, 'tag', { key, label, forSale, word: T.tagWord(label), n, list, more, sort, rep, repCard, official, certN, growers, tagSp, tagSpName: tagSp ? spLabelById(tagSp, req.lang) : '',
      next: `${req.B}/t/${encodeURIComponent(key)}?sort=${sort}&page=${pg + 1}&frag=1`, title: '#' + T.tagWord(label), rawTitle: true });
  });

  // 품종 도감
  r.get('/dex', async (req, res) => {
    await arkData(2500);
    const qq = T.tagKey(req.query.q || '');
    const sort = req.query.sort === 'abc' ? 'abc' : 'many';
    let tags = allTagReps();
    const repIds = tags.map((t) => t.pid);
    const repCards = new Map(cards(repIds, req.user).map((c) => [c.id, c]));
    const have = new Set(tags.map((t) => t.key));
    // (방주 등재 품종을 따로 앞세우지 않는다 — 일반 손님에게 방주를 강조하지 않기로 함)
    tags = tags.map((t) => ({ ...t, rep: repCards.get(t.pid) }));
    const match = (x) => !qq || x.key.includes(qq);
    const sorter = sort === 'abc' ? (a, b) => String(a.label).localeCompare(String(b.label), 'ko') : (a, b) => (b.n - a.n) || String(a.label).localeCompare(String(b.label), 'ko');
    page(res, 'dex', { tags: tags.filter(match).sort(sorter), qtext: req.query.q || '', sort, totalTags: have.size, title: '품종 도감' });
  });

  // 내 온실 / 회원 온실
  // 닉네임을 바꾼 회원: 예전 주소로 들어오면 지금 주소로 넘긴다 (뒤에 붙은 /d/품종 · ?page 그대로)
  function oldNickRedirect(req, res) {
    const k = String(req.params.nick || '').toLowerCase();
    const h = q('SELECT u.nick FROM nick_history h JOIN users u ON u.id=h.user_id WHERE h.old_key=?').get(k);
    if (!h) return false;
    const rest = req.path.replace(/^\/u\/[^/]+/, '');
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    res.redirect(301, `${req.B}/u/${encodeURIComponent(h.nick)}${rest}${qs}`);
    return true;
  }

  r.get('/me', (req, res) => {
    if (!req.user) return loginRedirect(req, res);
    res.redirect(req.B + '/u/' + encodeURIComponent(req.user.nick));
  });
  r.get('/u/:nick', (req, res) => {
    const u = q('SELECT * FROM users WHERE nick_key=?').get(String(req.params.nick || '').toLowerCase());
    if (!u && oldNickRedirect(req, res)) return;
    if (!u) return res.status(404), page(res, 'msg', { title: '회원을 찾을 수 없습니다', msg: '닉네임을 다시 확인해 주세요.' });
    const own = !!(req.user && req.user.id === u.id);
    const plants = q(`SELECT pl.*, (SELECT COUNT(*) FROM posts p WHERE p.plant_id=pl.id AND ${VISIBLE}) n,
                        (SELECT MAX(p.created_at) FROM posts p WHERE p.plant_id=pl.id AND ${VISIBLE}) last_at,
                        (SELECT ph.thumb FROM photos ph JOIN posts p ON p.id=ph.post_id WHERE p.plant_id=pl.id AND ${VISIBLE} ORDER BY p.id DESC, ph.ord LIMIT 1) cover
                      FROM plants pl WHERE pl.user_id=? AND pl.deleted=0 ORDER BY (pl.cert_status='ok') DESC, last_at DESC, pl.id DESC`).all(u.id);
    const pg = pageOf(req);
    const rows = q(`SELECT p.id FROM posts p WHERE p.user_id=? AND p.deleted=0 AND p.board='' ${own || req.isAdmin ? '' : 'AND p.hidden=0'} ORDER BY p.id DESC LIMIT ? OFFSET ?`).all(u.id, 31, pg * 30);
    const uTotal = q(`SELECT COUNT(*) n FROM posts p WHERE p.user_id=? AND p.deleted=0 AND p.board='' ${own || req.isAdmin ? '' : 'AND p.hidden=0'}`).get(u.id).n;   // v37.17
    res.locals.pager = pagerOf(pg, uTotal, 30, (n) => urlQ(`${req.B}/u/${encodeURIComponent(u.nick)}`, { p: n > 1 ? n : '' }));
    res.locals.navFrom = 'u:' + u.id;   // v35.4 윗글·아랫글: 이 회원 글 순서
    const list = cards(rows.slice(0, 30).map((x) => x.id), req.user);
    const more = rows.length > 30;
    const next = `${req.B}/u/${encodeURIComponent(u.nick)}?page=${pg + 1}&frag=1`;
    if (req.query.frag) return page(res, '_pins', { list, more, next, target: 'gridlist' });
    const stats = {
      posts: (q('SELECT COUNT(*) n FROM posts WHERE user_id=? AND hidden=0 AND deleted=0').get(u.id) || {}).n || 0,
      hearts: (q('SELECT COUNT(*) n FROM likes l JOIN posts p ON p.id=l.post_id WHERE p.user_id=? AND l.user_id<>p.user_id AND p.deleted=0').get(u.id) || {}).n || 0,
    };
    withTiers([u]);
    // v37.5 프로필 숫자(전체)와 이벤트 순위 숫자(인정된 것만)가 다른 이유를 바로 보이게
    let evInfo = null;
    try {
      const evc = ev.cfg();
      if (evc.on && evc.start) {
        const est = ev.state();
        if (est.phase !== 'soon') {
          const row = est.rows.find((x) => x.userId === u.id) || null;
          evInfo = { title: evc.title, row, startYmd: ev.kstYmd(evc.start), phase: est.phase, bk: own || req.isAdmin ? ev.breakdown(u.id) : null };
        }
      }
    } catch (e) { evInfo = null; }
    const vis = own || req.isAdmin ? 'p.deleted=0' : VISIBLE;
    const diaries = q(`SELECT pt.tag_key key, t.label, COUNT(*) n, MIN(p.created_at) first_at, MAX(p.created_at) last_at, MAX(p.id) last_id
                       FROM posts p JOIN post_tags pt ON pt.post_id=p.id JOIN tags t ON t.key=pt.tag_key
                       WHERE p.user_id=? AND ${vis} AND EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id)
                       GROUP BY pt.tag_key HAVING n>=2 ORDER BY last_at DESC LIMIT 40`).all(u.id);
    for (const d of diaries) {
      d.cover = (q('SELECT thumb FROM photos WHERE post_id=? ORDER BY ord LIMIT 1').get(d.last_id) || {}).thumb || '';
      d.days = Math.floor((dayStart(d.last_at) - dayStart(d.first_at)) / DAY);
    }
    const nickNext = own ? nickNextAt(u) : 0;
    const fol = followCounts(u.id);
    const iFollow = !!(req.user && !own && q('SELECT 1 FROM follows WHERE follower_id=? AND followee_id=?').get(req.user.id, u.id));
    const iBlock = !!(req.user && !own && isBlocked(req.user.id, u.id));
    let hofWins = []; try { hofWins = hof.winsOfUser(u.id); } catch (e) { /* 없으면 안 보임 */ }   // v37.18
    page(res, 'user', { hofWins, evInfo, tfE: tfOf(res.locals.t), u, own, plants, list, more, next, stats, TIERS, diaries, fol, iFollow, iBlock, nickLocked: nickNext > now(), nickNextDate: nickNext ? T.ymd(nickNext) : '',
      title: own ? '내 온실' : req.t('{nick}님의 온실', { nick: u.nick }), rawTitle: !own });
  });

  // 성장일기 전체 — 한 사람 · 한 품종 · 날짜순 타임라인
  r.get('/u/:nick/d/:key', async (req, res) => {
    const u = q('SELECT * FROM users WHERE nick_key=?').get(String(req.params.nick || '').toLowerCase());
    if (!u && oldNickRedirect(req, res)) return;
    if (!u) return res.status(404), page(res, 'msg', { title: '회원을 찾을 수 없습니다', msg: '닉네임을 다시 확인해 주세요.' });
    const key = resolveTag(T.tagKey(req.params.key));
    if (!key) return res.status(404), page(res, 'msg', { title: '페이지가 없습니다', msg: '주소를 다시 확인해 주세요.' });
    if (key !== T.tagKey(req.params.key)) return res.redirect(301, `${req.B}/u/${encodeURIComponent(u.nick)}/d/${encodeURIComponent(key)}`);
    await arkData(1500);
    const label = tagLabel(key);
    const entries = diaryOf(u.id, key, req.user, { admin: req.isAdmin });
    if (!entries.length) return res.status(404), page(res, 'msg', { title: '아직 기록이 없습니다', msg: '이 품종으로 등록된 사진이 없습니다.' });
    const order = req.query.order === 'new' ? 'new' : 'old';
    withTiers([u]);
    const own = !!(req.user && req.user.id === u.id);
    // 카드에 넣는 짧은 글: #품종(띄어 쓴 「#미카엘의 심장」 까지) 빼고 16자, 낱말 중간에서 안 자름
    const noteOf = (body) => {
      const s0 = String(body || ''); let txt = '', last = 0;
      for (const sp of T.hashSpans(s0)) { txt += s0.slice(last, sp.start) + ' '; last = sp.end; }
      txt = (txt + s0.slice(last)).replace(/\s+/g, ' ').trim();
      if (txt.length <= 16) return txt;
      const cut = txt.slice(0, 16); const sp = cut.lastIndexOf(' ');
      return (sp >= 8 ? cut.slice(0, sp) : cut) + '…';
    };
    // 🎬 공유 카드 (본인만): 사진·날짜·D+ · 짧은 글 — 폰에서 그림으로 만든다
    let card = null;
    if (own && entries.length >= 2) {
      const pickIdx = (n, k) => { if (n <= k) return [...Array(n).keys()]; const out = []; for (let i = 0; i < k; i++) out.push(Math.round(i * (n - 1) / (k - 1))); return [...new Set(out)]; };
      const ent = (e) => ({ src: `${req.B}/media/${e.photos[0].file}`, day: e.day, date: T.ymd(e.created_at), note: noteOf(e.body) });
      const url = `${clubOrigin(req)}/u/${encodeURIComponent(u.nick)}/d/${encodeURIComponent(key)}`;
      card = { nick: u.nick, tag: T.tagWord(label), span: entries[entries.length - 1].day, total: entries.length,
        first: ent(entries[0]), last: ent(entries[entries.length - 1]), tl: pickIdx(entries.length, 4).map((i) => ent(entries[i])),
        url, host: url.replace(/^https?:\/\//, '').split('/')[0], qr: `${req.B}/qr.svg?u=${encodeURIComponent(url)}`,
        L: { days: req.t('{n}일 성장일기', { n: entries[entries.length - 1].day }), change: req.t('{n}일의 변화', { n: entries[entries.length - 1].day }),
          after: req.t('▼ {n}일 뒤', { n: entries[entries.length - 1].day }), count: req.t('기록 {n}개', { n: entries.length }),
          foot: req.t('사진으로 보는 하월시아 성장 기록'), club: req.t('하월시아 클럽'), diary: req.t('성장일기') } };
    }
    page(res, 'diary', { u, own, card, key, label, word: T.tagWord(label), entries: order === 'new' ? entries.slice().reverse() : entries, total: entries.length,
      span: entries[entries.length - 1].day, first: entries[0], last: entries[entries.length - 1], order,
      ogImage: entries[entries.length - 1].photos[0] ? `${req.protocol}://${req.get('host')}${req.B}/media/${entries[entries.length - 1].photos[0].file}` : '',
      title: req.t('{nick}님의 #{tag} 성장일기', { nick: u.nick, tag: T.tagWord(label) }), rawTitle: true });
  });

  // 식물 하나 (성장 기록 + 족보)
  r.get('/plant/:id', (req, res) => {
    const pl = q('SELECT * FROM plants WHERE id=? AND deleted=0').get(parseInt(req.params.id, 10));
    if (!pl) return res.status(404), page(res, 'msg', { title: '식물을 찾을 수 없습니다', msg: '삭제된 식물입니다.' });
    const u = q('SELECT * FROM users WHERE id=?').get(pl.user_id);
    const own = !!(req.user && req.user.id === pl.user_id);
    const rows = q(`SELECT p.id FROM posts p WHERE p.plant_id=? AND p.deleted=0 ${own || req.isAdmin ? '' : 'AND p.hidden=0'} ORDER BY p.created_at ASC`).all(pl.id);
    const list = cards(rows.map((x) => x.id), req.user);
    let info = null; try { info = pl.cert_info ? JSON.parse(pl.cert_info) : null; } catch (e) {}
    page(res, 'plant', { pl, u, own, list, info, tagWordStr: pl.tag_key ? T.tagWord(tagLabel(pl.tag_key)) : '', title: pl.name, rawTitle: true });
  });

  // 🛡 방주 안내방 (클럽 안 화면 — 버튼을 누를 때만 방주 사이트로)
  r.get('/ark', async (req, res) => {
    await arkData(1500);
    let mine = [];
    if (req.user) {
      withTiers([req.user]);
      mine = q(`SELECT pl.*, (SELECT ph.thumb FROM photos ph JOIN posts p ON p.id=ph.post_id WHERE p.plant_id=pl.id AND ${VISIBLE} ORDER BY p.id DESC, ph.ord LIMIT 1) cover
                FROM plants pl WHERE pl.user_id=? AND pl.deleted=0 AND pl.cert_status IN ('ok','pending') ORDER BY pl.cert_status='ok' DESC, pl.id DESC`).all(req.user.id);
    }
    const certTotal = (q("SELECT COUNT(*) n FROM plants WHERE cert_status='ok' AND deleted=0").get() || {}).n || 0;
    // 사진: 클럽에 그 품종 게시물이 있으면 그 사진, 없으면 방주 갤러리(운영자가 올린 사진) — 2026-11-22
    const arkPhoto = (u) => { u = String(u || '').trim(); if (!u) return ''; return u.startsWith('/') ? ARK_URL + u : u; };
    const official = [...ark.official.entries()].map(([k, v]) => {
      const rep = tagRep(resolveTag(k));
      const c = rep ? cards([rep.id], req.user)[0] : null;
      return { key: k, name: v.name, maker: v.maker, thumb: c && c.photos[0] ? c.photos[0].thumb : '', photo: arkPhoto(v.photo) };
    });
    page(res, 'ark', { mine, certTotal, official, TIERS, title: '방주' });
  });

  // 등급 안내
  r.get('/levels', (req, res) => {
    if (req.user) withTiers([req.user]);
    page(res, 'levels', { TIERS, BREEDER, title: '클럽 등급' });
  });

  // 로그인
  r.get('/login', (req, res) => {
    const next = String(req.query.next || '');
    const k = readKakao(req.query.k) ? String(req.query.k) : '';
    // v37.0 LINE·구글로 처음 온 분: 가입 표(s) + 어떤 방법(via) + 닉네임 추천(nm) → 바로 닉네임 칸
    const sTok = readSignup(req.query.s) ? String(req.query.s) : '';
    const via = sTok ? (['line', 'google'].includes(String(req.query.via)) ? String(req.query.via) : '') : '';
    page(res, 'login', { next: next.startsWith('/') && !next.startsWith('//') ? next : (req.B + '/'), defCountry: I18N.DEF_COUNTRY[req.lang] || '', title: '로그인',
      kakaoTok: k, kerr: String(req.query.kerr || ''), oerr: String(req.query.oerr || ''), sTok, via, nmHint: sTok ? T.checkNick(String(req.query.nm || '')).nick || '' : '' });
  });
  r.post('/logout', (req, res) => {
    if (req.sess) q('DELETE FROM sessions WHERE token=?').run(req.sess.token);
    setCookie(req, res, 'x', 0);
    res.redirect(req.B + '/');
  });

  // 홈 화면 설치
  r.get('/manifest.webmanifest', (req, res) => {
    res.type('application/manifest+json').send(JSON.stringify({
      name: '하월시아 클럽 · by Jiyang', short_name: '하월시아 클럽',
      id: req.B + '/', description: '하월시아 사진 커뮤니티 — 내 식물 사진·성장일기·품종 도감 (by 지양하월시아)',
      categories: ['lifestyle', 'social'],
      start_url: req.B + '/', scope: req.B + '/', display: 'standalone',
      background_color: '#F5F1E6', theme_color: '#1F4129', lang: 'ko',
      // 앱 아이콘 = 방주 갤러리 루미너스 사진 (사장님 2026-12-05 A안). 사진이 가장자리까지 꽉 차서 maskable 로 그대로 씀
      // monochrome = 안드로이드 알림줄 작은 아이콘 (흰색 하월시아 모양, 바탕 투명)
      icons: [
        { src: req.B + '/static/icon-app-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: req.B + '/static/icon-app-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: req.B + '/static/icon-app-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        { src: req.B + '/static/icon-badge-96.png', sizes: '96x96', type: 'image/png', purpose: 'monochrome' },
      ],
    }));
  });
  // 안드로이드 앱(TWA) 확인 파일: https://club.haworthia.co.kr/.well-known/assetlinks.json
  //  Railway 변수 CLUB_TWA_PACKAGE (앱 패키지 이름) + CLUB_TWA_SHA256 (Play Console 「앱 서명」의 SHA-256, 여러 개면 쉼표)
  r.get('/.well-known/assetlinks.json', (req, res) => {
    const pkg = String(process.env.CLUB_TWA_PACKAGE || '').trim();
    const fps = String(process.env.CLUB_TWA_SHA256 || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
    if (!pkg || !fps.length) return res.status(404).json([]);
    res.json([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: fps } }]);
  });
  r.get('/sw.js', (req, res) => {
    res.type('application/javascript').set('Cache-Control', 'no-cache').send(
`// 하월시아 클럽 — 화면이 끊겨도 마지막으로 본 화면을 보여주는 정도만 한다
const C='club-${VERSION}';
self.addEventListener('install',e=>{self.skipWaiting();});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
// 폰 알림 (v29)
self.addEventListener('push',e=>{
  let d={}; try{d=e.data?e.data.json():{};}catch(x){d={title:'Haworthia Club',body:e.data?e.data.text():''};}
  const url=new URL(d.url||'noti',self.registration.scope).href;
  const jobs=[self.registration.showNotification(d.title||'Haworthia Club',{body:d.body||'',icon:'${req.B}/static/icon-app-192.png',badge:'${req.B}/static/icon-badge-96.png',tag:d.tag||undefined,data:{url}})];
  if(typeof d.badge==='number'&&self.navigator&&self.navigator.setAppBadge){jobs.push((d.badge?self.navigator.setAppBadge(d.badge):self.navigator.clearAppBadge()).catch(()=>{}));}
  e.waitUntil(Promise.all(jobs));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const url=(e.notification.data&&e.notification.data.url)||self.registration.scope;
  e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{
    for(const c of cs){ if(c.url.startsWith(self.registration.scope)&&'focus' in c){ return c.focus().then(w=>(w||c).navigate?(w||c).navigate(url):null).catch(()=>clients.openWindow(url)); } }
    return clients.openWindow(url);
  }));
});
self.addEventListener('fetch',e=>{
  const r=e.request; if(r.method!=='GET')return;
  const u=new URL(r.url); if(u.origin!==location.origin)return;
  if(u.pathname.includes('/media/')||u.pathname.includes('/static/')){
    e.respondWith(caches.open(C).then(c=>c.match(r).then(h=>h||fetch(r).then(res=>{if(res.ok)c.put(r,res.clone());return res;}))));return;
  }
  if(r.mode==='navigate'){
    e.respondWith(fetch(r).then(res=>{const cp=res.clone();caches.open(C).then(c=>c.put(r,cp));return res;}).catch(()=>caches.match(r).then(h=>h||new Response('<meta charset=utf-8><p style="font:16px sans-serif;padding:40px">인터넷 연결을 확인해 주세요.</p>',{headers:{'Content-Type':'text/html; charset=utf-8'}}))));
  }
});`);
  });

  // =============================================================
  // 문자 인증 가입·로그인
  // =============================================================
  const hashCode = (phone, code) => crypto.createHmac('sha256', SECRET).update('club-sms:' + phone + ':' + code).digest('hex');
  // 가입 표 (20분, 서명) — v37.0 이메일·LINE·구글 열쇠에 「.」 「:」 이 있어 base64 로 감쌈
  //  열쇠 모양: 010… (한국 휴대폰) · +나라번호… (해외 휴대폰) · em:주소 (이메일) · line:… (LINE) · gg:… (구글)
  const signupToken = (phone) => {
    const exp = now() + 20 * 60 * 1000;
    const sig = crypto.createHmac('sha256', SECRET).update('club-signup:' + phone + ':' + exp).digest('hex').slice(0, 24);
    return `${Buffer.from(phone, 'utf8').toString('base64url')}.${exp}.${sig}`;
  };
  const readSignup = (tok) => {
    const [p64, exp, sig] = String(tok || '').split('.');
    if (!p64 || !exp || !sig || now() > +exp) return '';
    let phone = ''; try { phone = Buffer.from(p64, 'base64url').toString('utf8'); } catch (e) { return ''; }
    const want = crypto.createHmac('sha256', SECRET).update('club-signup:' + phone + ':' + exp).digest('hex').slice(0, 24);
    return sig.length === 24 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? phone : '';
  };
  // 로그인 열쇠 → 어떤 방법인지 (휴대폰 열쇠가 아닌 회원은 방주 명부 대조·문자 안내를 하지 않음)
  const keyKind = (k) => { k = String(k || ''); return k.startsWith('em:') ? 'email' : k.startsWith('line:') ? 'line' : k.startsWith('gg:') ? 'google' : k.startsWith('+') ? 'intl' : 'kr'; };
  // 카카오 회원번호를 휴대폰 확인 전까지 잠깐 들고 다니는 표 (20분, 서명)
  const KAKAO = {
    key: () => process.env.CLUB_KAKAO_REST_KEY || '', secret: () => process.env.CLUB_KAKAO_SECRET || '',
    auth: () => (process.env.CLUB_KAKAO_AUTH || 'https://kauth.kakao.com').replace(/\/$/, ''),
    api: () => (process.env.CLUB_KAKAO_API || 'https://kapi.kakao.com').replace(/\/$/, ''),
  };
  function kakaoOn() { return !!KAKAO.key(); }
  const kakaoToken = (kid) => {
    const exp = now() + 20 * 60 * 1000;
    const sig = crypto.createHmac('sha256', SECRET).update('club-kakao:' + kid + ':' + exp).digest('hex').slice(0, 24);
    return `${kid}.${exp}.${sig}`;
  };
  const readKakao = (tok) => {
    const [kid, exp, sig] = String(tok || '').split('.');
    if (!/^\d{1,20}$/.test(kid || '') || !exp || !sig || now() > +exp) return '';
    const want = crypto.createHmac('sha256', SECRET).update('club-kakao:' + kid + ':' + exp).digest('hex').slice(0, 24);
    return sig.length === 24 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? kid : '';
  };
  const smsReady = () => !!(process.env.SOLAPI_API_KEY && process.env.SOLAPI_API_SECRET && process.env.SENDER_PHONE && messaging.sendText);

  // 나라 + 번호 → 저장 열쇠 (한국 = 010…, 해외 = +나라번호 + 번호) · 보낼 번호 · 나라번호
  const CC = new Set(I18N.COUNTRIES.map((c) => c.code));
  function phoneOf(body) {
    // v37.0 이메일로 받기 — { email } 이 오면 열쇠 em:주소
    if (body.email != null && String(body.email).trim()) { const e = mailer.normEmail(body.email); return e ? { key: 'em:' + e, to: e, email: true } : null; }
    const cc = String(body.country || '82').replace(/\D/g, '') || '82';
    const raw = String(body.phone || '');
    if (raw.trim().startsWith('+')) {
      // +82 10… 처럼 나라번호까지 쓴 경우
      const d = T.digits(raw);
      if (d.startsWith('82')) return phoneOf({ country: '82', phone: '0' + d.slice(2).replace(/^0/, '') });
      for (const c of [...CC].sort((a, b) => b.length - a.length)) if (d.startsWith(c)) return phoneOf({ country: c, phone: d.slice(c.length) });
      return null;
    }
    if (cc === '82') { const k = T.normPhone(raw); return k ? { key: k, to: k, country: '82', intl: false } : null; }
    if (!CC.has(cc)) return null;
    const nat = T.digits(raw).replace(/^0+/, '');
    if (nat.length < 6 || nat.length > 14) return null;
    return { key: '+' + cc + nat, to: nat, country: cc, intl: true };
  }
  // v37.12 구글 Play 심사 전용 번호 (2026-12-17 사장님 A안)
  //  · Railway 변수 CLUB_REVIEW_PHONE (예: +447700900123 — 영국 드라마용 예약 번호, 실제 사람에게 배정되지 않음)
  //    + CLUB_REVIEW_CODE (숫자 6자리). 둘 다 있어야 켜짐
  //  · 이 번호만 문자를 보내지 않고 고정 인증번호로 통과 (구글 요구: 다시 쓸 수 있고 만료되지 않는 로그인 정보)
  //  · 1분 1회 · 1시간 5회 · 5번 틀리면 차단 같은 보호 장치는 그대로
  function reviewKey() {
    const raw = String(process.env.CLUB_REVIEW_PHONE || '').trim();
    const code = String(process.env.CLUB_REVIEW_CODE || '').trim();
    if (!raw || !/^\d{6}$/.test(code)) return '';
    const pk = phoneOf({ phone: raw.startsWith('+') ? raw : '+' + raw });
    return pk && !pk.email ? pk.key : '';
  }

  r.post('/api/auth/send', async (req, res) => {
    const pk = phoneOf(req.body);
    if (!pk) return fail(res, 400, req.body.email ? '이메일 주소를 확인해 주세요.' : '휴대폰 번호를 확인해 주세요.');
    // v37.0 중국(+86) 번호는 문자 회사가 보낼 수 없음 (2025-12-05부터, 솔라피 안내) → 이메일로
    if (!pk.email && pk.country === '86') return fail(res, 400, '중국(+86) 번호로는 인증 문자를 보낼 수 없습니다. 「이메일」로 로그인해 주세요.');
    const phone = pk.key;
    const review = !!reviewKey() && phone === reviewKey();   // v37.12 구글 심사 전용 번호
    if (limited('sms60:' + phone, 1, 60 * 1000)) return fail(res, 429, '인증번호를 방금 보냈습니다. 1분 후 다시 시도해 주세요.');
    if (limited('smsH:' + phone, 5, 3600 * 1000)) return fail(res, 429, '1시간에 5회까지 보낼 수 있습니다. 잠시 후 다시 시도해 주세요.');
    if (limited('smsIP:' + req.ip, 15, 3600 * 1000)) return fail(res, 429, '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.');
    // 해외 문자는 비싸니 하루 전체 상한 (Railway 변수 CLUB_INTL_DAILY_MAX, 기본 100건)
    if (pk.intl && !review && limited('intlDay', parseInt(process.env.CLUB_INTL_DAILY_MAX, 10) || 100, DAY)) return fail(res, 429, '오늘 해외 인증 문자 발송량이 많아 일시 중단되었습니다. 내일 다시 시도해 주세요.');
    // v37.0 이메일 무료 요금제는 하루 100통 → 하루 전체 상한 (Railway 변수 CLUB_MAIL_DAILY_MAX, 기본 90통)
    if (pk.email && limited('mailDay', parseInt(process.env.CLUB_MAIL_DAILY_MAX, 10) || 90, DAY)) return fail(res, 429, '오늘 인증 메일 발송량이 많아 일시 중단되었습니다. 내일 다시 시도해 주세요.');
    const code = review ? String(process.env.CLUB_REVIEW_CODE).trim() : String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    q('UPDATE sms_codes SET used=1 WHERE phone=? AND used=0').run(phone);
    q('INSERT INTO sms_codes(phone,code_hash,ip,created_at) VALUES(?,?,?,?)').run(phone, hashCode(phone, code), req.ip || '', now());
    // v37.12 심사 전용 번호: 문자를 보내지 않음 (고정 인증번호는 Play Console 「로그인 세부정보」에만 적어 둠)
    if (review) { console.log('[club] 구글 심사 번호 인증 요청'); return res.json({ ok: true }); }
    if (pk.email) {
      if (mailer.mailReady()) {
        try {
          // 메일은 받는 분 화면 언어 + 영어·중국어를 같이 (중국 메일함에서 알아보기 쉽게)
          await mailer.sendMail({ to: pk.to, subject: I18N.MAIL_TEXT.subject.replace('{code}', code), text: I18N.MAIL_TEXT.body.replace(/\{code\}/g, code) });
        } catch (e) {
          console.warn('[club] 인증 메일 실패:', e.message);
          return fail(res, 502, '메일 발송에 실패했습니다. 주소를 확인하시고 잠시 후 다시 시도해 주세요.');
        }
        return res.json({ ok: true, sent_to: pk.to });
      }
      if (DEV) { console.log('[club] (시험) 메일 인증번호', pk.to, code); return res.json({ ok: true, dev_code: code, sent_to: pk.to }); }
      return fail(res, 503, '이메일 로그인 준비 중입니다. 휴대폰 번호로 로그인해 주세요.');
    }
    if (smsReady()) {
      try {
        // 한국 번호 = 한국어 / 해외 번호 = 영문 (솔라피 해외 SMS 는 「해외 발송 권한」 승인을 받아야 나간다)
        const text = (pk.intl ? I18N.SMS_TEXT.intl : I18N.SMS_TEXT.ko).replace('{code}', code);
        // 짧은 문자(SMS)가 더 싸다. 보내는 번호: CLUB_SENDER_PHONE (솔라피에 등록된 번호) → 없으면 방주와 같은 SENDER_PHONE
        if (messaging.sendSms) await messaging.sendSms({ to: pk.to, text, from: process.env.CLUB_SENDER_PHONE || '', country: pk.intl ? pk.country : '' });
        else await messaging.sendText({ to: phone, subject: '하월시아 클럽', text });
      } catch (e) {
        console.warn('[club] 인증 문자 실패:', e.message);
        return fail(res, 502, '문자 발송에 실패했습니다. 잠시 후 다시 시도해 주세요.');
      }
      return res.json({ ok: true });
    }
    if (DEV) { console.log('[club] (시험) 인증번호', phone, code, pk.intl ? '해외 ' + pk.country : ''); return res.json({ ok: true, dev_code: code, sent_to: pk.intl ? '+' + pk.country + ' ' + pk.to : phone }); }
    return fail(res, 503, '문자 발송 설정이 완료되지 않았습니다. 운영자에게 문의해 주세요.');
  });

  async function arkMemberCheck(u, force) {
    if (!sheets.findApprovedByPhone || keyKind(u.phone) !== 'kr') return u; // 방주 명부는 한국 번호만 (해외·이메일·LINE·구글 열쇠는 대조 안 함)
    if (!force && now() - (u.ark_checked_at || 0) < DAY) return u;
    try {
      const m = await withTimeout(sheets.findApprovedByPhone(u.phone), 5000);
      const no = (m && m.회원번호) || '';
      q('UPDATE users SET ark_no=?, ark_checked_at=? WHERE id=?').run(no, now(), u.id);
      u.ark_no = no;
      // v36.0 방주 닉네임·성함이 방주 갤러리 작출자 이름과 같으면 🌱 브리더 자동 연결 (맞은 작출자 이름만 저장 — 성함 자체는 저장 안 함)
      await arkData(4000);
      let auto = '';
      if (m && ark.makers.size) for (const nm of [m.닉네임, m.성함]) { const hit = ark.makers.get(makerKey(nm)); if (hit) { auto = hit.name; break; } }
      if (ark.makers.size || !m) { q('UPDATE users SET maker_auto=? WHERE id=?').run(auto, u.id); if ((u.maker_auto || '') !== auto) { u.maker_auto = auto; loadLinks(); } }
    } catch (e) { /* 시트가 느리면 다음 로그인 때 다시 본다 */ }
    return u;
  }
  // v36.0 한 번만: 이미 방주 회원인 클럽 회원을 방주 갤러리 작출자와 자동 대조 (부팅 45초 뒤, 하나씩)
  setTimeout(async () => {
    try {
      if (q("SELECT 1 FROM kv WHERE k='maker_auto_v360'").get()) return;
      await arkData(15000);
      if (!ark.makers.size) return;   // 방주를 못 읽었으면 다음 부팅 때 다시
      const list = q("SELECT * FROM users WHERE ark_no<>''").all();
      for (const u of list) await arkMemberCheck(u, true);
      q("INSERT OR REPLACE INTO kv(k,v) VALUES('maker_auto_v360','1')").run();
      console.log('[club] 방주 회원 ' + list.length + '명 작출자 대조 끝');
    } catch (e) { console.warn('[club] 작출자 대조 실패:', e.message); }
  }, 45 * 1000).unref?.();


  r.post('/api/auth/verify', async (req, res) => {
    const pk = phoneOf(req.body);
    const phone = pk ? pk.key : '';
    const code = T.digits(req.body.code);
    if (!phone || code.length !== 6) return fail(res, 400, '인증번호 6자리를 입력해 주세요.');
    const row = q('SELECT * FROM sms_codes WHERE phone=? AND used=0 ORDER BY id DESC LIMIT 1').get(phone);
    if (!row || now() - row.created_at > 5 * 60 * 1000) return fail(res, 400, '인증번호가 만료되었습니다. 다시 요청해 주세요.');
    if (row.tries >= 5) return fail(res, 429, '5회 잘못 입력하여 차단되었습니다. 인증번호를 다시 요청해 주세요.');
    if (hashCode(phone, code) !== row.code_hash) {
      q('UPDATE sms_codes SET tries=tries+1 WHERE id=?').run(row.id);
      return fail(res, 400, req.t('인증번호가 맞지 않습니다. ({n}번 남음)', { n: 4 - row.tries }));
    }
    q('UPDATE sms_codes SET used=1 WHERE id=?').run(row.id);
    // v37.0 설정에서 이메일을 연결해 두는 중이면 (로그인한 회원) → 그 회원에게 이메일을 이어 줌
    if (pk.email && req.body.link && req.user) {
      const other = q("SELECT id FROM users WHERE (email=? OR phone=?) AND id<>?").get(pk.to, phone, req.user.id);
      if (other) return fail(res, 409, '이 이메일은 이미 다른 회원이 쓰고 있습니다.');
      q('UPDATE users SET email=? WHERE id=?').run(pk.to, req.user.id);
      return res.json({ ok: true, linked: 'email' });
    }
    const u = q('SELECT * FROM users WHERE phone=?').get(phone) || (pk.email ? q('SELECT * FROM users WHERE email=?').get(pk.to) : null);
    if (!u) return res.json({ ok: true, signup: signupToken(phone) });
    if (u.blocked) return fail(res, 403, '이용이 제한된 계정입니다. 운영자에게 문의해 주세요.');
    // 카카오로 처음 들어온 분: 이 번호의 계정에 카카오를 이어 둠 → 다음부터는 카카오 버튼만
    const kid = readKakao(req.body.kakao);
    if (kid && !q('SELECT 1 FROM users WHERE kakao_id=? AND id<>?').get(kid, u.id)) q('UPDATE users SET kakao_id=? WHERE id=?').run(kid, u.id);
    newSession(req, res, u.id, req.isAdmin);
    await arkMemberCheck(u, false);
    res.json({ ok: true, nick: u.nick });
  });

  r.post('/api/auth/signup', async (req, res) => {
    const phone = readSignup(req.body.signup);
    if (!phone) return fail(res, 400, '인증 시간이 초과되었습니다. 처음부터 다시 진행해 주세요.');
    if (!req.body.agree) return fail(res, 400, '개인정보 수집·이용에 동의해 주세요.');
    if (!req.body.agree_terms) return fail(res, 400, '이용약관에 동의해 주세요.');
    const n = T.checkNick(req.body.nick);
    if (n.error) return fail(res, 400, n.error);
    if (q('SELECT 1 FROM users WHERE nick_key=?').get(n.key)) return fail(res, 409, '이미 사용 중인 닉네임입니다. 다른 닉네임을 입력해 주세요.');
    if (oldNickTaken(n.key, 0)) return fail(res, 409, '최근 다른 회원이 사용한 닉네임이므로 현재 사용할 수 없습니다.');
    let u = q('SELECT * FROM users WHERE phone=?').get(phone);
    if (!u) {
      const kid = readKakao(req.body.kakao);
      const kk = kid && !q('SELECT 1 FROM users WHERE kakao_id=?').get(kid) ? kid : '';
      const kind = keyKind(phone), rest = phone.replace(/^(em|line|gg):/, '');
      const info = q('INSERT INTO users(phone,nick,nick_key,created_at,kakao_id,terms_at,email,line_id,google_id) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(phone, n.nick, n.key, now(), kk, now(), kind === 'email' ? rest : '', kind === 'line' ? rest : '', kind === 'google' ? rest : '');
      u = q('SELECT * FROM users WHERE id=?').get(Number(info.lastInsertRowid));
    } else if (!u.terms_at) q('UPDATE users SET terms_at=? WHERE id=?').run(now(), u.id);
    newSession(req, res, u.id, req.isAdmin);
    await arkMemberCheck(u, true);
    res.json({ ok: true, nick: u.nick, ark: !!u.ark_no });
  });

  // =============================================================
  // 카카오 로그인 (사장님 B안, 2026-11-17)
  //  - Railway 변수 CLUB_KAKAO_REST_KEY (+ 「Client Secret」을 켰으면 CLUB_KAKAO_SECRET) 가 있어야 버튼이 보임
  //  - 카카오 회원번호만 받음 (동의 항목 없음). 처음 한 번은 휴대폰 번호로 확인해서 계정을 이어 둠
  //  - 카카오 토큰은 저장하지 않음
  // =============================================================
  function safeNext(n, d) { n = String(n || ''); return n.startsWith('/') && !n.startsWith('//') ? n : d; }
  function originOf(req) {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    return proto + '://' + req.headers.host;
  }
  const kakaoRedirect = (req) => originOf(req) + req.B + '/auth/kakao/callback';
  r.get('/auth/kakao', (req, res) => {
    if (!kakaoOn()) return res.redirect(req.B + '/login');
    const mode = req.query.mode === 'link' && req.user ? 'link' : 'login';
    const st = { s: crypto.randomBytes(16).toString('hex'), n: safeNext(req.query.next, req.B + '/'), m: mode };
    const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') || req.secure;
    res.append('Set-Cookie', `club_ks=${encodeURIComponent(JSON.stringify(st))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`);
    const u = new URL(KAKAO.auth() + '/oauth/authorize');
    u.searchParams.set('client_id', KAKAO.key());
    u.searchParams.set('redirect_uri', kakaoRedirect(req));
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('state', st.s);
    res.redirect(u.toString());
  });
  r.get('/auth/kakao/callback', async (req, res) => {
    let st = {};
    try { st = JSON.parse(cookies(req).club_ks || '{}'); } catch (e) { st = {}; }
    res.append('Set-Cookie', 'club_ks=x; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    const back = st.m === 'link' ? req.B + '/settings' : req.B + '/login';
    if (!st.s || st.s !== String(req.query.state || '')) return page(res, 'msg', { title: '다시 시도해 주세요', msg: '카카오 로그인 시간이 초과되었습니다. 카카오 로그인 버튼을 다시 눌러 주세요.' });
    if (req.query.error) return res.redirect(back + '?kerr=cancel');
    let kid = '';
    try {
      const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: KAKAO.key(), redirect_uri: kakaoRedirect(req), code: String(req.query.code || '') });
      if (KAKAO.secret()) body.set('client_secret', KAKAO.secret());
      const tr = await withTimeout(fetch(KAKAO.auth() + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' }, body }), 8000);
      const tj = await tr.json();
      if (!tr.ok || !tj.access_token) throw new Error('token ' + tr.status + ' ' + (tj.error_code || tj.error || ''));
      const mr = await withTimeout(fetch(KAKAO.api() + '/v2/user/me', { headers: { Authorization: 'Bearer ' + tj.access_token } }), 8000);
      const mj = await mr.json();
      if (!mr.ok || !mj.id) throw new Error('me ' + mr.status);
      kid = String(mj.id);
    } catch (e) {
      console.warn('[club] 카카오 로그인 실패:', e.message);
      return res.redirect(back + '?kerr=fail');
    }
    const found = q('SELECT * FROM users WHERE kakao_id=?').get(kid);
    if (st.m === 'link' && req.user) {
      if (found && found.id !== req.user.id) return res.redirect(req.B + '/settings?kerr=used');
      q('UPDATE users SET kakao_id=? WHERE id=?').run(kid, req.user.id);
      return res.redirect(req.B + '/settings?k=linked');
    }
    if (found) {
      if (found.blocked) return page(res, 'msg', { title: '이용 제한', msg: '이용이 제한된 계정입니다. 운영자에게 문의해 주세요.' });
      newSession(req, res, found.id, req.isAdmin);
      await arkMemberCheck(found, false);
      return res.redirect(st.n || req.B + '/');
    }
    // 처음 카카오로 온 분 → 휴대폰 번호로 한 번만 확인 (같은 사람이 계정을 두 개 만들지 않도록)
    res.redirect(req.B + '/login?k=' + encodeURIComponent(kakaoToken(kid)) + '&next=' + encodeURIComponent(st.n || req.B + '/'));
  });

  // =============================================================
  // v37.0 LINE · 구글 로그인 (2026-12-08 사장님: 「해외 바이어가 많고 중국 계통이 많다 — A·B·C 다 해줘」)
  //  · LINE = 대만(인구 94%) · 구글 = 대만·홍콩·서양 (중국 본토에서는 둘 다 막혀 있음 → 중국 본토는 이메일)
  //  · Railway 변수가 있어야 버튼이 보임
  //      LINE : CLUB_LINE_CHANNEL_ID · CLUB_LINE_CHANNEL_SECRET   (LINE Developers 「LINE Login」 채널)
  //      구글 : CLUB_GOOGLE_CLIENT_ID · CLUB_GOOGLE_CLIENT_SECRET (Google Cloud 「OAuth 클라이언트 ID」 · 웹 애플리케이션)
  //  · 받는 것: 회원 식별값만 저장 (이름은 닉네임 추천에만 쓰고 저장 안 함 · 이메일은 요청 안 함) · 토큰 저장 안 함
  //  · 처음 온 분은 휴대폰 없이 닉네임만 정하고 가입 (중국·대만 손님은 한국 휴대폰이 없어서)
  //    이미 회원이면 원래 방법으로 로그인한 뒤 「⚙ 설정」에서 연결
  // =============================================================
  const env = (k, d) => String(process.env[k] || d || '').replace(/\/$/, '');
  const OAUTH = {
    line: {
      label: 'LINE', col: 'line_id', prefix: 'line:', scope: 'profile openid',
      id: () => env('CLUB_LINE_CHANNEL_ID'), secret: () => env('CLUB_LINE_CHANNEL_SECRET'),
      authUrl: () => env('CLUB_LINE_AUTH', 'https://access.line.me') + '/oauth2/v2.1/authorize',
      tokenUrl: () => env('CLUB_LINE_API', 'https://api.line.me') + '/oauth2/v2.1/token',
      async me(tok) {
        const r = await withTimeout(fetch(env('CLUB_LINE_API', 'https://api.line.me') + '/v2/profile', { headers: { Authorization: 'Bearer ' + tok } }), 8000);
        const j = await r.json(); if (!r.ok || !j.userId) throw new Error('profile ' + r.status);
        return { id: String(j.userId), name: String(j.displayName || '') };
      },
    },
    google: {
      label: 'Google', col: 'google_id', prefix: 'gg:', scope: 'openid profile',
      id: () => env('CLUB_GOOGLE_CLIENT_ID'), secret: () => env('CLUB_GOOGLE_CLIENT_SECRET'),
      authUrl: () => env('CLUB_GOOGLE_AUTH', 'https://accounts.google.com/o/oauth2/v2/auth'),
      tokenUrl: () => env('CLUB_GOOGLE_TOKEN', 'https://oauth2.googleapis.com/token'),
      async me(tok) {
        const r = await withTimeout(fetch(env('CLUB_GOOGLE_API', 'https://openidconnect.googleapis.com') + '/v1/userinfo', { headers: { Authorization: 'Bearer ' + tok } }), 8000);
        const j = await r.json(); if (!r.ok || !j.sub) throw new Error('userinfo ' + r.status);
        return { id: String(j.sub), name: String(j.given_name || j.name || '') };
      },
    },
  };
  function oauthOn(p) { const o = OAUTH[p]; return !!(o && o.id() && o.secret()); }
  const oauthRedirect = (req, p) => originOf(req) + req.B + '/auth/' + p + '/callback';
  r.get('/auth/:prov(line|google)', (req, res) => {
    const p = req.params.prov, o = OAUTH[p];
    if (!oauthOn(p)) return res.redirect(req.B + '/login');
    const mode = req.query.mode === 'link' && req.user ? 'link' : 'login';
    const st = { p, s: crypto.randomBytes(16).toString('hex'), n: safeNext(req.query.next, req.B + '/'), m: mode };
    const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') || req.secure;
    res.append('Set-Cookie', `club_os=${encodeURIComponent(JSON.stringify(st))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`);
    const u = new URL(o.authUrl());
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', o.id());
    u.searchParams.set('redirect_uri', oauthRedirect(req, p));
    u.searchParams.set('state', st.s);
    u.searchParams.set('scope', o.scope);
    if (p === 'google') u.searchParams.set('prompt', 'select_account');
    res.redirect(u.toString());
  });
  r.get('/auth/:prov(line|google)/callback', async (req, res) => {
    const p = req.params.prov, o = OAUTH[p];
    let st = {};
    try { st = JSON.parse(cookies(req).club_os || '{}'); } catch (e) { st = {}; }
    res.append('Set-Cookie', 'club_os=x; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    const back = st.m === 'link' ? req.B + '/settings' : req.B + '/login';
    if (!oauthOn(p) || st.p !== p || !st.s || st.s !== String(req.query.state || '')) return page(res, 'msg', { title: '다시 시도해 주세요', msg: req.t('{p} 로그인 시간이 초과되었습니다. 버튼을 다시 눌러 주세요.', { p: o.label }) });
    if (req.query.error) return res.redirect(back + '?oerr=cancel&via=' + p);
    let who;
    try {
      const body = new URLSearchParams({ grant_type: 'authorization_code', code: String(req.query.code || ''), redirect_uri: oauthRedirect(req, p), client_id: o.id(), client_secret: o.secret() });
      const tr = await withTimeout(fetch(o.tokenUrl(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }), 8000);
      const tj = await tr.json();
      if (!tr.ok || !tj.access_token) throw new Error('token ' + tr.status + ' ' + (tj.error || ''));
      who = await o.me(tj.access_token);
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(who.id)) throw new Error('bad id');
    } catch (e) {
      console.warn('[club] ' + o.label + ' 로그인 실패:', e.message);
      return res.redirect(back + '?oerr=fail&via=' + p);
    }
    const found = q(`SELECT * FROM users WHERE ${o.col}=?`).get(who.id) || q('SELECT * FROM users WHERE phone=?').get(o.prefix + who.id);
    if (st.m === 'link' && req.user) {
      if (found && found.id !== req.user.id) return res.redirect(req.B + '/settings?oerr=used&via=' + p);
      q(`UPDATE users SET ${o.col}=? WHERE id=?`).run(who.id, req.user.id);
      return res.redirect(req.B + '/settings?o=linked&via=' + p);
    }
    if (found) {
      if (found.blocked) return page(res, 'msg', { title: '이용 제한', msg: '이용이 제한된 계정입니다. 운영자에게 문의해 주세요.' });
      if (!found[o.col]) q(`UPDATE users SET ${o.col}=? WHERE id=?`).run(who.id, found.id);
      newSession(req, res, found.id, req.isAdmin);
      return res.redirect(st.n || req.B + '/');
    }
    // 처음 온 분 → 닉네임만 정하고 가입 (가입 표 20분)
    const nm = T.checkNick(String(who.name || '').replace(/\s+/g, '')).nick || '';
    res.redirect(req.B + '/login?s=' + encodeURIComponent(signupToken(o.prefix + who.id)) + '&via=' + p + '&nm=' + encodeURIComponent(nm) + '&next=' + encodeURIComponent(st.n || req.B + '/'));
  });
  // 로그인 방법 끊기 — 마지막 남은 방법은 못 끊음 (그러면 다시 못 들어오니까)
  function loginWays(u) {
    const w = [];
    if (keyKind(u.phone) === 'kr' || keyKind(u.phone) === 'intl') w.push('phone');
    if (u.kakao_id) w.push('kakao');
    if (u.line_id) w.push('line');
    if (u.google_id) w.push('google');
    if (u.email) w.push('email');
    return w;
  }
  r.post('/api/me/unlink', (req, res) => {
    if (!needUser(req, res)) return;
    const what = String(req.body.what || '');
    const col = { kakao: 'kakao_id', line: 'line_id', google: 'google_id', email: 'email' }[what];
    if (!col) return fail(res, 400, '잘못된 요청입니다.');
    const u = q('SELECT * FROM users WHERE id=?').get(req.user.id);
    const ways = loginWays(u);
    if (ways.length <= 1 && ways.includes(what)) return fail(res, 400, '마지막 남은 로그인 방법은 해제할 수 없습니다. 다른 방법을 먼저 연결해 주세요.');
    q(`UPDATE users SET ${col}='' WHERE id=?`).run(u.id);
    res.json({ ok: true });
  });

  // ---- ⚙ 설정 (휴대폰 번호 · 카카오 연결 · 개인정보처리방침 · 탈퇴) ----
  r.get('/settings', (req, res) => {
    if (!req.user) return loginRedirect(req, res);
    const blockedUsers = q('SELECT u.nick, b.created_at FROM blocks b JOIN users u ON u.id=b.blocked_id WHERE b.blocker_id=? ORDER BY b.created_at DESC').all(req.user.id);
    const kind = keyKind(req.user.phone);
    page(res, 'settings', { title: '설정', phoneMasked: (kind === 'kr' || kind === 'intl') ? T.maskPhone(req.user.phone) : '', kakaoLinked: !!req.user.kakao_id, k: String(req.query.k || ''), kerr: String(req.query.kerr || ''), blockedUsers,
      lineLinked: !!req.user.line_id, googleLinked: !!req.user.google_id, emailMasked: req.user.email ? T.maskEmail(req.user.email) : '', o: String(req.query.o || ''), oerr: String(req.query.oerr || ''), via: String(req.query.via || ''), ways: loginWays(req.user) });
  });
  r.post('/api/me/kakao-unlink', (req, res) => {
    if (!needUser(req, res)) return;
    const ways = loginWays(q('SELECT * FROM users WHERE id=?').get(req.user.id));
    if (ways.length <= 1 && ways.includes('kakao')) return fail(res, 400, '마지막 남은 로그인 방법은 해제할 수 없습니다. 다른 방법을 먼저 연결해 주세요.');
    q("UPDATE users SET kakao_id='' WHERE id=?").run(req.user.id);
    res.json({ ok: true });
  });

  // ---- 회원 탈퇴 (구글 플레이 정책: 앱 안 + 웹 주소 둘 다) ----
  //  주소 /leave = 웹에서 탈퇴하는 곳 (로그인 → 확인 → 바로 지움). 지운 것은 되돌릴 수 없음
  function deleteUser(uid) {
    const files = [];
    tx(db, () => {
      const pids = q('SELECT id FROM posts WHERE user_id=?').all(uid).map((x) => x.id);
      for (const pid of pids) {
        for (const ph of q('SELECT file, thumb FROM photos WHERE post_id=?').all(pid)) files.push(ph.file, ph.thumb);
        const cids = q('SELECT id FROM comments WHERE post_id=?').all(pid).map((x) => x.id);
        for (const cid of cids) { q('DELETE FROM notifs WHERE comment_id=?').run(cid); q('DELETE FROM reports WHERE comment_id=?').run(cid); q('DELETE FROM comment_likes WHERE comment_id=?').run(cid); }
        q('DELETE FROM comments WHERE post_id=?').run(pid);
        q('DELETE FROM photos WHERE post_id=?').run(pid);
        q('DELETE FROM post_tags WHERE post_id=?').run(pid);
        q('DELETE FROM likes WHERE post_id=?').run(pid);
        q('DELETE FROM notifs WHERE post_id=?').run(pid);
        q('DELETE FROM reports WHERE post_id=?').run(pid);
        q('UPDATE tags SET pinned_post=NULL WHERE pinned_post=?').run(pid);
      }
      q('DELETE FROM posts WHERE user_id=?').run(uid);
      for (const c of q('SELECT id FROM comments WHERE user_id=?').all(uid)) { q('DELETE FROM notifs WHERE comment_id=?').run(c.id); q('DELETE FROM reports WHERE comment_id=?').run(c.id); q('DELETE FROM comment_likes WHERE comment_id=?').run(c.id); }
      q('DELETE FROM comment_likes WHERE user_id=?').run(uid);   // v37.8
      q('DELETE FROM comments WHERE user_id=?').run(uid);
      q('DELETE FROM likes WHERE user_id=?').run(uid);
      q('DELETE FROM follows WHERE follower_id=? OR followee_id=?').run(uid, uid);
      q('DELETE FROM notifs WHERE user_id=? OR actor_id=?').run(uid, uid);
      q('DELETE FROM push_subs WHERE user_id=?').run(uid);
      q('DELETE FROM plants WHERE user_id=?').run(uid);
      q('DELETE FROM nick_history WHERE user_id=?').run(uid);
      q('DELETE FROM reports WHERE user_id=?').run(uid);
      const u = q('SELECT phone, email FROM users WHERE id=?').get(uid);
      if (u) q('DELETE FROM sms_codes WHERE phone=?').run(u.phone);
      if (u && u.email) q('DELETE FROM sms_codes WHERE phone=?').run('em:' + u.email);   // v37.0 이메일 인증 기록도
      q('DELETE FROM sessions WHERE user_id=?').run(uid);
      q('DELETE FROM users WHERE id=?').run(uid);
      // 이벤트: 빼기 목록·마감 결과에서도 지움
      try {
        const c = ev.cfg();
        if ((c.exclude || []).includes(uid)) { c.exclude = c.exclude.filter((x) => x !== uid); ev.save(c); }
        const f = q("SELECT v FROM kv WHERE k='event_final'").get();
        if (f) { const j = JSON.parse(f.v); j.rows = (j.rows || []).filter((r) => r.userId !== uid).map((r, i) => Object.assign(r, { rank: i + 1 })); q("UPDATE kv SET v=? WHERE k='event_final'").run(JSON.stringify(j)); }
      } catch (e) { /* 이벤트 기록은 없어도 됨 */ }
    });
    for (const f of files) if (f && !f.includes('/') && !f.includes('..')) fs.unlink(path.join(PHOTO_DIR, f), () => {});
    return files.length;
  }
  r.get('/leave', (req, res) => {
    if (!req.user) return loginRedirect(req, res);
    const n = (q('SELECT COUNT(*) n FROM posts WHERE user_id=? AND deleted=0').get(req.user.id) || {}).n || 0;
    const c = (q('SELECT COUNT(*) n FROM comments WHERE user_id=? AND deleted=0').get(req.user.id) || {}).n || 0;
    page(res, 'leave', { title: '회원 탈퇴', postN: n, cmtN: c });
  });
  r.get('/bye', (req, res) => page(res, 'msg', { title: '탈퇴가 완료되었습니다', msg: '그동안 하월시아 클럽을 이용해 주셔서 감사합니다.' }));
  r.post('/api/me/leave', (req, res) => {
    if (!req.user) return fail(res, 401, '로그인이 필요합니다.');
    if (String(req.body.confirm || '').trim() !== '탈퇴') return fail(res, 400, '확인란에 「탈퇴」를 입력해 주세요.');
    const uid = req.user.id, nick = req.user.nick;
    const nf = deleteUser(uid);
    console.log('[club] 회원 탈퇴:', uid, '사진 파일', nf, '개 지움');
    setCookie(req, res, 'x', 0);
    res.json({ ok: true, bye: nick });
  });

  // ---- 개인정보처리방침 (누구나 볼 수 있음 — 구글 플레이 등록 주소) ----
  const PRIVACY_DEF = { company: '지양하월시아', officer: '', email: '', tel: '', since: '2026-11-17' };
  function privacyCfg() {
    let c = {};
    try { c = JSON.parse((q("SELECT v FROM kv WHERE k='privacy'").get() || {}).v || '{}'); } catch (e) { c = {}; }
    return Object.assign({}, PRIVACY_DEF, c);
  }
  // v33.6 이용약관 (구글 플레이 UGC 정책: 약관 공개 + 글 올리기 전 동의)
  r.get('/terms', (req, res) => {
    page(res, 'terms', { title: '이용약관', pv: privacyCfg(), siteUrl: originOf(req) + req.B });
  });
  r.post('/api/terms/agree', (req, res) => {
    if (!needUser(req, res)) return;
    if (!req.user.terms_at) q('UPDATE users SET terms_at=? WHERE id=?').run(now(), req.user.id);
    res.json({ ok: true });
  });

  r.get('/privacy', (req, res) => {
    page(res, 'privacy', { title: '개인정보처리방침', pv: privacyCfg(), kakaoOn: kakaoOn(), siteUrl: originOf(req) + req.B });
  });
  // v34.8 운영자가 회원 닉네임 바꾸기 — 「지양」 같은 운영자 이름 허용 · 3개월 제한 없음(회원 본인의 다음 변경 기한도 그대로)
  r.post('/api/admin/nick', (req, res) => {
    if (!needAdmin(req, res)) return;
    const from = String(req.body.from || '').normalize('NFC').trim().replace(/^@/, '');
    const to = String(req.body.to || '').normalize('NFC').trim();
    let u = from ? q('SELECT * FROM users WHERE nick_key=?').get(from.toLowerCase()) : null;
    // v35.6 휴대폰 번호로도 찾기 (사장님: 「010-…가 운영자인데 아이디를 JiyangHaworthia 로」)
    if (!u && /^[0-9+\-\s()]{9,20}$/.test(from)) {
      const ph = T.normPhone ? T.normPhone(from) : from.replace(/\D/g, '');
      const digitsOnly = from.replace(/\D/g, '');
      u = q('SELECT * FROM users WHERE phone=? OR phone=? LIMIT 1').get(ph, digitsOnly) || null;
    }
    if (!u) return fail(res, 404, '「' + from + '」 닉네임(또는 휴대폰 번호)의 회원이 없습니다. 회원 목록의 닉네임을 그대로 입력해 주세요.');
    if (to.length < 2 || to.length > 16) return fail(res, 400, '닉네임은 2~16자로 입력해 주세요.');
    if (!/^[\p{L}\p{N}_.]+$/u.test(to)) return fail(res, 400, '닉네임에는 문자·숫자·_ . 만 사용할 수 있습니다. (띄어쓰기 불가)');
    const key = to.toLowerCase();
    const ex = q('SELECT id FROM users WHERE nick_key=?').get(key);
    if (ex && ex.id !== u.id) return fail(res, 409, '이미 다른 회원이 사용 중인 닉네임입니다.');
    tx(db, () => {
      q('UPDATE users SET nick=?, nick_key=? WHERE id=?').run(to, key, u.id);
      if (u.nick_key !== key) q('INSERT OR REPLACE INTO nick_history(old_key,user_id,changed_at) VALUES(?,?,?)').run(u.nick_key, u.id, now());
      q('DELETE FROM nick_history WHERE old_key=?').run(key);
    });
    console.log('[club] 운영자가 닉네임 변경: ' + u.nick + ' → ' + to);
    res.json({ ok: true, nick: to });
  });
  // v36.0 🌱 브리더 연결(작출자) · 운영 계정 — 닉네임 또는 휴대폰 번호
  function findMember(who) {
    let u = who ? q('SELECT * FROM users WHERE nick_key=?').get(who.toLowerCase()) : null;
    if (!u && /^[0-9+\-\s()]{9,20}$/.test(who)) {
      const ph = T.normPhone ? T.normPhone(who) : who.replace(/\D/g, '');
      u = q('SELECT * FROM users WHERE phone=? OR phone=? LIMIT 1').get(ph, who.replace(/\D/g, '')) || null;
    }
    if (!u && who.includes('@')) { const e = mailer.normEmail(who); if (e) u = q('SELECT * FROM users WHERE email=? OR phone=? LIMIT 1').get(e, 'em:' + e) || null; }   // v37.0 이메일로도
    return u;
  }
  r.post('/api/admin/staff', async (req, res) => {
    if (!needAdmin(req, res)) return;
    const who = String(req.body.who || '').normalize('NFC').trim().replace(/^@/, '');
    const act = String(req.body.act || '');
    const u = findMember(who);
    if (!u) return fail(res, 404, '「' + who + '」 닉네임(또는 휴대폰 번호)의 회원이 없습니다.');
    if (act === 'link') {
      await arkData(5000);
      const want = String(req.body.maker || '').normalize('NFC').trim();
      const m = ark.makers.get(makerKey(want));
      if (!m) return fail(res, 400, '방주 갤러리에 「' + want + '」 작출자가 없습니다. 방주리스트의 작출자 이름을 그대로 골라 주세요.');
      q('UPDATE users SET maker_name=? WHERE id=?').run(m.name, u.id);
    } else if (act === 'unlink') {
      q("UPDATE users SET maker_name='', maker_auto='' WHERE id=?").run(u.id);
    } else if (act === 'op') {
      q("UPDATE users SET staff='op' WHERE id=?").run(u.id);
    } else if (act === 'unop') {
      q("UPDATE users SET staff='' WHERE id=?").run(u.id);
    } else return fail(res, 400, '할 일을 골라 주세요.');
    loadLinks();
    console.log('[club] 브리더·운영 계정 변경: ' + u.nick + ' ' + act);
    const b = breederOf(u.id);
    res.json({ ok: true, nick: u.nick, op: isOp(u.id), breeder: b ? b.maker : '' });
  });
  r.post('/api/admin/privacy', (req, res) => {
    if (!needAdmin(req, res)) return;
    const c = privacyCfg();
    for (const k of ['company', 'officer', 'email', 'tel', 'since']) if (req.body[k] !== undefined) c[k] = String(req.body[k] || '').trim().slice(0, 80);
    if (c.since && !/^\d{4}-\d{2}-\d{2}$/.test(c.since)) return fail(res, 400, '시행일은 2026-11-17 형식으로 입력해 주세요.');
    q("INSERT OR REPLACE INTO kv(k,v) VALUES('privacy',?)").run(JSON.stringify(c));
    res.json({ ok: true });
  });

  // 다른 회원이 90일 안에 버린 닉네임은 못 씀 (사칭 막기 — 옛 주소도 그 회원에게 넘어가고 있음)
  function oldNickTaken(key, myId) {
    return !!q('SELECT 1 FROM nick_history WHERE old_key=? AND user_id<>? AND changed_at>?').get(key, myId || 0, now() - 90 * DAY);
  }
  // 닉네임은 3개월(90일)에 한 번만 바꿀 수 있다 (사장님 결정 2026-11-16). 가입 때 정한 건 셈하지 않음 → 첫 변경은 바로 가능
  const NICK_GAP = 90 * DAY;
  function nickNextAt(u) { return u && u.nick_changed_at ? u.nick_changed_at + NICK_GAP : 0; }
  r.post('/api/me/edit', (req, res) => {
    if (!needUser(req, res)) return;
    // 보낸 것만 바꾼다 (예전엔 닉네임만 바꿔도 소개가 지워졌음)
    const bio = req.body.bio !== undefined ? String(req.body.bio || '').trim().slice(0, 120) : (req.user.bio || '');
    let nick = req.user.nick, key = req.user.nick_key, changed = false;
    if (req.body.nick !== undefined && String(req.body.nick).trim() !== req.user.nick) {
      const until = nickNextAt(req.user);
      if (until > now()) return fail(res, 429, req.t('닉네임은 3개월에 한 번만 변경할 수 있습니다. {date}부터 다시 변경할 수 있습니다.', { date: T.ymd(until) }));
      const n = T.checkNick(req.body.nick);
      if (n.error) return fail(res, 400, n.error);
      const ex = q('SELECT id FROM users WHERE nick_key=?').get(n.key);
      if (ex && ex.id !== req.user.id) return fail(res, 409, '이미 사용 중인 닉네임입니다.');
      if (oldNickTaken(n.key, req.user.id)) return fail(res, 409, '최근 다른 회원이 사용한 닉네임이므로 현재 사용할 수 없습니다.');
      nick = n.nick; key = n.key; changed = true;
    }
    if (changed) {
      tx(db, () => {
        q('UPDATE users SET nick=?, nick_key=?, bio=?, nick_changed_at=? WHERE id=?').run(nick, key, bio, now(), req.user.id);
        // 예전 주소 → 새 주소 (옛 닉네임을 기억). 내 옛 닉네임으로 되돌아오면 그 줄은 지움
        if (req.user.nick_key !== key) q('INSERT OR REPLACE INTO nick_history(old_key,user_id,changed_at) VALUES(?,?,?)').run(req.user.nick_key, req.user.id, now());
        q('DELETE FROM nick_history WHERE old_key=?').run(key);
      });
    }
    else q('UPDATE users SET bio=? WHERE id=?').run(bio, req.user.id);
    res.json({ ok: true, nick });
  });

  // =============================================================
  // 글 올리기·고치기·지우기
  // =============================================================
  const up = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, PHOTO_DIR),
      filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + (/png/i.test(file.mimetype) ? '.png' : /webp/i.test(file.mimetype) ? '.webp' : '.jpg')),
    }),
    limits: { fileSize: 12 * 1024 * 1024, files: 20, fields: 60 },
    fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype || '')),
  });
  function upAny(req, res, next) {
    up.any()(req, res, (err) => {
      if (err) return fail(res, 400, err.code === 'LIMIT_FILE_SIZE' ? '사진 한 장이 너무 큽니다. (12MB 까지)' : req.t('사진을 등록하지 못했습니다: {e}', { e: err.message }));
      next();
    });
  }
  function dropFiles(files) { for (const f of files || []) fs.unlink(f.path, () => {}); }

  // v36.0 프로필 아이콘 사진 올리기·지우기 (폰에서 가운데 정사각으로 잘라 320px 로 줄여서 보냄)
  r.post('/api/me/avatar', (req, res) => {
    if (!needUser(req, res)) return;
    up.single('f')(req, res, (err) => {
      const f = req.file;
      if (err || !f) { if (f) dropFiles([f]); return fail(res, 400, '사진을 올리지 못했습니다. 다시 해 주세요.'); }
      let head = Buffer.alloc(0);
      try { const fd = fs.openSync(f.path, 'r'); head = Buffer.alloc(12); fs.readSync(fd, head, 0, 12, 0); fs.closeSync(fd); } catch (e) {}
      const okImg = (head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) || head.slice(0, 4).toString('hex') === '89504e47' || (head.slice(0, 4).toString() === 'RIFF' && head.slice(8, 12).toString() === 'WEBP');
      if (!okImg || f.size > 2 * 1024 * 1024) { dropFiles([f]); return fail(res, 400, '사진 파일만 올릴 수 있습니다.'); }
      const old = (q('SELECT avatar FROM users WHERE id=?').get(req.user.id) || {}).avatar || '';
      q('UPDATE users SET avatar=? WHERE id=?').run(f.filename, req.user.id);
      if (old && /^[0-9a-f]{24}\.(jpg|png|webp)$/.test(old)) fs.unlink(path.join(PHOTO_DIR, old), () => {});
      loadAv();
      res.json({ ok: true, url: `${req.B}/media/${f.filename}` });
    });
  });
  r.post('/api/me/avatar/delete', (req, res) => {
    if (!needUser(req, res)) return;
    const old = (q('SELECT avatar FROM users WHERE id=?').get(req.user.id) || {}).avatar || '';
    q("UPDATE users SET avatar='' WHERE id=?").run(req.user.id);
    if (old && /^[0-9a-f]{24}\.(jpg|png|webp)$/.test(old)) fs.unlink(path.join(PHOTO_DIR, old), () => {});
    loadAv();
    res.json({ ok: true });
  });

  function pickPlant(req, body) {
    let plantId = parseInt(body.plant_id, 10) || 0;
    let plant = null;
    if (plantId) {
      plant = q('SELECT * FROM plants WHERE id=? AND user_id=? AND deleted=0').get(plantId, req.user.id);
      if (!plant) throw new Error('내 식물이 아닙니다.');
    }
    const newName = String(body.new_plant || '').trim().slice(0, 40);
    if (!plant && newName) {
      const tags = T.parseTags(body.body || '');
      const tk = T.tagKey(newName);
      const tagK = ark.names.has(tk) ? tk : (tags[0] ? tags[0].key : tk);
      const info = q('INSERT INTO plants(user_id,name,tag_key,created_at) VALUES(?,?,?,?)').run(req.user.id, newName, resolveTag(tagK), now());
      plant = q('SELECT * FROM plants WHERE id=?').get(Number(info.lastInsertRowid));
    }
    return plant;
  }

  // ---- v37.14 흐린 사진 (2026-12-20 사장님: 「이벤트 때문에 엄청 흐린 사진까지 올려 버림 — 걸러 줘, 삭제하면 점수에서 빠지게」 → C + D) ----
  //  선명도 = 사진을 긴 쪽 640px 로 줄여 4×4 칸으로 나누고, 두 번째로 선명한 칸의 라플라시안 표준편차 (배경만 흐린 아웃포커스 사진은 통과)
  //  2026-12-20 실제 클럽 사진 174장: 가운데 27 · 하위 10% 10 · 가장 낮은 5.3 / 선명한 사진에 흐림 2px → 5~7 · 3px → 3~4
  //  block 미만 = 올리기 막음 · hold 미만 또는 짧은 쪽 small px 미만 = 이벤트 점수 보류(운영자 확인) — Railway 변수로 바꿀 수 있음
  const numEnv = (k, d) => { const v = parseFloat(process.env[k]); return Number.isFinite(v) && v >= 0 ? v : d; };
  const BLUR = { block: numEnv('CLUB_BLUR_BLOCK', 5), hold: numEnv('CLUB_BLUR_HOLD', 9), small: Math.round(numEnv('CLUB_BLUR_SMALL', 500)) };
  const photoBad = (ph) => (ph.sharp != null && ph.sharp >= 0 && ph.sharp < BLUR.hold) || (ph.w > 0 && ph.h > 0 && Math.min(ph.w, ph.h) < BLUR.small);
  function reBlur(pid) {   // 운영자가 인정(2)한 글·게시판 글은 그대로
    const p = q('SELECT blur, board FROM posts WHERE id=?').get(pid);
    if (!p || p.blur === 2 || p.board) return;
    const bad = q('SELECT sharp, w, h FROM photos WHERE post_id=?').all(pid).some(photoBad);
    if ((p.blur === 1) !== bad) q('UPDATE posts SET blur=? WHERE id=?').run(bad ? 1 : 0, pid);
  }
  const sharpIn = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 && n < 100000 ? Math.round(n * 10) / 10 : null; };

  r.post('/api/posts', upAny, async (req, res) => {
    const files = req.files || [];
    try {
      if (!needUser(req, res)) return dropFiles(files);
      if (!needTerms(req, res)) return dropFiles(files);
      await arkData(2500);
      let body = String(req.body.body || '').trim().slice(0, 2000);
      const full = {}, thumb = {};
      for (const f of files) {
        const m = /^([ft])(\d{1,2})$/.exec(f.fieldname);
        if (!m) { dropFiles([f]); continue; }
        (m[1] === 'f' ? full : thumb)[m[2]] = f;
      }
      const idx = Object.keys(full).map(Number).sort((a, b) => a - b).slice(0, 10);
      const board = BOARD_NAME[req.body.board] ? req.body.board : '';
      const btitle = String(req.body.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      // v36.0 게시판 글 꾸미기: rich(HTML) 가 오면 허용한 꾸밈만 남기고, 글자만 뽑은 것을 body 로
      let rich = '';
      if (board && req.body.rich != null) {
        const R = T.cleanRich(req.body.rich, 2000);
        if (R.tooLong) { dropFiles(files); return fail(res, 400, '내용이 너무 깁니다. 2,000자까지 쓸 수 있습니다.'); }
        rich = R.html; body = R.text;
      }
      if (board && btitle.length < 2) { dropFiles(files); return fail(res, 400, '제목을 2자 이상 입력해 주세요.'); }
      if (board && !body && !idx.length) { dropFiles(files); return fail(res, 400, '내용을 입력해 주세요.'); }
      if (!idx.length && !body) { dropFiles(files); return fail(res, 400, '사진 또는 내용을 입력해 주세요.'); }
      // v35.2 (2026-12-07 사장님: 「하루 업로드와 댓글 개수 제한 없애줘」 → ① 클럽 한도) 30 → 300: 사실상 없음, 기계적 도배만 막음
      if (limited('post:' + req.user.id, 300, DAY)) { dropFiles(files); return fail(res, 429, '짧은 시간에 너무 많은 게시물이 등록되었습니다. 내일 다시 시도해 주세요.'); }
      // v37.7 속도 제한 · 다른 사람 사진(퍼온 글) 하루 개수
      const pw = paceWait(req, 'post');
      if (pw) { dropFiles(files); return res.status(429).json({ ok: false, error: paceMsg(res, pw), wait: pw }); }
      const src = board ? '' : (req.body.src_on === '1' ? String(req.body.src || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '');
      if (!board && req.body.src_on === '1' && src.length < 2) { dropFiles(files); return fail(res, 400, '다른 사람 사진은 출처를 적어 주세요. (예: @닉네임 · 인스타그램)'); }
      if (src && srcFull(req)) { dropFiles(files); return res.status(429).json({ ok: false, error: res.locals.t(SRC_FULL_MSG, { n: PACE.srcDay }) }); }
      // v37.14 아주 흐린 사진은 받지 않음 (게시판 글은 검사 안 함)
      if (!board && idx.some((i) => { const v = sharpIn(req.body['s' + i]); return v != null && v < BLUR.block; })) { dropFiles(files); return fail(res, 400, '초점이 맞지 않은 사진이 있습니다. 잎 무늬가 보이도록 다시 찍어 주세요.'); }
      const result = tx(db, () => {
        const plant = board ? null : pickPlant(req, req.body);
        const info = q('INSERT INTO posts(user_id,plant_id,body,created_at,board,title,rich,src) VALUES(?,?,?,?,?,?,?,?)').run(req.user.id, plant ? plant.id : null, body, now(), board, board ? btitle : '', rich, src);
        const pid = Number(info.lastInsertRowid);
        idx.forEach((i, ord) => {
          const f = full[i]; const t = thumb[i] || f;
          q('INSERT INTO photos(post_id,file,thumb,w,h,ord,sharp) VALUES(?,?,?,?,?,?,?)').run(pid, f.filename, t.filename,
            parseInt(req.body['w' + i], 10) || 0, parseInt(req.body['h' + i], 10) || 0, ord, board ? null : sharpIn(req.body['s' + i]));
        });
        if (!board && idx.length) reBlur(pid);   // v37.14 흐리거나 작은 사진이 있으면 이벤트 점수 보류
        const used = new Set(idx.flatMap((i) => [full[i].filename, (thumb[i] || full[i]).filename]));
        dropFiles(files.filter((f) => !used.has(f.filename)));
        const tags = board ? [] : setPostTags(pid, body, plant);   // 게시판 글은 품종 태그·종을 쓰지 않음
        if (!board) applyPickedSpecies(pid, req.body);
        const sp = q('SELECT species FROM posts WHERE id=?').get(pid).species;
        return { id: pid, tags, plant: plant ? plant.id : null, species: sp, speciesName: speciesName(sp) };
      });
      res.json({ ok: true, ...result, url: `${req.B}/p/${result.id}` });
      if (idx.length && !board) {
        const author = req.user.id, pid = result.id;
        setImmediate(() => {
          try {
            for (const f of q('SELECT follower_id FROM follows WHERE followee_id=?').all(author)) notify.add(f.follower_id, 'newpost', { actor: author, post: pid, ukey: `np:${pid}:${f.follower_id}` });
          } catch (e) { console.warn('[club] 새 사진 알림 실패:', e.message); }
        });
      }
    } catch (e) {
      dropFiles(files);
      if (!res.headersSent) fail(res, 400, e.message);
    }
  });

  r.post('/api/posts/:id/edit', async (req, res) => {
    if (!needUser(req, res)) return;
    const p = q('SELECT * FROM posts WHERE id=? AND deleted=0').get(parseInt(req.params.id, 10));
    if (!p || p.user_id !== req.user.id) return fail(res, 404, '본인의 게시물이 아닙니다.');
    await arkData(2500);
    try {
      let body = String(req.body.body || '').trim().slice(0, 2000);
      if (p.board) {   // v35.8 게시판 글 수정: 제목·말머리·내용 (v36.0 꾸미기 rich 포함)
        const bt = String(req.body.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (bt.length < 2) return fail(res, 400, '제목을 2자 이상 입력해 주세요.');
        const nb = BOARD_NAME[req.body.board] ? req.body.board : p.board;
        let rich = p.rich || '';
        if (req.body.rich != null) {
          const R = T.cleanRich(req.body.rich, 2000);
          if (R.tooLong) return fail(res, 400, '내용이 너무 깁니다. 2,000자까지 쓸 수 있습니다.');
          rich = R.html; body = R.text;
        }
        const nph = (q('SELECT COUNT(*) n FROM photos WHERE post_id=?').get(p.id) || {}).n || 0;
        if (!body && !nph) return fail(res, 400, '내용을 입력해 주세요.');
        q('UPDATE posts SET body=?, rich=?, title=?, board=?, edited_at=? WHERE id=?').run(body, rich, bt, nb, now(), p.id);
        if (req.body.order) {
          const ids = String(req.body.order).split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0);
          const have = q('SELECT id FROM photos WHERE post_id=? ORDER BY ord').all(p.id).map((x) => x.id);
          if (ids.length === have.length && new Set(ids).size === ids.length && ids.every((x) => have.includes(x))) ids.forEach((id, i) => q('UPDATE photos SET ord=? WHERE id=? AND post_id=?').run(i, id, p.id));
        }
        return res.json({ ok: true, url: `${req.B}/p/${p.id}` });
      }
      // v37.7 다른 사람 사진 체크·출처도 고칠 수 있음
      let src = p.src || '';
      if (req.body.src_on != null) {
        src = String(req.body.src_on) === '1' ? String(req.body.src || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
        if (String(req.body.src_on) === '1' && src.length < 2) return fail(res, 400, '다른 사람 사진은 출처를 적어 주세요. (예: @닉네임 · 인스타그램)');
      }
      tx(db, () => {
        const plant = pickPlant(req, req.body);
        q('UPDATE posts SET body=?, plant_id=?, edited_at=?, src=? WHERE id=?').run(body, plant ? plant.id : null, now(), src, p.id);
        // v34.9 대표 사진 바꾸기: order = 사진 번호를 새 순서대로 (이 글의 사진이 빠짐없이 한 번씩일 때만)
        if (req.body.order) {
          const ids = String(req.body.order).split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0);
          const have = q('SELECT id FROM photos WHERE post_id=? ORDER BY ord').all(p.id).map((x) => x.id);
          if (ids.length === have.length && new Set(ids).size === ids.length && ids.every((x) => have.includes(x))) {
            ids.forEach((id, i) => q('UPDATE photos SET ord=? WHERE id=? AND post_id=?').run(i, id, p.id));
          }
        }
        if (String(req.body.species_pick || '') === 'auto') q("UPDATE posts SET species_src='auto' WHERE id=?").run(p.id);
        setPostTags(p.id, body, plant);
        applyPickedSpecies(p.id, req.body);
      });
      res.json({ ok: true, url: `${req.B}/p/${p.id}` });
    } catch (e) { fail(res, 400, e.message); }
  });

  r.post('/api/posts/:id/delete', (req, res) => {
    if (!needUser(req, res)) return;
    const p = q('SELECT * FROM posts WHERE id=? AND deleted=0').get(parseInt(req.params.id, 10));
    if (!p || (p.user_id !== req.user.id && !req.isAdmin)) return fail(res, 404, '본인의 게시물이 아닙니다.');
    q('UPDATE posts SET deleted=1 WHERE id=?').run(p.id);
    q('UPDATE tags SET pinned_post=NULL WHERE pinned_post=?').run(p.id);
    res.json({ ok: true });
  });

  // v37.8 댓글 좋아요 — 누르면 켜고 다시 누르면 끔 · 내 댓글은 못 누름 · 댓글 쓴 분에게 알림(같은 댓글은 30분에 한 번만 폰 알림)
  r.post('/api/comments/:id/like', (req, res) => {
    if (!needUser(req, res)) return;
    const c = q(`SELECT c.id, c.user_id, c.post_id FROM comments c JOIN posts p ON p.id=c.post_id
                 WHERE c.id=? AND c.hidden=0 AND c.deleted=0 AND p.hidden=0 AND p.deleted=0`).get(parseInt(req.params.id, 10));
    if (!c) return fail(res, 404, '댓글이 없습니다.');
    if (c.user_id === req.user.id) return fail(res, 400, '내 댓글에는 좋아요를 누를 수 없습니다.');
    if (limited('clike:' + req.user.id, 600, DAY)) return fail(res, 429, '잠시 후 다시 시도해 주세요.');
    const had = q('SELECT 1 FROM comment_likes WHERE comment_id=? AND user_id=?').get(c.id, req.user.id);
    const lk = `clike:${c.id}:${req.user.id}`;
    if (had) { q('DELETE FROM comment_likes WHERE comment_id=? AND user_id=?').run(c.id, req.user.id); notify.remove(lk); }
    else { q('INSERT INTO comment_likes(comment_id,user_id,created_at) VALUES(?,?,?)').run(c.id, req.user.id, now()); notify.add(c.user_id, 'clike', { actor: req.user.id, post: c.post_id, comment: c.id, ukey: lk }); }
    const n = q('SELECT COUNT(*) n FROM comment_likes WHERE comment_id=?').get(c.id).n;
    res.json({ ok: true, liked: !had, n });
  });

  r.post('/api/posts/:id/like', (req, res) => {
    if (!needUser(req, res)) return;
    const p = q('SELECT id, user_id FROM posts p WHERE id=? AND p.hidden=0 AND p.deleted=0').get(parseInt(req.params.id, 10));   // v35.8 게시판 글도 (좋아요·댓글)
    if (!p) return fail(res, 404, '게시물이 없습니다.');
    const had = q('SELECT 1 FROM likes WHERE post_id=? AND user_id=?').get(p.id, req.user.id);
    const lk = `like:${p.id}:${req.user.id}`;
    if (had) { q('DELETE FROM likes WHERE post_id=? AND user_id=?').run(p.id, req.user.id); notify.remove(lk); }
    else { q('INSERT INTO likes(post_id,user_id,created_at) VALUES(?,?,?)').run(p.id, req.user.id, now()); notify.add(p.user_id, 'like', { actor: req.user.id, post: p.id, ukey: lk }); }
    const n = q('SELECT COUNT(*) n FROM likes WHERE post_id=?').get(p.id).n;
    res.json({ ok: true, liked: !had, n });
  });

  r.post('/api/posts/:id/comments', (req, res) => {
    if (!needUser(req, res)) return;
    if (!needTerms(req, res)) return;
    const p = q('SELECT id, user_id FROM posts p WHERE id=? AND p.hidden=0 AND p.deleted=0').get(parseInt(req.params.id, 10));   // v35.8 게시판 글도 (좋아요·댓글)
    if (!p) return fail(res, 404, '게시물이 없습니다.');
    if (isBlocked(p.user_id, req.user.id)) return fail(res, 403, '이 게시물에는 댓글을 등록할 수 없습니다.');
    // v36.1 (2026-12-08 사장님: 「댓글을 길게 썼더니 지워지는데, 제한 없애줘」) 500자에서 몰래 잘리던 것 → 10,000자(사실상 없음) · 넘으면 자르지 않고 안내
    const body = String(req.body.body || '').trim();
    if (!body) return fail(res, 400, '댓글을 입력해 주세요.');
    if (body.length > 10000) return fail(res, 400, '댓글이 너무 깁니다. 10,000자까지 쓸 수 있습니다.');
    // v35.2 100 → 1,000 (사실상 없음, 기계적 도배만 막음)
    if (limited('cmt:' + req.user.id, 1000, DAY)) return fail(res, 429, '짧은 시간에 너무 많은 댓글이 등록되었습니다. 내일 다시 시도해 주세요.');
    { const cw = paceWait(req, 'cmt'); if (cw) return res.status(429).json({ ok: false, error: paceMsg(res, cw), wait: cw }); }   // v37.7 속도 제한
    // v36.0 대댓글 — parent_id 가 있으면 그 댓글의 맨 위 댓글 아래에 (1단) · 답글 받는 사람에게 알림
    let top = 0, toUser = 0;
    const pid0 = parseInt(req.body.parent_id, 10) || 0;
    if (pid0) {
      const pc = q('SELECT id, user_id, parent_id, deleted, hidden FROM comments WHERE id=? AND post_id=?').get(pid0, p.id);
      if (!pc || pc.deleted || pc.hidden) return fail(res, 404, '답글을 달 댓글이 없습니다. (삭제되었을 수 있습니다)');
      if (isBlocked(pc.user_id, req.user.id)) return fail(res, 403, '이 댓글에는 답글을 등록할 수 없습니다.');
      top = pc.parent_id || pc.id; toUser = pc.user_id;
    }
    const info = q('INSERT INTO comments(post_id,user_id,body,created_at,parent_id,to_user_id) VALUES(?,?,?,?,?,?)').run(p.id, req.user.id, body, now(), top, toUser);
    const cid = Number(info.lastInsertRowid);
    if (toUser) notify.add(toUser, 'reply', { actor: req.user.id, post: p.id, comment: cid, ukey: `rp:${cid}` });
    if (p.user_id !== toUser) notify.add(p.user_id, 'comment', { actor: req.user.id, post: p.id, comment: cid, ukey: `cmt:${cid}` });
    res.json({ ok: true, id: cid });
  });

  // v36.2 (2026-12-08 사장님: 「댓글 수정이 안 돼. 왜 이래」 — 원래 없던 기능) 내 댓글 고치기 · 「수정됨」 표시
  r.post('/api/comments/:id/edit', (req, res) => {
    if (!needUser(req, res)) return;
    const c = q('SELECT * FROM comments WHERE id=? AND deleted=0').get(parseInt(req.params.id, 10));
    if (!c || c.user_id !== req.user.id) return fail(res, 404, '본인의 댓글이 아닙니다.');
    const body = String(req.body.body || '').trim();
    if (!body) return fail(res, 400, '댓글을 입력해 주세요.');
    if (body.length > 10000) return fail(res, 400, '댓글이 너무 깁니다. 10,000자까지 쓸 수 있습니다.');
    if (body !== c.body) q('UPDATE comments SET body=?, edited_at=? WHERE id=?').run(body, now(), c.id);
    res.json({ ok: true, id: c.id });
  });

  r.post('/api/comments/:id/delete', (req, res) => {
    if (!needUser(req, res)) return;
    const c = q('SELECT * FROM comments WHERE id=? AND deleted=0').get(parseInt(req.params.id, 10));
    if (!c || (c.user_id !== req.user.id && !req.isAdmin)) return fail(res, 404, '본인의 댓글이 아닙니다.');
    q('UPDATE comments SET deleted=1 WHERE id=?').run(c.id);
    notify.remove(`cmt:${c.id}`); notify.remove(`rp:${c.id}`);
    res.json({ ok: true });
  });

  // =============================================================
  // 팔로우 (v29)
  // =============================================================
  function followCounts(uid) {
    return {
      followers: (q('SELECT COUNT(*) n FROM follows f JOIN users u ON u.id=f.follower_id WHERE f.followee_id=? AND u.blocked=0').get(uid) || {}).n || 0,
      following: (q('SELECT COUNT(*) n FROM follows f JOIN users u ON u.id=f.followee_id WHERE f.follower_id=? AND u.blocked=0').get(uid) || {}).n || 0,
    };
  }
  r.post('/api/follow', (req, res) => {
    if (!needUser(req, res)) return;
    const u = q('SELECT id, nick FROM users WHERE nick_key=? AND blocked=0').get(String(req.body.nick || '').toLowerCase());
    if (!u) return fail(res, 404, '회원을 찾을 수 없습니다');
    if (u.id === req.user.id) return fail(res, 400, '본인은 팔로우할 수 없습니다.');
    const had = q('SELECT 1 FROM follows WHERE follower_id=? AND followee_id=?').get(req.user.id, u.id);
    if (!had && (isBlocked(req.user.id, u.id) || isBlocked(u.id, req.user.id))) return fail(res, 403, '이 회원은 팔로우할 수 없습니다.');
    const fk = `follow:${u.id}:${req.user.id}`;
    const want = req.body.on === undefined ? !had : !!req.body.on;
    if (want && !had) {
      if (limited('follow:' + req.user.id, 300, DAY)) return fail(res, 429, '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.');
      q('INSERT INTO follows(follower_id,followee_id,created_at) VALUES(?,?,?)').run(req.user.id, u.id, now());
      notify.add(u.id, 'follow', { actor: req.user.id, ukey: fk });
    } else if (!want && had) {
      q('DELETE FROM follows WHERE follower_id=? AND followee_id=?').run(req.user.id, u.id);
      notify.remove(fk);
    }
    const fc = followCounts(u.id);
    res.json({ ok: true, following: want, followers: fc.followers, followingN: fc.following });
  });
  // 팔로워 · 팔로잉 목록
  r.get('/u/:nick/follows', (req, res) => {
    const u = q('SELECT * FROM users WHERE nick_key=?').get(String(req.params.nick || '').toLowerCase());
    if (!u && oldNickRedirect(req, res)) return;
    if (!u) return res.status(404), page(res, 'msg', { title: '회원을 찾을 수 없습니다', msg: '닉네임을 다시 확인해 주세요.' });
    const tab = req.query.tab === 'following' ? 'following' : 'followers';
    const rows = tab === 'followers'
      ? q('SELECT u.* FROM follows f JOIN users u ON u.id=f.follower_id WHERE f.followee_id=? AND u.blocked=0 ORDER BY f.created_at DESC LIMIT 300').all(u.id)
      : q('SELECT u.* FROM follows f JOIN users u ON u.id=f.followee_id WHERE f.follower_id=? AND u.blocked=0 ORDER BY f.created_at DESC LIMIT 300').all(u.id);
    withTiers(rows);
    const mine = req.user ? new Set(q('SELECT followee_id id FROM follows WHERE follower_id=?').all(req.user.id).map((x) => x.id)) : new Set();
    rows.forEach((x) => { x.iFollow = mine.has(x.id); });
    page(res, 'follows', { u, tab, rows, fol: followCounts(u.id), title: req.t('{nick}님의 온실', { nick: u.nick }), rawTitle: true });
  });

  // =============================================================
  // 알림 (v29) — 🔔 목록 · 폰 알림 켜기/끄기
  // =============================================================
  r.get('/noti', (req, res) => {
    if (!req.user) return loginRedirect(req, res);
    const list = notify.list(req.user.id);
    notify.markRead(req.user.id);
    res.locals.notiN = 0;
    page(res, 'noti', { list, pushKey: notify.publicKey, subN: notify.subCount(req.user.id), title: '알림' });
  });
  r.post('/api/push/sub', (req, res) => {
    if (!needUser(req, res)) return;
    if (limited('pushsub:' + req.user.id, 30, DAY)) return fail(res, 429, '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.');
    if (!notify.subscribe(req.user.id, req.body.sub, req.headers['user-agent'])) return fail(res, 400, '잘못된 요청입니다.');
    // 켜자마자 한 번 보내서 폰에서 확인되게
    const t = I18N.makeT(req.user.lang || req.lang);
    notify.pushTo(req.user.id, { title: t('휴대폰 알림이 설정되었습니다.'), body: t('댓글·좋아요·팔로우 소식을 휴대폰 알림으로 보내 드립니다.'), url: 'noti', tag: 'welcome' }).catch(() => {});
    res.json({ ok: true, n: notify.subCount(req.user.id) });
  });
  r.post('/api/push/unsub', (req, res) => {
    if (!needUser(req, res)) return;
    notify.unsubscribe(req.user.id, req.body.endpoint);
    res.json({ ok: true, n: notify.subCount(req.user.id) });
  });
  if (DEV) {
    r.get('/_pushlog', (req, res) => res.json(notify.pushLog));
    r.post('/_diaryrun', (req, res) => res.json({ ok: true, n: notify.diaryReminders() }));
    r.post('/_shoprefresh', async (req, res) => { await shop.refresh(); res.json({ ok: true, n: shop.state.items.length, error: shop.state.error, complete: shop.state.complete }); });
  }

  // 공유 카드에 넣는 QR (클럽 주소만)
  function clubOrigin(req) { return CLUB_URL || `${req.protocol}://${req.get('host')}${req.B}`; }
  r.get('/qr.svg', (req, res) => {
    const u = String(req.query.u || '');
    const okHost = [clubOrigin(req), `${req.protocol}://${req.get('host')}`].some((o) => u.startsWith(o + '/'));
    if (!okHost || u.length > 400 || /[^\x21-\x7e]/.test(u)) return res.status(400).send('bad');
    const qr = qrcode(0, 'M'); qr.addData(u); qr.make();
    const svg = qr.createSvgTag({ cellSize: 8, margin: 2 }).replace(/fill="black"/g, 'fill="#1F4129"').replace(/fill="#000000"/g, 'fill="#1F4129"');
    res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(svg);
  });

  // v33.6 회원 차단 (구글 플레이 UGC 정책): 차단하면 서로 팔로우가 풀리고, 그 회원의 글·댓글·알림이 나에게 보이지 않음
  r.post('/api/block', (req, res) => {
    if (!needUser(req, res)) return;
    const u = q('SELECT id, nick FROM users WHERE nick_key=?').get(String(req.body.nick || '').toLowerCase());
    if (!u) return fail(res, 404, '회원을 찾을 수 없습니다');
    if (u.id === req.user.id) return fail(res, 400, '본인은 차단할 수 없습니다.');
    if (limited('block:' + req.user.id, 100, DAY)) return fail(res, 429, '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.');
    tx(db, () => {
      q('INSERT OR IGNORE INTO blocks(blocker_id,blocked_id,created_at) VALUES(?,?,?)').run(req.user.id, u.id, now());
      q('DELETE FROM follows WHERE (follower_id=? AND followee_id=?) OR (follower_id=? AND followee_id=?)').run(req.user.id, u.id, u.id, req.user.id);
      q('DELETE FROM notifs WHERE user_id=? AND actor_id=?').run(req.user.id, u.id);
    });
    res.json({ ok: true });
  });
  r.post('/api/unblock', (req, res) => {
    if (!needUser(req, res)) return;
    const u = q('SELECT id FROM users WHERE nick_key=?').get(String(req.body.nick || '').toLowerCase());
    if (u) q('DELETE FROM blocks WHERE blocker_id=? AND blocked_id=?').run(req.user.id, u.id);
    res.json({ ok: true });
  });

  r.post('/api/report', (req, res) => {
    if (!needUser(req, res)) return;
    const postId = parseInt(req.body.post_id, 10) || null;
    const cmtId = parseInt(req.body.comment_id, 10) || null;
    const tu = req.body.user ? q('SELECT id, nick FROM users WHERE nick_key=?').get(String(req.body.user).toLowerCase()) : null;   // v33.6 회원 신고
    if (!postId && !cmtId && !tu) return fail(res, 400, '무엇을 신고하는지 알 수 없습니다.');
    if (tu && tu.id === req.user.id) return fail(res, 400, '본인은 신고할 수 없습니다.');
    if (limited('rep:' + req.user.id, 20, DAY)) return fail(res, 429, '신고가 너무 많습니다.');
    q('INSERT INTO reports(post_id,comment_id,user_id,reason,created_at,target_user_id) VALUES(?,?,?,?,?,?)').run(postId, cmtId, req.user.id, String(req.body.reason || '').slice(0, 200), now(), tu ? tu.id : null);
    // v37.8 (2026-12-09 사장님: 「신고 접수 문자가 왔는데 이거 뭐야? 무슨 댓글인지도」) — 문자에 쓴 사람·내용 앞부분·바로 가는 주소
    let what = postId ? '글 #' + postId : cmtId ? '댓글 #' + cmtId : '회원 ' + tu.nick, link = '';
    try {
      if (cmtId) {
        const c = q('SELECT c.post_id, c.body, u.nick FROM comments c LEFT JOIN users u ON u.id=c.user_id WHERE c.id=?').get(cmtId);
        if (c) { what += ` (${c.nick || '탈퇴'}: ${String(c.body || '').replace(/\s+/g, ' ').slice(0, 40)})`; link = `${originOf(req)}${req.B}/p/${c.post_id}#c${cmtId}`; }
      } else if (postId) {
        const p = q('SELECT p.body, u.nick FROM posts p LEFT JOIN users u ON u.id=p.user_id WHERE p.id=?').get(postId);
        if (p) { what += ` (${p.nick || '탈퇴'}: ${String(p.body || '').replace(/\s+/g, ' ').slice(0, 30)})`; link = `${originOf(req)}${req.B}/p/${postId}`; }
      }
    } catch (e) { /* 문자는 그대로 */ }
    if (messaging.sendAdminAlert) messaging.sendAdminAlert(`[하월시아 클럽] 신고 접수\n${what}\n까닭: ${String(req.body.reason || '').slice(0, 60)}\n신고한 분: ${req.user.nick}${link ? '\n' + link : ''}`).catch(() => {});
    res.json({ ok: true });
  });

  // 태그 자동완성 — 글쓰기(#입력)와 v37.11 태그 검색이 같이 씀
  //  search: true 면 「내 온실 식물 이름」 후보는 뺌 (글쓰기용) · 합쳐진 옛 태그를 치면 지금 태그를 맨 앞에
  function tagFind(k, user, opt) {
    opt = opt || {};
    const lim = opt.limit || 14;
    const out = [];
    const seen = new Set();
    if (k && opt.search) {
      const rk = resolveTag(k);
      if (rk !== k) {
        const x = q(`SELECT t.key, t.label, COUNT(p.id) n FROM tags t LEFT JOIN post_tags pt ON pt.tag_key=t.key LEFT JOIN posts p ON p.id=pt.post_id AND ${VISIBLE} WHERE t.key=? GROUP BY t.key`).get(rk);
        if (x) { seen.add(x.key); out.push({ key: x.key, word: T.tagWord(x.label), label: x.label, n: x.n, ark: ark.official.has(x.key) }); }
      }
    }
    const rows = k
      ? q(`SELECT t.key, t.label, COUNT(p.id) n FROM tags t LEFT JOIN post_tags pt ON pt.tag_key=t.key LEFT JOIN posts p ON p.id=pt.post_id AND ${VISIBLE}
           WHERE t.merged_into='' AND instr(t.key, ?)>0 GROUP BY t.key ORDER BY (substr(t.key,1,length(?))=?) DESC, n DESC LIMIT ?`).all(k, k, k, Math.max(12, lim))
      : q(`SELECT t.key, t.label, COUNT(p.id) n FROM tags t JOIN post_tags pt ON pt.tag_key=t.key JOIN posts p ON p.id=pt.post_id AND ${VISIBLE}
           WHERE t.merged_into='' GROUP BY t.key ORDER BY n DESC LIMIT ?`).all(Math.max(12, lim));
    for (const x of rows) { if (seen.has(x.key)) continue; seen.add(x.key); out.push({ key: x.key, word: T.tagWord(x.label), label: x.label, n: x.n, ark: ark.official.has(x.key) }); }
    if (opt.search && k) out.sort((a, b) => ((b.key === k) - (a.key === k)) || (b.key.startsWith(k) - a.key.startsWith(k)) || (b.n - a.n));   // 똑같은 것 → 앞이 같은 것 → 사진 많은 것
    // v34.8: 내 온실 식물 이름도 후보로 (띄어 쓴 이름이어도 붙여서 넣음) — 글쓰기 때만
    if (k && user && !opt.search) {
      for (const p of q('SELECT name, tag_key FROM plants WHERE user_id=? AND deleted=0 AND tag_key<>\'\' ORDER BY id DESC LIMIT 200').all(user.id)) {
        if (seen.has(p.tag_key) || !p.tag_key.includes(k)) continue;
        seen.add(p.tag_key); out.push({ key: p.tag_key, word: T.tagWord(p.name), label: p.name, n: 0, ark: false, mine: true });
      }
    }
    if (k) {
      const extra = [];
      for (const [kk, name] of ark.names) {
        if (seen.has(kk) || !kk.includes(k)) continue;
        extra.push({ key: kk, word: T.tagWord(name), label: name, n: 0, ark: ark.official.has(kk), pre: kk.startsWith(k) });
      }
      extra.sort((a, b) => (b.ark - a.ark) || (b.pre - a.pre) || a.label.localeCompare(b.label, 'ko'));
      out.push(...extra.slice(0, Math.max(0, lim - out.length)));
    }
    return out.slice(0, lim);
  }
  // 친 글자와 똑같은 태그(합쳐진 옛 이름이면 지금 태그) — 없으면 ''
  function exactTag(k) {
    if (!k) return '';
    const rk = resolveTag(k);
    return (q('SELECT 1 FROM tags WHERE key=? AND merged_into=\'\'').get(rk) || ark.names.has(rk)) ? rk : '';
  }
  // =============================================================
  // v37.20 (2026-12-25 사장님: 「손님들이 닉네임으로 검색하는 방법도 있어?」 → A안 한 검색창에 태그·회원 함께)
  //  닉네임 일부로 찾기 · 예전 닉네임(nick_history)으로도 · 똑같은 닉네임 > 앞부분 같음 > 들어 있음 > 글 많은 순
  //  안 나옴: 이용 정지(blocked) 회원 · 내가 차단한 회원 (탈퇴 회원은 계정이 지워져 원래 없음)
  // =============================================================
  function findUsers(text, viewer, limit) {
    const k = String(text || '').normalize('NFC').toLowerCase().replace(/^[@＠#＃\s]+/, '').replace(/\s+/g, '').slice(0, 30);
    if (!k) return [];
    const like = '%' + k.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    const blk = blockedIds(viewer && viewer.id);
    const rows = q(`SELECT u.id, u.nick, u.nick_key, '' old FROM users u WHERE u.blocked=0 AND u.nick_key LIKE ? ESCAPE '\\'
      UNION ALL SELECT u.id, u.nick, u.nick_key, h.old_key old FROM nick_history h JOIN users u ON u.id=h.user_id WHERE u.blocked=0 AND h.old_key LIKE ? ESCAPE '\\'
      LIMIT 300`).all(like, like);
    const best = new Map();
    for (const r of rows) {
      if (blk.has(r.id)) continue;
      const key = r.old || r.nick_key;
      const rank = (key === k ? 0 : key.startsWith(k) ? 1 : 2) + (r.old ? 3 : 0);   // 지금 닉네임이 먼저
      const b = best.get(r.id);
      if (!b || rank < b.rank) best.set(r.id, { id: r.id, nick: r.nick, old: r.old || '', rank });
    }
    const list = [...best.values()];
    if (!list.length) return [];
    const ids = list.map((x) => x.id), ph = ids.map(() => '?').join(',');
    const pn = new Map(q(`SELECT p.user_id, COUNT(*) n FROM posts p WHERE ${VISIBLE} AND p.user_id IN (${ph}) GROUP BY p.user_id`).all(...ids).map((x) => [x.user_id, x.n]));
    list.forEach((x) => { x.posts = pn.get(x.id) || 0; });
    list.sort((a, b) => a.rank - b.rank || b.posts - a.posts || a.nick.localeCompare(b.nick));
    return withTiers(list.slice(0, limit || 10));
  }
  const exactUser = (text) => { const k = String(text || '').normalize('NFC').toLowerCase().replace(/^[@＠#＃\s]+/, '').replace(/\s+/g, ''); return k ? q('SELECT nick FROM users WHERE nick_key=? AND blocked=0').get(k) : null; };
  function userJson(req, u) {
    const t = res_t(req);
    const f = avIds.get(u.id);
    return { nick: u.nick, url: `${req.B}/u/${encodeURIComponent(u.nick)}`, old: u.old, n: u.posts, av: f ? `${req.B}/media/${f}` : '',
      tier: [!u.op && u.tier ? u.tier.icon + t(u.tier.name) : '', u.breeder ? u.breeder.icon + t(u.breeder.name) : ''].filter(Boolean).join(' ') };
  }
  const res_t = (req) => I18N.makeT(req.lang);

  r.get('/api/tags', async (req, res) => {
    await arkData(1200);
    const search = req.query.for === 'search';
    const k = T.tagKey(req.query.q || '');
    const out = { ok: true, list: tagFind(k, req.user, { search, limit: search ? 20 : 14 }) };
    if (search) {
      out.exact = exactTag(k);   // 검색 화면 엔터: 이게 있으면 바로 그 태그 화면
      out.users = findUsers(req.query.q, req.user, 8).map((u) => userJson(req, u));   // v37.20 회원
      const eu = out.exact ? null : exactUser(req.query.q);
      if (eu) out.exactUser = `${req.B}/u/${encodeURIComponent(eu.nick)}`;   // 엔터: 똑같은 닉네임이면 그 온실
    }
    res.json(out);
  });

  // v37.11 (2026-12-13 사장님: 「해시태그 검색 기능」 — B안 머리줄 🔍 → 검색 화면 · 태그를 고르면 그 태그 화면)
  //  치는 동안 /api/tags?for=search 로 후보 · 최근 찾은 태그(이 폰에만) · 인기 태그
  //  자바스크립트가 없어도: /search?q=미카 → 똑같은 태그가 있으면 그 태그 화면으로, 없으면 비슷한 태그 목록
  r.get('/search', async (req, res) => {
    await arkData(1200);
    const qtext = String(req.query.q || '').slice(0, 60);
    const k = T.tagKey(qtext);
    const ex = exactTag(k);
    if (ex) return res.redirect(req.B + '/t/' + encodeURIComponent(ex));
    const list = k ? tagFind(k, req.user, { search: true, limit: 30 }) : [];
    const users = qtext ? findUsers(qtext, req.user, 10) : [];   // v37.20 회원
    const popular = tagFind('', req.user, { search: true, limit: 20 });
    page(res, 'search', { tab: 'search', qtext, list, users, popular, title: '검색' });
  });

  // =============================================================
  // 내 식물 · 보증서 연결
  // =============================================================
  r.post('/api/plants', (req, res) => {
    if (!needUser(req, res)) return;
    const name = String(req.body.name || '').trim().slice(0, 40);
    if (!name) return fail(res, 400, '식물 이름을 입력해 주세요.');
    if ((q('SELECT COUNT(*) n FROM plants WHERE user_id=? AND deleted=0').get(req.user.id) || {}).n >= 500) return fail(res, 400, '식물은 500개까지 등록할 수 있습니다.');
    const tk = resolveTag(T.tagKey(name));
    const info = q('INSERT INTO plants(user_id,name,tag_key,created_at) VALUES(?,?,?,?)').run(req.user.id, name, tk, now());
    res.json({ ok: true, id: Number(info.lastInsertRowid), url: `${req.B}/plant/${Number(info.lastInsertRowid)}` });
  });
  r.post('/api/plants/:id/edit', (req, res) => {
    if (!needUser(req, res)) return;
    const pl = q('SELECT * FROM plants WHERE id=? AND user_id=? AND deleted=0').get(parseInt(req.params.id, 10), req.user.id);
    if (!pl) return fail(res, 404, '내 식물이 아닙니다.');
    const name = String(req.body.name || '').trim().slice(0, 40);
    if (!name) return fail(res, 400, '이름을 입력해 주세요.');
    const tk = pl.cert_status === 'ok' ? pl.tag_key : resolveTag(T.tagKey(name));
    q('UPDATE plants SET name=?, tag_key=? WHERE id=?').run(name, tk, pl.id);
    res.json({ ok: true });
  });
  r.post('/api/plants/:id/delete', (req, res) => {
    if (!needUser(req, res)) return;
    const pl = q('SELECT * FROM plants WHERE id=? AND user_id=? AND deleted=0').get(parseInt(req.params.id, 10), req.user.id);
    if (!pl) return fail(res, 404, '내 식물이 아닙니다.');
    q('UPDATE plants SET deleted=1 WHERE id=?').run(pl.id);
    q('UPDATE posts SET plant_id=NULL WHERE plant_id=?').run(pl.id); // 글은 남기고 식물 연결만 푼다
    res.json({ ok: true, url: `${req.B}/me` });
  });

  // 보증서 연결: ① 문자로 받은 구매자 전용 링크(?k=) → 바로 정품 / ② 넘버만 → 등록 번호가 같으면 바로, 아니면 운영자 확인
  function parseCertInput(s) {
    const str = String(s || '').trim();
    const m = /certificate\/([^?#\s]+)(?:\?[^#\s]*?\bk=([0-9a-fA-F]+))?/.exec(str);
    if (m) { let id = m[1]; try { id = decodeURIComponent(id); } catch (e) {} return { id: id.trim(), k: (m[2] || '').toLowerCase() }; }
    return { id: str.replace(/\s+/g, ''), k: '' };
  }
  const certKeyOf = (id) => String(id || '').replace(/[\s\-_.]/g, '').toUpperCase();

  r.post('/api/plants/:id/cert', async (req, res) => {
    if (!needUser(req, res)) return;
    const pl = q('SELECT * FROM plants WHERE id=? AND user_id=? AND deleted=0').get(parseInt(req.params.id, 10), req.user.id);
    if (!pl) return fail(res, 404, '내 식물이 아닙니다.');
    const { id, k } = parseCertInput(req.body.input);
    if (!id || id.length < 4) return fail(res, 400, '보증서 링크 또는 넘버를 입력해 주세요.');
    if (limited('cert:' + req.user.id, 10, 3600 * 1000)) return fail(res, 429, '1시간에 10회까지 확인할 수 있습니다.');
    const ck = certKeyOf(id);
    const taken = q("SELECT pl.id, u.nick FROM plants pl JOIN users u ON u.id=pl.user_id WHERE pl.cert_key=? AND pl.cert_status='ok' AND pl.deleted=0 AND pl.id<>?").get(ck, pl.id);
    if (taken) return fail(res, 409, '이 넘버는 이미 다른 회원의 식물에 정품으로 연결되어 있습니다. 소유권을 이전하셨다면 운영자에게 문의해 주세요.');
    let info = null, auto = false, how = '';
    try {
      const plant = sheets.findById ? await withTimeout(sheets.findById(id), 8000) : null;
      if (plant) {
        const hist = String(plant['소유이력'] || '').split('\n').filter((x) => x.trim());
        info = { 고유번호: plant['고유번호'], 품종명: plant['품종명'], 등급: plant['등급'], 육종가: plant['육종가'], 육종연도: plant['육종연도'],
          모본: plant['모본'], 부본: plant['부본'], 상태: plant['상태'], 사진URL: plant['사진URL'], 이력수: hist.length, 출처: '보증서' };
        if (k && k === String(certToken(plant['고유번호']) || '').toLowerCase()) { auto = true; how = '구매자 전용 링크'; }
        else if (k && k === String(certToken(id) || '').toLowerCase()) { auto = true; how = '구매자 전용 링크'; }
      } else if (sheets.findRoyalByNumber) {
        const row = await withTimeout(sheets.findRoyalByNumber(id), 8000);
        if (row) {
          info = { 고유번호: id, 품종명: row.이름미리보기 || '', 등급: '', 출처: '등급 시트(' + row._sheet + ')' };
          { const z = (x) => T.digits(x).replace(/^0+/, ''); if (keyKind(req.user.phone) === 'kr' && z(row.제출자연락처) && z(row.제출자연락처) === z(req.user.phone)) { auto = true; how = '정품 등록 번호 일치'; } }   // v37.0 시트 연락처 앞 0 이 빠져 있어도
        }
      }
    } catch (e) {
      return fail(res, 503, '방주 장부를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }
    if (!info) return fail(res, 404, '방주에 등록되지 않은 넘버입니다. 보증서에 적힌 넘버를 그대로 입력해 주세요.');
    if (auto && info.상태 && !/정품/.test(info.상태)) auto = false; // 보증서가 아직 미인증이면 운영자 확인
    const status = auto ? 'ok' : 'pending';
    const vname = String(info.품종명 || '').split('\n')[0].trim();
    const tk = vname ? resolveTag(T.tagKey(vname)) : pl.tag_key;
    if (vname) ensureTag(tk, vname);
    q('UPDATE plants SET cert_no=?, cert_key=?, cert_status=?, cert_info=?, cert_note=?, cert_at=?, tag_key=? WHERE id=?')
      .run(String(info.고유번호 || id), ck, status, JSON.stringify(info), how, now(), tk || pl.tag_key, pl.id);
    // 이 식물로 올린 글들에도 품종 태그를 붙인다
    for (const p of q('SELECT * FROM posts WHERE plant_id=? AND deleted=0').all(pl.id)) setPostTags(p.id, p.body, { tag_key: tk || pl.tag_key, name: pl.name });
    if (!auto && messaging.sendAdminAlert) messaging.sendAdminAlert(`[하월시아 클럽] 보증서 연결 확인 요청\n${req.user.nick} · ${info.고유번호} ${vname}`).catch(() => {});
    res.json({ ok: true, status, how });
  });
  r.post('/api/plants/:id/cert/remove', (req, res) => {
    if (!needUser(req, res)) return;
    const pl = q('SELECT * FROM plants WHERE id=? AND user_id=? AND deleted=0').get(parseInt(req.params.id, 10), req.user.id);
    if (!pl) return fail(res, 404, '내 식물이 아닙니다.');
    q("UPDATE plants SET cert_no='', cert_key='', cert_status='', cert_info='', cert_note='', cert_at=0 WHERE id=?").run(pl.id);
    res.json({ ok: true });
  });

  // =============================================================
  // 운영자
  // =============================================================
  r.get('/admin', async (req, res) => {
    if (!req.isAdmin) return page(res, 'admin_login', { error: null, title: '운영자' });
    await arkData(1500);
    const pending = q(`SELECT pl.*, u.nick, u.phone,
        (SELECT ph.thumb FROM photos ph JOIN posts p ON p.id=ph.post_id WHERE p.plant_id=pl.id AND p.deleted=0 ORDER BY p.id DESC, ph.ord LIMIT 1) cover
      FROM plants pl JOIN users u ON u.id=pl.user_id WHERE pl.cert_status='pending' AND pl.deleted=0 ORDER BY pl.cert_at`).all();
    for (const p of pending) { try { p.info = JSON.parse(p.cert_info || '{}'); } catch (e) { p.info = {}; } }
    const reports = q(`SELECT rp.*, u.nick, tu.nick target_nick, c.post_id c_post, c.body c_body, c.hidden c_hidden, c.deleted c_deleted, cu.nick c_nick
                       FROM reports rp LEFT JOIN users u ON u.id=rp.user_id LEFT JOIN users tu ON tu.id=rp.target_user_id
                       LEFT JOIN comments c ON c.id=rp.comment_id LEFT JOIN users cu ON cu.id=c.user_id
                       WHERE rp.done=0 ORDER BY rp.id DESC LIMIT 100`).all();   // v37.8 댓글 신고는 내용·쓴 사람까지
    const tagRows = q(`SELECT t.key, t.label, t.pinned_post, t.species, COUNT(p.id) n FROM tags t LEFT JOIN post_tags pt ON pt.tag_key=t.key LEFT JOIN posts p ON p.id=pt.post_id AND ${VISIBLE}
                       WHERE t.merged_into='' GROUP BY t.key ORDER BY n DESC, t.label LIMIT 600`).all();
    const typos = [];
    for (let i = 0; i < tagRows.length && typos.length < 30; i++) for (let j = i + 1; j < tagRows.length && typos.length < 30; j++) {
      const a = tagRows[i], b = tagRows[j];
      if (T.nearlySame(a.key, b.key)) {
        const big = (ark.names.has(a.key) || a.n >= b.n) && !ark.names.has(b.key) ? a : (ark.names.has(b.key) ? b : (a.n >= b.n ? a : b));
        typos.push({ from: big === a ? b : a, to: big });
      }
    }
    const hidden = cards(q('SELECT id FROM posts WHERE hidden=1 AND deleted=0 ORDER BY id DESC LIMIT 50').all().map((x) => x.id), req.user);
    const stats = {
      users: q('SELECT COUNT(*) n FROM users').get().n,
      posts: q('SELECT COUNT(*) n FROM posts WHERE deleted=0').get().n,
      week: q('SELECT COUNT(*) n FROM posts WHERE deleted=0 AND created_at>=?').get(now() - 7 * DAY).n,
      certs: q("SELECT COUNT(*) n FROM plants WHERE cert_status='ok' AND deleted=0").get().n,
      ark: q("SELECT COUNT(*) n FROM users WHERE ark_no<>''").get().n,
    };
    const users = q(`SELECT u.*, (SELECT COUNT(*) FROM posts p WHERE p.user_id=u.id AND p.deleted=0) n FROM users u ORDER BY u.id DESC LIMIT 200`).all();
    const spList = speciesList().map((x) => ({ ...x, n: q('SELECT COUNT(*) n FROM posts WHERE species=? AND deleted=0').get(x.id).n }));
    const etcN = q("SELECT COUNT(*) n FROM posts WHERE species IS NULL AND deleted=0 AND board=''").get().n;
    // 🛒 판매 연결: 품종 태그마다 판매중 상품 수 (많은 순 40개)
    const shopRows = shop.enabled ? q("SELECT key, label, shop_off FROM tags WHERE merged_into=''").all()
      .map((tg) => ({ key: tg.key, label: tg.label, off: !!tg.shop_off, n: shop.match(tg.key).n })).filter((x) => x.n > 0)
      .sort((x, y) => y.n - x.n).slice(0, 40) : [];
    const shopInfo = { enabled: shop.enabled, n: shop.state.items.length, at: shop.state.at, error: shop.state.error, complete: shop.state.complete, url: shop.SHOP_URL };
    const pushN = (q('SELECT COUNT(DISTINCT user_id) n FROM push_subs').get() || {}).n || 0;
    // 🏆 이벤트: 설정 + 지금 순위 20명 (연락용 번호는 운영자만)
    const evc = ev.cfg(), evs = ev.state();
    const evTop = evs.rows.slice(0, 20).map((r) => Object.assign({}, r, { phone: (q('SELECT phone FROM users WHERE id=?').get(r.userId) || {}).phone || '' }));
    const evEx = (evc.exclude || []).length ? q(`SELECT id, nick FROM users WHERE id IN (${evc.exclude.map(() => '?').join(',')})`).all(...evc.exclude) : [];
    const evAdm = { cfg: evc, phase: evs.phase, voided: evs.voided, top: evs.top, prizes: evs.prizes, at: evs.at, rows: evTop, ex: evEx, startYmd: ev.kstYmd(evc.start), endYmd: ev.kstYmd(evc.end) };
    const staffList = q("SELECT id, nick, staff, maker_name, maker_auto FROM users WHERE staff<>'' OR maker_name<>'' OR maker_auto<>'' ORDER BY id").all().map((x) => ({ ...x, br: breederOf(x.id) }));
    const makerList = [...ark.makers.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    // v37.14 흐린 사진: 점수 보류 글 + 아직 검사 안 한 사진 수
    const blurPosts = q(`SELECT p.id, p.created_at, p.user_id, u.nick FROM posts p JOIN users u ON u.id=p.user_id
                         WHERE p.blur=1 AND p.deleted=0 AND p.board='' ORDER BY p.id DESC LIMIT 100`).all();
    for (const bp of blurPosts) bp.photos = q('SELECT id, thumb, sharp, w, h FROM photos WHERE post_id=? ORDER BY ord').all(bp.id).map((ph) => Object.assign(ph, { bad: photoBad(ph) }));
    const blurAdm = { cfg: BLUR, list: blurPosts,
      todo: q("SELECT COUNT(*) n FROM photos ph JOIN posts p ON p.id=ph.post_id WHERE ph.sharp IS NULL AND p.deleted=0 AND p.board=''").get().n,
      okN: q("SELECT COUNT(*) n FROM posts WHERE blur=2 AND deleted=0").get().n };
    let hofAdm = null; try { hofAdm = hof.adminView(String(req.query.hm || '')); } catch (e) { console.warn('[명예의 전당] 운영자 화면:', e.message); }   // v37.18
    page(res, 'admin', { hofAdm, blurAdm, staffList, makerList, disk: diskInfo(), bk: deps.bucketStatus ? deps.bucketStatus() : null, evAdm, privacyAdm: privacyCfg(), pending, reports, tagRows, typos, hidden, stats, users, spList, etcN, shopRows, shopInfo, pushN, arkReady: ark.t > 0, arkOfficial: ark.official.size, arkNames: ark.names.size, title: '운영자' });
  });
  r.post('/admin/login', (req, res) => {
    if (limited('adm:' + req.ip, 10, 15 * 60 * 1000)) return page(res, 'admin_login', { error: '잠시 뒤에 다시 해 주세요.', title: '운영자' });
    const a = Buffer.from(String(req.body.password || '')); const b = Buffer.from(String(ADMIN_PASSWORD));
    if (!ADMIN_PASSWORD || a.length !== b.length || !crypto.timingSafeEqual(a, b)) { console.warn('[club] 운영자 로그인 실패 ip=' + req.ip); return page(res, 'admin_login', { error: '비밀번호가 올바르지 않습니다.', title: '운영자' }); }
    console.log('[club] 운영자 로그인 성공 ip=' + req.ip + ' ua=' + String(req.get('user-agent') || '').slice(0, 80));
    newSession(req, res, req.user ? req.user.id : null, true);
    res.redirect(req.B + ADMIN_URL);
  });
  r.post('/admin/logout', (req, res) => {
    if (req.sess) q('UPDATE sessions SET admin=0 WHERE token=?').run(req.sess.token);
    res.redirect(req.B + '/');
  });

  r.post('/api/admin/pin', (req, res) => {
    if (!needAdmin(req, res)) return;
    const key = resolveTag(T.tagKey(req.body.tag));
    const postId = parseInt(req.body.post_id, 10) || null;
    if (!q('SELECT 1 FROM tags WHERE key=?').get(key)) return fail(res, 404, '없는 태그입니다.');
    if (postId && !q('SELECT 1 FROM post_tags WHERE post_id=? AND tag_key=?').get(postId, key)) return fail(res, 400, '이 태그가 붙은 글이 아닙니다.');
    q('UPDATE tags SET pinned_post=? WHERE key=?').run(postId, key);
    res.json({ ok: true });
  });
  r.post('/api/admin/hide', (req, res) => {
    if (!needAdmin(req, res)) return;
    const id = parseInt(req.body.post_id, 10);
    q('UPDATE posts SET hidden=? WHERE id=?').run(req.body.hidden ? 1 : 0, id);
    if (req.body.hidden) q('UPDATE tags SET pinned_post=NULL WHERE pinned_post=?').run(id);
    res.json({ ok: true });
  });
  r.post('/api/admin/comment-hide', (req, res) => {
    if (!needAdmin(req, res)) return;
    q('UPDATE comments SET hidden=? WHERE id=?').run(req.body.hidden ? 1 : 0, parseInt(req.body.comment_id, 10));
    res.json({ ok: true });
  });
  r.post('/api/admin/merge', async (req, res) => {
    if (!needAdmin(req, res)) return;
    const from = resolveTag(T.tagKey(req.body.from));
    const to = resolveTag(T.tagKey(req.body.to));
    if (!from || !to) return fail(res, 400, '태그 두 개를 모두 입력해 주세요.');
    if (from === to) return fail(res, 400, '같은 태그입니다.');
    if (!q('SELECT 1 FROM tags WHERE key=?').get(from)) return fail(res, 404, `#${req.body.from} 태그가 없습니다.`);
    await arkData(0);
    const moved = tx(db, () => {
      ensureTag(to, String(req.body.to || '').replace(/^#/, ''));
      const rows = q('SELECT post_id FROM post_tags WHERE tag_key=?').all(from);
      for (const x of rows) q('INSERT OR IGNORE INTO post_tags(post_id,tag_key) VALUES(?,?)').run(x.post_id, to);
      q('DELETE FROM post_tags WHERE tag_key=?').run(from);
      q('UPDATE plants SET tag_key=? WHERE tag_key=?').run(to, from);
      q('UPDATE tags SET species=COALESCE(species,(SELECT species FROM tags WHERE key=?)) WHERE key=?').run(from, to);
      q("UPDATE tags SET merged_into=?, pinned_post=NULL WHERE key=?").run(to, from);
      q("UPDATE tags SET merged_into=? WHERE merged_into=?").run(to, from);
      return rows.length;
    });
    recomputeSpeciesForTag(to);
    res.json({ ok: true, moved, to });
  });
  // 종 목록 고치기: add / rename / move / delete
  r.post('/api/admin/species', (req, res) => {
    if (!needAdmin(req, res)) return;
    const a = String(req.body.action || '');
    const id = parseInt(req.body.id, 10) || 0;
    const name = String(req.body.name || req.body.value || '').trim().slice(0, 20);
    if (a === 'add') {
      if (!name) return fail(res, 400, '종 이름을 입력해 주세요.');
      if (/^etc$/i.test(name)) return fail(res, 400, 'ETC 는 따로 만들지 않아도 맨 끝에 항상 있습니다.');
      if (q('SELECT 1 FROM species WHERE name=?').get(name)) return fail(res, 409, '이미 있는 종입니다.');
      const mx = (q('SELECT MAX(ord) m FROM species').get() || {}).m || 0;
      q('INSERT INTO species(name,ord,created_at) VALUES(?,?,?)').run(name, mx + 1, now());
      return res.json({ ok: true });
    }
    const sp = q('SELECT * FROM species WHERE id=?').get(id);
    if (!sp) return fail(res, 404, '없는 종입니다.');
    if (a === 'i18n') {
      // "English / 简体 / 繁體" 를 / 로 나눠 받는다
      const parts = String(req.body.value || req.body.names || '').split('/').map((x) => x.trim().slice(0, 40));
      q('UPDATE species SET name_en=?, name_zhs=?, name_zht=? WHERE id=?').run(parts[0] || '', parts[1] || '', parts[2] || parts[1] || '', id);
    } else if (a === 'rename') {
      if (!name) return fail(res, 400, '이름을 입력해 주세요.');
      q('UPDATE species SET name=? WHERE id=?').run(name, id);
    } else if (a === 'move') {
      const list = speciesList(); const i = list.findIndex((x) => x.id === id); const j = i + (parseInt(req.body.dir, 10) < 0 ? -1 : 1);
      if (j >= 0 && j < list.length) { [list[i], list[j]] = [list[j], list[i]]; list.forEach((x, k) => q('UPDATE species SET ord=? WHERE id=?').run(k + 1, x.id)); }
    } else if (a === 'delete') {
      tx(db, () => {
        q('UPDATE tags SET species=NULL WHERE species=?').run(id);
        q("UPDATE posts SET species=NULL WHERE species=?").run(id);
        q('DELETE FROM species WHERE id=?').run(id);
      });
    } else return fail(res, 400, '알 수 없는 동작입니다.');
    res.json({ ok: true });
  });
  // 품종 태그 → 종 연결 (직접 고르지 않은 예전 글도 함께 바뀜)
  // 🛒 판매 연결: 지금 다시 읽기 · 품종마다 끄기/켜기
  // 🏆 활동왕 이벤트 화면 (꺼져 있으면 운영자만 미리 보기)
  r.get('/event', (req, res) => {
    const c = ev.cfg();
    if (!c.on && !req.isAdmin) return res.redirect(req.B + '/');
    const st = ev.state();
    const my = req.user ? ev.mine(st, req.user.id) : null;
    const show = st.rows.slice(0, Math.max(10, st.prizes.length));
    const meRow = my && my.me && my.me.rank > show.length ? my.me : null;
    const bk = req.user && st.phase !== 'soon' ? ev.breakdown(req.user.id) : null;   // v37.5 내 「인정 내역」
    page(res, 'event', { st, my, show, meRow, groups: ev.groups(c.prizes), voidGroups: ev.groups(c.prizes.slice(0, c.voidN)), startYmd: ev.kstYmd(c.start), endYmd: ev.kstYmd(c.end),
      tf: tfOf(res.locals.t), title: c.title, rawTitle: false, bk });
  });
  r.post('/api/admin/event', (req, res) => {
    if (!needAdmin(req, res)) return;
    const a = String(req.body.action || '');
    const c = ev.cfg();
    const todayStart = ev.kstDayStart(ev.kstYmd(now()));
    if (a === 'on') { c.on = true; if (!c.start) c.start = todayStart; ev.save(c); return res.json({ ok: true, start: ev.kstYmd(c.start) }); }
    if (a === 'off') { c.on = false; ev.save(c); return res.json({ ok: true }); }
    if (a === 'recalc') { ev.clearFinal(); return res.json({ ok: true }); }
    if (a === 'exclude' || a === 'include') {
      const id = parseInt(req.body.user_id, 10);
      const set = new Set((c.exclude || []).map(Number));
      if (a === 'exclude') set.add(id); else set.delete(id);
      c.exclude = [...set]; ev.save(c); ev.clearFinal(); return res.json({ ok: true });
    }
    if (a === 'save') {
      const b = req.body;
      const num = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
      const title = String(b.title || '').trim().slice(0, 40);
      if (!title) return fail(res, 400, '이벤트 이름을 입력해 주세요.');
      // 시작일을 비우면: 켜져 있으면 지금 시작일 그대로(없으면 오늘), 꺼져 있으면 켜는 날
      const start = b.start ? ev.kstDayStart(b.start) : (c.on ? (c.start || todayStart) : 0);
      const endDay = ev.kstDayStart(b.end);
      if (b.start && !start) return fail(res, 400, '시작일은 2026-11-17 형식으로 입력해 주세요.');
      if (!endDay) return fail(res, 400, '마감일은 2026-12-31 형식으로 입력해 주세요.');
      const end = endDay + 24 * 3600 * 1000 - 1;
      if (start && end <= start) return fail(res, 400, '마감일은 시작일 이후여야 합니다.');
      const prizes = String(b.prizes || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 30);
      if (!prizes.length) return fail(res, 400, '상품을 한 줄에 하나씩 입력해 주세요 (1위부터).');
      Object.assign(c, {
        title, start, end, prizes, announce: String(b.announce || '').trim().slice(0, 40),
        minTop: num(b.minTop, 0, 100000, 150), voidN: num(b.voidN, 0, prizes.length, 2),
        postPt: num(b.postPt, 1, 100, 3), cmtPt: num(b.cmtPt, 0, 100, 1), postDay: num(b.postDay, 1, 50, 3), cmtDay: num(b.cmtDay, 0, 200, 10), cmtMin: num(b.cmtMin, 1, 50, 5),
      });
      ev.save(c); ev.clearFinal();
      return res.json({ ok: true });
    }
    fail(res, 400, '알 수 없는 동작입니다.');
  });
  r.post('/api/admin/shop', async (req, res) => {
    if (!needAdmin(req, res)) return;
    const a = String(req.body.action || '');
    if (a === 'refresh') { await shop.refresh(); return res.json({ ok: !shop.state.error, n: shop.state.items.length, error: shop.state.error }); }
    if (a === 'toggle') {
      const key = T.tagKey(req.body.tag || '');
      const tg = q('SELECT key, shop_off FROM tags WHERE key=?').get(key);
      if (!tg) return fail(res, 404, '없는 태그입니다.');
      q('UPDATE tags SET shop_off=? WHERE key=?').run(tg.shop_off ? 0 : 1, key);
      return res.json({ ok: true, off: !tg.shop_off });
    }
    fail(res, 400, '알 수 없는 동작입니다.');
  });

  r.post('/api/admin/tag-species', (req, res) => {
    if (!needAdmin(req, res)) return;
    const key = resolveTag(T.tagKey(req.body.tag));
    if (!q('SELECT 1 FROM tags WHERE key=?').get(key)) return fail(res, 404, '없는 태그입니다.');
    const v = String(req.body.species || '');
    const id = parseInt(v, 10) || null;
    if (id && !q('SELECT 1 FROM species WHERE id=?').get(id)) return fail(res, 404, '없는 종입니다.');
    q('UPDATE tags SET species=? WHERE key=?').run(id, key);
    const n = recomputeSpeciesForTag(key);
    res.json({ ok: true, updated: n, name: speciesName(id) });
  });
  // 글 하나의 종을 운영자가 고치기
  r.post('/api/admin/post-species', (req, res) => {
    if (!needAdmin(req, res)) return;
    const pid = parseInt(req.body.post_id, 10);
    if (!q('SELECT 1 FROM posts WHERE id=?').get(pid)) return fail(res, 404, '없는 글입니다.');
    const v = String(req.body.species || '');
    if (v === 'auto') { q("UPDATE posts SET species_src='auto' WHERE id=?").run(pid); q("UPDATE posts SET species=? WHERE id=?").run(autoSpecies(postTagKeys(pid)), pid); }
    else applyPickedSpecies(pid, { species_pick: 'user', species: v });
    res.json({ ok: true });
  });

  r.post('/api/admin/label', (req, res) => {
    if (!needAdmin(req, res)) return;
    const key = resolveTag(T.tagKey(req.body.tag));
    const label = String(req.body.label || '').trim().slice(0, 40);
    if (!label || T.tagKey(label) !== key) return fail(res, 400, '보이는 이름만 바꿀 수 있습니다. (띄어쓰기·대소문자 정도)');
    q('UPDATE tags SET label=? WHERE key=?').run(label, key);
    res.json({ ok: true });
  });
  r.post('/api/admin/cert', (req, res) => {
    if (!needAdmin(req, res)) return;
    const pl = q('SELECT * FROM plants WHERE id=? AND deleted=0').get(parseInt(req.body.plant_id, 10));
    if (!pl) return fail(res, 404, '식물이 없습니다.');
    if (req.body.action === 'approve') {
      const taken = q("SELECT id FROM plants WHERE cert_key=? AND cert_status='ok' AND deleted=0 AND id<>?").get(pl.cert_key, pl.id);
      if (taken) return fail(res, 409, '이 넘버는 이미 다른 식물에 정품으로 연결되어 있습니다.');
      q("UPDATE plants SET cert_status='ok', cert_note=?, cert_at=? WHERE id=?").run('운영자 확인', now(), pl.id);
    } else {
      q("UPDATE plants SET cert_status='rejected', cert_note=? WHERE id=?").run(String(req.body.note || '운영자 확인 불가').slice(0, 100), pl.id);
    }
    res.json({ ok: true });
  });
  r.post('/api/admin/block', (req, res) => {
    if (!needAdmin(req, res)) return;
    const id = parseInt(req.body.user_id, 10);
    q('UPDATE users SET blocked=? WHERE id=?').run(req.body.blocked ? 1 : 0, id);
    if (req.body.blocked) q('DELETE FROM sessions WHERE user_id=? AND admin=0').run(id);
    res.json({ ok: true });
  });
  // v37.14 흐린 사진 — 인정(점수 들어감) · 숨김 · 삭제 (숨김·삭제는 원래부터 점수에서 빠짐)
  // v37.18 명예의 전당 바꾸기 — {month, rank, post_id(0 = 빼기)} · {month, reset:1} = 자동 결과로 되돌리기
  r.post('/api/admin/hof', (req, res) => {
    if (!needAdmin(req, res)) return;
    try {
      const month = String(req.body.month || '');
      if (req.body.reset) hof.reset(month);
      else hof.setRank(month, parseInt(req.body.rank, 10), parseInt(req.body.post_id, 10) || 0);
      res.json({ ok: true });
    } catch (e) { fail(res, 400, e.message); }
  });
  r.post('/api/admin/blur', (req, res) => {
    if (!needAdmin(req, res)) return;
    const id = parseInt(req.body.post_id, 10), act = String(req.body.act || '');
    const p = q('SELECT id FROM posts WHERE id=? AND deleted=0').get(id);
    if (!p) return fail(res, 404, '없는 글입니다.');
    if (act === 'ok') q('UPDATE posts SET blur=2 WHERE id=?').run(id);
    else if (act === 'hide') { q('UPDATE posts SET hidden=1 WHERE id=?').run(id); q('UPDATE tags SET pinned_post=NULL WHERE pinned_post=?').run(id); }
    else if (act === 'del') { q('UPDATE posts SET deleted=1 WHERE id=?').run(id); q('UPDATE tags SET pinned_post=NULL WHERE pinned_post=?').run(id); console.log('[club] 흐린 사진 글 삭제 #' + id); }
    else return fail(res, 400, '알 수 없는 동작입니다.');
    res.json({ ok: true });
  });
  // v37.14 기존 사진 검사 — 운영자 브라우저가 사진을 받아 선명도를 재서 돌려줌 (서버에는 사진 분석 도구가 없음)
  r.get('/api/admin/blur/todo', (req, res) => {
    if (!needAdmin(req, res)) return;
    const rows = q(`SELECT ph.id, ph.file FROM photos ph JOIN posts p ON p.id=ph.post_id
                    WHERE ph.sharp IS NULL AND p.deleted=0 AND p.board='' ORDER BY ph.id DESC LIMIT 24`).all();
    const left = q("SELECT COUNT(*) n FROM photos ph JOIN posts p ON p.id=ph.post_id WHERE ph.sharp IS NULL AND p.deleted=0 AND p.board=''").get().n;
    res.json({ ok: true, left, items: rows.map((x) => ({ id: x.id, url: `${req.B}/media/${x.file}` })) });
  });
  r.post('/api/admin/blur/score', (req, res) => {
    if (!needAdmin(req, res)) return;
    const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 50) : [];
    const pids = new Set();
    tx(db, () => {
      for (const it of items) {
        const id = parseInt(it.id, 10); if (!id) continue;
        const ph = q('SELECT id, post_id, w, h FROM photos WHERE id=? AND sharp IS NULL').get(id); if (!ph) continue;
        const v = sharpIn(it.s);
        const w = ph.w || (parseInt(it.w, 10) || 0), h = ph.h || (parseInt(it.h, 10) || 0);
        q('UPDATE photos SET sharp=?, w=?, h=? WHERE id=?').run(v == null ? -1 : v, w, h, id);
        pids.add(ph.post_id);
      }
      for (const pid of pids) reBlur(pid);
    });
    const held = pids.size ? q(`SELECT COUNT(*) n FROM posts WHERE blur=1 AND id IN (${[...pids].map(() => '?').join(',')})`).get(...pids).n : 0;
    res.json({ ok: true, n: items.length, held });
  });
  r.post('/api/admin/report-done', (req, res) => {
    if (!needAdmin(req, res)) return;
    q('UPDATE reports SET done=1 WHERE id=?').run(parseInt(req.body.id, 10));
    res.json({ ok: true });
  });
  r.post('/api/admin/ark-refresh', async (req, res) => {
    if (!needAdmin(req, res)) return;
    await refreshArk();
    res.json({ ok: true, official: ark.official.size, names: ark.names.size });
  });

  if (DEV) r.get('/_missing', (req, res) => res.json([...MISSING].sort()));

  r.use((req, res) => { res.status(404); page(res, 'msg', { title: '페이지가 없습니다', msg: '주소를 다시 확인해 주세요.' }); });
  r.use((err, req, res, next) => {
    console.error('[club] 오류:', err);
    if (res.headersSent) return;
    res.status(500);
    if (req.path.startsWith('/api/')) return res.json({ ok: false, error: '서버 오류: ' + err.message });
    page(res, 'msg', { title: '일시적인 오류가 발생했습니다', msg: '다시 시도해 주세요.' });
  });

  // ---- v33.6 저장 공간: 운영자 화면에 표시 + 70%·90% 넘으면 사장님께 문자 한 번씩 ----
  function diskInfo() {
    try {
      const st = fs.statfsSync(DATA_DIR);
      const total = st.blocks * st.bsize, free = st.bavail * st.bsize;
      if (!total) return null;
      const used = total - free;
      return { total, used, free, pct: Math.round(used / total * 100) };
    } catch (e) { return null; }
  }
  function diskWatch() {
    const d = diskInfo(); if (!d) return;
    const prev = parseInt((q("SELECT v FROM kv WHERE k='disk_alert'").get() || {}).v || '0', 10) || 0;
    const level = d.pct >= 90 ? 90 : d.pct >= 70 ? 70 : 0;
    const gb = (n) => (n / 1e9).toFixed(1) + 'GB';
    if (level > prev && messaging.sendAdminAlert) {
      messaging.sendAdminAlert(`[하월시아 클럽] 저장 공간 ${d.pct}% 사용 (${gb(d.used)} / ${gb(d.total)})\n${level >= 90 ? '곧 사진을 올릴 수 없게 됩니다. 바로 정리하거나 공간을 늘려 주세요.' : '공간 늘리기(백업 창고로 사진 옮기기 또는 요금제 변경)를 준비해 주세요.'}`).catch(() => {});
    }
    if (level !== prev && (level > prev || d.pct < 60)) q("INSERT OR REPLACE INTO kv(k,v) VALUES('disk_alert',?)").run(String(level));
  }
  setTimeout(diskWatch, 5 * 60 * 1000).unref();
  setInterval(diskWatch, 6 * 3600 * 1000).unref();

  // ---- 매일 데이터베이스 사본 (14일치) ----
  const BK = path.join(DATA_DIR, 'backups');
  function backup() {
    try {
      fs.mkdirSync(BK, { recursive: true });
      const f = path.join(BK, 'club-' + T.ymd(now()).replace(/\./g, '-') + '.db');
      if (!fs.existsSync(f)) db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`);
      const list = fs.readdirSync(BK).filter((x) => /^club-.*\.db$/.test(x)).sort();
      while (list.length > 14) fs.unlinkSync(path.join(BK, list.shift()));
      // 개인정보처리방침에 적은 대로: 인증 문자 기록 30일, 안 쓰는 로그인 180일 뒤 지움
      q('DELETE FROM sms_codes WHERE created_at<?').run(now() - 30 * DAY);
      q('DELETE FROM sessions WHERE last_at<?').run(now() - SESSION_DAYS * DAY);
    } catch (e) { console.warn('[club] 백업 실패:', e.message); }
  }
  setTimeout(backup, 4 * 60 * 1000).unref();
  notify.startDiaryJob();
  shop.start();
  setInterval(backup, 6 * 3600 * 1000).unref();

  // 방주 가입 신청(/join)에서 쓰는 것: 휴대폰 번호로 클럽 활동 확인
  function statsByPhone(phone) {
    // v37.0 방주 가입을 이메일로 신청한 해외 손님 → 클럽도 이메일로 찾음
    const em = mailer.normEmail(phone);
    const u = em ? (q('SELECT * FROM users WHERE email=?').get(em) || q('SELECT * FROM users WHERE phone=?').get('em:' + em)) : q('SELECT * FROM users WHERE phone=?').get(T.normPhone(phone));
    if (!u) return { found: false, posts: 0, comments: 0, tier: tierOf({}) };
    withTiers([u]);
    return { found: true, nick: u.nick, posts: u.act.posts, comments: u.act.comments, tier: u.tier, ark: !!u.tier.ark, blocked: !!u.blocked };
  }

  // 방주 갤러리(/list)용: 품종 태그마다 대표 사진 = 같은 이름 태그 게시물 중 조회수가 가장 많은 글의 첫 사진
  // 조회수가 같으면 좋아요 → 댓글 → 최근 글 순. 숨김·삭제 글, 이용 제한 회원 글은 뺌. 5분 동안 기억
  let topCache = { t: 0, map: new Map() };
  function topPhotosByTag() {
    if (now() - topCache.t < 5 * 60 * 1000) return topCache.map;
    const rows = q(`SELECT pt.tag_key k, p.id, p.views, p.created_at, u.nick,
        (SELECT COUNT(*) FROM likes l WHERE l.post_id=p.id) lk,
        (SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.deleted=0 AND c.hidden=0) cm,
        (SELECT ph.file FROM photos ph WHERE ph.post_id=p.id ORDER BY ph.ord, ph.id LIMIT 1) file,
        (SELECT ph.thumb FROM photos ph WHERE ph.post_id=p.id ORDER BY ph.ord, ph.id LIMIT 1) thumb
      FROM post_tags pt JOIN posts p ON p.id=pt.post_id JOIN users u ON u.id=p.user_id
      WHERE ${VISIBLE} AND u.blocked=0 AND EXISTS(SELECT 1 FROM photos ph WHERE ph.post_id=p.id)`).all();
    const to = new Map(), seen = new Map(), map = new Map();
    const better = (a, b) => a.views !== b.views ? a.views > b.views : a.lk !== b.lk ? a.lk > b.lk : a.cm !== b.cm ? a.cm > b.cm : a.created_at > b.created_at;
    for (const r0 of rows) {
      if (!to.has(r0.k)) to.set(r0.k, resolveTag(r0.k));
      const k = to.get(r0.k);
      if (!seen.has(k)) seen.set(k, new Set());
      seen.get(k).add(r0.id);
      const cur = map.get(k);
      if (!cur || better(r0, cur)) map.set(k, Object.assign({}, r0, { k }));
    }
    for (const [k, v] of map) v.n = seen.get(k).size;
    topCache = { t: now(), map };
    return map;
  }
  const clubBase = () => CLUB_URL || '/club';
  const tagLink = (key) => clubBase() + '/t/' + encodeURIComponent(key);
  const postLink = (id) => clubBase() + '/p/' + id;

  console.log('🌿 하월시아 클럽이 켜졌습니다. 데이터: ' + DATA_DIR);
  return { db, router: r, refreshArk, statsByPhone, topPhotosByTag, tagLink, postLink, TIERS };
}

module.exports = { mountClub, TIERS, tierOf };
