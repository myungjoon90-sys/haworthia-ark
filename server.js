// =============================================================
// server.js  —  지양하월시아 방주 프로젝트 디지털 보증서 시스템 (v4)
// 주요 경로(URL):
//   GET  /certificate/:id     → 고객용 디지털 보증서 페이지
//   GET  /royal               → 로얄넘버 정품 등록 (고객 공개 페이지)
//   GET  /admin               → 관리자 로그인 → 통합 등록·발송 페이지로 이동
//   GET  /admin/new           → 개체 등록 + 보증서 발송 (통합 페이지)
//   GET  /admin/sheet/:key    → 녹박/적박/골드/로얄 시트 실시간 뷰어
//   GET  /admin/settings      → 설정(수정·추가 기능 백로그)
//   GET  /admin/resend        → 기존 개체 보증서 재발송
//   GET  /api/next-number     → 등급 선택 시 다음 넘버 자동 제안
//   GET  /api/varieties       → 품종명 자동완성 목록
//   GET  /healthz             → 서버 상태 확인용
// =============================================================

require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const multer = require('multer');

const sheets = require('./lib/sheets');
const messaging = require('./lib/messaging');

const app = express();
const PORT = process.env.PORT || 3000;

// ---- 하월시아 클럽 (club.haworthia.co.kr · 방주 주소에서는 /club) — 방주 경로보다 먼저 연결 ----
//  운영자 비밀번호: Railway 변수 CLUB_ADMIN_PASSWORD (없으면 ADMIN_PASSWORD)
const { mountClub } = require('./club');
let bucketBackup = null;   // v33.6 백업 창고 (아래 DATA_DIR 정한 뒤 켬)
const club = mountClub(app, {
  sheets, messaging,
  bucketStatus: () => (bucketBackup ? bucketBackup.status() : null),
  certToken: (id) => certToken(id),
  adminPassword: process.env.CLUB_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '',
  sessionSecret: process.env.SESSION_SECRET || 'jiyang-ark-secret',
});

const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me';

// ---- v35.6 (2026-12-07 사장님: 「관리자 버튼 없애고 주소도 바꿔줘. 해커가 벌써 뚫었대」) ----
//  관리자 주소 = Railway 변수 ADMIN_PATH (저장소가 공개라 실제 주소는 코드·문서에 적지 않음. 없으면 예전처럼 /admin)
//  ADMIN_PATH 가 있으면: 그 주소로만 관리자 화면이 열리고, 예전 /admin 은 「없는 페이지」(404) — 주소가 있다는 것도 안 알려 줌
//  화면 안 링크·폼·이동 주소의 /admin 은 보낼 때 새 주소로 바꿔 줌 (관리자 화면 파일은 그대로 둠)
const crypto_ = require('crypto');
const ADMIN_PATH = '/' + String(process.env.ADMIN_PATH || 'admin').trim().replace(/^\/+|\/+$/g, '');
const ADMIN_HIDDEN = ADMIN_PATH !== '/admin' && /^\/[A-Za-z0-9_-]{4,64}$/.test(ADMIN_PATH);
function adminOut(s) { return ADMIN_HIDDEN ? String(s).replace(/(["'`(=])\/admin(?=[\/"'`?#)&]|$)/g, '$1' + ADMIN_PATH) : s; }
app.use((req, res, next) => {
  if (!ADMIN_HIDDEN) return next();
  const p = req.path;
  if (p === ADMIN_PATH || p.startsWith(ADMIN_PATH + '/')) {
    req.url = '/admin' + req.url.slice(ADMIN_PATH.length);
    // 숨긴 주소가 검색에 잡히거나, 바깥으로 나가는 요청(글꼴 등)에 주소가 실려 나가지 않게
    res.set('X-Robots-Tag', 'noindex, nofollow'); res.set('Referrer-Policy', 'no-referrer');
    const redirect = res.redirect.bind(res), render = res.render.bind(res);
    res.redirect = function (a, b) {   // redirect(url) 또는 redirect(상태, url)
      if (typeof a === 'number') return redirect(a, adminOut('"' + b).slice(1));
      return redirect(adminOut('"' + a).slice(1));
    };
    res.render = (view, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; opts = {}; }
      render(view, opts, (err, html) => (cb ? cb(err, err ? html : adminOut(html)) : err ? next(err) : res.send(adminOut(html))));
    };
    return next();
  }
  // 예전 /admin 은 없는 주소와 똑같은 답(express 기본 404)을 보냄 → 관리자 화면이 있다는 것도 모르게
  if (p === '/admin' || p.startsWith('/admin/')) {
    const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    return res.status(404).set('Content-Security-Policy', "default-src 'none'").set('X-Content-Type-Options', 'nosniff')
      .type('html').send('<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot ' + esc(req.method) + ' ' + esc(req.originalUrl.split('?')[0]) + '</pre>\n</body>\n</html>\n');
  }
  next();
});
// 로그인 막기: 같은 곳에서 15분에 10번 틀리면 잠시 막음 · 5번째 틀리면 사장님께 문자 · 성공·실패를 로그에 남김(나중에 확인용)
const adminFails = new Map();
function adminPwTag() { return crypto_.createHash('sha256').update('ark-admin:' + ADMIN_PASSWORD).digest('hex').slice(0, 16); }

// ---- 사진 저장 폴더 (Railway 볼륨 /data 가 있으면 거기에, 없으면 로컬 폴더) ----
const PHOTO_DIR = process.env.PHOTO_DIR || (fs.existsSync('/data') ? '/data/photos' : path.join(__dirname, 'photos_local'));
try { fs.mkdirSync(PHOTO_DIR, { recursive: true }); } catch (e) { console.warn('사진 폴더 생성 실패:', e.message); }

// ---- 갤러리 사진: 시트가 쓰기를 막아도 서버에 먼저 저장해 바로 보이게 (v29.1) ----
const { makeGalleryPending } = require('./lib/gallery_pending');
const DATA_DIR = fs.existsSync('/data') ? '/data' : path.join(PHOTO_DIR, '..');
const gallery = makeGalleryPending({ sheets, dataDir: DATA_DIR });
// v33.6 백업 창고: 버킷 변수가 있으면 6시간마다 /data 의 바뀐 파일(클럽 DB 사본·사진·방주 백업)을 버킷에 복사
const { makeBucketBackup } = require('./lib/bucket_backup');
bucketBackup = makeBucketBackup({ dataDir: DATA_DIR, alert: (m) => messaging.sendAdminAlert(m).catch(() => {}) });
bucketBackup.start();
// v33: 시트가 쓰기를 거절해도 손님 신청(정품 등록·멤버십 가입)을 잃지 않도록 서버에 먼저 보관 → 풀리면 자동 기록
const { makeWriteQueue, isSheetTrouble, korErr } = require('./lib/write_queue');
const writeq = makeWriteQueue({ dataDir: DATA_DIR });
const _arkListRaw = sheets.getArkList, _arkRowsRaw = sheets.listArkListRows, _arkSetRaw = sheets.setArkListPhoto, _arkAddRaw = sheets.addArkListRow, _arkVideoRaw = sheets.setArkListVideo;
sheets.getArkList = async (...a) => gallery.applyGroups(await _arkListRaw.apply(sheets, a));
const galleryFlush = () => gallery.flush((...a) => _arkRowsRaw.apply(sheets, a), (...a) => _arkSetRaw.apply(sheets, a), (...a) => _arkAddRaw.apply(sheets, a), (...a) => _arkVideoRaw.apply(sheets, a)).catch((e) => ({ error: korErr(e) }));
// 쓰기가 막혔을 때: 드라이브에 이유를 물어봄 (읽기만) → 「잠금」이면 푸는 방법을 알려 줌
// 잠금도 아니고 편집 권한도 있는데 403 이면: 시트 소유자 구글 계정 저장용량 초과가 가장 흔한 원인 (2026-11-22 확인)
const STORAGE_HINT = ' 잠금·권한은 정상이라, 시트 주인 구글 계정의 저장용량(무료 15GB)이 가득 찼을 가능성이 큽니다 — one.google.com/storage 에서 확인해 주세요.';
async function galleryWhy(err) {
  let why = gallery.explain(err);
  try {
    const d = await sheets.diagnoseSheetWrite();
    console.error('[갤러리] 시트 상태:', JSON.stringify(d));
    if (d.locked) why = '시트 파일 「' + d.name + '」이(가) 구글 드라이브에서 「잠금」 상태입니다 — 드라이브에서 파일을 오른쪽 클릭 → 「잠금 해제」' + (d.lockedBy ? ' (잠근 사람: ' + d.lockedBy + ')' : '');
    else if (d.canEdit === false) why += ' · 서버 계정이 이 파일을 고칠 수 없는 상태입니다 (공유에서 「편집자」인지 확인)';
    else why += STORAGE_HINT;
  } catch (e) { console.error('[갤러리] 시트 상태 확인 실패:', e.message); }
  gallery.state.lastError = why;
  return why;
}
// 시트 쓰기가 막혔을 때 이유 (드라이브에 읽기만 물어봄) — 정품 등록·가입 신청용
async function sheetWhy(err) {
  let why = korErr(err);
  try {
    const d = await sheets.diagnoseSheetWrite();
    console.error('[시트] 쓰기 막힘 — 시트 상태:', JSON.stringify(d));
    if (d.locked) why = '시트 파일 「' + d.name + '」이(가) 구글 드라이브에서 「잠금」 상태입니다 — 드라이브에서 파일 오른쪽 클릭 → 파일 정보 → 잠금 해제' + (d.lockedBy ? ' (잠근 사람: ' + d.lockedBy + ')' : '');
    else if (d.canEdit === false) why += ' · 서버 계정(ark-bot)이 이 파일을 편집할 수 없는 상태입니다';
    else if (/잠겨 있거나|거절/.test(why)) why = '구글 시트가 쓰기를 거절했습니다.' + STORAGE_HINT;
  } catch (e) { console.error('[시트] 상태 확인 실패:', e.message); }
  writeq.state.lastError = why;
  return why;
}
setTimeout(galleryFlush, 60 * 1000).unref();
// 켜지고 90초 뒤 시트 쓰기 상태를 한 번 기록 (읽기만 함) — 막혀 있으면 로그에 이유가 남음
setTimeout(() => {
  sheets.diagnoseSheetWrite()
    .then((d) => console.log('[시트] 쓰기 상태:', JSON.stringify(d)))
    .catch((e) => console.error('[시트] 쓰기 상태 확인 실패:', e.message));
}, 90 * 1000).unref();
setInterval(galleryFlush, 30 * 60 * 1000).unref();

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, PHOTO_DIR),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname || '') || '.jpg').toLowerCase().slice(0, 6);
      const safe = String((req.body && req.body.plantId) || 'photo').replace(/[^A-Za-z0-9가-힣一-鿿\-]/g, '').slice(0, 60);
      cb(null, `${safe}_${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true, limit: '3mb' }));
// 방주 화면에서 클럽으로 가는 링크: 클럽 주소(CLUB_URL)로 바로 — 예전 /club 를 거치지 않음 (2026-11-22)
const CLUB_HOME = String(process.env.CLUB_URL || '/club').replace(/\/$/, '');
app.use((req, res, next) => { res.locals.CLUB_HOME = CLUB_HOME; next(); });
app.use(express.static(path.join(__dirname, 'public')));
// v33.9 (2026-12-07 사장님): 문자로 온 사진 주소를 폰에서 누르면 원본(예: 4000×3000, 3MB)이 그대로 열려 보기 힘듦
//  → 브라우저가 「페이지」로 열 때만(Sec-Fetch-Dest: document) 화면에 맞춘 보기 화면을 줌.
//    <img> 로 불러오거나 카톡 미리보기처럼 그림으로 가져갈 때는 원래 사진 그대로. ?raw=1 이면 언제나 원본.
app.get('/photos/:file', (req, res, next) => {
  if (req.query.raw) return next();
  const dest = String(req.get('sec-fetch-dest') || '').toLowerCase();
  const page = dest ? dest === 'document' : /^text\/html/i.test(String(req.get('accept') || ''));
  if (!page) return next();
  const f = path.basename(String(req.params.file || ''));
  if (!/\.(jpe?g|png|webp|gif)$/i.test(f) || !fs.existsSync(path.join(PHOTO_DIR, f))) return next();
  const src = '/photos/' + encodeURIComponent(f) + '?raw=1';
  const abs = (BASE_URL || `${req.protocol}://${req.get('host')}`) + src;
  res.set('Vary', 'Sec-Fetch-Dest, Accept');
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(`<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>사진 · ARK PROJECT</title><meta property="og:image" content="${abs}"><meta name="robots" content="noindex">
<style>html,body{margin:0;height:100%;background:#0b0f0c}.w{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}img{display:block;max-width:100vw;max-height:100vh;max-height:100dvh;object-fit:contain}.bar{position:fixed;left:0;right:0;bottom:0;display:flex;gap:10px;justify-content:center;align-items:center;padding:12px 10px calc(12px + env(safe-area-inset-bottom));background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.75));font:13px -apple-system,'Malgun Gothic',sans-serif;color:#cfc6a6}.bar a{color:#E8D9A0;border:1px solid rgba(212,175,55,.55);border-radius:999px;padding:7px 14px;text-decoration:none;background:rgba(0,0,0,.45)}</style></head>
<body><div class="w"><img src="${src}" alt="사진"></div><div class="bar"><span>두 손가락으로 벌리면 확대</span><a href="${src}">원본 보기</a></div></body></html>`);
});
app.use('/photos', express.static(PHOTO_DIR, { setHeaders: (res) => res.set('Vary', 'Sec-Fetch-Dest, Accept') }));
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'jiyang-ark-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, maxAge: 1000 * 60 * 60 * 8 },
  })
);

function certificateUrl(req, id) {
  const base = BASE_URL || `${req.protocol}://${req.get('host')}`;
  return `${base}/certificate/${encodeURIComponent(id)}`;
}
// 서명 토큰: 구매자 전용 링크(전체 정보)와 공개 링크(개인정보 숨김)를 구분
function certToken(id) {
  return crypto.createHmac('sha256', process.env.SESSION_SECRET || 'jiyang-ark-secret')
    .update('cert:' + String(id)).digest('hex').slice(0, 10);
}
function ownerCertUrl(req, id) {
  return certificateUrl(req, id) + '?k=' + certToken(id);
}
function signPayload(str) {
  return crypto.createHmac('sha256', process.env.SESSION_SECRET || 'jiyang-ark-secret')
    .update('card:' + str).digest('hex').slice(0, 12);
}
function photoUrl(req, filename) {
  const base = BASE_URL || `${req.protocol}://${req.get('host')}`;
  return `${base}/photos/${encodeURIComponent(filename)}`;
}

app.get('/healthz', (req, res) => res.send('ok'));
app.get('/', (req, res) => res.redirect('/about'));

// ---- 고객용 보증서 페이지 ----
function gradeOf(plant) {
  const g = String(plant['등급'] || '').trim();
  if (['녹박', '적박', '골드', '로얄'].includes(g)) return g;
  if (/번식/.test(g) || /-RG\d{1,5}-P\d{1,3}$/i.test(String(plant['고유번호'] || '').trim())) return '로얄';   // v37.9 로얄골드 번식 인증
  const tail = String(plant['고유번호'] || '').split('-').pop().toUpperCase();
  if (tail.startsWith('RG')) return '로얄';
  if (tail.startsWith('RT')) return '적박';
  if (tail.startsWith('G') && !tail.startsWith('GR')) return '골드';
  if (tail.startsWith('GR') || tail.startsWith('T')) return '녹박';
  return '기본';
}

app.get('/certificate/:id', async (req, res) => {
  try {
    const plant = await sheets.findById(req.params.id);
    if (!plant) return res.status(404).render('not_found', { id: req.params.id });
    const grade = String(req.query.grade || '').trim() || gradeOf(plant); // ?grade= 로 미리보기 가능
    const full = String(req.query.k || '') === certToken(req.params.id); // 구매자 전용 링크만 전체 표시
    res.render('certificate', { plant, grade, full, pageUrl: certificateUrl(req, req.params.id), breed: require('./lib/breed').isBreedPlant(plant) });
  } catch (err) {
    console.error(err);
    res.status(500).send('보증서를 불러오는 중 오류가 발생했습니다: ' + korErr(err));
  }
});

// ---- 관리자 로그인 ----
function requireLogin(req, res, next) {
  // v35.6 비밀번호를 바꾸면 예전 로그인은 자동으로 풀림 (세션에 비밀번호 표식을 같이 둠)
  if (req.session && req.session.isAdmin && req.session.adminTag === adminPwTag()) return next();
  return res.redirect('/admin');
}

app.get('/admin', (req, res) => {
  if (req.session && req.session.isAdmin && req.session.adminTag === adminPwTag()) return res.redirect('/admin/new');
  res.render('login', { error: null });
});

app.post('/admin/login', (req, res) => {
  const ip = req.ip || '-';
  const now = Date.now();
  const f = adminFails.get(ip);
  if (f && now - f.t > 15 * 60 * 1000) adminFails.delete(ip);
  const cur = adminFails.get(ip) || { n: 0, t: now };
  if (cur.n >= 10) { console.warn('[관리자] 로그인 막힘(15분 10회 초과) ip=' + ip); return res.status(429).render('login', { error: '잠시 뒤에 다시 시도해 주세요.' }); }
  const a = Buffer.from(String(req.body.password || '')), b = Buffer.from(String(ADMIN_PASSWORD));
  if (ADMIN_PASSWORD && ADMIN_PASSWORD !== 'change-me' && a.length === b.length && crypto_.timingSafeEqual(a, b)) {
    adminFails.delete(ip);
    console.log('[관리자] 방주 로그인 성공 ip=' + ip + ' ua=' + String(req.get('user-agent') || '').slice(0, 80));
    return req.session.regenerate(() => {
      req.session.isAdmin = true; req.session.adminTag = adminPwTag();
      res.redirect('/admin/new');
    });
  }
  cur.n++; adminFails.set(ip, cur);
  console.warn('[관리자] 방주 로그인 실패 ' + cur.n + '회 ip=' + ip);
  if (cur.n === 5) messaging.sendAdminAlert('[방주] 관리자 로그인이 15분 안에 5번 틀렸습니다.\nIP ' + ip + '\n본인이 아니라면 Railway 에서 ADMIN_PASSWORD 를 바꿔 주세요.').catch(() => {});
  res.render('login', { error: '비밀번호가 올바르지 않습니다.' });
});

app.post('/admin/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/admin'));
});

// ---- API: 등급 선택 시 다음 넘버 제안 ----
app.get('/api/next-number', requireLogin, async (req, res) => {
  try {
    const r = await sheets.suggestGradeNumber(String(req.query.grade || ''));
    res.json({ ok: true, suggest: r.suggest, last: r.last, lastRow: r.lastRow, tab: r.tab });
  } catch (e) {
    res.json({ ok: false, error: korErr(e) });
  }
});

// ---- API: 품종명 자동완성 목록 ----
app.get('/api/varieties', requireLogin, async (req, res) => {
  try {
    const names = await sheets.listVarieties(String(req.query.grade || '로얄'));
    res.json({ ok: true, names });
  } catch (e) {
    res.json({ ok: false, error: korErr(e), names: [] });
  }
});

// ---- API: 등급 시트 미리보기 (등록 화면 옆 창) ----
app.get('/api/sheet-preview', requireLogin, async (req, res) => {
  try {
    const r = await sheets.getSheetPreview(String(req.query.grade || ''));
    res.json({ ok: true, tab: r.tab, rows: r.rows });
  } catch (e) {
    res.json({ ok: false, error: korErr(e), rows: [] });
  }
});

// ---- 통합: 개체 등록 + 보증서 자동 발송 ----
app.get('/admin/new', requireLogin, (req, res) => {
  // /admin/submissions 의 [승인·등록] 버튼에서 넘어올 때 프리필
  const q = req.query || {};
  const form = {};
  if (q.num) form.plantId = String(q.num);
  if (q.vname) form.variety = String(q.vname);
  if (q.owner) form.owner = String(q.owner);
  if (q.phone) form.phone = String(q.phone);
  if (q.grade && sheets.GRADE_TABS[q.grade]) form.grade = String(q.grade);   // v37.15 재발행: 등급도 미리 골라 둠
  if (q.reissue) form.reissue = String(q.reissue).slice(0, 80);           // v37.15 재발행: 예전 번호 (보증서 문자에 한 줄)
  if (q.rwhy === 'label') form.rwhy = 'label';                            // v37.16 라벨 번호가 확인되지 않아 재발행
  res.render('register', { error: null, result: null, form, grades: Object.keys(sheets.GRADE_TABS) });
});

// ---- 갤러리 사진 (방주리스트 D열) — 시트를 직접 고치지 않고 품종 고르고 사진 올리기 (v29) ----
app.get('/admin/gallery', requireLogin, async (req, res) => {
  try {
    const rows = gallery.applyRows(await _arkRowsRaw.apply(sheets));
    res.render('gallery_admin', { rows, grades: Object.keys(sheets.GRADE_TABS), ok: String(req.query.ok || ''), error: String(req.query.err || '') || null,
      pend: { n: gallery.list().length, why: (gallery.list().slice(-1)[0] || {}).why || gallery.state.lastError, lastTry: gallery.state.lastTry }, wait: req.query.wait === '1' });
  } catch (err) {
    console.error(err);
    res.render('gallery_admin', { rows: gallery.applyRows([]), grades: Object.keys(sheets.GRADE_TABS), ok: '', error: korErr(err), pend: { n: gallery.list().length, why: gallery.state.lastError, lastTry: gallery.state.lastTry }, wait: false });
  }
});
app.post('/admin/gallery/photo', requireLogin, upload.single('photo'), async (req, res) => {
  const wantJson = String(req.headers.accept || '').includes('application/json');
  try {
    if (!req.file) throw new Error('사진을 골라 주세요.');
    if (!/^image\//.test(req.file.mimetype || '')) { fs.unlink(req.file.path, () => {}); throw new Error('사진 파일만 올릴 수 있습니다.'); }
    const url = photoUrl(req, req.file.filename);
    let pending = false, why = '';
    try {
      if (!(parseInt(req.body.row, 10) >= 2)) throw Object.assign(new Error('시트에 아직 없는 줄'), { pendingOnly: true });
      await _arkSetRaw.call(sheets, req.body.row, req.body.name, url);
      // 시트에 적혔으면 서버 쪽 대기 기록은 정리
      galleryFlush();
    } catch (e) {
      if (gallery.isRowMismatch(e)) throw e;
      why = e.pendingOnly ? '시트로 옮기기를 기다리는 새 품종' : await galleryWhy(e);
      gallery.put({ maker: req.body.maker, name: req.body.name, url, why, isNew: !!e.pendingOnly });
      pending = true;
    }
    if (wantJson) return res.json({ ok: true, url, pending, why });
    res.redirect('/admin/gallery?ok=' + encodeURIComponent(req.body.name || '') + (pending ? '&wait=1' : '') + '#r' + encodeURIComponent(req.body.row || ''));
  } catch (err) {
    if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
    if (wantJson) return res.json({ ok: false, error: korErr(err) });
    res.redirect('/admin/gallery?err=' + encodeURIComponent(korErr(err)));
  }
});
// v34.1 (2026-12-07 사장님 A안): 장부 맞추기 — 엑셀(을 바꾼 .json)로 장부 탭 A~J 와 탭 이름을 한 번 맞춤. K열부터·방주 전용 탭은 그대로
const ledgerSync = require('./lib/ledger_sync');
const ledgerUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
const ledgerPlans = new Map();   // 표 → { items, at }
const ledgerSheet = { tabsMeta: (...a) => sheets.ledgerTabsMeta(...a), readTab: (...a) => sheets.ledgerReadTab(...a), writeAJ: (...a) => sheets.ledgerWriteAJ(...a), renameTab: (...a) => sheets.ledgerRenameTab(...a) };
app.get('/admin/ledger-sync', requireLogin, (req, res) => {
  res.render('ledger_sync', { grades: Object.keys(sheets.GRADE_TABS), items: null, token: '', result: null, error: null });
});
app.post('/admin/ledger-sync/preview', requireLogin, ledgerUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) throw new Error('장부 맞추기 파일(.json)을 골라 주세요.');
    const items = await ledgerSync.plan(ledgerSync.readFile(req.file.buffer), ledgerSheet);
    const token = crypto.randomBytes(9).toString('hex');
    for (const [k, v] of ledgerPlans) if (Date.now() - v.at > 30 * 60 * 1000) ledgerPlans.delete(k);
    ledgerPlans.set(token, { items, at: Date.now() });
    res.render('ledger_sync', { grades: Object.keys(sheets.GRADE_TABS), items, token, result: null, error: null });
  } catch (err) {
    console.error('[장부 맞추기]', err.message);
    res.render('ledger_sync', { grades: Object.keys(sheets.GRADE_TABS), items: null, token: '', result: null, error: korErr(err) });
  }
});
app.post('/admin/ledger-sync/apply', requireLogin, async (req, res) => {
  try {
    const p = ledgerPlans.get(String(req.body.token || ''));
    if (!p) throw new Error('미리보기가 만료되었습니다. 파일을 다시 올려 주세요.');
    ledgerPlans.delete(String(req.body.token));
    const r = await ledgerSync.apply(p.items, ledgerSheet, path.join(DATA_DIR, 'backups'));
    console.log('[장부 맞추기] 적용', r);
    res.render('ledger_sync', { grades: Object.keys(sheets.GRADE_TABS), items: p.items, token: '', result: r, error: null });
  } catch (err) {
    console.error('[장부 맞추기]', err.message);
    res.render('ledger_sync', { grades: Object.keys(sheets.GRADE_TABS), items: null, token: '', result: null, error: korErr(err) });
  }
});

// v33.9 (2026-12-07 사장님 A안): 갤러리 동영상 = 유튜브 링크만 (방주리스트 J열). 빈 값이면 영상 빼기
app.post('/admin/gallery/video', requireLogin, async (req, res) => {
  try {
    const { parseYoutube } = require('./lib/youtube');
    const raw = String(req.body.url || '').trim();
    const v = raw ? parseYoutube(raw) : null;
    if (raw && !v) throw new Error('유튜브 주소가 아닙니다. 유튜브에서 「공유 → 링크 복사」로 받은 주소를 넣어 주세요.');
    const url = v ? (v.shorts ? `https://youtube.com/shorts/${v.id}` : `https://youtu.be/${v.id}`) : '';
    let pending = false;
    try {
      if (!(parseInt(req.body.row, 10) >= 2)) throw Object.assign(new Error('시트에 아직 없는 줄'), { pendingOnly: true });
      await _arkVideoRaw.call(sheets, req.body.row, req.body.name, url);
    } catch (e) {
      if (gallery.isRowMismatch(e)) throw e;
      gallery.put({ maker: req.body.maker, name: req.body.name, video: url, why: e.pendingOnly ? '시트로 옮기기를 기다리는 새 품종' : await galleryWhy(e) });
      pending = true;
    }
    res.json({ ok: true, url, pending });
  } catch (err) {
    res.json({ ok: false, error: korErr(err) });
  }
});
app.post('/admin/gallery/flush', requireLogin, async (req, res) => {
  const r = await galleryFlush();
  res.redirect('/admin/gallery' + (r && r.left ? '?err=' + encodeURIComponent('아직 시트가 막혀 있습니다: ' + (r.error || '')) : '?ok=' + encodeURIComponent('서버에 기다리던 사진을 시트로 옮겼습니다')));
});
app.post('/admin/gallery/add', requireLogin, upload.single('photo'), async (req, res) => {
  try {
    let url = '';
    if (req.file) {
      if (!/^image\//.test(req.file.mimetype || '')) { fs.unlink(req.file.path, () => {}); throw new Error('사진 파일만 올릴 수 있습니다.'); }
      url = photoUrl(req, req.file.filename);
    }
    let wait = '';
    try {
      await _arkAddRaw.call(sheets, { 작출자: req.body.maker, 품종명: req.body.name, 설명: req.body.desc, 사진URL: url });
    } catch (e) {
      if (/이미 방주리스트에|품종명을/.test(String(e.message))) throw e;
      gallery.put({ maker: req.body.maker || '지양하월시아', name: String(req.body.name || '').trim(), desc: req.body.desc, url, why: await galleryWhy(e), isNew: true });
      wait = '&wait=1';
    }
    res.redirect('/admin/gallery?ok=' + encodeURIComponent(req.body.name || '') + wait);
  } catch (err) {
    if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
    res.redirect('/admin/gallery?err=' + encodeURIComponent(korErr(err)));
  }
});

// 정품 등록 제출 승인 보드 (확인대기 목록)
function sheetQueueView(req) {
  const all = writeq.list();
  return {
    royal: all.filter((x) => x.kind === 'royal'),
    joinN: all.filter((x) => x.kind === 'join').length,
    why: writeq.state.lastError || (all[all.length - 1] && all[all.length - 1].why) || '',
    lastTry: writeq.state.lastTry,
    flashed: String(req.query.f || ''),
  };
}
// v36.4 예전 제출로그 줄에는 사진 칸이 없음 → 제출 시각 근처(±2분)에 올라온 사진 파일을 찾아 붙여 줌 (예전 시각은 영국 시각)
function photoNearStamp(req, stamp) {
  const m = String(stamp || '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})\D+?(?:(오전|오후)\s*)?(\d{1,2}):(\d{2})/);
  if (!m) return '';
  let h = parseInt(m[5], 10); if (m[4] === '오후' && h < 12) h += 12; if (m[4] === '오전' && h === 12) h = 0;
  const base = Date.UTC(+m[1], +m[2] - 1, +m[3], h, +m[6]);
  let files = []; try { files = fs.readdirSync(PHOTO_DIR).filter((f) => /^photo_\d{13}\.\w+$/.test(f)); } catch (e) { return ''; }
  let best = '', bd = 2 * 60 * 1000;
  for (const t0 of [base, base - 9 * 3600 * 1000]) for (const f of files) { const t = parseInt(f.slice(6, 19), 10); const d = Math.abs(t - (t0 + 30 * 1000)); if (d < bd) { bd = d; best = f; } }
  return best ? photoUrl(req, best) : '';
}
app.get('/admin/submissions', requireLogin, async (req, res) => {
  let unmatched = [], reissues = [];
  try { reissues = await sheets.listReissues(100); } catch (e) { console.warn('[재발행 목록] 읽기 실패:', e.message); }   // v37.15
  try { unmatched = await sheets.listUnmatchedSubmissions(); unmatched.forEach((u) => { if (!u.사진) u.사진 = photoNearStamp(req, u.제출일시); }); } catch (e) { console.warn('[검토 목록] 제출로그 읽기 실패:', e.message); }
  const flash = String(req.query.m || '').slice(0, 200);
  try {
    const subs = await sheets.listPendingSubmissions();
    res.render('submissions', { subs, unmatched, reissues, flash, grades: Object.keys(sheets.GRADE_TABS), error: null, q: sheetQueueView(req), canUndo: req.query.undo === '1' && !!req.session.subUndo });
  } catch (err) {
    console.error(err);
    res.render('submissions', { subs: [], unmatched, reissues, flash, grades: Object.keys(sheets.GRADE_TABS), error: korErr(err), q: sheetQueueView(req), canUndo: false });
  }
});
// =============================================================
// v37.3 (2026-12-08 사장님: 「여기서 잘못 올린 건 삭제/수정할 수 있게」) — 승인 목록(확인대기) 줄
//  · 삭제: 그 줄의 등록 칸(K~O)만 비움 → 라벨 줄은 그대로 남고 「아직 등록 안 됨」으로 돌아감 · 바로 「되돌리기」 가능
//  · 수정: 성함 · 연락처 · 라벨 번호(G0228 · RG0506) — 번호를 바꾸면 그 줄로 옮김 (옮길 줄에 다른 분 등록이 있으면 막음)
//  · 「확인대기」 줄만 (정품 인증이 끝난 줄은 건드리지 않음) · 화면에 보였던 이름과 시트가 다르면 막음 (그사이 바뀐 줄 보호)
// =============================================================
async function pendingRowFor(tab, rowNumber, who) {
  if (!tab || !(rowNumber > 1)) throw new Error('줄 정보가 없습니다. 새로고침해 주세요.');
  const cur = await sheets.readRecordRow(tab, rowNumber);
  if (!/확인대기/.test(cur.등록상태)) throw new Error('이 줄은 이미 「확인대기」가 아닙니다 (승인됐거나 바뀜). 새로고침해 주세요.');
  if (String(who || '').trim() !== cur.제출자명) throw new Error(`그사이 시트의 이 줄이 바뀌었습니다 (지금 이름: ${cur.제출자명 || '없음'}). 새로고침해 주세요.`);
  return cur;
}
app.post('/admin/submissions/delete', requireLogin, async (req, res) => {
  try {
    const tab = String(req.body.tab || ''), row = parseInt(req.body.row, 10);
    const cur = await pendingRowFor(tab, row, req.body.who);
    await sheets.clearRecordRow(tab, row);
    req.session.subUndo = { tab, row, rec: cur, at: Date.now() };
    console.log(`[승인 목록] 운영자 삭제 ${tab} ${row} (${cur.제출자명})`);
    res.redirect('/admin/submissions?m=' + encodeURIComponent(`🗑 ${String(req.body.label || '').slice(0, 60)} — ${cur.제출자명} 님의 등록을 지웠습니다 (라벨 줄은 그대로 · 아직 등록 안 된 상태로).`) + '&undo=1');
  } catch (e) { res.redirect('/admin/submissions?m=' + encodeURIComponent('⚠️ ' + korErr(e))); }
});
app.post('/admin/submissions/undo', requireLogin, async (req, res) => {
  try {
    const u = req.session.subUndo;
    if (!u || Date.now() - u.at > 30 * 60 * 1000) throw new Error('되돌릴 삭제가 없습니다 (30분이 지났거나 이미 되돌림).');
    const now = await sheets.readRecordRow(u.tab, u.row);
    if (now.제출자명 || now.제출자연락처) throw new Error(`그 줄에 그사이 다른 등록(${now.제출자명 || '이름 없음'})이 생겨 되돌릴 수 없습니다.`);
    await sheets.updateRoyalRow(u.tab, u.row, u.rec);
    delete req.session.subUndo;
    res.redirect('/admin/submissions?m=' + encodeURIComponent(`↩ 되돌렸습니다 — ${u.rec.제출자명} 님 등록이 다시 승인 목록에 있습니다.`));
  } catch (e) { res.redirect('/admin/submissions?m=' + encodeURIComponent('⚠️ ' + korErr(e))); }
});
// =============================================================
// v37.15 (2026-12-20 사장님: 「번호가 중복되는 게 있어서… 새로운 번호로 재발행」 · 「새 번호는 내가 알아서 적을게」)
//  🔁 재발행 — 사장님이 적은 새 번호 줄로 손님 등록을 옮기고 → 예전 줄 등록상태 「재발행 → 새 번호」 → 「재발행」 탭 기록
//  → 보증서 발급 화면으로 (새 넘버 · 구매자 · 연락처 · 품종 · 등급 자동 입력, 문자에 「이전 번호와 겹쳐…」 한 줄)
// =============================================================
app.post('/admin/submissions/reissue', requireLogin, async (req, res) => {
  try {
    const tab = String(req.body.tab || ''), row = parseInt(req.body.row, 10);
    const cur = await pendingRowFor(tab, row, req.body.who);
    const want = String(req.body.code || '').trim();
    if (!want) throw new Error('새 번호를 적어 주세요.');
    const r = await sheets.reissueLabel(tab, row, want);
    const newShown = r.code || r.full;
    await sheets.updateRoyalRow(tab, r.rowNumber, { 제출자명: cur.제출자명, 제출자연락처: cur.제출자연락처, 제출일: cur.제출일, 등록상태: '제출완료(확인대기)', 제출사진: cur.제출사진 });
    await sheets.updateRoyalRow(tab, row, { 등록상태: `재발행 → ${newShown}` });
    const when = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
    try {
      await sheets.appendReissue({ 일시: when, 등급: r.key || tab, '예전 번호': r.oldFull && r.oldShown !== r.oldFull ? `${r.oldShown} (${r.oldFull})` : r.oldShown, '새 번호': r.full,
        품종명: r.vname || '', 성함: cur.제출자명, 연락처: cur.제출자연락처, '예전 줄': `${row}행`, '새 줄': `${r.rowNumber}행`, 어떻게: r.made });
    } catch (e) { console.warn('[재발행] 기록 탭에 못 적음:', e.message); }
    console.log(`[재발행] ${tab} ${row}행 ${r.oldShown} → ${r.rowNumber}행 ${r.full} (${cur.제출자명}) · ${r.made}`);
    const q = new URLSearchParams({ num: r.full, owner: cur.제출자명, phone: cur.제출자연락처, vname: r.vname || '', grade: r.key || '', reissue: r.oldShown });
    res.redirect('/admin/new?' + q.toString());
  } catch (e) { res.redirect('/admin/submissions?m=' + encodeURIComponent('⚠️ 재발행 못 함: ' + korErr(e))); }
});
// v37.16 (2026-12-21 사장님: 「등록 전에, 글씨가 제대로 확인되지 않아 심사 중인 것도 재발행」 → A안)
//  🔎 검토 카드(목록에서 바로 못 찾은 제출) → 새 번호 + 본보기 줄(후보 줄 라벨 복사 · 없으면 손님이 적은 품종명)
//  → 새 번호 줄에 손님 등록(확인대기) → 제출로그 「재발행 → 새 번호」 → 「재발행」 탭 기록 → 보증서 발급 화면
app.post('/admin/submissions/reissue-log', requireLogin, async (req, res) => {
  try {
    const logRow = parseInt(req.body.logRow, 10);
    const log = (await sheets.listSubmissionLog()).find((e) => e.logRow === logRow);
    if (!log) throw new Error('제출로그에서 그 줄을 찾지 못했습니다. 새로고침해 주세요.');
    if (!/확인 필요/.test(log.처리상태)) throw new Error('이미 처리한 제출입니다. 새로고침해 주세요.');
    const want = String(req.body.code || '').trim();
    if (!want) throw new Error('새 번호를 적어 주세요.');
    let tTab = '', tRow = 0;
    const tpl = String(req.body.tpl || '');
    if (tpl) {
      const i = tpl.lastIndexOf('#'); tTab = tpl.slice(0, i); tRow = parseInt(tpl.slice(i + 1), 10);
      if (!tTab || !(tRow > 1) || !(await sheets.labelRowAt(tTab, tRow))) throw new Error('본보기 줄을 시트에서 찾지 못했습니다. 새로고침해 주세요.');
    }
    const r = await sheets.reissueLabel(tTab, tRow, want, { fromLog: true, vname: log.품종명, inputNum: log.입력넘버 });
    const photo = log.사진 || photoNearStamp(req, log.제출일시);
    await sheets.updateRoyalRow(r.tab, r.rowNumber, { 제출자명: log.성함, 제출자연락처: log.연락처, 제출일: log.제출일시, 등록상태: '제출완료(확인대기)', 제출사진: photo });
    await sheets.markSubmissionLog(log.logRow, log.stCol, `재발행 → ${r.code || r.full}`);
    const when = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
    try {
      await sheets.appendReissue({ 일시: when, 등급: r.key || r.tab, '예전 번호': `${r.oldShown} · 라벨 확인 안 됨`, '새 번호': r.full,
        품종명: r.vname || log.품종명 || '', 성함: log.성함, 연락처: log.연락처, '예전 줄': `검토 목록 (제출로그 ${log.logRow}행)`, '새 줄': `${r.rowNumber}행`,
        어떻게: r.made + (r.tplShown ? ` · 본보기 ${r.tplShown}` : ' · 본보기 없음') });
    } catch (e) { console.warn('[재발행] 기록 탭에 못 적음:', e.message); }
    console.log(`[재발행·검토] 제출로그 ${log.logRow}행 ${r.oldShown} → ${r.tab} ${r.rowNumber}행 ${r.full} (${log.성함}) · ${r.made}`);
    const q = new URLSearchParams({ num: r.full, owner: log.성함, phone: log.연락처, vname: r.vname || log.품종명 || '', grade: r.key || '', reissue: r.oldShown, rwhy: 'label' });
    res.redirect('/admin/new?' + q.toString());
  } catch (e) { res.redirect('/admin/submissions?m=' + encodeURIComponent('⚠️ 재발행 못 함: ' + korErr(e))); }
});
app.post('/admin/submissions/edit', requireLogin, async (req, res) => {
  try {
    const tab = String(req.body.tab || ''), row = parseInt(req.body.row, 10);
    const cur = await pendingRowFor(tab, row, req.body.who);
    const name = String(req.body.name || '').trim().slice(0, 40);
    if (!name) throw new Error('성함을 적어 주세요.');
    const c = contactOf(req.body.phone);
    if (!c.kind) throw new Error(CONTACT_ERR);
    const phone = c.value;
    // 라벨 번호를 바꿨으면 → 그 줄로 옮김
    const want = String(req.body.code || '').normalize('NFKC').trim();
    let target = null;
    if (want && want.toUpperCase().replace(/[\s\-_.]/g, '') !== String(req.body.code0 || '').normalize('NFKC').toUpperCase().replace(/[\s\-_.]/g, '')) {
      const r = await sheets.lookupLabel(want, '');
      if (!r || !r.ok) throw new Error(`시트에서 ${want} 줄을 찾지 못했습니다. G0228 · RG0506 처럼 적어 주세요.`);
      target = r.row;
      if (!(target._sheet === tab && target._rowNumber === row)) {
        const t = await sheets.readRecordRow(target._sheet, target._rowNumber);
        if (t.제출자명 || t.제출자연락처) throw new Error(`${target.code || want} 줄에는 이미 ${t.제출자명 || '다른 분'} 님의 등록(${t.등록상태 || '상태 없음'})이 있습니다. 그 줄을 먼저 정리해 주세요.`);
      } else target = null;
    }
    const rec = { 제출자명: name, 제출자연락처: phone, 제출일: cur.제출일, 등록상태: cur.등록상태 || '제출완료(확인대기)', 제출사진: cur.제출사진 };
    if (target) {
      await sheets.updateRoyalRow(target._sheet, target._rowNumber, rec);
      await sheets.clearRecordRow(tab, row);
      console.log(`[승인 목록] 운영자 옮김 ${tab} ${row} → ${target._sheet} ${target._rowNumber} (${name})`);
      return res.redirect('/admin/submissions?m=' + encodeURIComponent(`✏️ ${name} 님 등록을 ${target.code || target.넘버} ${target.이름 || ''} 줄로 옮겼습니다.`));
    }
    await sheets.updateRoyalRow(tab, row, { 제출자명: name, 제출자연락처: phone });
    res.redirect('/admin/submissions?m=' + encodeURIComponent(`✏️ ${name} 님 등록을 고쳤습니다.`));
  } catch (e) { res.redirect('/admin/submissions?m=' + encodeURIComponent('⚠️ ' + korErr(e))); }
});

// v36.4 (사장님: 「불일치 뜬 사람들은… 내가 실수한 걸 수도 있으니까 일단 업로드 되고 검토하는 것으로」)
//  목록에서 못 찾은 제출을 운영자가 시트 줄에 연결 → 그 줄이 「확인대기」가 되어 아래 승인 목록으로 감
async function linkLoggedSubmission(req, logRow, tab, rowNumber) {
  const log = (await sheets.listSubmissionLog()).find((e) => e.logRow === logRow);
  if (!log) throw new Error('제출로그에서 그 줄을 찾지 못했습니다. 새로고침해 주세요.');
  if (!/확인 필요/.test(log.처리상태)) throw new Error('이미 처리한 제출입니다.');
  const row = await sheets.labelRowAt(tab, rowNumber);
  if (!row) throw new Error('골드·로얄 탭에서 그 줄을 찾지 못했습니다.');
  const pk = (x) => String(x || '').replace(/[^0-9]/g, '').replace(/^0+/, '');
  if ((row.제출자명 || row.제출자연락처) && pk(row.제출자연락처) !== pk(log.연락처)) throw new Error(`그 줄(${row.code || row._rowNumber + '행'})에는 이미 다른 분(${row.제출자명 || '이름 없음'})의 등록이 있습니다. 소유권을 먼저 확인해 주세요.`);
  const photo = log.사진 || photoNearStamp(req, log.제출일시);
  await sheets.updateRoyalRow(row._sheet, row._rowNumber, { 제출자명: log.성함, 제출자연락처: log.연락처, 제출일: log.제출일시, 등록상태: '제출완료(확인대기)', 제출사진: photo });
  await sheets.markSubmissionLog(log.logRow, log.stCol, `운영자 연결 → ${row.code || ''} ${row.넘버 || ''}`.trim());
  return row;
}
app.post('/admin/submissions/link', requireLogin, async (req, res) => {
  try {
    const row = await linkLoggedSubmission(req, parseInt(req.body.logRow, 10), String(req.body.tab || ''), parseInt(req.body.row, 10));
    res.redirect('/admin/submissions?m=' + encodeURIComponent(`✅ ${row.code || row.넘버} 줄에 연결했습니다 — 아래 승인 목록에 올라갔습니다.`));
  } catch (e) { res.redirect('/admin/submissions?m=' + encodeURIComponent('⚠️ ' + korErr(e))); }
});
app.post('/admin/submissions/link-code', requireLogin, async (req, res) => {
  try {
    const code = String(req.body.code || '').normalize('NFKC').toUpperCase().replace(/[\s\-_.]/g, '');
    const m = /^(RG|G)(\d{1,5})$/.exec(code);
    if (!m) throw new Error('G0160 · RG0514 처럼 G·RG 번호로 적어 주세요.');
    const r = await sheets.lookupLabel(m[1] + String(parseInt(m[2], 10)).padStart(4, '0'), '');
    if (!r || !r.ok) throw new Error(`시트에서 ${code} 줄을 찾지 못했습니다.`);
    const row = await linkLoggedSubmission(req, parseInt(req.body.logRow, 10), r.row._sheet, r.row._rowNumber);
    res.redirect('/admin/submissions?m=' + encodeURIComponent(`✅ ${row.code || row.넘버} 줄에 연결했습니다 — 아래 승인 목록에 올라갔습니다.`));
  } catch (e) { res.redirect('/admin/submissions?m=' + encodeURIComponent('⚠️ ' + korErr(e))); }
});
app.post('/admin/submissions/link-auto', requireLogin, async (req, res) => {
  let n = 0; const fails = [];
  try {
    for (const u of await sheets.listUnmatchedSubmissions()) {
      if (!u.auto || u.auto.taken) continue;
      try { await linkLoggedSubmission(req, u.logRow, u.auto.tab, u.auto.rowNumber); n++; } catch (e) { fails.push(u.입력넘버); }
    }
    res.redirect('/admin/submissions?m=' + encodeURIComponent(`✅ ${n}건 연결했습니다` + (fails.length ? ` · 못 한 것: ${fails.join(', ')}` : '')));
  } catch (e) { res.redirect('/admin/submissions?m=' + encodeURIComponent('⚠️ ' + korErr(e))); }
});
app.post('/admin/submissions/dismiss', requireLogin, async (req, res) => {
  try {
    const log = (await sheets.listSubmissionLog()).find((e) => e.logRow === parseInt(req.body.logRow, 10));
    if (!log) throw new Error('제출로그에서 그 줄을 찾지 못했습니다.');
    await sheets.markSubmissionLog(log.logRow, log.stCol, '운영자 확인 완료 (연결 안 함)');
    res.redirect('/admin/submissions?m=' + encodeURIComponent('검토 목록에서 뺐습니다.'));
  } catch (e) { res.redirect('/admin/submissions?m=' + encodeURIComponent('⚠️ ' + korErr(e))); }
});

app.post('/admin/new', requireLogin, upload.single('photo'), async (req, res) => {
  const b = req.body || {};
  const nowYear = new Date().getFullYear();
  const form = {
    등급: (b.grade || '').trim(),
    고유번호: (b.plantId || '').trim(),
    품종명: (b.variety || '').trim(),
    육종가: (b.breeder || '').trim() || '지양하월시아',
    육종연도: (b.bredYear || '').trim(),
    모본: (b.mother || '').trim(),
    부본: (b.father || '').trim(),
    DNA마커: (b.dna || '').trim(),
    소유자: (b.owner || '').trim(),
    소유이력: (b.history || '').trim(),
    관리자메시지: (b.adminMsg || '').trim(),
    고객전화: (b.phone || '').trim(),
  };
  try {
    if (!form['고유번호']) throw new Error('고유번호(넘버)는 필수입니다. 등급을 선택하면 자동으로 제안됩니다.');
    if (!form['품종명']) throw new Error('품종명은 필수입니다.');
    const exists = await sheets.findById(form['고유번호']);
    if (exists) throw new Error('고유번호 "' + form['고유번호'] + '" 는 이미 등록되어 있습니다.');

    // 사진 업로드 처리
    let 사진URL = '';
    if (req.file) 사진URL = photoUrl(req, req.file.filename);

    // 소유이력: 최초 육종 줄 자동 삽입
    let 이력 = form['소유이력'];
    if (!/최초\s*육종/.test(이력)) {
      const firstLine = `${form['육종연도'] || nowYear} | 최초 육종 (지양하월시아)`;
      이력 = 이력 ? firstLine + '\n' + 이력 : firstLine;
    }

    // ① Plants 탭에 기록 (상태 기본: 미인증)
    await sheets.appendRow({
      고유번호: form['고유번호'],
      품종명: form['품종명'],
      육종가: form['육종가'],
      육종연도: form['육종연도'],
      모본: form['모본'],
      부본: form['부본'],
      DNA마커: form['DNA마커'],
      사진URL,
      소유자: form['소유자'],
      소유이력: 이력,
      관리자메시지: form['관리자메시지'],
      상태: '미인증',
      등급: form['등급'],
    });

    // ② 선택한 등급 시트 맨 아래에도 기록
    let gradeTab = null;
    if (form['등급']) {
      try {
        gradeTab = await sheets.appendGradeRow(form['등급'], form['고유번호'], form['품종명']);
      } catch (e) {
        console.warn('등급 시트 기록 경고:', e.message);
      }
    }

    // ③ 전화번호가 있으면 보증서 자동 발송 → 상태 '정품 인증' 전환
    let sendInfo = null;
    if (form['고객전화']) {
      const url = ownerCertUrl(req, form['고유번호']);
      const reissueOld = String(b.reissue || '').trim().slice(0, 80);   // v37.15 재발행 안내
      const reissueLabelWhy = b.rwhy === 'label';                         // v37.16 검토 카드에서 재발행
      const sendResult = await messaging.sendCertificate({
        to: form['고객전화'],
        name: form['소유자'] || '',
        url,
        note: reissueLabelWhy ? `라벨 번호가 확인되지 않아 새 번호로 발급했습니다.\n새 번호: ${form['고유번호']}`
          : reissueOld ? `이전 번호(${reissueOld})와 겹쳐 새 번호로 다시 발급했습니다.\n새 번호: ${form['고유번호']}` : '',
      });
      const plant = await sheets.findById(form['고유번호']);
      if (plant) {
        await sheets.updateRow(plant._rowNumber, {
          상태: '정품 인증',
          발급일: new Date().toISOString().slice(0, 10),
        });
      }
      sendInfo = { channel: sendResult.channel, phone: form['고객전화'], url };
    }

    res.render('register', {
      error: null,
      form: {},
      grades: Object.keys(sheets.GRADE_TABS),
      result: {
        고유번호: form['고유번호'],
        품종명: form['품종명'],
        url: certificateUrl(req, form['고유번호']),
        gradeTab,
        사진URL,
        send: sendInfo,
      },
    });
  } catch (err) {
    console.error(err);
    const viewForm = { grade: form['등급'], plantId: form['고유번호'], variety: form['품종명'], breeder: form['육종가'], bredYear: form['육종연도'], mother: form['모본'], father: form['부본'], dna: form['DNA마커'], owner: form['소유자'], history: form['소유이력'], adminMsg: form['관리자메시지'], phone: form['고객전화'], reissue: String(b.reissue || '').slice(0, 80), rwhy: b.rwhy === 'label' ? 'label' : '' };   // v37.15·16 재발행 표시 유지
    res.render('register', { error: korErr(err), form: viewForm, result: null, grades: Object.keys(sheets.GRADE_TABS) });
  }
});

// ---- 등급 시트 실시간 뷰어 ----
app.get('/admin/sheet/:key', requireLogin, async (req, res) => {
  try {
    const key = req.params.key;
    if (!sheets.GRADE_TABS[key]) return res.status(404).send('알 수 없는 시트입니다.');
    const { tab, values } = await sheets.readGradeSheet(key);
    // v33.7: 한 줄 목록(기본) · ?raw=1 이면 예전 표 (열 제목은 탭의 진짜 이름)
    const view = require('./lib/ledger_view').ledgerView(values);
    res.render(req.query.raw ? 'sheet_raw' : 'sheet_view', { key, tab, values, view, grades: Object.keys(sheets.GRADE_TABS) });
  } catch (err) {
    console.error(err);
    res.status(500).send('시트를 불러오는 중 오류: ' + korErr(err));
  }
});

// ---- 설정 (수정·추가 기능 백로그) ----
app.get('/admin/settings', requireLogin, async (req, res) => {
  try {
    const items = await sheets.getSettings();
    res.render('settings', { items, grades: Object.keys(sheets.GRADE_TABS), added: req.query.ok === '1', error: null });
  } catch (err) {
    console.error(err);
    res.render('settings', { items: [], grades: Object.keys(sheets.GRADE_TABS), added: false, error: korErr(err) });
  }
});

app.post('/admin/settings', requireLogin, async (req, res) => {
  try {
    const text = (req.body.item || '').trim();
    if (text) await sheets.addSetting(text);
    res.redirect('/admin/settings?ok=1');
  } catch (err) {
    console.error(err);
    const items = await sheets.getSettings().catch(() => []);
    res.render('settings', { items, grades: Object.keys(sheets.GRADE_TABS), added: false, error: korErr(err) });
  }
});

// ---- 대시보드 ----
// v37.1 (2026-12-08 사장님: 「대시보드에 숫자를 누르면 바로 내역을 볼 수 있게」) — 숫자 칸을 누르면 아래에 내역 (?show=reg|week|wait|join|transfer · 등급은 &g=골드)
const DASH_KINDS = ['reg', 'week', 'wait', 'join', 'transfer'];
app.get('/admin/dashboard', requireLogin, async (req, res) => {
  const show = DASH_KINDS.includes(String(req.query.show)) ? String(req.query.show) : '';
  const g = show === 'reg' && Object.keys(sheets.GRADE_TABS).includes(String(req.query.g || '')) ? String(req.query.g) : '';
  let list = null, listErr = '';
  try {
    const stats = await sheets.getDashboardStats();
    if (show) {
      try { list = await sheets.getDashboardList(show, g); }
      catch (e) { console.warn('[대시보드 내역]', e.message); listErr = korErr(e); }
    }
    res.render('dashboard', { stats, grades: Object.keys(sheets.GRADE_TABS), error: null, show, g, list, listErr });
  } catch (err) {
    console.error(err);
    res.render('dashboard', { stats: null, grades: Object.keys(sheets.GRADE_TABS), error: korErr(err), show, g, list: null, listErr: '' });
  }
});

// ---- QR 택 (인쇄용) : QR에는 공개 링크만 담겨 개인정보가 노출되지 않음 ----
app.get('/admin/qr/:id', requireLogin, async (req, res) => {
  const id = req.params.id;
  const plant = await sheets.findById(id).catch(() => null);
  res.render('qr_tag', {
    id,
    variety: plant ? (plant['품종명'] || '') : '',
    grade: plant ? gradeOf(plant) : '기본',
    publicUrl: certificateUrl(req, id),
    grades: Object.keys(sheets.GRADE_TABS),
  });
});

// ---- 회원 관리: 명단 + 멤버십 카드 발급 ----
app.get('/admin/members', requireLogin, async (req, res) => {
  try {
    const members = await sheets.getJoinApplicants();
    // 각 회원의 카드 링크 생성 (서명된 링크)
    const base = BASE_URL || `${req.protocol}://${req.get('host')}`;
    members.forEach((m) => {
      const payload = Buffer.from(JSON.stringify({ n: m.성함, no: m.회원번호, d: m.일시.slice(0, 10), p: m.연락처 }), 'utf8').toString('base64url');
      m.cardUrl = `${base}/card?d=${payload}&k=${signPayload(payload)}`;
    });
    res.render('members', { members, grades: Object.keys(sheets.GRADE_TABS), sent: req.query.sent || '', error: null });
  } catch (err) {
    console.error(err);
    res.render('members', { members: [], grades: Object.keys(sheets.GRADE_TABS), sent: '', error: korErr(err) });
  }
});

app.post('/admin/members/card', requireLogin, async (req, res) => {
  try {
    const phone = (req.body.phone || '').trim();
    const url = (req.body.cardUrl || '').trim();
    const name = (req.body.name || '').trim();
    if (!phone || !url) throw new Error('연락처와 카드 링크가 필요합니다.');
    await messaging.sendCertificate({ to: phone, name, url });
    res.redirect('/admin/members?sent=' + encodeURIComponent(name));
  } catch (err) {
    console.error(err);
    const members = await sheets.getJoinApplicants().catch(() => []);
    res.render('members', { members, grades: Object.keys(sheets.GRADE_TABS), sent: '', error: korErr(err) });
  }
});

// ---- 회원 카드 (서명 링크로만 접근) ----
app.get('/card', (req, res) => {
  try {
    const d = String(req.query.d || '');
    if (!d || String(req.query.k || '') !== signPayload(d)) return res.status(404).render('not_found', { id: 'MEMBER CARD' });
    const info = JSON.parse(Buffer.from(d, 'base64url').toString('utf8'));
    res.render('member_card', { name: info.n, no: info.no, date: info.d, dq: d, kq: String(req.query.k || '') });
  } catch (e) {
    res.status(404).render('not_found', { id: 'MEMBER CARD' });
  }
});

// ---- 회원 전용 특별분양 (회원 카드의 서명 링크로만 접근) ----
function verifyMemberLink(req) {
  const d = String((req.query.d !== undefined ? req.query.d : req.body.d) || '');
  const k = String((req.query.k !== undefined ? req.query.k : req.body.k) || '');
  if (!d || k !== signPayload(d)) return null;
  try { return { info: JSON.parse(Buffer.from(d, 'base64url').toString('utf8')), d, k }; }
  catch (e) { return null; }
}

app.get('/offers', async (req, res) => {
  const m = verifyMemberLink(req);
  if (!m) return res.status(404).render('not_found', { id: 'MEMBERS ONLY' });
  try {
    const offers = await sheets.getOffers();
    res.render('offers', { offers, member: m.info, d: m.d, k: m.k, error: null, done: null });
  } catch (err) {
    console.error(err);
    res.render('offers', { offers: [], member: m.info, d: m.d, k: m.k, error: korErr(err), done: null });
  }
});

app.post('/offers/reserve', async (req, res) => {
  const m = verifyMemberLink(req);
  if (!m) return res.status(404).render('not_found', { id: 'MEMBERS ONLY' });
  const offerId = (req.body.offerId || '').trim();
  const memo = (req.body.memo || '').trim();
  const phone = (req.body.phone || m.info.p || '').trim();
  try {
    if (req.body.pledge !== 'on') throw new Error('재분양 시 지양 우선환원 서약에 동의해 주셔야 예약할 수 있습니다.');
    if (!require('./lib/contact').contactOf(phone).kind) throw new Error('연락처(휴대폰 번호 또는 이메일)를 확인해 주세요.');
    const r = await sheets.reserveOffer({ offerId, name: m.info.n, phone, memberNo: m.info.no, memo });
    const msg = r.예약후 >= r.offer.수량
      ? `🎉 [방주 특별분양 성사!] ${r.offer.품종명} — 정원 ${r.offer.수량}명 전원 모집 완료 (마지막 예약: ${m.info.n})`
      : `[방주 특별분양 예약] ${r.offer.품종명} ${r.예약후}/${r.offer.수량}
${m.info.n} (${m.info.no}) / ${phone}`;
    messaging.sendAdminAlert(msg).catch(() => {});
    const offers = await sheets.getOffers();
    res.render('offers', { offers, member: m.info, d: m.d, k: m.k, error: null, done: { 품종명: r.offer.품종명, 예약후: r.예약후, 수량: r.offer.수량 } });
  } catch (err) {
    console.error(err);
    const offers = await sheets.getOffers().catch(() => []);
    res.render('offers', { offers, member: m.info, d: m.d, k: m.k, error: korErr(err), done: null });
  }
});

// ---- 이력: 제출자별 등록 요약 + 소유권 이전 ----
app.get('/admin/history', requireLogin, async (req, res) => {
  try {
    const [groups, transfers] = await Promise.all([sheets.buildHistory(), sheets.getTransfers()]);
    res.render('history', { groups, transfers, grades: Object.keys(sheets.GRADE_TABS), msg: req.query.ok ? '소유권 이전이 완료되었습니다.' : null, error: null });
  } catch (err) {
    console.error(err);
    res.render('history', { groups: [], transfers: [], grades: Object.keys(sheets.GRADE_TABS), msg: null, error: korErr(err) });
  }
});

app.post('/admin/transfer', requireLogin, async (req, res) => {
  try {
    const number = (req.body.number || '').trim();
    const newName = (req.body.newName || '').trim();
    const newPhone = (req.body.newPhone || '').trim();
    if (!number || !newName || !newPhone) throw new Error('넘버, 새 소유자 성함, 연락처를 모두 입력해 주세요.');
    await sheets.transferOwnership(number, newName, newPhone);
    res.redirect('/admin/history?ok=1');
  } catch (err) {
    console.error(err);
    const [groups, transfers] = await Promise.all([sheets.buildHistory().catch(() => []), sheets.getTransfers().catch(() => [])]);
    res.render('history', { groups, transfers, grades: Object.keys(sheets.GRADE_TABS), msg: null, error: korErr(err) });
  }
});

// ---- 기존 개체 보증서 재발송 (구 발송 페이지) ----
app.get('/admin/resend', requireLogin, (req, res) => {
  res.render('admin', { result: null, error: null, form: {}, grades: Object.keys(sheets.GRADE_TABS) });
});

app.post('/admin/send', requireLogin, async (req, res) => {
  const form = {
    id: (req.body.id || '').trim(),
    name: (req.body.name || '').trim(),
    phone: (req.body.phone || '').trim(),
  };
  try {
    if (!form.id) throw new Error('제품(고유)번호를 입력하세요.');
    if (!form.phone) throw new Error('고객 휴대폰 번호를 입력하세요.');
    const plant = await sheets.findById(form.id);
    if (!plant) throw new Error('고유번호 "' + form.id + '" 에 해당하는 개체를 시트에서 찾지 못했습니다.');
    const today = new Date().toISOString().slice(0, 10);
    const updates = { 발급일: today, 상태: '정품 인증' };
    if (form.name) updates['소유자'] = form.name;
    try {
      await sheets.updateRow(plant._rowNumber, updates);
    } catch (e) {
      console.warn('시트 업데이트 경고(발송은 계속 진행):', e.message);
    }
    const url = ownerCertUrl(req, form.id);
    const sendResult = await messaging.sendCertificate({
      to: form.phone,
      name: form.name || plant['소유자'] || '',
      url,
    });
    res.render('admin', {
      error: null,
      form: {},
      grades: Object.keys(sheets.GRADE_TABS),
      result: { channel: sendResult.channel, id: form.id, variety: plant['품종명'] || '', phone: form.phone, url },
    });
  } catch (err) {
    console.error(err);
    res.render('admin', { error: korErr(err), form, result: null, grades: Object.keys(sheets.GRADE_TABS) });
  }
});

// =============================================================
// 공개 페이지: 방주 소개(/about) + 멤버십 가입(/join, 전자서명)
// =============================================================

// 가입 요건 목록 — 여기만 고치면 가입창에 그대로 반영됩니다.
// (id는 시트에 기록되는 짧은 이름, need는 총 몇 개를 충족해야 하는지)
const MEMBER_RULE = { need: 3 };
const MEMBER_CRITERIA = [
  // id 는 예전 이름 그대로 (화면·코드가 이 값으로 동작) — 문자·시트에는 short 로 적음
  // v37.0 (2026-12-08 사장님: 「15개·1500만원으로 고쳤는데 왜 요건이 골드10·구매1천으로 나와?」) → 기준은 이미 15개·1,500만원, 이름만 옛것이었음
  { id: '골드10', short: '골드15개', label: '골드 등급 이상, 디지털 보증서 15개 이상 보유 (넘버 제출)' },
  { id: '구매1천', short: '구매1500만', label: '지양하월시아 누적 구매 1,500만원 이상' },
  { id: '키핑', label: '지양하월시아에 하월시아를 키핑 중' },
  { id: '커뮤니티100', label: '하월시아 클럽 활동 — 💎 다이아 등급 (게시물 150개 · 댓글 300개 이상 작성)' },
  { id: '대회출품', label: '하월시아 대회·전시에 지양 개체로 출품하여 동상 이상 수상 2회 이상' },
];
// 보너스 요건: 충족 시 위 요건 1개를 충족한 것으로 인정
const critShort = (ids) => ids.map((id) => (MEMBER_CRITERIA.find((c) => c.id === id) || {}).short || id).join(', ');
const MEMBER_BONUS = { id: '보너스-초기라벨5세트', label: '[보너스] 초기(2015~10년대) 개체를 정품 라벨 완전 세트(한글판+시리얼번호판 2장 = 1세트)로 총 5세트 보유' };

// v33.7 (2026-12-07 사장님): 「누적 구매」 요건을 아임웹 결제 기록으로 손님이 직접 확인 — 문자 인증 뒤 「1,500만원 이상 확인됨 / 확인 안 됨」만 보여 줌 (금액은 안 보여 줌)
const BUY_MIN = 15000000;
const buyCheck = require('./lib/buy_check').makeBuyCheck({
  sendText: (m) => messaging.sendText(m),
  sign: (str) => crypto.createHmac('sha256', process.env.SESSION_SECRET || 'jiyang-ark-secret').update('buy:' + str).digest('hex').slice(0, 16),
});
app.locals.buyCheckOn = buyCheck.enabled;
app.locals.buySources = buyCheck.sources || '쇼핑몰';
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
// v36.4 (2026-12-08 사장님: 「누적 금액 불러온 것처럼 골드·로얄골드도 번호로 자동으로 불러와서 총 몇 개 남았는지」)
//  가입 화면 → 휴대폰 문자 인증 → 그 번호로 정품 등록한 골드·로얄골드 넘버 + 검토 중인 제출을 불러와 15개까지 몇 개 남았는지
//  (누적 구매 확인을 이미 했으면 그 인증으로 문자 없이)
const GOLD_NEED = 15;
const { contactOf } = require('./lib/contact');   // v37.0 한국 휴대폰 또는 이메일 (해외 손님)
const CONTACT_ERR = '휴대폰 번호를 정확히 입력해 주세요. (예: 01012345678 · 해외 손님은 이메일 주소)';
const goldCode = require('./lib/phone_code').makePhoneCode({
  sendText: (m) => messaging.sendText(m),
  sign: (str) => crypto.createHmac('sha256', process.env.SESSION_SECRET || 'jiyang-ark-secret').update('gold:' + str).digest('hex').slice(0, 16),
  subject: '방주 넘버 불러오기', label: '골드·로얄골드 넘버 불러오기 인증번호',
});
async function goldResult(phone) {
  const r = await sheets.myGoldNumbers(phone);
  const sheet = r.sheet || [], pending = r.pending || [];
  const count = sheet.length + pending.length;
  return { ok: true, sheet, pending, count, need: GOLD_NEED, left: Math.max(0, GOLD_NEED - count) };
}
app.post('/api/join/gold/code', async (req, res) => {
  try { await goldCode.send(req.body.phone, clientIp(req)); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ ok: false, error: korErr(e) }); }
});
app.post('/api/join/gold/verify', async (req, res) => {
  let token;
  try { token = goldCode.verify(req.body.phone, req.body.code); } catch (e) { return res.status(400).json({ ok: false, error: korErr(e) }); }
  try { res.json(Object.assign(await goldResult(req.body.phone), { token })); }
  catch (e) { console.warn('[넘버 불러오기]', e.message); res.status(502).json({ ok: false, token, error: '지금 명부를 읽지 못했습니다. 잠시 뒤 다시 누르시거나, 넘버를 직접 적어 주세요.' }); }
});
app.post('/api/join/gold/list', async (req, res) => {
  const okTok = goldCode.readToken(req.body.token, req.body.phone) || !!buyCheck.readToken(req.body.buyToken, req.body.phone);
  if (!okTok) return res.status(401).json({ ok: false, need: 'code', error: '휴대폰 인증이 필요합니다.' });
  try { res.json(await goldResult(req.body.phone)); }
  catch (e) { console.warn('[넘버 불러오기]', e.message); res.status(502).json({ ok: false, error: '지금 명부를 읽지 못했습니다. 잠시 뒤 다시 누르시거나, 넘버를 직접 적어 주세요.' }); }
});

app.post('/api/join/buy/code', async (req, res) => {
  try { await buyCheck.sendCode(req.body.phone, clientIp(req)); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ ok: false, error: korErr(e) }); }
});
app.post('/api/join/buy/verify', async (req, res) => {
  try {
    const r = await buyCheck.verify(req.body.phone, req.body.code, BUY_MIN);
    res.json({ ok: true, met: r.met, token: r.token });
  } catch (e) {
    console.warn('[구매 확인]', e.message);
    const busy = /아임웹|팔림/.test(e.message);
    res.status(busy ? 502 : 400).json({ ok: false, error: busy ? '구매 기록을 지금 읽지 못했습니다. 요건에 체크만 하시면 관리자가 확인합니다.' : korErr(e) });
  }
});

// 공개 정품 조회: 넘버 상태만 확인 (개인정보 없음)
app.get('/verify', async (req, res) => {
  const q = (req.query.n || '').trim();
  if (!q) return res.render('verify', { q: '', result: null, error: null });
  try {
    // v35.1 짧은 넘버(G0001 · RG0762)도 조회
    let n = q;
    // v37.9 짧은 번식 인증 넘버(RG0506-P01) → 모체 전체 넘버 + -P01
    const bs = require('./lib/breed').parseBreedShort(q);
    if (bs) { try { const sc = await sheets.resolveShortNumber(bs.mother); if (sc && sc.full) n = sc.full + '-' + require('./lib/breed').pcode(bs.p); } catch (e) {} }
    else { try { const sc = await sheets.resolveShortNumber(q); if (sc && sc.full) n = sc.full; } catch (e) {} }
    const result = await sheets.verifyNumber(n);
    res.render('verify', { q, result, error: null });
  } catch (err) {
    console.error(err);
    res.render('verify', { q, result: null, error: korErr(err) });
  }
});

// 공개 방주 리스트 (작출자별 등재 품종)
// v33: 방주 갤러리 사진 = 하월시아 클럽에서 같은 이름 태그(#품종명) 게시물 중 조회수가 가장 많은 글의 첫 사진.
// 클럽에 그 품종 게시물이 없으면 시트에 넣어 둔 사진 그대로. 시트는 고치지 않음 (보여 줄 때만 바꿔 끼움)
const { tagKey: clubTagKey } = require('./club/text');
function applyClubPhotos(groups) {
  let top;
  try { top = club.topPhotosByTag(); } catch (e) { console.error('[갤러리] 클럽 사진 읽기 실패:', e.message); return groups; }
  for (const g of groups || []) for (const v of g.품종 || []) {
    const k = clubTagKey(v.품종명);
    const t = k && top.get(k);
    if (!t || !t.file) continue;
    v.시트사진URL = v.사진URL;
    v.사진URL = '/club/media/' + t.file;
    v.썸네일 = t.thumb ? '/club/media/' + t.thumb : v.사진URL;
    v.클럽 = { n: t.n, nick: t.nick, views: t.views, tag: club.tagLink(k), post: club.postLink(t.id) };
  }
  return groups;
}

// v34.6 (2026-12-07 사장님: 「방주 갤러리에서 아직 사진이 없는 것은 가장 하단으로」)
//  각 작출자 묶음 안에서 사진 있는 품종 먼저(시트 순서 그대로) → 사진 없는 품종은 맨 아래 · 사진이 하나도 없는 작출자 묶음도 맨 아래로
//  (클럽 대표 사진이 붙은 품종은 사진 있는 것으로 셈 · 관리자 「갤러리 사진」 화면은 그대로 — 거기선 빈 것 먼저)
function photoFirst(groups) {
  const has = (v) => !!String((v && v.사진URL) || '').trim();
  for (const g of groups || []) { const list = g.품종 || []; g.품종 = list.filter(has).concat(list.filter((v) => !has(v))); }
  const withPh = (groups || []).filter((g) => (g.품종 || []).some(has));
  const none = (groups || []).filter((g) => !(g.품종 || []).some(has));
  if (groups) groups.splice(0, groups.length, ...withPh, ...none);
  return groups;
}
app.get('/list', async (req, res) => {
  const isMember = !!(req.session && req.session.memberNo);
  try {
    const groups = applyClubPhotos(await sheets.getArkList());
    // v33.9 동영상: 시트 J열 유튜브 링크 → 재생 주소
    const yt = require('./lib/youtube');
    for (const g of groups) for (const v of g.품종 || []) { const p = yt.parseYoutube(v.동영상); v.영상 = p ? { src: yt.embedUrl(p), shorts: p.shorts } : null; }
    photoFirst(groups);
    const ownership = isMember ? await sheets.getOwnershipMap().catch(() => ({})) : {};
    res.render('ark_list', { groups, isMember, ownership, error: null });
  } catch (err) {
    console.error(err);
    res.render('ark_list', { groups: [], isMember, ownership: {}, error: korErr(err) });
  }
});

// 공개 회원 명부 (성함록) — 회원 전용: 휴대폰 번호 + 입장 암호 확인 후 열람
// v34.2 (2026-12-07 사장님): 회원 명부는 2027년 1월 1일부터 열람 (그 전에는 안내만)
const ROSTER_OPEN = process.env.MEMBER_ROSTER_OPEN || '2027-01-01';
const rosterOpen = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10) >= ROSTER_OPEN;
const rosterOpenText = () => { const [y, m, d] = ROSTER_OPEN.split('-').map(Number); return `${y}년 ${m}월 ${d}일`; };
app.locals.rosterOpen = rosterOpen;
app.get('/members', async (req, res) => {
  if (!rosterOpen()) return res.render('members_gate', { error: null, closed: rosterOpenText() });
  if (!(req.session && req.session.memberNo)) {
    return res.render('members_gate', { error: null });
  }
  try {
    const members = await sheets.getPublicMembers();
    const seat = await sheets.getMembershipStatus().catch(() => null);
    res.render('members_public', { members, seat, error: null });
  } catch (err) {
    console.error(err);
    res.render('members_public', { members: [], seat: null, error: korErr(err) });
  }
});

// ---- 등재 투표 (회원 전용): 실생을 올리고 전체 회원 70% 찬성 시 방주 등재 ----
function requireMember(req, res, next) {
  if (req.session && req.session.memberNo) return next();
  req.session.afterGate = (req.originalUrl.startsWith('/vote') || req.originalUrl.startsWith('/community')) ? req.originalUrl : '/members';
  res.render('members_gate', { error: null });
}

app.get('/vote', requireMember, async (req, res) => {
  try {
    const proposals = await sheets.listProposals(req.session.memberNo);
    res.render('vote', { proposals, me: { no: req.session.memberNo, nick: req.session.memberNick || req.session.memberName }, msg: req.query.msg || '', error: null });
  } catch (err) {
    console.error(err);
    res.render('vote', { proposals: [], me: { no: req.session.memberNo, nick: req.session.memberNick || '' }, msg: '', error: korErr(err) });
  }
});

app.post('/vote/propose', requireMember, upload.single('photo'), async (req, res) => {
  try {
    const 품종명 = (req.body.vname || '').trim();
    const 설명 = (req.body.vdesc || '').trim();
    if (!품종명) throw new Error('품종명을 입력해 주세요.');
    if (!req.file) throw new Error('개체 사진을 첨부해 주세요.');
    const 사진URL = photoUrl(req, req.file.filename);
    const no = await sheets.addProposal({ 제안자: req.session.memberNick || req.session.memberName, 품종명, 설명, 사진URL });
    messaging.sendAdminAlert(`[방주] 새 등재 투표 #${no}\n${req.session.memberName} / ${품종명}`).catch(() => {});
    res.redirect('/vote?msg=' + encodeURIComponent('등재 제안이 올라갔습니다. 회원 투표가 시작됩니다.'));
  } catch (err) {
    const proposals = await sheets.listProposals(req.session.memberNo).catch(() => []);
    res.render('vote', { proposals, me: { no: req.session.memberNo, nick: req.session.memberNick || '' }, msg: '', error: korErr(err) });
  }
});

app.post('/vote/cast', requireMember, async (req, res) => {
  try {
    const r = await sheets.castVote(String(req.body.no || ''), req.session.memberNo, String(req.body.choice || ''));
    if (r.passed) {
      messaging.sendAdminAlert(`[방주] 등재 투표 가결! (찬성 ${r.yes}/${r.need} 충족)\n방주리스트에 자동 등재되었습니다.`).catch(() => {});
      return res.redirect('/vote?msg=' + encodeURIComponent('가결되었습니다! 방주 갤러리에 등재됩니다.'));
    }
    res.redirect('/vote?msg=' + encodeURIComponent('투표가 기록되었습니다.'));
  } catch (err) {
    const proposals = await sheets.listProposals(req.session.memberNo).catch(() => []);
    res.render('vote', { proposals, me: { no: req.session.memberNo, nick: req.session.memberNick || '' }, msg: '', error: korErr(err) });
  }
});

// ---- 회원 커뮤니티 (사진 + 댓글) ----
app.get('/community', requireMember, async (req, res) => {
  try {
    const posts = await sheets.listPosts();
    res.render('community', { posts, me: { nick: req.session.memberNick || req.session.memberName }, msg: req.query.msg || '', error: null });
  } catch (err) {
    console.error(err);
    res.render('community', { posts: [], me: { nick: req.session.memberNick || '' }, msg: '', error: korErr(err) });
  }
});

app.post('/community/post', requireMember, upload.single('photo'), async (req, res) => {
  try {
    const 제목 = (req.body.title || '').trim();
    const 내용 = (req.body.body || '').trim();
    if (!제목 && !내용) throw new Error('제목이나 내용을 입력해 주세요.');
    const 사진URL = req.file ? photoUrl(req, req.file.filename) : '';
    const no = await sheets.addPost({ 작성자: req.session.memberNick || req.session.memberName, 회원번호: req.session.memberNo, 제목: 제목 || '(제목 없음)', 내용, 사진URL });
    res.redirect('/community/' + no);
  } catch (err) {
    const posts = await sheets.listPosts().catch(() => []);
    res.render('community', { posts, me: { nick: req.session.memberNick || '' }, msg: '', error: korErr(err) });
  }
});

app.get('/community/:no', requireMember, async (req, res) => {
  try {
    const post = await sheets.getPost(req.params.no);
    if (!post) return res.status(404).render('not_found', { id: 'POST' });
    res.render('community_post', { post, me: { nick: req.session.memberNick || req.session.memberName }, error: null });
  } catch (err) {
    console.error(err);
    res.status(500).render('not_found', { id: 'POST' });
  }
});

app.post('/community/:no/comment', requireMember, async (req, res) => {
  try {
    const 내용 = (req.body.text || '').trim();
    if (내용) await sheets.addComment({ 글번호: req.params.no, 작성자: req.session.memberNick || req.session.memberName, 회원번호: req.session.memberNo, 내용 });
    res.redirect('/community/' + req.params.no);
  } catch (err) {
    console.error(err);
    res.redirect('/community/' + req.params.no);
  }
});

// v37.0 이메일 회원 입장 번호 (메일로 6자리)
const memberCode = require('./lib/phone_code').makePhoneCode({
  sendText: (m) => messaging.sendText(m),
  sign: (str) => crypto.createHmac('sha256', process.env.SESSION_SECRET || 'jiyang-ark-secret').update('mem:' + str).digest('hex').slice(0, 16),
  subject: '방주 회원 명부 입장', label: '회원 명부 입장 번호',
});
app.post('/members/code', async (req, res) => {
  const em = String(req.body.phone || '').trim();
  try {
    if (!em.includes('@')) throw new Error('이메일 주소를 입력해 주세요. (휴대폰 회원은 번호 뒤 4자리로 입장)');
    if (!(await sheets.findApprovedByPhone(em))) throw new Error('회원 명단에서 이 이메일을 찾을 수 없습니다. 가입하신 주소로 입력해 주세요.');
    await memberCode.send(em, clientIp(req));
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ ok: false, error: korErr(e) }); }
});
app.post('/members/enter', async (req, res) => {
  try {
    const phone = (req.body.phone || '').trim();
    const code = (req.body.code || '').trim();
    if (!phone || !code) throw new Error('휴대폰 번호와 입장 암호를 모두 입력해 주세요.');
    if (phone.includes('@')) {
      // v37.0 이메일로 가입한 해외 회원: 메일로 받은 입장 번호 6자리
      memberCode.verify(phone, code);
    } else {
      const digits = phone.replace(/[^0-9]/g, '');
      if (code.replace(/[^0-9]/g, '') !== digits.slice(-4)) throw new Error('입장 암호가 올바르지 않습니다. (가입하신 휴대폰 번호의 뒤 4자리)');
    }
    const member = await sheets.findApprovedByPhone(phone);
    if (!member) throw new Error('회원 명단에서 이 번호를 찾을 수 없습니다. 가입하신 번호로 입력해 주세요.');
    req.session.memberNo = member.회원번호;
    req.session.memberName = member.성함;
    req.session.memberNick = member.닉네임 || member.성함;
    res.redirect(req.session.afterGate || '/members');
  } catch (err) {
    res.render('members_gate', { error: korErr(err) });
  }
});

app.get('/about', (req, res) => {
  res.render('about', { joinUrl: '/join', royalUrl: '/royal' });
});

app.get('/join', async (req, res) => {
  const seat = await sheets.getMembershipStatus().catch(() => null);
  res.render('join', { error: null, done: false, form: {}, criteria: MEMBER_CRITERIA, bonus: MEMBER_BONUS, need: MEMBER_RULE.need, seat });
});

app.post('/join', async (req, res) => {
  const form = {
    name: (req.body.name || '').trim(),
    nickname: (req.body.nickname || '').trim(),
    phone: (req.body.phone || '').trim(),
    criteria: [].concat(req.body.criteria || []),
    agree: req.body.agree === 'on',
  };
  try {
    if (!form.name) throw new Error('성함을 입력해 주세요.');
    if (!contactOf(form.phone).kind) throw new Error(CONTACT_ERR);
    form.phone = contactOf(form.phone).kind === 'email' ? contactOf(form.phone).value : form.phone;   // v37.0 해외 손님은 이메일
    // v33.7: 가입 화면에서 아임웹 누적 구매가 확인됐으면(문자 인증 표) 그 요건은 체크한 것으로
    const buyT = buyCheck.readToken(req.body.buyToken, form.phone);
    if (buyT && buyT.met && !form.criteria.includes('구매1천')) form.criteria.push('구매1천');
    if (form.criteria.length < MEMBER_RULE.need) throw new Error(`가입 요건 중 ${MEMBER_RULE.need}가지 이상을 선택(충족)해야 합니다.`);
    if (!form.agree) throw new Error('방주 프로젝트 규정 동의에 체크해 주세요.');

    // '골드10' 요건 체크 시: 넘버 제출 필수 + 골드·로얄 시트와 자동 대조
    let 제출넘버 = '', 자동확인 = '';
    if (form.criteria.includes('골드10')) {
      const goldNumbers = (req.body.goldNumbers || '').trim();
      const check = await sheets.verifyGoldPlusNumbers(goldNumbers, form.phone);
      if (check.제출 < 15) throw new Error(`골드 등급 이상 넘버를 15개 이상 적어 주세요. (현재 인식된 넘버: ${check.제출}개)`);
      제출넘버 = check.목록.join('\n');
      자동확인 = `제출 ${check.제출}개 / 골드+ 시트 확인 ${check.확인}개 / 본인 정품등록 ${check.본인등록}개`;
    }

    // '구매1천' 요건: 가입 화면에서 문자 인증 + 아임웹 확인을 했으면 그 결과를 적는다 (금액은 적지 않음)
    if (form.criteria.includes('구매1천')) {
      const src = buyCheck.sourcesAdmin || buyCheck.sources || '아임웹';   // 관리자 메모는 어디 기록인지 보이게
      const note = !buyT ? '구매 기록 자동 확인 안 함' : buyT.met ? `누적 구매 1,500만원 이상 확인 ✓ (문자 인증 · ${src})` : `${src} 기록으로는 1,500만원 미만 — 다른 구매 기록 확인 필요`;
      자동확인 = (자동확인 ? 자동확인 + ' / ' : '') + note;
    }

    // '커뮤니티100' 요건 체크 시: 하월시아 클럽 기록을 휴대폰 번호로 자동 확인 (💎 다이아 = 게시물 150 · 댓글 300 이상 — 기준은 club/index.js TIERS)
    if (form.criteria.includes('커뮤니티100')) {
      const cs = club.statsByPhone(form.phone);
      if (!cs.found) throw new Error('하월시아 클럽에서 이 휴대폰 번호로 가입한 기록을 찾을 수 없습니다. 클럽에 가입하신 번호로 신청해 주세요.');
      if (!cs.ark) { const d = club.TIERS[club.TIERS.length - 1]; throw new Error(`하월시아 클럽 💎 다이아 등급 조건이 아직 안 됩니다. (현재 ${cs.tier.icon}${cs.tier.name} · 게시물 ${cs.posts}/${d.posts} · 댓글 ${cs.comments}/${d.comments})`); }
      자동확인 = (자동확인 ? 자동확인 + ' / ' : '') + `클럽 ${cs.nick} 💎다이아 확인 (게시물 ${cs.posts} · 댓글 ${cs.comments})`;
    }

    // v37.0 한국 시간으로 (서버는 세계 표준시라 9시간 늦게 적히던 것)
    const stamp = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
    const seat = await sheets.getMembershipStatus().catch(() => null);
    const isWait = !!(seat && seat.waitlist);
    const joinRow = {
      일시: stamp,
      성함: form.name,
      연락처: form.phone,
      충족요건: critShort(form.criteria),
      서명이미지: '',
      동의: '규정 동의함',
      상태: isWait ? '대기' : '심사 대기',
      제출넘버,
      자동확인,
      닉네임: form.nickname,
    };
    let queued = '';
    try {
      await sheets.appendJoinApplication(joinRow);
    } catch (e) {
      if (!isSheetTrouble(e)) throw e;
      console.error('[가입신청] 시트 기록 실패 → 서버에 보관:', e.message);
      queued = await sheetWhy(e);
      writeq.put('join', { row: joinRow }, queued);
    }
    messaging.sendAdminAlert(`[방주] ${isWait ? '대기 명단 등록' : '새 멤버십 가입 신청'}${queued ? ' (시트 기록 대기)' : ''}\n${form.name} / ${form.phone}\n요건: ${critShort(form.criteria)}` + (자동확인 ? `\n넘버 자동확인: ${자동확인}` : '') + (queued ? `\n사유: ${queued}\n시트가 풀리면 자동으로 기록됩니다.` : '')).catch(() => {});
    // 신청자 본인에게 접수 확인 문자 (실패해도 신청은 정상 처리)
    messaging.sendText({
      to: form.phone,
      subject: isWait ? '방주 대기 명단 등록' : '방주 가입 신청 접수',
      text: `[지양하월시아 · 방주 프로젝트]\n\n${form.name}님, ` + (isWait
        ? `현재 기수 정원이 마감되어 대기 명단에 등록되었습니다.\n자리가 나면 등록 순서에 따라 다음 기수 심사 대상으로 안내드리겠습니다.`
        : `멤버십 가입 신청이 접수되었습니다.\n관리자 검토(요건 확인) 후 결과를 문자로 안내드리겠습니다.`) +
        `\n\n감사합니다.\n지양하월시아 드림`,
    }).catch((e) => console.warn('접수 확인 문자 실패(무시):', e.message));
    res.render('join', { error: null, done: isWait ? 'wait' : true, form: {}, criteria: MEMBER_CRITERIA, bonus: MEMBER_BONUS, need: MEMBER_RULE.need, seat });
  } catch (err) {
    console.error(err);
    const seat = await sheets.getMembershipStatus().catch(() => null);
    res.render('join', { error: korErr(err), done: false, form, criteria: MEMBER_CRITERIA, bonus: MEMBER_BONUS, need: MEMBER_RULE.need, seat });
  }
});

// ---- 계약서 확인·서명 (승인 회원 전용, 서명 링크로만 접근) · v37.6 「협의서」 → 「계약서」 ----
function parseContractLink(req) {
  const d = String((req.method === 'POST' ? req.body.d : req.query.d) || '');
  const k = String((req.method === 'POST' ? req.body.k : req.query.k) || '');
  if (!d || k !== signPayload(d)) return null;
  try { return { info: JSON.parse(Buffer.from(d, 'base64url').toString('utf8')), d, k }; }
  catch (e) { return null; }
}

// v37.6 (2026-12-08 사장님: 「방주 계약서 전문이야」) — 서명 화면에 전문(views/partials/agreement.ejs) · 서명란에 날짜·성함·연락처
//  계약서 글을 고치면 AGREEMENT_VERSION 을 바꿈 → 시트 「계약서명」 칸에 어느 판에 서명했는지 남음
const AGREEMENT_VERSION = '2026-12-08';
function contractSigner(name, contact) {
  const k = new Date(Date.now() + 9 * 3600 * 1000);
  const c = contactOf(contact);
  const shown = c.kind === 'email' ? c.value.replace(/^(.{2}).*(@.*)$/, '$1***$2') : c.kind === 'kr' ? c.value.replace(/^(\d{3})\d{3,4}(\d{4})$/, '$1-****-$2') : '';
  return { date: `${k.getUTCFullYear()}년 ${k.getUTCMonth() + 1}월 ${k.getUTCDate()}일`, name, contact: shown };
}
app.get('/contract', async (req, res) => {
  const link = parseContractLink(req);
  if (!link) return res.status(404).render('not_found', { id: 'CONTRACT' });
  try {
    const row = await sheets.findContractPending(link.info.p);
    if (!row) return res.status(404).render('not_found', { id: 'CONTRACT' });
    if (row.already) return res.render('contract', { name: row.성함, dq: link.d, kq: link.k, done: 'already', error: null });
    res.render('contract', { name: row.성함, dq: link.d, kq: link.k, done: false, error: null, signer: contractSigner(row.성함, row.연락처 || link.info.p) });
  } catch (e) {
    console.error(e);
    res.status(500).render('contract', { name: link.info.n, dq: link.d, kq: link.k, done: false, error: korErr(e), signer: contractSigner(link.info.n, link.info.p) });
  }
});

app.post('/contract', async (req, res) => {
  const link = parseContractLink(req);
  if (!link) return res.status(404).render('not_found', { id: 'CONTRACT' });
  try {
    const sig = String(req.body.signature || '');
    if (req.body.agree !== 'on') throw new Error('계약서 동의에 체크해 주세요.');
    if (!sig.startsWith('data:image/png;base64,')) throw new Error('서명란에 서명해 주세요.');
    const row = await sheets.findContractPending(link.info.p);
    if (!row) return res.status(404).render('not_found', { id: 'CONTRACT' });
    if (row.already) return res.render('contract', { name: row.성함, dq: link.d, kq: link.k, done: 'already', error: null });

    const b64 = sig.replace(/^data:image\/png;base64,/, '');
    if (b64.length > 1.5 * 1024 * 1024) throw new Error('서명 이미지가 너무 큽니다. 다시 시도해 주세요.');
    const fname = 'contract_' + String(link.info.p).replace(/[^0-9]/g, '') + '_' + Date.now() + '.png';
    fs.writeFileSync(path.join(PHOTO_DIR, fname), Buffer.from(b64, 'base64'));
    const now = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
    const resale = String(req.body.resale || '').slice(0, 20);
    await sheets.markContractSigned(row.sheetRow, photoUrl(req, fname), '서명 ' + now + ' · 계약서 ' + AGREEMENT_VERSION + '판', resale);
    messaging.sendAdminAlert(`[방주] 계약서 서명 완료 → 가입완료\n${row.성함} / ${link.info.p}\n재분양: ${resale || '미선택'}`).catch(() => {});
    setTimeout(() => { processWelcomes().catch(() => {}); }, 2000); // 곧바로 환영 문자
    res.render('contract', { name: row.성함, dq: link.d, kq: link.k, done: true, error: null });
  } catch (e) {
    console.error(e);
    res.render('contract', { name: link.info.n, dq: link.d, kq: link.k, done: false, error: korErr(e), signer: contractSigner(link.info.n, link.info.p) });
  }
});

// =============================================================
// 로얄넘버 정품 등록 (고객이 직접 제출하는 공개 페이지)
// =============================================================

app.get('/royal', (req, res) => {
  // 정품 조회에서 「정품 등록하기」로 오면 넘버를 미리 채움 (/royal?n=넘버)
  const n = String(req.query.n || '').trim().slice(0, 60);
  res.render('royal', { error: null, result: null, form: n ? { number: n } : {} });
});

// 정품 등록 신청을 시트에 기록 — 손님이 누른 순간 + 시트가 막혀 보관했던 신청을 나중에 다시 기록할 때 같이 씀
const normalizeNo = (x) => String(x || '').normalize('NFKC').replace(/[\s\-_.]/g, '').toUpperCase();
async function recordRoyal(sub, { alert = true } = {}) {
  const { form, stamp, 제출사진 } = sub;
  // v36.4 (2026-12-08 사장님: 「발행한 적 있는데 목록 불일치가 떠」) 라벨 번호(A열 No · 로얄은 행 번호)와 품종명으로 줄을 찾음
  //  G·RG 번호가 없는 넘버(녹박·적박·옛 넘버)는 예전처럼 모든 탭에서 글자로 찾음
  let row = null, matchedNumber = '';
  const m = await sheets.lookupLabel(form.number, form.vname);
  if (m && m.ok) { row = m.row; matchedNumber = m.number || ''; }
  else if (!(m && m.code)) row = await sheets.findRoyalByNumber(form.number);
  sub.matchedNumber = matchedNumber || (row ? form.number : '');
  const shown = matchedNumber && normalizeNo(matchedNumber) !== normalizeNo(form.number) ? `${form.number} → ${matchedNumber}` : form.number;

  if (!row) {
    // 목록에서 못 찾아도 접수는 그대로 → 운영자 화면 「손님 → 제출승인」 맨 위 「검토」 칸에 사진과 함께 올라감
    await sheets.appendSubmissionLog({
      제출일시: stamp, 입력넘버: form.number, 품종명: form.vname, 성함: form.name,
      연락처: form.phone, 일치여부: '불일치', 처리상태: '관리자 확인 필요', 사진: 제출사진,
    });
    if (alert) messaging.sendAdminAlert(`[방주] 새 넘버 제출(목록에서 못 찾음 → 검토)\n${form.name} / ${form.phone}\n${form.number} (${form.vname})\n운영자 화면 「손님 → 제출승인」 맨 위에서 확인\n사진: ${제출사진}`).catch(() => {});
    return 'pending';
  }

  const existingName = (row['제출자명'] || '').trim();
  const pk = (x) => String(x || '').replace(/[^0-9]/g, '').replace(/^0+/, '');   // 시트에 숫자로 들어가 앞 0 이 빠진 번호도 같게
  const existingPhone = pk(row['제출자연락처']);
  if (existingName && existingPhone && existingPhone !== pk(form.phone)) {
    await sheets.appendSubmissionLog({
      제출일시: stamp, 입력넘버: shown, 품종명: form.vname, 성함: form.name,
      연락처: form.phone, 일치여부: '일치(중복제출)', 처리상태: '관리자 확인 필요', 사진: 제출사진,
    });
    if (alert) messaging.sendAdminAlert(`[방주] 중복 제출(소유권 확인 필요)\n${form.name} / ${form.phone}\n${shown} (${form.vname})\n사진: ${제출사진}`).catch(() => {});
    return 'duplicate';
  }

  await sheets.updateRoyalRow(row._sheet, row._rowNumber, {
    제출자명: form.name,
    제출자연락처: form.phone,
    제출일: stamp,
    등록상태: '제출완료(확인대기)',
    제출사진,
  });
  // v36.4 문자에 관리자 주소를 적지 않음 (주소를 숨겼으므로 — 「운영자 화면」 이라고만)
  if (alert) messaging.sendAdminAlert(`[방주] 새 정품 등록 제출\n${form.name} / ${form.phone}\n${shown} (${form.vname})\n운영자 화면 「손님 → 제출승인」에서 승인\n사진: ${제출사진}`).catch(() => {});
  await sheets.appendSubmissionLog({
    제출일시: stamp, 입력넘버: shown, 품종명: form.vname, 성함: form.name,
    연락처: form.phone, 일치여부: '일치', 처리상태: '자동기록 완료', 사진: 제출사진,
  });
  return 'ok';
}

app.post('/royal', upload.single('photo'), async (req, res) => {
  const form = {
    number: (req.body.number || '').trim(),
    vname: (req.body.vname || '').trim(),
    name: (req.body.name || '').trim(),
    phone: (req.body.phone || '').trim(),
    agree: req.body.agree === 'on' || req.body.agree === 'true',
  };
  // v36.4 제출일시를 한국 시각으로 (예전엔 서버 시각 = 영국 시각이라 9시간 빨랐음)
  const stamp = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  try {
    if (!form.number) throw new Error('골드·로얄골드 넘버를 입력해 주세요.');
    if (require('./lib/breed').isBreedNumber(form.number)) throw new Error('번식 인증 넘버(…-P01)는 발행할 때 구매자님께 보증서가 바로 가서 따로 등록하지 않으셔도 됩니다. 「정품 조회」에서 넘버를 확인해 보세요.');
    if (!form.vname) throw new Error('품종명(라벨에 적힌 이름)을 입력해 주세요.');
    if (!form.name) throw new Error('성함을 입력해 주세요.');
    if (!contactOf(form.phone).kind) throw new Error(CONTACT_ERR);
    if (contactOf(form.phone).kind === 'email') form.phone = contactOf(form.phone).value;   // v37.0 해외 손님은 이메일 → 보증서도 메일로
    if (!form.agree) throw new Error('개인정보 수집·이용에 동의해 주셔야 등록이 가능합니다.');
    if (!req.file) throw new Error('개체와 라벨이 함께 나온 사진을 반드시 올려 주세요. (도용 방지를 위한 실물 확인용)');
    // v35.1 짧은 넘버(G0001 · RG0762)도 됨 → v36.4 부터 recordRoyal 이 라벨 번호 + 품종명으로 줄을 찾음 (못 찾으면 운영자 검토)
    form.number = form.number.normalize('NFKC');
    const 제출사진 = photoUrl(req, req.file.filename);
    const sub = { form: { number: form.number, vname: form.vname, name: form.name, phone: form.phone }, stamp, 제출사진 };

    let type;
    try {
      type = await recordRoyal(sub);
    } catch (e) {
      if (!isSheetTrouble(e)) throw e;
      // 시트가 막혀도 손님 신청은 서버에 보관 → 시트가 풀리면 자동 기록. 사장님께는 바로 문자
      console.error('[정품등록] 시트 기록 실패 → 서버에 보관:', e.message);
      const why = await sheetWhy(e);
      writeq.put('royal', sub, why);
      messaging.sendAdminAlert(`[방주] 정품 등록 접수 (시트 기록 대기)\n${form.name} / ${form.phone}\n${form.number} (${form.vname})\n사진: ${제출사진}\n사유: ${why}\n시트가 풀리면 자동으로 기록됩니다.`).catch(() => {});
      type = 'queued';
    }
    res.render('royal', { error: null, form: {}, result: { type, number: sub.matchedNumber || form.number, name: form.name } });
  } catch (err) {
    console.error(err);
    res.render('royal', { error: korErr(err), form, result: null });
  }
});

// =============================================================
// v37.9 로얄골드 번식 인증 (2026-12-10 사장님 C+D안 · 판매가 20% · 모체 1개당 1년 10개)
//  손님: /breed 에서 신청 (모체를 정품 등록한 연락처로만) → 「번식인증」 탭에 한 줄
//   · 직접 판매 → 「입금대기」 — 로열티 입금을 운영자가 확인하면 발행
//   · 지양 위탁 판매 → 「위탁접수」 — 팔리면 운영자가 구매자를 적고 발행 (로열티 없음)
//  발행 = 발급 대장(Plants)에 「모체넘버-P01」 줄 + 구매자에게 디지털 보증서 문자 + 신청인에게 완료 문자
//  로열티 입금 계좌: Railway 변수 BREED_BANK (예: 「농협 000-0000-0000-00 영농조합법인지양」 · 없으면 「따로 안내」)
// =============================================================
const breed = require('./lib/breed');
const BREED_BANK = String(process.env.BREED_BANK || '').trim();
const kstStamp = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
const kstDay = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const breedInfo = () => ({ pct: breed.PCT, cap: breed.CAP, bank: BREED_BANK, methods: breed.METHODS });
// 사진은 따로 이름을 붙여 저장 (정품 등록 사진 이름 photo_시각 과 섞이지 않게 · 한 번에 여러 장이라 같은 시각이어도 안 겹치게)
const breedUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, PHOTO_DIR),
    filename: (req, file, cb) => cb(null, `breed_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${((path.extname(file.originalname || '') || '.jpg').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.jpg').slice(0, 6)}`),
  }),
  limits: { fileSize: 15 * 1024 * 1024, files: 4 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype || '')),
});
function breedFiles(req, res, next) {
  breedUpload.array('photos', 4)(req, res, (err) => {
    if (err) req.breedErr = err.code === 'LIMIT_FILE_SIZE' ? '사진 한 장이 너무 큽니다. (15MB 까지)' : /LIMIT_(UNEXPECTED_FILE|FILE_COUNT)/.test(err.code || '') ? '사진은 4장까지 올릴 수 있습니다.' : '사진을 올리지 못했습니다. 다시 해 주세요.';
    next();
  });
}
// 모체 찾기: 로얄골드 줄 + 정품 등록한 연락처가 신청인과 같아야
async function breedMother(number, vname, contact) {
  const m = await sheets.lookupLabel(number, vname);
  if (!m || !m.ok) {
    if (m && m.code && !/^RG/.test(m.code)) throw new Error('번식 인증은 로얄골드(RG) 넘버만 신청할 수 있습니다.');
    throw new Error('모체 넘버를 로얄골드 명부에서 찾지 못했습니다. 넘버(예: RG0506)와 품종명을 라벨에 적힌 대로 적어 주세요.');
  }
  const code = String(m.code || (m.row && m.row.code) || '').toUpperCase();
  if (!/^RG\d{4,5}$/.test(code)) throw new Error('번식 인증은 로얄골드(RG) 넘버만 신청할 수 있습니다.');
  const row = m.row || {};
  const pk = sheets._phoneKey;
  if (!String(row.제출자연락처 || '').trim()) {
    const e = new Error(`${code} 모체는 아직 정품 등록이 되어 있지 않습니다. 먼저 정품 등록을 해 주세요.`); e.needRoyal = code; throw e;
  }
  if (pk(row.제출자연락처) !== pk(contact)) throw new Error(`${code} 모체를 정품 등록하신 연락처(휴대폰 번호 또는 이메일)로 신청해 주세요. 번식 인증은 모체 소유자만 신청할 수 있습니다.`);
  return { code, full: String(m.number || row.넘버 || '').trim() || code, name: String(row.이름 || '').trim(), owner: String(row.제출자명 || '').trim() };
}

app.get('/breed', (req, res) => {
  const n = String(req.query.n || '').trim().slice(0, 60);
  res.render('breed', { error: null, result: null, form: n ? { number: n, route: 'direct', method: 'cut', qty: '1' } : { route: 'direct', method: 'cut', qty: '1' }, info: breedInfo() });
});

app.post('/breed', breedFiles, async (req, res) => {
  const b = req.body || {};
  const form = {
    number: String(b.number || '').trim().slice(0, 80), vname: String(b.vname || '').trim().slice(0, 60),
    name: String(b.name || '').trim().slice(0, 40), phone: String(b.phone || '').trim().slice(0, 80),
    method: breed.METHODS[b.method] ? b.method : '', methodEtc: String(b.methodEtc || '').trim().slice(0, 40),
    qty: String(b.qty || '1').trim(), route: breed.ROUTES[b.route] ? b.route : '',
    price: String(b.price || '').replace(/[^0-9]/g, '').slice(0, 10),
    buyer: String(b.buyer || '').trim().slice(0, 40), buyerPhone: String(b.buyerPhone || '').trim().slice(0, 80),
    agree: b.agree === 'on' || b.agree === 'true',
  };
  const files = req.files || [];
  const drop = () => files.forEach((f) => fs.unlink(f.path, () => {}));
  try {
    if (req.breedErr) throw new Error(req.breedErr);
    if (!form.number) throw new Error('모체 로얄골드 넘버를 입력해 주세요. (예: RG0506)');
    if (breed.isBreedNumber(form.number)) throw new Error('번식 인증 넘버(…-P01)가 아니라 모체의 로얄골드 넘버(예: RG0506)를 적어 주세요.');
    if (!form.vname) throw new Error('품종명(모체 라벨에 적힌 이름)을 입력해 주세요.');
    if (!form.name) throw new Error('성함을 입력해 주세요.');
    const me = contactOf(form.phone);
    if (!me.kind) throw new Error(CONTACT_ERR);
    if (me.kind === 'email') form.phone = me.value;
    if (!form.method) throw new Error('번식 방법을 골라 주세요.');
    const qty = parseInt(form.qty, 10);
    if (!(qty >= 1 && qty <= breed.CAP)) throw new Error(`수량은 1~${breed.CAP}개로 적어 주세요.`);
    if (!form.route) throw new Error('판매 방법(직접 판매 · 지양 위탁 판매)을 골라 주세요.');
    const direct = form.route === 'direct';
    let price = 0, fee = 0;
    if (direct) {
      price = parseInt(form.price, 10) || 0;
      if (price < 1000) throw new Error('판매가(1개당)를 원 단위로 적어 주세요.');
      if (!form.buyer) throw new Error('구매자 성함을 입력해 주세요. (보증서에 구매자로 적힙니다)');
      const bc = contactOf(form.buyerPhone);
      if (!bc.kind) throw new Error('구매자 연락처(휴대폰 번호 또는 해외는 이메일)를 정확히 입력해 주세요. 보증서가 이 연락처로 갑니다.');
      if (bc.kind === 'email') form.buyerPhone = bc.value;
      fee = breed.royalty(price, qty);
    }
    if (!files.length) throw new Error('모체와 번식묘가 함께 나온 사진을 1장 이상 올려 주세요.');
    if (!form.agree) throw new Error('번식 인증 조건과 개인정보 수집·이용에 동의해 주세요.');
    const mother = await breedMother(form.number, form.vname, form.phone);
    sheets.refreshCache();
    const apps = await sheets.listBreedApps();
    const year = parseInt(kstDay().slice(0, 4), 10);
    const used = breed.usedThisYear(apps, mother.code, year);
    if (used + qty > breed.CAP) throw new Error(`${mother.code} 모체는 올해 ${used}개를 신청하셔서 ${Math.max(0, breed.CAP - used)}개 더 신청할 수 있습니다. (모체 1개당 1년 ${breed.CAP}개)`);
    const urls = files.map((f) => photoUrl(req, f.filename));
    const method = breed.METHODS[form.method] + (form.method === 'etc' && form.methodEtc ? ` (${form.methodEtc})` : '');
    const id = crypto.randomBytes(4).toString('hex');
    const variety = mother.name || form.vname;
    await sheets.appendBreedApp({
      신청일시: kstStamp(), 상태: direct ? '입금대기' : '위탁접수', 번식번호: '', 모체번호: mother.code, 모체넘버: mother.full, 품종명: variety,
      신청인: form.name, 신청인연락처: form.phone, 번식방법: method, 수량: String(qty), 판매경로: breed.ROUTES[form.route],
      판매가: direct ? String(price) : '', 로열티: direct ? String(fee) : '0', 구매자: direct ? form.buyer : '', 구매자연락처: direct ? form.buyerPhone : '',
      사진: urls.join('\n'), 발행일: '', 처리기록: `신청 ${kstStamp()}`, 신청ID: id,
    });
    const head = `모체 ${mother.code} (${variety}) · ${qty}개`;
    const pay = BREED_BANK ? `입금 계좌: ${BREED_BANK}\n입금자명: ${form.name}` : '입금 계좌는 곧 따로 안내드립니다.';
    const toMe = direct
      ? `[지양하월시아 · 방주]\n로얄골드 번식 인증 신청이 접수되었습니다.\n${head}\n로열티 ${breed.won(fee)}원 (판매가 ${breed.won(price)}원 × ${qty}개의 ${breed.PCT}%)\n${pay}\n입금이 확인되면 번식 인증 넘버를 발행하고 구매자 ${form.buyer} 님께 디지털 보증서를 보내 드립니다.`
      : `[지양하월시아 · 방주]\n로얄골드 번식 인증 (지양 위탁 판매) 신청이 접수되었습니다.\n${head}\n개체를 지양하월시아로 보내 주세요. 판매되면 구매자님께 번식 인증 보증서를 발행해 드립니다. (로열티 없음 — 위탁 수수료로 대신)`;
    messaging.sendText({ to: form.phone, subject: '로얄골드 번식 인증 신청 접수', text: toMe }).catch((e) => console.warn('[번식 인증] 신청인 문자 실패:', e.message));
    messaging.sendAdminAlert(`[방주] 로얄골드 번식 인증 신청 (${breed.ROUTES[form.route]})\n${form.name} / ${form.phone}\n${head} · ${method}\n${direct ? `판매가 ${breed.won(price)}원 · 로열티 ${breed.won(fee)}원 (입금 확인 후 발행)\n구매자 ${form.buyer}` : '위탁 — 팔리면 발행'}\n올해 이 모체 ${used + qty}/${breed.CAP}개\n운영자 화면 「손님 → 번식 인증」\n사진: ${urls[0]}`).catch(() => {});
    res.render('breed', { error: null, form: {}, info: breedInfo(), result: { direct, code: mother.code, variety, qty, price, fee, buyer: form.buyer, name: form.name, left: breed.CAP - used - qty } });
  } catch (err) {
    drop();
    if (!err.needRoyal && !/입력해|골라|적어|올려|동의|찾지 못|RG\)|연락처|신청할 수 있습니다|수량/.test(err.message || '')) console.error('[번식 인증]', err);
    res.render('breed', { error: korErr(err), needRoyal: err.needRoyal || '', form, info: breedInfo(), result: null });
  }
});

// ---- 운영자: 번식 인증 신청 목록 · 발행 · 반려 ----
app.get('/admin/breed', requireLogin, async (req, res) => {
  try {
    sheets.refreshCache();
    const apps = await sheets.listBreedApps();
    const year = parseInt(kstDay().slice(0, 4), 10);
    for (const a of apps) a._used = breed.usedThisYear(apps, a.모체번호, year);
    const by = (st) => apps.filter((a) => st.test(a.상태)).reverse();
    res.render('breed_admin', {
      grades: Object.keys(sheets.GRADE_TABS), info: breedInfo(), flash: String(req.query.m || ''),
      wait: by(/입금대기/), consign: by(/위탁/), done: by(/발행/).slice(0, 40), rejected: by(/반려|취소/).slice(0, 20), year,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('번식 인증 목록을 불러오지 못했습니다: ' + korErr(err));
  }
});
async function breedAppFor(req) {
  sheets.refreshCache();
  const apps = await sheets.listBreedApps();
  const a = apps.find((x) => x._row === parseInt(req.body.row, 10) && x.신청ID === String(req.body.id || ''));
  if (!a) throw new Error('그 신청을 찾지 못했습니다. 시트 줄이 바뀌었을 수 있으니 화면을 새로고침해 주세요.');
  return { a, apps };
}
app.post('/admin/breed/issue', requireLogin, async (req, res) => {
  try {
    const { a, apps } = await breedAppFor(req);
    if (!/입금대기|위탁/.test(a.상태)) throw new Error(`이미 처리한 신청입니다 (${a.상태}).`);
    const consign = /위탁/.test(a.판매경로);
    const buyer = String(req.body.buyer || a.구매자 || '').trim().slice(0, 40);
    let buyerPhone = String(req.body.buyerPhone || a.구매자연락처 || '').trim().slice(0, 80);
    const bc = contactOf(buyerPhone);
    if (!buyer) throw new Error('구매자 성함을 적어 주세요.');
    if (!bc.kind) throw new Error('구매자 연락처(휴대폰 번호 또는 이메일)를 확인해 주세요. 보증서가 이 연락처로 갑니다.');
    if (bc.kind === 'email') buyerPhone = bc.value;
    const qty = Math.max(1, Math.min(breed.CAP, parseInt(a.수량, 10) || 1));
    const motherFull = a.모체넘버 || a.모체번호;
    let seq = breed.nextSeq(apps, a.모체번호, await sheets.breedNumbersOf(motherFull));
    const today = kstDay(), ym = today.slice(0, 7);
    const photo = String(a.사진 || '').split(/\s+/).find(Boolean) || '';
    const ids = [], codes = [];
    for (let i = 0; i < qty; i++) {
      let id = `${motherFull}-${breed.pcode(seq)}`;
      while (await sheets.findById(id)) { seq++; id = `${motherFull}-${breed.pcode(seq)}`; }
      await sheets.appendRow({
        고유번호: id, 품종명: a.품종명, 육종가: '지양하월시아', 육종연도: '', 모본: motherFull, 부본: '', DNA마커: '', 사진URL: photo,
        소유자: buyer, 발급일: today, 관리자메시지: '', 상태: '정품 인증', 등급: '로얄 번식',
        소유이력: [`${ym} | 로얄골드 번식 인증 (모체 ${a.모체번호} · ${a.번식방법} · 번식 ${a.신청인} 님)`, `${ym} | ${buyer} 님 분양${consign ? ' (지양 위탁 판매)' : ''}`].join('\n'),
      });
      ids.push(id); codes.push(`${a.모체번호}-${breed.pcode(seq)}`); seq++;
    }
    let sentOk = 0;
    for (const id of ids) {
      try { await messaging.sendCertificate({ to: buyerPhone, name: buyer, url: ownerCertUrl(req, id) }); sentOk++; }
      catch (e) { console.warn('[번식 인증] 보증서 발송 실패:', id, e.message); }
    }
    const upd = { 상태: '발행완료', 번식번호: codes.join('\n'), 발행일: today, 구매자: buyer, 구매자연락처: buyerPhone,
      처리기록: (a.처리기록 ? a.처리기록 + '\n' : '') + `발행 ${kstStamp()} · ${codes.join(', ')} · 보증서 ${sentOk}/${ids.length}통` };
    if (consign) { const p = String(req.body.price || '').replace(/[^0-9]/g, ''); if (p) upd.판매가 = p; }
    await sheets.updateBreedApp(a._row, upd);
    messaging.sendText({ to: a.신청인연락처, subject: '로얄골드 번식 인증 발행 완료', text: `[지양하월시아 · 방주]\n로얄골드 번식 인증이 발행되었습니다.\n${codes.join(', ')} (${a.품종명})\n구매자 ${buyer} 님께 디지털 보증서를 보냈습니다. 감사합니다.` }).catch(() => {});
    res.redirect('/admin/breed?m=' + encodeURIComponent(`✅ ${codes.join(', ')} 발행 — ${buyer} 님께 보증서 ${sentOk}/${ids.length}통 보냄`));
  } catch (err) {
    console.error('[번식 인증 발행]', err.message);
    res.redirect('/admin/breed?m=' + encodeURIComponent('⚠️ ' + korErr(err)));
  }
});
app.post('/admin/breed/reject', requireLogin, async (req, res) => {
  try {
    const { a } = await breedAppFor(req);
    if (!/입금대기|위탁/.test(a.상태)) throw new Error(`이미 처리한 신청입니다 (${a.상태}).`);
    const why = String(req.body.reason || '').trim().slice(0, 200);
    if (!why) throw new Error('반려 까닭을 적어 주세요. (신청하신 분께 문자로 갑니다)');
    await sheets.updateBreedApp(a._row, { 상태: '반려', 처리기록: (a.처리기록 ? a.처리기록 + '\n' : '') + `반려 ${kstStamp()} · ${why}` });
    if (req.body.notify !== '0') messaging.sendText({ to: a.신청인연락처, subject: '로얄골드 번식 인증 신청 반려', text: `[지양하월시아 · 방주]\n로얄골드 번식 인증 신청이 반려되었습니다.\n모체 ${a.모체번호} (${a.품종명}) · ${a.수량}개\n까닭: ${why}\n궁금하신 점은 지양하월시아로 연락 주세요.` }).catch(() => {});
    res.redirect('/admin/breed?m=' + encodeURIComponent(`반려했습니다 — ${a.모체번호} · ${a.신청인} 님`));
  } catch (err) {
    res.redirect('/admin/breed?m=' + encodeURIComponent('⚠️ ' + korErr(err)));
  }
});

// 보관한 신청을 시트에 다시 기록 — 시트가 아직 막혀 있으면 그대로 두고 다음 차례에
const sheetFlush = () => writeq.flush({
  royal: (d) => recordRoyal(d, { alert: false }),
  join: (d) => sheets.appendJoinApplication(d.row),
}).then((r) => { if (r.done) console.log('[시트] 보관했던 신청 ' + r.done + '건 기록 완료, 남은 ' + r.left + '건'); return r; })
  .catch((e) => ({ error: korErr(e) }));
setTimeout(sheetFlush, 70 * 1000).unref();
setInterval(sheetFlush, 10 * 60 * 1000).unref();

app.post('/admin/sheet/flush', requireLogin, async (req, res) => {
  const r = await sheetFlush();
  if (r && r.left && !r.done) await sheetWhy(new Error(writeq.state.lastError || 'still blocked')).catch(() => {});
  res.redirect('/admin/submissions?f=' + (r && r.done ? 'ok' : 'wait'));
});

// ---- 자동 백업: 하루 1회 전체 탭을 JSON 파일로 저장 (사진 볼륨과 같은 저장소) ----
const BACKUP_DIR = path.join(path.dirname(PHOTO_DIR), 'backups');
async function runBackup() {
  try {
    const data = await sheets.dumpAllTabs();
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const name = 'backup-' + new Date().toISOString().slice(0, 10) + '.json';
    fs.writeFileSync(path.join(BACKUP_DIR, name), JSON.stringify(data));
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => f.startsWith('backup-')).sort();
    while (files.length > 14) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
    console.log('🗄  자동 백업 완료:', name);
  } catch (e) {
    console.warn('자동 백업 실패(다음 회차에 재시도):', e.message);
  }
}
setTimeout(runBackup, 3 * 60 * 1000);           // 서버 시작 3분 후 1회
setInterval(runBackup, 24 * 60 * 60 * 1000);    // 이후 24시간마다

// 매일 1회: 구글 드라이브 '방주 백업' 폴더에 시트 사본 자동 생성 (BACKUP_FOLDER_ID 설정 시)
async function runDriveBackupSafe() {
  try {
    const r = await sheets.runDriveBackup();
    if (r && r.ok) console.log('드라이브 백업 완료:', r.name);
    else if (r && r.skipped) console.log('드라이브 백업 건너뜀:', r.skipped);
  } catch (e) {
    console.warn('드라이브 백업 실패(무시):', e.message);
  }
}
setTimeout(runDriveBackupSafe, 5 * 60 * 1000);
setInterval(runDriveBackupSafe, 24 * 60 * 60 * 1000);

// =============================================================
// 승인 자동 환영: 구글시트에서 상태를 '승인'으로 바꾸면
// 5분 안에 환영 문자 + 멤버십 카드 링크가 자동 발송됩니다. (K열에 기록)
// =============================================================
async function processWelcomes() {
  try {
    const list = await sheets.getPendingWelcomes();
    if (!list.length) return;
    for (const m of list) {
      try {
        const freshK = await sheets.readJoinCellFresh('K' + m.sheetRow).catch(() => '');
        if (freshK) continue; // 다른 인스턴스가 이미 처리함 (배포 교체 중 중복 방지)
        await sheets.markWelcomeSent(m.sheetRow, '발송중');
        const payload = Buffer.from(JSON.stringify({ n: m.성함, no: m.회원번호, d: (m.일시 || '').slice(0, 10), p: m.연락처 }), 'utf8').toString('base64url');
        const cardUrl = BASE_URL ? `${BASE_URL}/card?d=${payload}&k=${signPayload(payload)}` : '';
        const text =
          `[지양하월시아 · 방주 프로젝트]\n\n` +
          `${m.성함}님, 방주 멤버십 가입이 승인되었습니다.\n` +
          `50석의 방주에 오르신 것을 진심으로 환영합니다.\n\n` +
          `회원번호 ${m.회원번호}` +
          (cardUrl ? `\n\n▼ 멤버십 카드 확인\n${cardUrl}` : '') +
          (BASE_URL ? `\n\n▼ 회원 명부 (회원 전용${rosterOpen() ? '' : ` · ${rosterOpenText()}부터 열람`})\n${BASE_URL}/members\n입장: ${String(m.연락처 || '').includes('@') ? '가입하신 이메일 → 메일로 받는 입장 번호 6자리' : '가입하신 휴대폰 번호 + 번호 뒤 4자리'}` : '') +
          `\n\n블랙 라인 분양과 회원 소식을 가장 먼저 안내드리겠습니다.\n지양하월시아 드림`;
        await messaging.sendText({ to: m.연락처, subject: '방주 멤버십 승인', text });
        const now = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
        await sheets.markWelcomeSent(m.sheetRow, '발송 ' + now);
        messaging.sendAdminAlert(`[방주] 환영 문자 자동 발송\n${m.성함} / ${m.회원번호}`).catch(() => {});
      } catch (e) {
        console.warn('환영 문자 발송 실패:', e.message);
        await sheets.markWelcomeSent(m.sheetRow, '실패(칸 비우면 재시도): ' + String(e.message || '').slice(0, 40)).catch(() => {});
      }
    }
  } catch (e) {
    console.warn('환영 자동발송 체크 실패(무시):', e.message);
  }
}
setTimeout(processWelcomes, 3 * 60 * 1000);     // 서버 시작 3분 후 1회 (배포 교체 중 중복 방지)
setInterval(processWelcomes, 5 * 60 * 1000);    // 이후 5분마다

// =============================================================
// 승인 → 계약서 서명 안내: 시트에서 상태를 '승인'으로 바꾸면
// 5분 안에 계약서 확인·서명 링크가 문자로 발송됩니다. (L열에 기록)
// 서명이 끝나면 상태가 '가입완료'로 바뀌고 환영 문자가 나갑니다.
// =============================================================
async function processContracts() {
  try {
    if (!BASE_URL) return;
    const list = await sheets.getPendingContracts();
    for (const m of list) {
      try {
        const freshL = await sheets.readJoinCellFresh('L' + m.sheetRow).catch(() => '');
        if (freshL) continue; // 다른 인스턴스가 이미 처리함 (배포 교체 중 중복 방지)
        await sheets.markContractRequested(m.sheetRow, '안내중');
        const payload = Buffer.from(JSON.stringify({ p: m.연락처, n: m.성함 }), 'utf8').toString('base64url');
        const url = `${BASE_URL}/contract?d=${payload}&k=${signPayload(payload)}`;
        const text =
          `[지양하월시아 · 방주 프로젝트]\n\n` +
          `${m.성함}님, 방주 멤버십 가입이 승인되었습니다.\n` +
          `마지막 절차로 아래 링크에서 계약서 전문을 확인하고 서명해 주시면 가입이 완료됩니다.\n\n` +
          `▼ 계약서 확인·서명\n${url}\n\n` +
          `서명 완료 즉시 회원번호와 멤버십 카드를 보내드립니다.\n지양하월시아 드림`;
        await messaging.sendText({ to: m.연락처, subject: '방주 계약서 서명 안내', text });
        const now = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
        await sheets.markContractRequested(m.sheetRow, '안내 ' + now);
      } catch (e) {
        console.warn('계약 안내 발송 실패:', e.message);
        await sheets.markContractRequested(m.sheetRow, '실패(칸 비우면 재시도): ' + String(e.message || '').slice(0, 40)).catch(() => {});
      }
    }
  } catch (e) { console.warn('계약 안내 체크 실패(무시):', e.message); }
}
setTimeout(processContracts, 3.5 * 60 * 1000);
setInterval(processContracts, 5 * 60 * 1000);

app.listen(PORT, () => {
  console.log('✅ 방주 보증서 서버(v4)가 실행되었습니다. 포트: ' + PORT);
  console.log('📷 사진 저장 폴더: ' + PHOTO_DIR);
  if (!BASE_URL) console.log('ℹ️  BASE_URL 환경변수가 비어 있습니다. 배포 후 도메인을 BASE_URL에 넣어주세요.');
});
