// =============================================================
// lib/sheets.js — 구글 시트 읽기/쓰기
//  - GOOGLE_SERVICE_ACCOUNT_JSON 환경변수(서비스 계정 키 JSON 전체)로 인증
//  - 1행(제목줄)을 읽어 열 순서가 바뀌어도 동작하도록 처리
// =============================================================

const { google } = require('googleapis');

const SHEET_ID = process.env.SHEET_ID;
const SHEET_NAME = process.env.SHEET_NAME || 'Plants';

// 시트에서 사용하는 열 제목 목록 (README의 표와 동일)
const COLUMNS = [
  '고유번호', '품종명', '육종가', '육종연도', '모본', '부본',
  'DNA마커', '사진URL', '소유자', '소유이력', '발급일', '관리자메시지', '상태', '등급',
];

let _client = null;

// ---- 읽기 캐시 (45초) : 페이지를 오갈 때마다 시트 전체를 다시 읽지 않도록 ----
const _cache = new Map();
const CACHE_MS = 45 * 1000;
function cacheGet(key) {
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.v;
  return null;
}
function cacheSet(key, v) { _cache.set(key, { t: Date.now(), v }); }
let _gen = 0;   // 쓰기로 캐시를 비울 때마다 +1 (그 사이 읽던 옛 값이 다시 들어가지 않게)
function cacheClear() { _cache.clear(); _gen++; }

// v33.2: 탭을 하나씩 따로 읽지 않고 시트 전체 탭을 한 번에 읽어 둠 (batchGet 1번)
//  - 전에는 운영자 대시보드 하나에 구글 API 를 11번 차례로 불러 3~6초 걸렸음 → 한 번(약 1초)
//  - 동시에 여러 화면이 불러도 한 번만 읽음
let _loading = null;
async function loadAllTabs() {
  if (_loading) return _loading;
  const gen = _gen;
  _loading = (async () => {
    const api = await getClient();
    const names = await listTabs();
    const r = await api.spreadsheets.values.batchGet({
      spreadsheetId: SHEET_ID,
      ranges: names.map((n) => `${quoteTab(n)}!A1:P10000`),
    });
    const got = new Set();
    if (gen === _gen) {
      (r.data.valueRanges || []).forEach((vr, i) => { if (names[i] != null) { cacheSet('TAB:' + names[i], vr.values || []); got.add(names[i]); } });
    }
    return got;
  })();
  try { return await _loading; } finally { _loading = null; }
}

// 서비스 계정 인증 (최초 1회만 생성해서 재사용)
async function getClient() {
  if (_client) return _client;
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON 환경변수가 비어 있습니다. (구글 서비스 계정 키 JSON을 넣어주세요)');
  if (!SHEET_ID) throw new Error('SHEET_ID 환경변수가 비어 있습니다. (구글 시트 주소의 ID 부분)');

  let credentials;
  try {
    credentials = JSON.parse(raw);
  } catch (e) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON 값이 올바른 JSON이 아닙니다. JSON 파일 내용 전체를 그대로 붙여넣었는지 확인하세요.');
  }
  // Railway 환경변수에 붙여넣을 때 개행(\n)이 문자 그대로 들어간 경우 보정
  if (credentials.private_key && credentials.private_key.indexOf('\\n') !== -1) {
    credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive'],
  });
  const authClient = await auth.getClient();
  _authClient = authClient;
  _client = google.sheets({ version: 'v4', auth: authClient });
  return _client;
}

// 드라이브 클라이언트 (일일 시트 사본 백업용)
let _authClient = null;
async function getDrive() {
  if (!_authClient) await getClient();
  return google.drive({ version: 'v3', auth: _authClient });
}

// 매일 1회: 구글 드라이브의 백업 폴더(BACKUP_FOLDER_ID)에 시트 전체 사본 생성, 최근 30개만 보관
async function runDriveBackup() {
  const folder = (process.env.BACKUP_FOLDER_ID || '').trim();
  if (!folder) return { skipped: '폴더 미설정' };
  const drive = await getDrive();
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // KST
  const name = `방주시트백업 ${today}`;
  const listRes = await drive.files.list({
    q: `'${folder}' in parents and name contains '방주시트백업' and trashed=false`,
    fields: 'files(id,name)',
    pageSize: 100,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const files = (listRes.data.files || []);
  if (files.some((f) => f.name === name)) return { skipped: '오늘 백업 이미 있음' };
  await drive.files.copy({
    fileId: SHEET_ID,
    requestBody: { name, parents: [folder] },
    supportsAllDrives: true,
  });
  // 오래된 백업 정리 (이름의 날짜 역순으로 30개 초과분 삭제)
  const sorted = files.slice().sort((a, b) => b.name.localeCompare(a.name));
  for (const f of sorted.slice(29)) {
    try { await drive.files.delete({ fileId: f.id, supportsAllDrives: true }); } catch (e) {}
  }
  return { ok: true, name };
}

// 시트 전체(제목줄 포함)를 2차원 배열로 읽기
async function readAll() {
  const hit = cacheGet('ALL:' + SHEET_NAME);
  if (hit) return hit;
  const api = await getClient();
  const res = await api.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `${SHEET_NAME}!A1:Z10000`,
  });
  const v = res.data.values || [];
  cacheSet('ALL:' + SHEET_NAME, v);
  return v;
}

// 제목줄 → { 열제목: 열인덱스 } 매핑
function headerMap(headerRow) {
  const map = {};
  (headerRow || []).forEach((h, i) => {
    const key = String(h || '').trim();
    if (key) map[key] = i;
  });
  return map;
}

// 모든 데이터 행을 객체 배열로 반환. 각 객체에 _rowNumber(시트상의 실제 행 번호) 포함
async function getAllRows() {
  const values = await readAll();
  if (values.length < 1) return [];
  const map = headerMap(values[0]);
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const raw = values[i];
    if (!raw || raw.every((c) => String(c || '').trim() === '')) continue;
    const obj = { _rowNumber: i + 1 };
    COLUMNS.forEach((col) => {
      const idx = map[col];
      obj[col] = idx === undefined ? '' : String(raw[idx] === undefined ? '' : raw[idx]);
    });
    rows.push(obj);
  }
  return rows;
}

// 고유번호로 개체 1건 찾기 (공백/대소문자 차이 허용)
async function findById(id) {
  const target = String(id || '').trim().toUpperCase();
  if (!target) return null;
  const rows = await getAllRows();
  return rows.find((r) => String(r['고유번호'] || '').trim().toUpperCase() === target) || null;
}

// 새 행 추가 (제목줄의 실제 열 순서에 맞춰 배치)
async function appendRow(form) {
  const api = await getClient();
  const values = await readAll();
  const map = headerMap(values[0] || []);
  const width = Math.max(...Object.values(map).map((v) => v + 1), COLUMNS.length);
  const row = new Array(width).fill('');
  COLUMNS.forEach((col) => {
    const idx = map[col];
    if (idx !== undefined && form[col] !== undefined) row[idx] = form[col];
  });
  await api.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${SHEET_NAME}!A1`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  });
  cacheClear();
}

// 특정 행(rowNumber)의 일부 칸만 수정 (예: 소유자/발급일 자동 기록)
async function updateRow(rowNumber, updates) {
  const api = await getClient();
  const values = await readAll();
  const map = headerMap(values[0] || []);
  const data = [];
  Object.keys(updates).forEach((col) => {
    const idx = map[col];
    if (idx === undefined) return;
    const colLetter = columnLetter(idx + 1);
    data.push({
      range: `${SHEET_NAME}!${colLetter}${rowNumber}`,
      values: [[updates[col]]],
    });
  });
  if (data.length === 0) return;
  await api.spreadsheets.values.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: { valueInputOption: 'USER_ENTERED', data },
  });
  cacheClear();
}

// 1 → A, 2 → B ... 27 → AA 열 문자 변환
function columnLetter(n) {
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

module.exports = { getAllRows, findById, appendRow, updateRow };

// =============================================================
// 로얄넘버 정품 등록 (고객 제출) 관련 함수 — 원본 엑셀 그대로 방식
//  - 명준님이 쓰시던 엑셀을 구글 시트에 "그 모양 그대로" 올려두면,
//    서버가 모든 등급 탭을 뒤져서 셀 안 텍스트에 들어있는 JY 넘버를 찾아냅니다.
//  - 매칭된 행의 K~N 열(제출자명/제출자연락처/제출일/등록상태)에만 기록하고
//    기존 데이터(A~I열)는 절대 건드리지 않습니다.
//  - 검색 대상 탭: ROYAL_SHEET_NAMES 환경변수(쉼표로 구분)로 지정.
//    비워두면 Plants / 제출로그 / 등급요약 을 제외한 모든 탭을 자동 검색합니다.
// =============================================================

const LOG_SHEET = process.env.SUBMIT_LOG_SHEET_NAME || '제출로그';
// v37.9 번식인증 탭도 넘버 찾기에서 뺌 (모체 넘버가 적혀 있어서 모체 줄 대신 잡히지 않게)
const BREED_SHEET = process.env.BREED_SHEET_NAME || '번식인증';
// v37.15 재발행 기록 탭도 넘버 찾기에서 뺌 (예전·새 넘버가 적혀 있어서)
const REISSUE_SHEET = process.env.REISSUE_SHEET_NAME || '재발행';
const EXCLUDE_TABS = [SHEET_NAME, LOG_SHEET, '등급요약', BREED_SHEET, REISSUE_SHEET];

// 제출자 정보가 기록되는 열 (K, L, M, N — 원본 데이터 오른쪽의 빈 공간)
const RECORD_COLS = { 제출자명: 'K', 제출자연락처: 'L', 제출일: 'M', 등록상태: 'N', 제출사진: 'O' };

// JY 넘버 인식 규칙: JY 또는 JYH로 시작하고 하이픈으로 이어지는 코드
// (한자·한글이 섞인 넘버도 인식: 예 JY-CPX-地特1153-20-0001, JYH-OO-M268母樹-B0002)
const NUM_RE = /JYH?-[A-Za-z0-9가-힣一-鿿*]+(?:-[A-Za-z0-9가-힣一-鿿*]+)+/g;

// 넘버 비교용 정규화: 공백/하이픈 등 제거 + 대문자
function normalizeNumber(s) {
  return String(s || '').replace(/[\s\-_.]/g, '').toUpperCase();
}

// 시트 파일 안의 모든 탭 이름 목록
async function listTabs() {
  const hit = cacheGet('TABS');
  if (hit) return hit;
  const api = await getClient();
  const res = await api.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: 'sheets.properties.title' });
  const names = (res.data.sheets || []).map((s) => s.properties.title);
  cacheSet('TABS', names);
  return names;
}

// 검색할 탭 목록 결정
async function royalTabs() {
  const custom = (process.env.ROYAL_SHEET_NAMES || '').trim();
  if (custom) return custom.split(',').map((s) => s.trim()).filter(Boolean);
  const all = await listTabs();
  return all.filter((t) => !EXCLUDE_TABS.includes(t));
}

// A1 표기용 탭 이름 (특수문자 대비 작은따옴표로 감싸기)
// v37.0 시트에 글자 그대로 (0·+ 로 시작하는 전화번호가 숫자로 바뀌어 앞 0 이 빠지지 않게)
function asText(v) { const t = String(v == null ? '' : v); return /^[0+]/.test(t) ? "'" + t : t; }
function quoteTab(name) {
  return "'" + String(name).replace(/'/g, "''") + "'";
}

// 특정 탭 전체 읽기
async function readSheet(sheetName) {
  const hit = cacheGet('TAB:' + sheetName);
  if (hit) return hit;
  try {
    const got = await loadAllTabs();
    if (got.has(sheetName)) { const v2 = cacheGet('TAB:' + sheetName); if (v2) return v2; }
  } catch (e) { /* 한꺼번에 읽기 실패 → 아래에서 이 탭만 읽음 (없는 탭이면 전처럼 오류) */ }
  const api = await getClient();
  const res = await api.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `${quoteTab(sheetName)}!A1:P10000`,
  });
  const v = res.data.values || [];
  cacheSet('TAB:' + sheetName, v);
  return v;
}

// 모든 등급 탭에서 넘버로 행 찾기
// 반환: { _sheet: 탭이름, _rowNumber, 제출자명, 제출자연락처, 이름미리보기 } 또는 null
async function findRoyalByNumber(number) {
  const target = normalizeNumber(String(number || '').normalize('NFKC'));
  if (!target) return null;
  const tabs = await royalTabs();
  for (const tab of tabs) {
    let values;
    try {
      values = await readSheet(tab);
    } catch (e) {
      console.warn(`탭 '${tab}' 읽기 건너뜀: ${e.message}`);
      continue;
    }
    for (let i = 0; i < values.length; i++) {
      const row = values[i] || [];
      // 행 전체 텍스트에서 JY 넘버들을 뽑아 정규화 비교
      const text = row.slice(0, 10).join('\n').normalize('NFKC');   // v36.4 전각 「ＯＣ」도 넘버로
      const found = text.match(NUM_RE);
      if (!found) continue;
      if (found.some((n) => normalizeNumber(n) === target)) {
        return {
          _sheet: tab,
          _rowNumber: i + 1,
          제출자명: String(row[10] || '').trim(),      // K열
          제출자연락처: String(row[11] || '').trim(),  // L열
          이름미리보기: String(row[3] || row[0] || '').split('\n')[0].slice(0, 40),
        };
      }
    }
  }
  return null;
}

// 매칭된 행의 K~N 열에 제출자 정보 기록 (기존 데이터는 건드리지 않음)
async function updateRoyalRow(sheetName, rowNumber, updates) {
  const api = await getClient();
  const data = [];
  Object.keys(updates).forEach((col) => {
    const letter = RECORD_COLS[col];
    if (!letter) return;
    let v = updates[col];
    if (col === '제출자연락처' && /^0\d/.test(String(v || ''))) v = "'" + v;   // v36.4 앞 0 이 사라지지 않게 글자로
    data.push({
      range: `${quoteTab(sheetName)}!${letter}${rowNumber}`,
      values: [[v]],
    });
  });
  // 1행이 제목줄이면 K1~N1에 열 제목도 넣어줌 (한 번만, 이미 있으면 덮어써도 같은 값)
  data.push({ range: `${quoteTab(sheetName)}!K1:N1`, values: [['제출자명', '제출자연락처', '제출일', '등록상태']] });
  if (data.length === 0) return;
  await api.spreadsheets.values.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: { valueInputOption: 'USER_ENTERED', data },
  });
  cacheClear();
}

// 제출로그 탭에 모든 제출 기록 (탭이 없으면 자동 생성)
async function appendSubmissionLog(entry) {
  const api = await getClient();
  const LOG_HEADERS = ['제출일시', '입력넘버', '품종명', '성함', '연락처', '일치여부', '처리상태'];
  let values = [];
  try {
    values = await readSheet(LOG_SHEET);
  } catch (e) {
    await api.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: LOG_SHEET } } }] },
    });
  }
  if (values.length === 0) {
    await api.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `${quoteTab(LOG_SHEET)}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [LOG_HEADERS] },
    });
  }
  // v36.4 제목줄을 지금 칸 순서로 (예전 6칸 제목 → 품종명·사진 칸 포함) · 연락처는 글자로 (앞 0 이 사라지지 않게) · 사진 칸 추가
  await api.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${quoteTab(LOG_SHEET)}!A1:H1`, valueInputOption: 'RAW', requestBody: { values: [LOG_HEADERS.concat(['사진'])] } }).catch(() => {});
  const ph = String(entry.연락처 || '');
  await api.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${quoteTab(LOG_SHEET)}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[entry.제출일시, entry.입력넘버, entry.품종명 || '', entry.성함, /^0\d/.test(ph) ? "'" + ph : ph, entry.일치여부, entry.처리상태, entry.사진 || '']] },
  });
  cacheClear();
}

// 관리자 승인 보드: 모든 등급 탭에서 '확인대기' 제출 모으기
async function listPendingSubmissions() {
  const tabs = await royalTabs();
  const out = [];
  for (const tab of tabs) {
    let values = [];
    try { values = await readSheet(tab); } catch (e) { continue; }
    for (let i = 1; i < values.length; i++) {
      const r = values[i] || [];
      const 상태 = String(r[13] || ''); // N열
      if (!상태.includes('확인대기')) continue;
      const text = r.slice(0, 10).map((c) => String(c || '')).join(' ').normalize('NFKC');
      const nums = text.match(NUM_RE) || [];
      out.push({
        탭: tab, 행: i + 1,
        넘버: nums[0] || '(넘버 인식 불가)',
        제출자명: String(r[10] || ''), 연락처: String(r[11] || ''),
        제출일: String(r[12] || ''), 사진: String(r[14] || ''),
      });
    }
  }
  // v36.4 골드·로얄 줄은 D열 첫 넘버 대신 그 줄의 라벨 번호(A열 No · 로얄은 행 번호)로 보여 줌 — D열이 복사된 넘버일 수 있어서
  try {
    const idx = await goldRoyalIndex();
    for (const x of out) { const info = idx.byPos.get(x.탭 + '#' + x.행); if (info) { x.넘버 = info.넘버 || x.넘버; x.품종 = info.이름 || ''; x.코드 = info.code || ''; } }
  } catch (e) { /* 못 읽으면 예전처럼 */ }
  out.sort((a, b) => String(b.제출일).localeCompare(String(a.제출일)));
  return out;
}
module.exports.listPendingSubmissions = listPendingSubmissions;

// 셀 하나를 캐시 없이 바로 읽기 (문자 중복 발송 방지용 최종 확인)
async function readCellFresh(tab, a1) {
  const api = await getClient();
  const res = await api.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${quoteTab(tab)}!${a1}` });
  const v = (((res.data.values || [])[0]) || [])[0];
  return String(v || '').trim();
}
module.exports.readJoinCellFresh = (a1) => readCellFresh(JOIN_SHEET, a1);

module.exports.findRoyalByNumber = findRoyalByNumber;
module.exports.updateRoyalRow = updateRoyalRow;
module.exports.appendSubmissionLog = appendSubmissionLog;
module.exports._testables = { normalizeNumber, NUM_RE, computeNextNumber };

// =============================================================
// v4 추가 기능: 등급 시트 자동 넘버 / 품종명 목록 / 등급 시트 기록 / 설정(백로그) 탭
// =============================================================

// 작업표시줄에 노출되는 4개 등급 시트 (시트 이름은 공백 차이가 있어도 자동으로 찾음)
// v34.1 (2026-12-07): 사장님 엑셀(★2025-06-07)대로 탭 이름이 바뀜 — 예전 이름(자구7~19녹박 · 20~적박 · 40~골드 · 60~로얄)도
//  아래 resolveGradeTab 이 「녹박·적박·골드·로얄」 글자로 찾아 주므로, 앞으로 가격 숫자가 바뀌어 탭 이름을 고쳐도 안 깨짐
const GRADE_TABS = {
  '녹박': '20 녹박(초)',
  '적박': '35~적박(초)',
  '골드': '70~골드(적)',
  '로얄': '90~로얄(적)',
};
function gradeTabByKeyword(tabs, key) {
  const c = tabs.filter((t) => t.includes(key) && !/백업|사본|copy/i.test(t));
  return c[0] || null;
}

// 등급 키(녹박/적박/골드/로얄) → 실제 탭 이름 (앞뒤 공백 차이 허용)
async function resolveGradeTab(key) {
  const want = GRADE_TABS[key];
  if (!want) throw new Error('알 수 없는 등급입니다: ' + key);
  const tabs = await listTabs();
  const found = tabs.find((t) => t.trim() === want.trim()) || gradeTabByKeyword(tabs, key);
  if (!found) throw new Error(`구글 시트에서 '${key}' 탭(이름에 「${key}」가 들어간 탭)을 찾지 못했습니다. 탭 이름을 확인해 주세요.`);
  return found;
}

// 시트 맨 아래(최하단)의 실제 넘버를 찾아, 다음 넘버를 제안
//  - 마지막 구간 숫자 +1 (자릿수 유지), 연도 구간(2자리 숫자)은 올해로 자동 교체
async function suggestGradeNumber(key) {
  const tab = await resolveGradeTab(key);
  const values = await readSheet(tab);
  let last = null; let lastRow = 0;
  for (let i = values.length - 1; i >= 0; i--) {
    const text = (values[i] || []).slice(0, 10).join('\n');
    const ms = text.match(NUM_RE);
    if (ms && ms.length) { last = ms[ms.length - 1]; lastRow = i + 1; break; }
  }
  if (!last) throw new Error(`'${tab}' 탭에서 기존 넘버를 찾지 못했습니다.`);
  return { suggest: computeNextNumber(last), last, lastRow, tab };
}

// 다음 넘버 계산: 마지막 구간 끝 숫자 +1 (자릿수 유지), 2자리 연도 구간은 올해로 교체
function computeNextNumber(last, yearOverride) {
  const yy = yearOverride || String(new Date().getFullYear()).slice(2); // 예: 2026 → 26
  const parts = last.split('-');
  const tailIdx = parts.length - 1;
  const m = parts[tailIdx].match(/(\d+)$/);
  if (!m) throw new Error('마지막 넘버의 형식을 해석하지 못했습니다: ' + last);
  const digits = m[1];
  parts[tailIdx] = parts[tailIdx].slice(0, m.index) + String(parseInt(digits, 10) + 1).padStart(digits.length, '0');
  for (let i = parts.length - 2; i >= 1; i--) {
    if (/^\d{2}$/.test(parts[i])) { parts[i] = yy; break; }
  }
  return parts.join('-');
}

// 품종명(한글) 자동완성 목록: 등급 탭 D열 첫 줄 + Plants 품종명
async function listVarieties(key) {
  const names = new Set();
  try {
    const tab = await resolveGradeTab(key);
    const values = await readSheet(tab);
    for (const row of values) {
      let first = String((row || [])[3] || '').split('\n')[0].trim().replace(/^["'“”]+|["'“”]+$/g, '');
      // 뒤에 숫자만 다른 연속 개체(예: 자호(紫虎) '2, 화이트드래곤13)는 기본 이름 하나로 합침
      first = first.replace(/[\s'′’\-]*\d+\s*$/, '').trim();
      if (first && first.length >= 2 && !/^JY|^http|^ex\)|^모체|^첫째줄|^B부분|이름-학명/i.test(first)) names.add(first.slice(0, 40));
    }
  } catch (e) { /* 목록 실패는 치명적이지 않음 */ }
  return Array.from(names).slice(0, 2000);
}

// 등급 시트 맨 아래에 새 개체 행 추가 (No + D열: 넘버 줄바꿈 품종명)
async function appendGradeRow(key, number, name) {
  const tab = await resolveGradeTab(key);
  const api = await getClient();
  const values = await readSheet(tab);
  let lastNo = 0;
  for (let i = values.length - 1; i >= 0; i--) {
    const n = parseInt(String((values[i] || [])[0] || '').trim(), 10);
    if (!isNaN(n)) { lastNo = n; break; }
  }
  await api.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${quoteTab(tab)}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[lastNo ? lastNo + 1 : '', '', '', number + '\n' + (name || '')]] },
  });
  cacheClear();
  return tab;
}

// 설정(백로그) 탭: 수정·추가할 기능 목록
const SETTINGS_SHEET = process.env.SETTINGS_SHEET_NAME || '설정';
const SETTINGS_HEADERS = ['등록일', '항목', '상태'];

async function ensureSettingsSheet() {
  const api = await getClient();
  let values = [];
  try {
    values = await readSheet(SETTINGS_SHEET);
  } catch (e) {
    await api.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: SETTINGS_SHEET } } }] },
    });
  }
  if (values.length === 0) {
    const today = new Date().toISOString().slice(0, 10);
    await api.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `${quoteTab(SETTINGS_SHEET)}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [
        SETTINGS_HEADERS,
        [today, '등급(녹박/적박/골드/로얄)별로 보증서 최하단 무늬 다르게 적용', '대기'],
        [today, '보증서 디자인 시안(10종) 중 선택안 적용', '대기'],
        [today, '알림톡 전환 (카카오 채널 + 템플릿 승인 후)', '대기'],
      ] },
    });
  }
}

async function getSettings() {
  await ensureSettingsSheet();
  const values = await readSheet(SETTINGS_SHEET);
  return values.slice(1).filter((r) => (r || []).some((c) => String(c || '').trim()))
    .map((r) => ({ 등록일: r[0] || '', 항목: r[1] || '', 상태: r[2] || '대기' }));
}

async function addSetting(text) {
  await ensureSettingsSheet();
  const api = await getClient();
  await api.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${quoteTab(SETTINGS_SHEET)}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[new Date().toISOString().slice(0, 10), text, '대기']] },
  });
  cacheClear();
}

// 등급 시트 원본 보기(뷰어)용: 탭 데이터 그대로 반환
async function readGradeSheet(key) {
  const tab = await resolveGradeTab(key);
  const values = await readSheet(tab);
  return { tab, values };
}

module.exports.GRADE_TABS = GRADE_TABS;
module.exports.resolveGradeTab = resolveGradeTab;

// =============================================================
// v34.1 (2026-12-07 사장님 A안): 장부 맞추기 — 엑셀 내용으로 장부 탭의 A~J 열만 바꾸고 탭 이름도 바꿈.
//  K열부터(손님 제출 기록 K~N 등 방주가 적는 칸)는 건드리지 않는다. 방주 전용 탭(Plants·방주리스트·가입신청…)도 그대로
// =============================================================
async function ledgerTabsMeta() {
  const api = await getClient();
  const res = await api.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: 'sheets.properties(sheetId,title,gridProperties)' });
  return (res.data.sheets || []).map((x) => ({ sheetId: x.properties.sheetId, title: x.properties.title, rows: (x.properties.gridProperties || {}).rowCount || 0 }));
}
async function ledgerReadTab(tab) { cacheClear(); return readSheet(tab); }
async function ledgerWriteAJ(meta, rows) {
  const api = await getClient();
  const n = rows.length;
  if (n > meta.rows) {
    await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ appendDimension: { sheetId: meta.sheetId, dimension: 'ROWS', length: n - meta.rows + 50 } }] } });
  }
  for (let i = 0; i < n; i += 1500) {
    const part = rows.slice(i, i + 1500);
    await api.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${quoteTab(meta.title)}!A${i + 1}:J${i + part.length}`, valueInputOption: 'RAW', requestBody: { values: part } });
  }
  cacheClear();
}
async function ledgerRenameTab(meta, title) {
  const api = await getClient();
  await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ updateSheetProperties: { properties: { sheetId: meta.sheetId, title }, fields: 'title' } }] } });
  cacheClear();
}
module.exports.ledgerTabsMeta = ledgerTabsMeta;
module.exports.ledgerReadTab = ledgerReadTab;
module.exports.ledgerWriteAJ = ledgerWriteAJ;
module.exports.ledgerRenameTab = ledgerRenameTab;
module.exports.suggestGradeNumber = suggestGradeNumber;
module.exports.listVarieties = listVarieties;
module.exports.appendGradeRow = appendGradeRow;
module.exports.getSettings = getSettings;
module.exports.addSetting = addSetting;
module.exports.readGradeSheet = readGradeSheet;

// =============================================================
// v5 추가: 시트 미리보기 / 등록 이력 요약 / 소유권 이전
// =============================================================

// 등급 시트의 No + D열(넘버·품종명)만 간단히 (등록 화면 옆 미리보기용)
async function getSheetPreview(key) {
  const tab = await resolveGradeTab(key);
  const values = await readSheet(tab);
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    const no = String(r[0] || '').trim();
    const d = String(r[3] || '').trim();
    const j = String(r[9] || '').trim();
    if (!no && !d) continue;
    rows.push({ row: i + 1, no, d: d || (j ? '(생성넘버) ' + j : ''), owner: String(r[10] || '').trim() });
  }
  return { tab, rows };
}

// 등록 이력 요약: 제출자 연락처 기준으로 4개 등급 시트의 제출 기록을 묶어서 반환
async function buildHistory() {
  const digits = (p) => String(p || '').replace(/[^0-9]/g, '');
  const groups = new Map(); // phone → { 이름들, 연락처, 항목들[], 등급별 개수 }
  for (const key of Object.keys(GRADE_TABS)) {
    let tab, values;
    try {
      tab = await resolveGradeTab(key);
      values = await readSheet(tab);
    } catch (e) { continue; }
    for (let i = 1; i < values.length; i++) {
      const r = values[i] || [];
      const phone = digits(r[11]);
      if (!phone) continue;
      const name = String(r[10] || '').trim();
      const dText = String(r[3] || '');
      const nums = dText.match(NUM_RE) || [];
      const genNum = String(r[9] || '').trim();
      const number = nums.length ? nums[nums.length - 1] : genNum;
      const variety = dText.split('\n')[0].trim().slice(0, 40);
      if (!groups.has(phone)) groups.set(phone, { 연락처: String(r[11] || '').trim(), 이름: name, 총개수: 0, 등급별: {}, 항목: [] });
      const g = groups.get(phone);
      if (name && !g.이름) g.이름 = name;
      g.총개수 += 1;
      g.등급별[key] = (g.등급별[key] || 0) + 1;
      g.항목.push({ 등급: key, 넘버: number, 품종명: variety, 제출일: String(r[12] || '').trim(), 상태: String(r[13] || '').trim() });
    }
  }
  return Array.from(groups.values()).sort((a, b) => b.총개수 - a.총개수);
}

// 소유권 이전: 넘버의 기존 등록자를 새 등록자로 교체하고 '이전기록' 탭에 남김
const TRANSFER_SHEET = process.env.TRANSFER_SHEET_NAME || '이전기록';
const TRANSFER_HEADERS = ['일시', '넘버', '품종명', '이전소유자', '이전연락처', '새소유자', '새연락처'];

async function ensureTransferSheet() {
  const api = await getClient();
  let values = [];
  try { values = await readSheet(TRANSFER_SHEET); }
  catch (e) {
    await api.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: TRANSFER_SHEET } } }] },
    });
  }
  if (values.length === 0) {
    await api.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `${quoteTab(TRANSFER_SHEET)}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [TRANSFER_HEADERS] },
    });
    cacheClear();
  }
}

async function transferOwnership(number, newName, newPhone) {
  const row = await findRoyalByNumber(number);
  if (!row) throw new Error('넘버 "' + number + '" 를 등급 시트에서 찾지 못했습니다.');
  const oldName = row['제출자명'] || '';
  const oldPhone = row['제출자연락처'] || '';
  const now = new Date();
  const stamp = now.toISOString().slice(0, 10) + ' ' + now.toTimeString().slice(0, 5);
  await ensureTransferSheet();
  const api = await getClient();
  await api.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${quoteTab(TRANSFER_SHEET)}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[stamp, number, row.이름미리보기 || '', oldName, oldPhone, newName, newPhone]] },
  });
  await updateRoyalRow(row._sheet, row._rowNumber, {
    제출자명: newName,
    제출자연락처: newPhone,
    제출일: stamp,
    등록상태: oldName ? '소유권 이전 완료' : '제출완료(확인대기)',
  });
  cacheClear();
  return { sheet: row._sheet, rowNumber: row._rowNumber, oldName, oldPhone };
}

async function getTransfers() {
  try {
    const values = await readSheet(TRANSFER_SHEET);
    return values.slice(1).filter((r) => (r || []).some((c) => String(c || '').trim()))
      .map((r) => ({ 일시: r[0] || '', 넘버: r[1] || '', 품종명: r[2] || '', 이전소유자: r[3] || '', 이전연락처: r[4] || '', 새소유자: r[5] || '', 새연락처: r[6] || '' }))
      .reverse();
  } catch (e) { return []; }
}

module.exports.getSheetPreview = getSheetPreview;
module.exports.buildHistory = buildHistory;
module.exports.transferOwnership = transferOwnership;
module.exports.getTransfers = getTransfers;

// =============================================================
// v6 추가: 방주 멤버십 가입 신청 ('가입신청' 탭)
// =============================================================

const JOIN_SHEET = process.env.JOIN_SHEET_NAME || '가입신청';
const JOIN_HEADERS = ['일시', '성함', '연락처', '충족요건', '서명이미지', '동의', '상태', '제출넘버', '자동확인', '닉네임', '환영문자', '계약안내', '계약서명', '판매지원'];

async function ensureJoinSheet() {
  const api = await getClient();
  let values = [];
  try { values = await readSheet(JOIN_SHEET); }
  catch (e) {
    await api.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: JOIN_SHEET } } }] },
    });
  }
  if (values.length === 0) {
    await api.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `${quoteTab(JOIN_SHEET)}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [JOIN_HEADERS] },
    });
    cacheClear();
  } else if ((values[0] || []).length < JOIN_HEADERS.length) {
    // 기존 시트 → 누락된 헤더(제출넘버/자동확인/닉네임/환영문자)만 채움 (데이터 보존)
    await api.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${quoteTab(JOIN_SHEET)}!A1:N1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [JOIN_HEADERS] },
    });
    cacheClear();
  }
}

async function appendJoinApplication(entry) {
  await ensureJoinSheet();
  const api = await getClient();
  await api.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${quoteTab(JOIN_SHEET)}!A1`,
    valueInputOption: 'USER_ENTERED',
    // v37.0 연락처는 글자로 (숫자로 들어가면 앞 0 이 빠져 10…… 로 보이던 것) — 이메일·해외 번호도 그대로
    requestBody: { values: [[entry.일시, entry.성함, asText(entry.연락처), entry.충족요건, entry.서명이미지, entry.동의, entry.상태 || '심사 대기', entry.제출넘버 || '', entry.자동확인 || '', entry.닉네임 || '']] },
  });
  cacheClear();
}

module.exports.appendJoinApplication = appendJoinApplication;

// 공개 회원 명부: 상태 '승인' 회원만, 가입일 오름차순(먼저 들어온 순) + 반기 기수
async function getPublicMembers() {
  try {
    await ensureJoinSheet();
    const values = await readSheet(JOIN_SHEET);
    const rows = values.slice(1)
      .filter((r) => String((r || [])[6] || '').includes('가입완료'))
      .map((r) => {
        const 일시 = String(r[0] || '').trim();
        const m = 일시.match(/^(\d{4})-(\d{2})/);
        const c = cohortOf(일시);
        return {
          닉네임: String(r[9] || '').trim() || '비공개 회원',
          일시,
          연도: m ? m[1] : '',
          기수: c ? c.label : '기수 미상',
        };
      })
      .sort((a, b) => a.일시.localeCompare(b.일시));
    return rows;
  } catch (e) { return []; }
}
module.exports.getPublicMembers = getPublicMembers;

// 방주 정원: '설정' 탭의 '총원=50' / '기수정원=7' / '1기정원=15' 행에서 읽음 (없으면 자동 생성)
// v34.5 (2026-12-07 사장님): 「15명 하면 남은 건 35명이니, 후에는 반기별로 7명씩」 → 2기(2027 하반기)~6기(2029 하반기) 7명씩 = 50명
// v34.2 (2026-12-07 사장님): 2027년 상반기를 1기로 시작 · 지금(2026-12-07)부터 1기 신청을 받음 · 1기만 15명, 그 뒤 반기마다 10명 · 승인 순 선착순
//  기수 = 신청일 기준: 2026-12-07 ~ 2027-06-30 → 1기(2027 상반기) · 2027 하반기 → 2기 · 2028 상반기 → 3기 …
//  2026-12-07 전 신청(운영자·시험)은 「1기 이전」 — 정원에 안 셈
const COHORT1_START = process.env.MEMBER_COHORT1_START || '2026-12-07';
function cohortOf(dateStr) {
  const d = String(dateStr || '').slice(0, 10);
  const m = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  if (d < COHORT1_START) return { n: 0, label: '1기 이전' };
  let y = parseInt(m[1], 10), h = parseInt(m[2], 10) <= 6 ? 0 : 1;
  if (y < 2027) { y = 2027; h = 0; }                       // 2026-12 신청 → 1기(2027 상반기)
  const n = (y - 2027) * 2 + h + 1;
  return { n, year: String(y), half: h ? '하반기' : '상반기', label: `${n}기 (${y} ${h ? '하반기' : '상반기'})` };
}
function todayKST() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
function currentCohortKST() { return cohortOf(todayKST()) || cohortOf(COHORT1_START); }
module.exports.cohortOf = cohortOf;

// v34.5: v34.3 때 자동으로 생긴 「기수정원=10」 줄을 한 번만 7로 바꿈.
//  메모 칸이 자동으로 적힌 그대로(「정원 설정 — 숫자만 바꾸면 적용」)일 때만 바꾸고, 바꾼 뒤 메모에 (v34.5) 를 붙여 다시는 안 건드림
//  → 사장님이 나중에 시트에서 숫자를 손으로 바꾸면 그 값이 그대로 쓰임
const CAP_AUTO_NOTE = '정원 설정 — 숫자만 바꾸면 적용';
let _capMigDone = false;
async function migrateCohortCap() {
  if (_capMigDone) return;
  _capMigDone = true;
  try {
    const values = await readSheet(SETTINGS_SHEET);
    for (let i = 1; i < (values || []).length; i++) {
      const r = values[i] || [];
      if (/^기수정원\s*=\s*10\s*$/.test(String(r[1] || '').trim()) && String(r[2] || '').trim() === CAP_AUTO_NOTE) {
        const api = await getClient();
        await api.spreadsheets.values.update({
          spreadsheetId: SHEET_ID,
          range: `${quoteTab(SETTINGS_SHEET)}!B${i + 1}:C${i + 1}`,
          valueInputOption: 'RAW',
          requestBody: { values: [['기수정원=7', CAP_AUTO_NOTE + ' (v34.5: 2기부터 반기마다 7명)']] },
        });
        cacheClear();
        console.log('[정원] 설정 탭 기수정원 10 → 7 (v34.5)');
      }
    }
  } catch (e) { _capMigDone = false; console.warn('[정원] 기수정원 바꾸기 실패:', e.message); }
}
module.exports._migrateCohortCap = migrateCohortCap;

async function getMemberCaps() {
  await migrateCohortCap();
  let totalCap = parseInt(process.env.MEMBER_TOTAL_CAP || '', 10) || 0;
  let cohortCap = parseInt(process.env.MEMBER_COHORT_CAP || '', 10) || 0;
  let firstCap = parseInt(process.env.MEMBER_FIRST_COHORT_CAP || '', 10) || 0;
  try {
    const rows = await getSettings();
    const missing = [];
    let foundT = false, foundC = false, foundF = false;
    rows.forEach((r) => {
      let m = String(r.항목 || '').match(/^총원\s*=\s*(\d+)/);
      if (m) { totalCap = parseInt(m[1], 10); foundT = true; }
      m = String(r.항목 || '').match(/^기수정원\s*=\s*(\d+)/);
      if (m) { cohortCap = parseInt(m[1], 10); foundC = true; }
      m = String(r.항목 || '').match(/^1기정원\s*=\s*(\d+)/);
      if (m) { firstCap = parseInt(m[1], 10); foundF = true; }
    });
    if (!foundT) missing.push('총원=50');
    if (!foundC) missing.push('기수정원=7');
    if (!foundF) missing.push('1기정원=15');
    if (missing.length) {
      const api = await getClient();
      const today = new Date().toISOString().slice(0, 10);
      await api.spreadsheets.values.append({
        spreadsheetId: SHEET_ID,
        range: `${quoteTab(SETTINGS_SHEET)}!A1`,
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: missing.map((t) => [today, t, '정원 설정 — 숫자만 바꾸면 적용']) },
      });
      cacheClear();
    }
  } catch (e) {}
  return { totalCap: totalCap || 50, cohortCap: cohortCap || 7, firstCap: firstCap || 15 };
}

// 가입 가능 여부: 총원·이번 기수 정원을 보고 대기 명단 전환 판단 (v34.2: 승인된 사람을 신청일 기수로 셈 · 1기 15명)
function membershipFrom(values, caps, cohort) {
  let total = 0, inCohort = 0;
  for (let i = 1; i < (values || []).length; i++) {
    const r = values[i] || [];
    const st = String(r[6] || '');
    if (!(st.includes('승인') || st.includes('가입완료'))) continue;
    total += 1;
    const c = cohortOf(r[0]);
    if (c && c.n === cohort.n) inCohort += 1;
  }
  const cohortCap = cohort.n === 1 ? caps.firstCap : caps.cohortCap;
  const full = total >= caps.totalCap;
  const cohortFull = inCohort >= cohortCap;
  return {
    totalCap: caps.totalCap,
    cohortCap,
    restCap: caps.cohortCap,          // 2기부터 반기마다 몇 명 (가입 화면 안내 글)
    cohortN: cohort.n,
    total,
    inCohort,
    cohortLabel: cohort.label,
    seatsLeft: Math.max(0, Math.min(caps.totalCap - total, cohortCap - inCohort)),
    waitlist: full || cohortFull,
    full,
  };
}
module.exports.membershipFrom = membershipFrom;
async function getMembershipStatus() {
  const caps = await getMemberCaps();
  let values = [];
  try { values = await readSheet(JOIN_SHEET); } catch (e) {}
  return membershipFrom(values, caps, currentCohortKST());
}
module.exports.getMemberCaps = getMemberCaps;
module.exports.getMembershipStatus = getMembershipStatus;

// 환영 문자 자동 발송 대상: 상태 '승인' + 환영문자(K열) 비어 있는 회원
async function getPendingWelcomes() {
  await ensureJoinSheet();
  const values = await readSheet(JOIN_SHEET);
  const out = [];
  let seq = 0; // getJoinApplicants 와 같은 방식의 회원번호 순번
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    if (!r.some((c) => String(c || '').trim())) continue;
    seq += 1;
    const 상태 = String(r[6] || '');
    const 환영 = String(r[10] || '').trim();
    const 연락처 = String(r[2] || '').trim();
    if (상태.includes('가입완료') && !환영 && 연락처) {
      out.push({
        sheetRow: i + 1,
        회원번호: 'ARK-' + String(seq).padStart(3, '0'),
        성함: String(r[1] || '').trim(),
        연락처,
        닉네임: String(r[9] || '').trim(),
        일시: String(r[0] || '').trim(),
      });
    }
  }
  return out;
}

// K열(환영문자)에 발송 기록 남기기
async function markWelcomeSent(sheetRow, note) {
  const api = await getClient();
  await api.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `${quoteTab(JOIN_SHEET)}!K${sheetRow}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[note]] },
  });
  cacheClear();
}
module.exports.getPendingWelcomes = getPendingWelcomes;
module.exports.markWelcomeSent = markWelcomeSent;

// 계약서 서명 안내 대상: 상태 '승인' + 계약안내(L열) 비어 있음
async function getPendingContracts() {
  await ensureJoinSheet();
  const values = await readSheet(JOIN_SHEET);
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    if (!r.some((c) => String(c || '').trim())) continue;
    const 상태 = String(r[6] || '');
    if (!상태.includes('승인') || 상태.includes('가입완료')) continue;
    if (String(r[11] || '').trim()) continue; // 이미 안내함
    const 연락처 = String(r[2] || '').trim();
    if (!연락처) continue;
    out.push({ sheetRow: i + 1, 성함: String(r[1] || '').trim(), 연락처 });
  }
  return out;
}

async function markContractRequested(sheetRow, note) {
  const api = await getClient();
  await api.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `${quoteTab(JOIN_SHEET)}!L${sheetRow}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[note]] },
  });
  cacheClear();
}

// 계약 서명 대기 행 찾기 (상태 '승인' + 계약서명(M열) 비어 있음)
async function findContractPending(phone) {
  const want = phoneKey(phone);   // v37.0 이메일 · 앞 0 빠진 번호도
  if (!want) return null;
  const values = await readSheet(JOIN_SHEET);
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    const 상태 = String(r[6] || '');
    const p = phoneKey(r[2]);
    if (p !== want) continue;
    if (상태.includes('가입완료') || String(r[12] || '').trim()) return { already: true, 성함: String(r[1] || '').trim() };
    if (상태.includes('승인')) return { sheetRow: i + 1, 성함: String(r[1] || '').trim(), 연락처: String(r[2] || '').trim() };
  }
  return null;
}

// 계약 서명 완료 처리: 서명이미지(E) + 상태(G)='가입완료' + 계약서명(M) 기록
async function markContractSigned(sheetRow, sigUrl, when, resale) {
  const api = await getClient();
  await api.spreadsheets.values.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: {
      valueInputOption: 'USER_ENTERED',
      data: [
        { range: `${quoteTab(JOIN_SHEET)}!E${sheetRow}`, values: [[sigUrl]] },
        { range: `${quoteTab(JOIN_SHEET)}!G${sheetRow}`, values: [['가입완료']] },
        { range: `${quoteTab(JOIN_SHEET)}!M${sheetRow}`, values: [[when]] },
        { range: `${quoteTab(JOIN_SHEET)}!N${sheetRow}`, values: [[resale || '']] },
      ],
    },
  });
  cacheClear();
}
// =============================================================
// v23: 소유 현황('소유현황' 탭) + 등재 투표('등재투표'/'투표기록' 탭)
// =============================================================
const OWN_SHEET = process.env.OWN_SHEET_NAME || '소유현황';
const OWN_HEADERS = ['품종명', '구분', '회원명', '순번', '메모', '실거래가', '거래일'];

async function ensureOwnSheet() {
  const api = await getClient();
  let values = [];
  try { values = await readSheet(OWN_SHEET); }
  catch (e) {
    await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: OWN_SHEET } } }] } });
  }
  if (values.length === 0) {
    await api.spreadsheets.values.append({ spreadsheetId: SHEET_ID,
      range: `${quoteTab(OWN_SHEET)}!A1`, valueInputOption: 'USER_ENTERED',
      requestBody: { values: [OWN_HEADERS,
        ['미카엘의 심장', '보유', '지양하월시아', '', '원본', '', ''],
        ['미카엘의 심장', '대기', '(예시) 하월붕붕', '1', '', '', ''],
      ] } });
    cacheClear();
  } else if ((values[0] || []).length < OWN_HEADERS.length) {
    await api.spreadsheets.values.update({ spreadsheetId: SHEET_ID,
      range: `${quoteTab(OWN_SHEET)}!A1:G1`, valueInputOption: 'USER_ENTERED',
      requestBody: { values: [OWN_HEADERS] } });
    cacheClear();
  }
}

// 품종명 → { 보유:[이름], 대기:[{순번,이름}] }
async function getOwnershipMap() {
  await ensureOwnSheet();
  const values = await readSheet(OWN_SHEET);
  const map = {};
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    const name = String(r[0] || '').trim();
    if (!name) continue;
    if (!map[name]) map[name] = { 보유: [], 대기: [] };
    const who = String(r[2] || '').trim();
    if (!who) continue;
    if (String(r[1] || '').includes('대기')) map[name].대기.push({ 순번: parseInt(r[3], 10) || 999, 이름: who });
    else map[name].보유.push({ 이름: who, 가격: String(r[5] || '').trim(), 일자: String(r[6] || '').trim() });
  }
  Object.values(map).forEach((v) => v.대기.sort((a, b) => a.순번 - b.순번));
  return map;
}

const VOTE_SHEET = process.env.VOTE_SHEET_NAME || '등재투표';
const VOTE_HEADERS = ['번호', '제안일', '제안자', '품종명', '설명', '사진URL', '상태', '결과메모'];
const VOTELOG_SHEET = process.env.VOTELOG_SHEET_NAME || '투표기록';
const VOTELOG_HEADERS = ['투표번호', '회원번호', '선택', '일시'];

async function ensureVoteSheets() {
  const api = await getClient();
  for (const [tab, headers] of [[VOTE_SHEET, VOTE_HEADERS], [VOTELOG_SHEET, VOTELOG_HEADERS]]) {
    let values = [];
    try { values = await readSheet(tab); }
    catch (e) {
      await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: tab } } }] } });
    }
    if (values.length === 0) {
      await api.spreadsheets.values.append({ spreadsheetId: SHEET_ID,
        range: `${quoteTab(tab)}!A1`, valueInputOption: 'USER_ENTERED',
        requestBody: { values: [headers] } });
      cacheClear();
    }
  }
}

// 전체 가입완료 회원 수
async function countMembers() {
  const values = await readSheet(JOIN_SHEET).catch(() => []);
  let n = 0;
  for (let i = 1; i < values.length; i++) {
    if (String(((values[i] || [])[6]) || '').includes('가입완료')) n += 1;
  }
  return n;
}

// 투표 목록 (+득표 집계, 내 투표 여부)
async function listProposals(myNo) {
  await ensureVoteSheets();
  const rows = await readSheet(VOTE_SHEET);
  const logs = await readSheet(VOTELOG_SHEET);
  const total = await countMembers();
  const need = Math.max(1, Math.ceil(total * 0.7));
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const no = String(r[0] || '').trim();
    if (!no) continue;
    const voters = new Map(); // 회원번호 → 선택 (첫 표만 인정)
    for (let j = 1; j < logs.length; j++) {
      const l = logs[j] || [];
      if (String(l[0] || '').trim() !== no) continue;
      const who = String(l[1] || '').trim();
      if (who && !voters.has(who)) voters.set(who, String(l[2] || ''));
    }
    let yes = 0, noCnt = 0;
    voters.forEach((c) => { if (c.includes('찬성')) yes += 1; else noCnt += 1; });
    out.push({
      sheetRow: i + 1, 번호: no, 제안일: String(r[1] || ''), 제안자: String(r[2] || ''),
      품종명: String(r[3] || ''), 설명: String(r[4] || ''), 사진URL: String(r[5] || ''),
      상태: String(r[6] || '진행중'), 찬성: yes, 반대: noCnt, 필요: need, 전체회원: total,
      내선택: myNo ? (voters.get(myNo) || '') : '',
    });
  }
  return out.reverse(); // 최신 먼저
}

async function addProposal({ 제안자, 품종명, 설명, 사진URL }) {
  await ensureVoteSheets();
  const rows = await readSheet(VOTE_SHEET);
  let max = 0;
  for (let i = 1; i < rows.length; i++) { const n = parseInt((rows[i] || [])[0], 10); if (n > max) max = n; }
  const api = await getClient();
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  await api.spreadsheets.values.append({ spreadsheetId: SHEET_ID,
    range: `${quoteTab(VOTE_SHEET)}!A1`, valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[max + 1, today, 제안자, 품종명, 설명, 사진URL, '진행중', '']] } });
  cacheClear();
  return max + 1;
}

// 투표: 1인 1표, 전체 가입완료 회원의 70% 찬성 시 가결 → 방주리스트 자동 등재
async function castVote(no, memberNo, choice) {
  await ensureVoteSheets();
  const props = await listProposals(memberNo);
  const p = props.find((x) => x.번호 === String(no));
  if (!p) throw new Error('해당 투표를 찾을 수 없습니다.');
  if (!p.상태.includes('진행')) throw new Error('이미 마감된 투표입니다.');
  if (p.내선택) throw new Error('이미 투표하셨습니다. (1인 1표)');
  const api = await getClient();
  const now = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  await api.spreadsheets.values.append({ spreadsheetId: SHEET_ID,
    range: `${quoteTab(VOTELOG_SHEET)}!A1`, valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[p.번호, memberNo, choice, now]] } });
  cacheClear();
  const yes = p.찬성 + (choice.includes('찬성') ? 1 : 0);
  if (yes >= p.필요) {
    await api.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID,
      requestBody: { valueInputOption: 'USER_ENTERED', data: [
        { range: `${quoteTab(VOTE_SHEET)}!G${p.sheetRow}`, values: [['가결']] },
        { range: `${quoteTab(VOTE_SHEET)}!H${p.sheetRow}`, values: [[`찬성 ${yes}/${p.전체회원} (${now})`]] },
      ] } });
    // 방주리스트에 자동 등재 (작출자 = 제안자)
    await api.spreadsheets.values.append({ spreadsheetId: SHEET_ID,
      range: `${quoteTab(ARKLIST_SHEET)}!A1`, valueInputOption: 'USER_ENTERED',
      requestBody: { values: [[p.제안자, p.품종명, p.설명, p.사진URL, '', '', '', '', '회원등재']] } });
    cacheClear();
    return { passed: true, yes, need: p.필요 };
  }
  return { passed: false, yes, need: p.필요 };
}

const COMM_SHEET = process.env.COMM_SHEET_NAME || '커뮤니티';
const COMM_HEADERS = ['번호', '일시', '작성자', '회원번호', '제목', '내용', '사진URL'];
const CMT_SHEET = process.env.CMT_SHEET_NAME || '댓글';
const CMT_HEADERS = ['글번호', '일시', '작성자', '회원번호', '내용'];

async function ensureCommunitySheets() {
  const api = await getClient();
  for (const [tab, headers] of [[COMM_SHEET, COMM_HEADERS], [CMT_SHEET, CMT_HEADERS]]) {
    let values = [];
    try { values = await readSheet(tab); }
    catch (e) {
      await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: tab } } }] } });
    }
    if (values.length === 0) {
      await api.spreadsheets.values.append({ spreadsheetId: SHEET_ID,
        range: `${quoteTab(tab)}!A1`, valueInputOption: 'USER_ENTERED',
        requestBody: { values: [headers] } });
      cacheClear();
    }
  }
}

function nowKST() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

async function listPosts() {
  await ensureCommunitySheets();
  const rows = await readSheet(COMM_SHEET);
  const cmts = await readSheet(CMT_SHEET);
  const counts = {};
  for (let j = 1; j < cmts.length; j++) {
    const no = String((cmts[j] || [])[0] || '').trim();
    if (no) counts[no] = (counts[no] || 0) + 1;
  }
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const no = String(r[0] || '').trim();
    if (!no) continue;
    out.push({ 번호: no, 일시: String(r[1] || ''), 작성자: String(r[2] || ''),
      제목: String(r[4] || ''), 내용: String(r[5] || ''), 사진URL: String(r[6] || ''),
      댓글수: counts[no] || 0 });
  }
  return out.reverse().slice(0, 100);
}

async function getPost(no) {
  await ensureCommunitySheets();
  const rows = await readSheet(COMM_SHEET);
  let post = null;
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (String(r[0] || '').trim() === String(no)) {
      post = { 번호: String(r[0]), 일시: String(r[1] || ''), 작성자: String(r[2] || ''),
        제목: String(r[4] || ''), 내용: String(r[5] || ''), 사진URL: String(r[6] || '') };
      break;
    }
  }
  if (!post) return null;
  const cmts = await readSheet(CMT_SHEET);
  post.댓글 = [];
  for (let j = 1; j < cmts.length; j++) {
    const c = cmts[j] || [];
    if (String(c[0] || '').trim() !== String(no)) continue;
    post.댓글.push({ 일시: String(c[1] || ''), 작성자: String(c[2] || ''), 내용: String(c[4] || '') });
  }
  return post;
}

async function addPost({ 작성자, 회원번호, 제목, 내용, 사진URL }) {
  await ensureCommunitySheets();
  const rows = await readSheet(COMM_SHEET);
  let max = 0;
  for (let i = 1; i < rows.length; i++) { const n = parseInt((rows[i] || [])[0], 10); if (n > max) max = n; }
  const api = await getClient();
  await api.spreadsheets.values.append({ spreadsheetId: SHEET_ID,
    range: `${quoteTab(COMM_SHEET)}!A1`, valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[max + 1, nowKST(), 작성자, 회원번호, 제목, 내용, 사진URL || '']] } });
  cacheClear();
  return max + 1;
}

async function addComment({ 글번호, 작성자, 회원번호, 내용 }) {
  await ensureCommunitySheets();
  const api = await getClient();
  await api.spreadsheets.values.append({ spreadsheetId: SHEET_ID,
    range: `${quoteTab(CMT_SHEET)}!A1`, valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[글번호, nowKST(), 작성자, 회원번호, 내용]] } });
  cacheClear();
}

module.exports.listPosts = listPosts;
module.exports.getPost = getPost;
module.exports.addPost = addPost;
module.exports.addComment = addComment;
module.exports.getOwnershipMap = getOwnershipMap;
module.exports.listProposals = listProposals;
module.exports.addProposal = addProposal;
module.exports.castVote = castVote;
module.exports.countMembers = countMembers;

module.exports.getPendingContracts = getPendingContracts;
module.exports.markContractRequested = markContractRequested;
module.exports.findContractPending = findContractPending;
module.exports.markContractSigned = markContractSigned;

// 회원 명부 입장 암호: '설정' 탭의 '명부암호=...' 행 (없으면 자동 생성)
async function getGateCode() {
  let code = '';
  try {
    const rows = await getSettings();
    rows.forEach((r) => {
      const m = String(r.항목 || '').match(/^명부암호\s*=\s*(.+)$/);
      if (m) code = m[1].trim();
    });
    if (!code) {
      code = '방주5050';
      const api = await getClient();
      await api.spreadsheets.values.append({
        spreadsheetId: SHEET_ID,
        range: `${quoteTab(SETTINGS_SHEET)}!A1`,
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: [[new Date().toISOString().slice(0, 10), '명부암호=방주5050', '명부 입장 암호 — 글자만 바꾸면 적용']] },
      });
      cacheClear();
    }
  } catch (e) {}
  return code || '방주5050';
}
module.exports.getGateCode = getGateCode;

// 승인된 회원인지 휴대폰 번호로 확인 → { 성함, 회원번호 } 또는 null
async function findApprovedByPhone(phone) {
  const want = phoneKey(phone);   // v37.0 이메일 · 앞 0 빠진 번호도
  if (!want) return null;
  try {
    const values = await readSheet(JOIN_SHEET);
    let seq = 0;
    for (let i = 1; i < values.length; i++) {
      const r = values[i] || [];
      if (!r.some((c) => String(c || '').trim())) continue;
      seq += 1;
      if (!String(r[6] || '').includes('가입완료')) continue;
      const p = phoneKey(r[2]);
      if (p && p === want) {
        return { 성함: String(r[1] || '').trim(), 회원번호: 'ARK-' + String(seq).padStart(3, '0'), 닉네임: String(r[9] || '').trim() };
      }
    }
  } catch (e) {}
  return null;
}
module.exports.findApprovedByPhone = findApprovedByPhone;


// =============================================================
// v8 추가: 공개 방주 리스트 ('방주리스트' 탭 — 작출자별 등재 품종)
//  - 다른 작출자(관리자)의 명단도 줄만 추가하면 함께 표시됩니다.
// =============================================================

const ARKLIST_SHEET = process.env.ARKLIST_SHEET_NAME || '방주리스트';
// C열(설명)이 갤러리의 '스토리'로 표시됩니다. E~I열은 v15 갤러리 확장 열.
const ARKLIST_HEADERS = ['작출자', '품종명', '설명', '사진URL', '영문명', '작출연도', '모본', '부본', '등급'];

async function ensureArkListSheet() {
  const api = await getClient();
  let values = [];
  try { values = await readSheet(ARKLIST_SHEET); }
  catch (e) {
    await api.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: ARKLIST_SHEET } } }] },
    });
  }
  if (values.length === 0) {
    await api.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `${quoteTab(ARKLIST_SHEET)}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [
        ARKLIST_HEADERS,
        ['지양하월시아', '미카엘의 심장', '', '', '', '', '', '', ''],
        ['지양하월시아', '에뚜왈블루', '', '', '', '', '', '', ''],
        ['지양하월시아', '춘하추동 춘', '', '', '', '', '', '', ''],
      ] },
    });
    cacheClear();
  } else if ((values[0] || []).length < ARKLIST_HEADERS.length) {
    // 기존 4열 시트 → 확장 헤더(E~I)만 채워 넣음 (데이터는 그대로 보존)
    await api.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${quoteTab(ARKLIST_SHEET)}!A1:I1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [ARKLIST_HEADERS] },
    });
    cacheClear();
  }
}

// 작출자별로 묶은 방주 리스트 반환
async function getArkList() {
  await ensureArkListSheet();
  const values = await readSheet(ARKLIST_SHEET);
  const groups = new Map();
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    const maker = String(r[0] || '').trim();
    const name = String(r[1] || '').trim();
    if (!maker || !name) continue;
    if (!groups.has(maker)) groups.set(maker, []);
    groups.get(maker).push({
      품종명: name,
      설명: String(r[2] || '').trim(),
      사진URL: String(r[3] || '').trim(),
      영문명: String(r[4] || '').trim(),
      작출연도: String(r[5] || '').trim(),
      모본: String(r[6] || '').trim(),
      부본: String(r[7] || '').trim(),
      등급: String(r[8] || '').trim(),
      동영상: String(r[9] || '').trim(),   // v33.9 J열 — 유튜브 링크 (제목줄은 처음 영상을 넣을 때 적음)
    });
  }
  return Array.from(groups.entries()).map(([작출자, 품종]) => ({ 작출자, 품종 }));
}

module.exports.getArkList = getArkList;

// =============================================================
// v29 (2026-11-16): 관리자 「갤러리 사진」 — 시트를 직접 고치지 않고 사진 올리기
//  - 방주리스트 줄을 시트 줄 번호와 함께 읽고, 고른 줄의 D열(사진URL)만 바꾼다
//  - 바꾸기 직전에 그 줄의 품종명이 그대로인지 다시 확인 (그 사이 시트에서 줄을 넣거나 지웠으면 멈춤)
//  - 값은 RAW 로 넣는다 (= 로 시작하는 글이 수식으로 바뀌지 않게)
// =============================================================
async function listArkListRows() {
  await ensureArkListSheet();
  cacheClear();
  const values = await readSheet(ARKLIST_SHEET);
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    const name = String(r[1] || '').trim();
    if (!name) continue;
    rows.push({ row: i + 1, 작출자: String(r[0] || '').trim(), 품종명: name, 설명: String(r[2] || '').trim(), 사진URL: String(r[3] || '').trim(), 동영상: String(r[9] || '').trim() });
  }
  return rows;
}
module.exports.listArkListRows = listArkListRows;

async function setArkListPhoto(row, name, url) {
  const n = parseInt(row, 10);
  if (!(n >= 2)) throw new Error('줄 번호가 올바르지 않습니다.');
  cacheClear();
  const values = await readSheet(ARKLIST_SHEET);
  const r = values[n - 1] || [];
  if (String(r[1] || '').trim() !== String(name || '').trim()) {
    throw new Error('그 사이 시트의 줄이 바뀌었습니다. 화면을 새로고침한 뒤 다시 올려 주세요.');
  }
  const api = await getClient();
  await api.spreadsheets.values.update({
    spreadsheetId: SHEET_ID, range: `${quoteTab(ARKLIST_SHEET)}!D${n}`,
    valueInputOption: 'RAW', requestBody: { values: [[String(url || '')]] },
  });
  cacheClear();
  return true;
}
module.exports.setArkListPhoto = setArkListPhoto;

// v33.9 (2026-12-07): 갤러리 동영상 — 방주리스트 J열(동영상)에 유튜브 링크만 적는다 (영상 파일은 서버에 안 둠)
async function setArkListVideo(row, name, url) {
  const n = parseInt(row, 10);
  if (!(n >= 2)) throw new Error('줄 번호가 올바르지 않습니다.');
  cacheClear();
  const values = await readSheet(ARKLIST_SHEET);
  const r = values[n - 1] || [];
  if (String(r[1] || '').trim() !== String(name || '').trim()) {
    throw new Error('그 사이 시트의 줄이 바뀌었습니다. 화면을 새로고침한 뒤 다시 넣어 주세요.');
  }
  const api = await getClient();
  if (!String((values[0] || [])[9] || '').trim()) {
    await api.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${quoteTab(ARKLIST_SHEET)}!J1`, valueInputOption: 'RAW', requestBody: { values: [['동영상']] } });
  }
  await api.spreadsheets.values.update({
    spreadsheetId: SHEET_ID, range: `${quoteTab(ARKLIST_SHEET)}!J${n}`,
    valueInputOption: 'RAW', requestBody: { values: [[String(url || '')]] },
  });
  cacheClear();
  return true;
}
module.exports.setArkListVideo = setArkListVideo;

async function addArkListRow(e) {
  await ensureArkListSheet();
  const name = String(e.품종명 || '').trim();
  if (!name) throw new Error('품종명을 적어 주세요.');
  cacheClear();
  const values = await readSheet(ARKLIST_SHEET);
  const maker = String(e.작출자 || '').trim() || '지양하월시아';
  if (values.slice(1).some((r) => String((r || [])[0] || '').trim() === maker && String((r || [])[1] || '').trim() === name)) {
    throw new Error(`「${maker} · ${name}」 은 이미 방주리스트에 있습니다. 아래 목록에서 사진만 올리세요.`);
  }
  const api = await getClient();
  await api.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: `${quoteTab(ARKLIST_SHEET)}!A1`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[maker, name, String(e.설명 || '').trim(), String(e.사진URL || '').trim()]] },
  });
  cacheClear();
  return true;
}
module.exports.addArkListRow = addArkListRow;

// =============================================================
// v9 추가: 정품 조회 / 대시보드 통계 / 회원 명단 / 백업 덤프
// =============================================================

// 공개 정품 조회: 넘버 하나의 상태만 반환 (개인정보 없음)
async function verifyNumber(number) {
  const target = normalizeNumber(number);
  if (!target) return { status: 'empty' };
  // ① Plants(발급 대장)에서 인증 여부
  try {
    const plant = await findById(number);
    if (plant) {
      const st = String(plant['상태'] || '').trim();
      return {
        status: /정품/.test(st) ? 'certified' : 'pending',
        번호: plant['고유번호'], 품종명: plant['품종명'] || '', 등급: plant['등급'] || '',
      };
    }
  } catch (e) {}
  // ② 등급 시트에서 등록(제출) 여부
  const row = await findRoyalByNumber(number);
  if (row) {
    const st = String(row['제출자명'] || '').trim() ? 'pending' : 'unregistered';
    return { status: st, 번호: number, 품종명: row.이름미리보기 || '', 등급: '' };
  }
  return { status: 'unknown', 번호: number };
}

// 관리자 대시보드 통계
async function getDashboardStats() {
  const stats = { 등급별등록: {}, 총등록: 0, 최근7일제출: 0, 확인대기: 0, 가입심사대기: 0, 이전기록수: 0 };
  for (const key of Object.keys(GRADE_TABS)) {
    try {
      const tab = await resolveGradeTab(key);
      const values = await readSheet(tab);
      let n = 0;
      for (let i = 1; i < values.length; i++) {
        if (String((values[i] || [])[10] || '').trim()) n++;
      }
      stats.등급별등록[key] = n;
      stats.총등록 += n;
    } catch (e) { stats.등급별등록[key] = 0; }
  }
  // v37.1 제출로그는 줄 모양이 둘(예전 6칸 · 지금 품종명 칸 포함) → listSubmissionLog 로 읽음
  //  (예전엔 F열만 봐서 품종명 칸이 생긴 뒤 줄의 「관리자 확인 필요」를 못 세었음 · 「0:07」 처럼 한 자리 시각은 날짜를 못 읽었음)
  try {
    const week = Date.now() - 7 * 24 * 3600 * 1000;
    for (const e of await listSubmissionLog()) {
      const t = stampTime(e.제출일시);
      if (t && t > week) stats.최근7일제출++;
      if (/확인 필요/.test(e.처리상태)) stats.확인대기++;
    }
  } catch (e) {}
  try {
    const join = await readSheet(process.env.JOIN_SHEET_NAME || '가입신청');
    for (let i = 1; i < join.length; i++) {
      if (String((join[i] || [])[6] || '').includes('대기')) stats.가입심사대기++;
    }
  } catch (e) {}
  try {
    const tr = await readSheet(process.env.TRANSFER_SHEET_NAME || '이전기록');
    stats.이전기록수 = Math.max(0, tr.length - 1);
  } catch (e) {}
  return stats;
}

// 「2026-12-08 9:38」 · 「2026-12-08 09:38:00」 · 「2026-12-08」 → 한국 시각으로 읽은 시각(ms)
function stampTime(s) {
  const m = String(s || '').match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) - 9 * 3600 * 1000;
}
// v37.1 (2026-12-08 사장님: 「대시보드에 숫자를 누르면 바로 내역을 볼 수 있게」) — 칸마다 내역
//  reg  = 총 정품 등록 (등급별 탭에서 손님 이름(K열)이 적힌 줄) · grade 를 주면 그 등급만
//  week = 최근 7일 제출 (제출로그) · wait = 관리자 확인 대기 (제출로그 「확인 필요」)
//  join = 멤버십 심사 대기 (가입신청 「대기」) · transfer = 소유권 이전 기록
async function getDashboardList(kind, grade) {
  const out = { kind, rows: [] };
  if (kind === 'reg') {
    let idx = null;
    for (const key of Object.keys(GRADE_TABS)) {
      if (grade && grade !== key) continue;
      if (key === '골드' || key === '로얄') {
        idx = idx || await goldRoyalIndex();
        for (const r of idx.rows) if (r.등급 === key && r.제출자명) out.rows.push({ 등급: key, 행: r._rowNumber, 넘버: r.넘버 || r.code, 품종: r.이름, 성함: r.제출자명, 연락처: r.제출자연락처, 날짜: r.제출일, 상태: r.등록상태 });
        continue;
      }
      try {
        const values = await readSheet(await resolveGradeTab(key));
        for (let i = 1; i < values.length; i++) {
          const row = values[i] || [];
          if (!String(row[10] || '').trim()) continue;
          const body = row.slice(1, 10).map((c) => String(c == null ? '' : c)).join('\n');
          const nums = nfkc(body).match(NUM_RE) || [];
          out.rows.push({ 등급: key, 행: i + 1, 넘버: nums[0] || '', 품종: nameOfText(body), 성함: String(row[10] || '').trim(), 연락처: String(row[11] || '').trim(), 날짜: String(row[12] || '').trim(), 상태: String(row[13] || '').trim() });
        }
      } catch (e) { /* 탭이 없으면 건너뜀 */ }
    }
    out.rows.sort((a, b) => stampTime(b.날짜) - stampTime(a.날짜) || b.행 - a.행);
    return out;
  }
  if (kind === 'week' || kind === 'wait') {
    const week = Date.now() - 7 * 24 * 3600 * 1000;
    for (const e of await listSubmissionLog()) {
      if (kind === 'week' && !(stampTime(e.제출일시) > week)) continue;
      if (kind === 'wait' && !/확인 필요/.test(e.처리상태)) continue;
      out.rows.push({ 날짜: e.제출일시, 넘버: e.입력넘버, 품종: e.품종명, 성함: e.성함, 연락처: e.연락처, 일치: e.일치여부, 상태: e.처리상태, 사진: e.사진, 행: e.logRow });
    }
    out.rows.sort((a, b) => stampTime(b.날짜) - stampTime(a.날짜) || b.행 - a.행);
    return out;
  }
  if (kind === 'join') {
    const values = await readSheet(JOIN_SHEET);
    for (let i = 1; i < values.length; i++) {
      const r = (values[i] || []).map((c) => String(c == null ? '' : c).trim());
      if (!r[6].includes('대기')) continue;
      out.rows.push({ 날짜: r[0], 성함: r[1], 연락처: r[2], 요건: r[3], 상태: r[6], 자동확인: r[8] || '', 닉네임: r[9] || '', 행: i + 1 });
    }
    out.rows.sort((a, b) => stampTime(b.날짜) - stampTime(a.날짜) || b.행 - a.행);
    return out;
  }
  if (kind === 'transfer') {
    let values = [];
    try { values = await readSheet(process.env.TRANSFER_SHEET_NAME || '이전기록'); } catch (e) { return out; }
    out.head = (values[0] || []).map((c) => String(c == null ? '' : c).trim());
    for (let i = values.length - 1; i >= 1; i--) {
      const r = (values[i] || []).map((c) => String(c == null ? '' : c).trim());
      if (r.some(Boolean)) out.rows.push({ cells: r, 행: i + 1 });
    }
    return out;
  }
  throw new Error('알 수 없는 목록입니다.');
}
module.exports.getDashboardList = getDashboardList;
module.exports._stampTime = stampTime;

// 가입신청 명단 (회원 카드 발급용)
async function getJoinApplicants() {
  try {
    const values = await readSheet(process.env.JOIN_SHEET_NAME || '가입신청');
    return values.slice(1).filter((r) => (r || []).some((c) => String(c || '').trim()))
      .map((r, i) => ({
        회원번호: 'ARK-' + String(i + 1).padStart(3, '0'),
        일시: String(r[0] || ''), 성함: String(r[1] || ''), 연락처: String(r[2] || ''),
        충족요건: String(r[3] || ''), 상태: String(r[6] || ''),
      }));
  } catch (e) { return []; }
}

// 백업: 모든 탭 데이터를 JSON으로 반환 (서버가 /data/backups 에 저장)
async function dumpAllTabs() {
  const tabs = await listTabs();
  const out = {};
  for (const t of tabs) {
    try { out[t] = await readSheet(t); } catch (e) { out[t] = ['(읽기 실패: ' + e.message + ')']; }
  }
  return out;
}

module.exports.verifyNumber = verifyNumber;
module.exports.getDashboardStats = getDashboardStats;
module.exports.getJoinApplicants = getJoinApplicants;
module.exports.dumpAllTabs = dumpAllTabs;

// =============================================================
// v10 추가: 회원 전용 특별분양 (전량 완판 조건부)
//  - '특별분양' 탭: 분양ID | 품종명 | 설명 | 사진URL | 가격 | 수량 | 마감일 | 상태
//  - '분양예약' 탭: 일시 | 분양ID | 성함 | 연락처 | 회원번호 | 서약 | 메모
//  - 규칙: 회원당 1구, 선착순으로 정원이 차면 마감, 마감일까지 미달이면 불발
// =============================================================

const OFFER_SHEET = process.env.OFFER_SHEET_NAME || '특별분양';
const RESERVE_SHEET = process.env.RESERVE_SHEET_NAME || '분양예약';

async function ensureOfferSheets() {
  const api = await getClient();
  let ov = [];
  try { ov = await readSheet(OFFER_SHEET); }
  catch (e) {
    await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: OFFER_SHEET } } }] } });
  }
  if (ov.length === 0) {
    await api.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `${quoteTab(OFFER_SHEET)}!A1`, valueInputOption: 'USER_ENTERED',
      requestBody: { values: [
        ['분양ID', '품종명', '설명', '사진URL', '가격', '수량', '마감일', '상태'],
        ['OFFER-001', '(예시) 미카엘의 심장 자구', '지양 최후의 카드 라인 · 예시 행입니다. 상태를 비우면 노출되지 않습니다.', '', '3000000', '10', '2026-12-31', ''],
      ] },
    });
    cacheClear();
  }
  let rv = [];
  try { rv = await readSheet(RESERVE_SHEET); }
  catch (e) {
    await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: RESERVE_SHEET } } }] } });
  }
  if (rv.length === 0) {
    await api.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `${quoteTab(RESERVE_SHEET)}!A1`, valueInputOption: 'USER_ENTERED',
      requestBody: { values: [['일시', '분양ID', '성함', '연락처', '회원번호', '서약', '메모']] },
    });
    cacheClear();
  }
}

// 진행 중 분양 목록 + 예약 현황 (상태가 '모집중'인 것만 노출)
async function getOffers() {
  await ensureOfferSheets();
  const ov = await readSheet(OFFER_SHEET);
  const rv = await readSheet(RESERVE_SHEET);
  const counts = {}; // 분양ID → 예약자 수
  for (let i = 1; i < rv.length; i++) {
    const id = String((rv[i] || [])[1] || '').trim();
    if (id) counts[id] = (counts[id] || 0) + 1;
  }
  const today = new Date().toISOString().slice(0, 10);
  const offers = [];
  for (let i = 1; i < ov.length; i++) {
    const r = ov[i] || [];
    const id = String(r[0] || '').trim();
    const 상태 = String(r[7] || '').trim();
    if (!id || 상태 !== '모집중') continue;
    const 수량 = parseInt(String(r[5] || '0'), 10) || 0;
    const 예약 = counts[id] || 0;
    const 마감일 = String(r[6] || '').trim();
    let phase = 'open';                              // 모집 중
    if (예약 >= 수량 && 수량 > 0) phase = 'full';      // 정원 달성 (성사)
    else if (마감일 && 마감일 < today) phase = 'failed'; // 마감일 지남 + 미달 (불발)
    offers.push({
      id, 품종명: String(r[1] || ''), 설명: String(r[2] || ''), 사진URL: String(r[3] || ''),
      가격: String(r[4] || ''), 수량, 예약, 마감일, phase,
    });
  }
  return offers;
}

// 예약 접수 (회원당 1구, 정원 초과·중복 방지)
async function reserveOffer({ offerId, name, phone, memberNo, memo }) {
  const offers = await getOffers();
  const offer = offers.find((o) => o.id === offerId);
  if (!offer) throw new Error('진행 중인 분양을 찾지 못했습니다.');
  if (offer.phase === 'failed') throw new Error('마감일이 지나 이번 분양은 성사되지 않았습니다.');
  if (offer.phase === 'full') throw new Error('정원이 모두 찼습니다.');
  const digits = (p) => String(p || '').replace(/[^0-9]/g, '');
  const rv = await readSheet(RESERVE_SHEET);
  for (let i = 1; i < rv.length; i++) {
    const r = rv[i] || [];
    if (String(r[1] || '').trim() === offerId && digits(r[3]) === digits(phone)) {
      throw new Error('이미 이 분양에 예약하셨습니다. (회원당 1구)');
    }
  }
  const now = new Date();
  const stamp = now.toISOString().slice(0, 10) + ' ' + now.toTimeString().slice(0, 5);
  const api = await getClient();
  await api.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: `${quoteTab(RESERVE_SHEET)}!A1`, valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[stamp, offerId, name, phone, memberNo, '우선환원 서약 동의', memo || '']] },
  });
  cacheClear();
  return { offer, 예약후: offer.예약 + 1 };
}

module.exports.getOffers = getOffers;
module.exports.reserveOffer = reserveOffer;

// =============================================================
// v13 추가: 가입요건 '골드+ 10개' 자동 검증
//  제출한 넘버들을 골드·로얄 시트와 대조하고, 본인 전화번호로 정품 등록돼 있는지 확인
// =============================================================

// v34.6 (2026-12-07 사장님: 「골드·로얄골드만 넣을 예정이니 풀네임 다 적으면 손님들이 힘들다 → G0001, RG0762 처럼 G·RG 넘버만 적으면 되게」)
//  - 짧은 넘버: G0001 · RG0762 (소문자·띄어쓰기·하이픈 괜찮음, G1 → G0001 처럼 4자리로 맞춤) — 골드 탭은 G, 로얄 탭은 RG 로 찾음
//  - 예전처럼 전체 넘버(JY-OM-N009-20-G0001)를 적어도 그대로 됨 · 같은 넘버를 두 방식으로 적어도 1개로 셈
//  - 신청서 「제출넘버」 칸에는 찾은 넘버는 전체 넘버로, 못 찾은 것은 적은 그대로 남김 (관리자가 보기 쉽게)
const SHORT_RE = /(^|[^A-Za-z0-9])(RG|G)[\s\-_.]*(\d{1,5})(?![0-9])/gi;
function shortCode(prefix, num) { return String(prefix).toUpperCase() + String(parseInt(num, 10)).padStart(4, '0'); }
function codeOfFull(n) { const m = String(n || '').toUpperCase().match(/-(RG|G)(\d{1,5})$/); return m ? shortCode(m[1], m[2]) : ''; }
function parseGoldInput(text) {
  const s = String(text || '');
  const full = Array.from(new Set(s.match(NUM_RE) || []));
  const rest = s.replace(NUM_RE, ' ');
  const shorts = []; let m; SHORT_RE.lastIndex = 0;
  while ((m = SHORT_RE.exec(rest))) shorts.push(shortCode(m[2], m[3]));
  const items = [], seen = new Set();
  for (const n of full) { const key = codeOfFull(n) || normalizeNumber(n); if (!seen.has(key)) { seen.add(key); items.push({ full: n, code: codeOfFull(n) }); } }
  for (const c of shorts) if (!seen.has(c)) { seen.add(c); items.push({ full: '', code: c }); }
  return items;
}
module.exports._parseGoldInput = parseGoldInput;
// =============================================================
// v36.4 (2026-12-08 사장님: 「내가 발행한 적 있는 거 같은데 목록 불일치가 떠」) — 라벨 번호 찾는 법을 고침
//  원인 (실제 시트로 확인):
//   ① 같은 품종을 여러 장 뽑을 때 D열 넘버를 첫 장 것으로 복사해 둠 — 예) 골드 No.160 줄 글자가 「…-G0164」 (뮤즈)
//   ② 넘버 글자가 전각 「ＯＣ」·「９」 라서 넘버로 못 읽음 — 예) 「JY-ＯＣ-JY001-24-G0285」 (샹들리에)
//   ③ 다른 넘버를 잘못 붙여 둠 — 예) 골드 No.266 줄에 「RG0205.」 (아이스큐브) · D열에 넘버 없이 「자호(紫虎) '2」 만
//  → 라벨 번호 = 골드는 A열 No · 로얄은 A열 No (비어 있으면 행 번호 — 로얄 432행부터는 No 없이 행 번호 = 넘버)
//    찾은 줄 글자에 손님이 적은 품종명이 들어 있으면 그 줄로 확정, 아니면 운영자 검토(후보 줄을 같이 보여 줌)
// =============================================================
const nfkc = (s) => String(s == null ? '' : s).normalize('NFKC');
const nameKey = (s) => nfkc(s).toLowerCase().replace(/[\s'"`‘’“”()\[\]（）\-_.·,~]/g, '');
function phoneKey(p) { if (String(p == null ? '' : p).includes('@')) return 'em:' + String(p).normalize('NFKC').trim().toLowerCase();   // v37.0 이메일 연락처
  let d = String(p == null ? '' : p).replace(/[^0-9]/g, ''); if (d.startsWith('82') && d.length >= 11) d = '0' + d.slice(2); return d.replace(/^0+/, ''); }
// 줄 글자에서 품종 이름 하나 (화면 표시용) — 따옴표 속 한글 이름 → 따옴표 속 아무 이름 → 넘버가 아닌 첫 줄
function nameOfText(text) {
  const t = nfkc(text);
  const q = Array.from(t.matchAll(/'([^'\n]{1,40})'/g)).map((m) => m[1].trim()).filter(Boolean);
  const ko = q.find((x) => /[가-힣]/.test(x)); if (ko) return ko;
  if (q.length) return q[q.length - 1];
  const line = t.split('\n').map((x) => x.trim()).find((x) => x && !/^JYH?-/.test(x) && !/^\d+(\.0+)?$/.test(x) && !/^(ㅇ|\d)$/.test(x) && !/^https?:/.test(x) && !/^H\./.test(x));
  return line ? line.slice(0, 30) : '';
}
// 그 줄의 라벨 넘버 (D열 첫 넘버의 끝 G/RG 번호만 이 줄 번호로 바꿈 — 글자에 넘버가 없으면 짧은 번호만)
function labelFull(nums, code) {
  const n0 = nums[0] || '';
  if (!code) return n0;
  if (!n0) return code;
  if (codeOfFull(n0) === code) return n0;
  if (/-(RG|G)\d{1,5}$/i.test(n0)) return n0.replace(/-(RG|G)\d{1,5}$/i, '-' + code);
  return n0;
}
// 골드·로얄 탭 값(2차원 배열)으로 찾기 표를 만듦 — 구글을 안 부르는 순수 함수 (시험용으로도 내보냄)
function buildGoldIndex(tabs) {
  const byCode = new Map(), byText = new Map(), byFull = new Map(), byPos = new Map(), rows = [];
  for (const key of ['골드', '로얄']) {
    const T = tabs[key]; if (!T || !T.values) continue;
    const P = key === '골드' ? 'G' : 'RG';
    const values = T.values;
    for (let i = 1; i < values.length; i++) {      // 1행은 제목줄
      const row = values[i] || [];
      const body = row.slice(1, 10).map((c) => String(c == null ? '' : c)).join('\n');
      if (!body.replace(/\s/g, '')) continue;       // 빈 줄은 아직 안 뽑은 라벨
      const text = nfkc(row.slice(0, 10).map((c) => String(c == null ? '' : c)).join('\n'));
      const noRaw = String(row[0] == null ? '' : row[0]).trim();
      let no = 0;
      if (/^\d{1,5}(\.0+)?$/.test(noRaw)) no = parseInt(noRaw, 10);
      else if (!noRaw && key === '로얄') no = i + 1;   // 로얄: No 가 비어 있으면 행 번호
      const code = no ? shortCode(P, no) : '';
      const nums = text.match(NUM_RE) || [];   // 넘버는 보통 D열이지만 A~J 어디에 있어도
      const info = { _sheet: T.tab, _rowNumber: i + 1, 등급: key, code, text, nums, 이름: nameOfText(body),
        제출자명: String(row[10] || '').trim(), 제출자연락처: String(row[11] || '').trim(), 제출일: String(row[12] || '').trim(), 등록상태: String(row[13] || '').trim() };
      info.넘버 = labelFull(nums, code);
      rows.push(info); byPos.set(T.tab + '#' + (i + 1), info);
      if (code && !byCode.has(code)) byCode.set(code, info);
      for (const n of nums) {
        const f = normalizeNumber(n); if (!byFull.has(f)) byFull.set(f, info);
        const c = codeOfFull(n);
        if (c && ((key === '골드' && c.startsWith('G')) || (key === '로얄' && c.startsWith('RG'))) && !byText.has(c)) byText.set(c, info);
      }
    }
  }
  return { byCode, byText, byFull, byPos, rows };
}
module.exports._buildGoldIndex = buildGoldIndex;
async function goldRoyalIndex() {
  const tabs = {};
  for (const key of ['골드', '로얄']) {
    try { const tab = await resolveGradeTab(key); tabs[key] = { tab, values: await readSheet(tab) }; } catch (e) { /* 탭이 없으면 건너뜀 */ }
  }
  return buildGoldIndex(tabs);
}
// 품종명이 그 줄과 맞는지 — 줄 글자 안에 적은 이름이 있거나, 적은 이름 안에 그 줄 이름(2자 이상)이 있으면
function nameFits(info, vname) {
  const want = nameKey(vname); if (!want) return true;
  const hay = nameKey(info.text);
  if (hay.includes(want)) return true;
  const names = Array.from(nfkc(info.text).matchAll(/'([^'\n]{2,40})'/g)).map((m) => nameKey(m[1])).filter((x) => x.length >= 2);
  const nm = nameKey(info.이름); if (nm.length >= 2) names.push(nm);
  return names.some((x) => want.includes(x));
}
// 넘버(짧은 G0160 · 전체 넘버 둘 다) + 품종명 → 시트 줄 (순수 함수)
function matchLabel(idx, input, vname) {
  const items = parseGoldInput(nfkc(input));
  const it = items.length === 1 ? items[0] : null;
  const code = it ? (it.code || '') : '', full = it ? (it.full || '') : '';
  const cands = [];
  const add = (x) => { if (x && !cands.includes(x)) cands.push(x); };
  if (code) { add(idx.byCode.get(code)); add(idx.byText.get(code)); }
  if (full) add(idx.byFull.get(normalizeNumber(nfkc(full))));
  const hit = cands.find((x) => nameFits(x, vname));
  if (hit) return { ok: true, row: hit, code: hit.code || code, number: (full && hit.code && codeOfFull(full) === hit.code) ? full : (hit.넘버 || full || code) };
  // 못 찾음 → 운영자가 고를 후보: 번호가 가리키는 줄(품종이 달라도) + 그 근처 ±5줄 · 같은 등급 탭에서 품종명이 맞는 줄
  const sugg = [];
  const push = (x, why) => { if (x && !sugg.some((y) => y.row === x)) sugg.push({ row: x, why }); };
  for (const x of cands) push(x, '넘버가 가리키는 줄');
  if (vname) {
    const base = cands[0];
    if (base) for (const r of idx.rows) if (r._sheet === base._sheet && Math.abs(r._rowNumber - base._rowNumber) <= 5 && r !== base && nameFits(r, vname)) push(r, '근처 줄 · 품종명 같음');
    if (sugg.length < 4) {
      const P = code.startsWith('RG') ? '로얄' : code.startsWith('G') ? '골드' : '';
      for (const r of idx.rows) { if (sugg.length >= 6) break; if ((!P || r.등급 === P) && nameKey(r.이름) && nameKey(r.이름) === nameKey(vname)) push(r, '같은 품종 줄'); }
    }
  }
  return { ok: false, code, full, suggestions: sugg.map((x) => ({ tab: x.row._sheet, rowNumber: x.row._rowNumber, code: x.row.code, number: x.row.넘버, name: x.row.이름, why: x.why, taken: !!(x.row.제출자명 || x.row.제출자연락처) })) };
}
module.exports._matchLabel = matchLabel;
module.exports._nameFits = nameFits;
async function lookupLabel(input, vname) { return matchLabel(await goldRoyalIndex(), input, vname); }
module.exports.lookupLabel = lookupLabel;
// 시트의 한 줄 (탭·행) 정보 — 운영자 연결용
// v37.3 승인 목록에서 지우기·고치기 — 등록 칸(K~O: 제출자명·연락처·제출일·등록상태·사진)을 캐시 없이 읽고 / 비움
async function readRecordRow(tab, rowNumber) {
  const api = await getClient();
  const res = await api.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${quoteTab(tab)}!K${rowNumber}:O${rowNumber}` });
  const r = (((res.data.values || [])[0]) || []).map((c) => String(c == null ? '' : c).trim());
  return { 제출자명: r[0] || '', 제출자연락처: r[1] || '', 제출일: r[2] || '', 등록상태: r[3] || '', 제출사진: r[4] || '' };
}
async function clearRecordRow(tab, rowNumber) {
  const api = await getClient();
  await api.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${quoteTab(tab)}!K${rowNumber}:O${rowNumber}`, valueInputOption: 'RAW', requestBody: { values: [['', '', '', '', '']] } });
  cacheClear();
}
module.exports.readRecordRow = readRecordRow;
module.exports.clearRecordRow = clearRecordRow;
async function labelRowAt(tab, rowNumber) {
  const idx = await goldRoyalIndex();
  return idx.byPos.get(tab + '#' + rowNumber) || null;
}
module.exports.labelRowAt = labelRowAt;
// v35.1 (2026-12-07 사장님: 등록 화면도 G0001 · RG0762 처럼 짧게만 적어도 되게)
//  짧은 넘버 하나만 적었으면 { code, full } (못 찾으면 full = '') · 전체 넘버나 다른 글이면 null
async function resolveShortNumber(text) {
  const items = parseGoldInput(nfkc(text));
  if (items.length !== 1 || items[0].full || !items[0].code) return null;
  const idx = await goldRoyalIndex();
  const row = idx.byCode.get(items[0].code) || idx.byText.get(items[0].code);
  return { code: items[0].code, full: row ? row.넘버 : '' };
}
async function verifyGoldPlusNumbers(numbersText, phone) {
  const items = parseGoldInput(nfkc(numbersText));
  const myPhone = phoneKey(phone);
  const idx = await goldRoyalIndex();
  let 확인 = 0, 본인등록 = 0;
  const 목록 = [];
  for (const it of items) {
    const row = (it.code && (idx.byCode.get(it.code) || idx.byText.get(it.code))) || (it.full && idx.byFull.get(normalizeNumber(it.full))) || null;
    목록.push(it.full || (row ? row.넘버 : it.code));
    if (!row) continue;
    확인++;
    if (myPhone && phoneKey(row.제출자연락처) === myPhone) 본인등록++;
  }
  return { 제출: items.length, 확인, 본인등록, 목록 };
}
// v36.4 (사장님: 「누적 금액 불러온 것처럼 골드·로얄골드도 번호로 자동으로 불러와서 몇 개 남았는지」)
//  이 휴대폰 번호로 정품 등록한 골드·로얄골드 줄 + 아직 검토 중인 제출(제출로그)
async function myGoldNumbers(phone) {
  const me = phoneKey(phone); if (!me) return { sheet: [], pending: [] };
  const idx = await goldRoyalIndex();
  const sheet = [], seen = new Set();
  for (const r of idx.rows) {
    if (phoneKey(r.제출자연락처) !== me) continue;
    const k = r.code || normalizeNumber(r.넘버); if (seen.has(k)) continue; seen.add(k);
    sheet.push({ code: r.code || codeOfFull(r.넘버), number: r.넘버, name: r.이름, 등급: r.등급, 상태: r.등록상태 || '' });
  }
  const pending = [];
  try {
    for (const e of await listSubmissionLog()) {
      if (e.matched || phoneKey(e.연락처) !== me || !/확인 필요/.test(e.처리상태)) continue;
      const c = (parseGoldInput(nfkc(e.입력넘버))[0] || {}).code || '';
      const k = c || normalizeNumber(e.입력넘버); if (!k || seen.has(k)) continue; seen.add(k);
      pending.push({ code: c, number: e.입력넘버, name: e.품종명 });
    }
  } catch (e) { /* 제출로그를 못 읽어도 시트 것만 */ }
  return { sheet, pending };
}
module.exports.myGoldNumbers = myGoldNumbers;
// 제출로그 읽기 — 예전 줄(품종명 칸 없음 · 6칸)과 지금 줄(품종명 · 사진 칸) 둘 다
async function listSubmissionLog() {
  let values = [];
  try { values = await readSheet(LOG_SHEET); } catch (e) { return []; }
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const r = (values[i] || []).map((c) => String(c == null ? '' : c).trim());
    if (!r.some(Boolean)) continue;
    let e;
    if (/일치/.test(r[5] || '')) e = { 제출일시: r[0], 입력넘버: r[1], 품종명: r[2], 성함: r[3], 연락처: r[4], 일치여부: r[5], 처리상태: r[6] || '', 사진: r[7] || '', stCol: 'G' };
    else if (/일치/.test(r[4] || '')) e = { 제출일시: r[0], 입력넘버: r[1], 품종명: '', 성함: r[2], 연락처: r[3], 일치여부: r[4], 처리상태: r[5] || '', 사진: '', stCol: 'F' };
    else continue;
    e.logRow = i + 1; e.matched = !/불일치/.test(e.일치여부) && !/중복/.test(e.일치여부);
    out.push(e);
  }
  return out;
}
module.exports.listSubmissionLog = listSubmissionLog;
// 운영자 검토가 필요한 제출 (목록에서 못 찾은 것) + 시트에서 찾은 후보
async function listUnmatchedSubmissions() {
  const idx = await goldRoyalIndex();
  const out = [];
  for (const e of await listSubmissionLog()) {
    if (!/불일치/.test(e.일치여부) || !/확인 필요/.test(e.처리상태)) continue;
    const m = matchLabel(idx, e.입력넘버, e.품종명);
    // taken = 그 줄에 「다른 분」 등록이 이미 있음 (같은 번호로 이미 등록돼 있으면 연결해도 됨 → same)
    const me = phoneKey(e.연락처);
    const who = (row) => { const has = !!(row.제출자명 || row.제출자연락처); const same = has && phoneKey(row.제출자연락처) === me; return { taken: has && !same, same }; };
    const sug = (m.suggestions || []).map((x) => { const row = idx.byPos.get(x.tab + '#' + x.rowNumber); return Object.assign({}, x, row ? who(row) : {}); });
    out.push(Object.assign({}, e, {
      auto: m.ok ? Object.assign({ tab: m.row._sheet, rowNumber: m.row._rowNumber, code: m.row.code, number: m.number, name: m.row.이름 }, who(m.row)) : null,
      suggestions: m.ok ? [] : sug,
    }));
  }
  out.reverse();   // 최근 것 먼저
  return out;
}
module.exports.listUnmatchedSubmissions = listUnmatchedSubmissions;
// 제출로그 한 줄의 처리상태 바꾸기
async function markSubmissionLog(logRow, stCol, text) {
  const api = await getClient();
  await api.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${quoteTab(LOG_SHEET)}!${stCol}${logRow}`, valueInputOption: 'RAW', requestBody: { values: [[text]] } });
  cacheClear();
}
module.exports.markSubmissionLog = markSubmissionLog;
module.exports._phoneKey = phoneKey;
module.exports._nameOfText = nameOfText;
module.exports.verifyGoldPlusNumbers = verifyGoldPlusNumbers;
module.exports.resolveShortNumber = resolveShortNumber;

module.exports.runDriveBackup = runDriveBackup;

// 시트 쓰기가 막혔을 때 이유 알아보기 (읽기만 함, 아무것도 바꾸지 않음) — v29.1
// 드라이브에서 파일이 「잠금」(콘텐츠 제한) 상태이면 소유자도 고칠 수 없고, 서버 계정도 403 이 납니다.
async function diagnoseSheetWrite() {
  const drive = await getDrive();
  const r = await drive.files.get({
    fileId: SHEET_ID, supportsAllDrives: true,
    fields: 'name,contentRestrictions,capabilities(canEdit,canModifyContent,canModifyContentRestriction)',
  });
  const d = r.data || {};
  const lock = (d.contentRestrictions || []).find((c) => c && c.readOnly);
  return {
    name: d.name || '',
    locked: !!lock,
    lockReason: lock ? (lock.reason || '') : '',
    lockedBy: lock && lock.restrictingUser ? (lock.restrictingUser.emailAddress || lock.restrictingUser.displayName || '') : '',
    ownerOnly: !!(lock && lock.ownerRestricted),
    canEdit: d.capabilities ? d.capabilities.canEdit : null,
    canModifyContent: d.capabilities ? d.capabilities.canModifyContent : null,
  };
}
module.exports.diagnoseSheetWrite = diagnoseSheetWrite;


// =============================================================
// v37.9 로얄골드 번식 인증 (2026-12-10 사장님: C+D안 · 직접 판매는 판매가의 20% 로열티를 받고 발행 ·
//  지양 위탁 판매는 로열티 없이 · 모체 1개당 1년 10개)
//  「번식인증」 탭에 신청 한 건이 한 줄 — 넘버(RG0506-P01)는 운영자가 「발행」할 때 붙음
//  다른 탭은 A~P 까지만 읽지만 이 탭은 열이 많아 따로 A~Z 로 읽음
// =============================================================
const BREED_HEADERS = ['신청일시', '상태', '번식번호', '모체번호', '모체넘버', '품종명', '신청인', '신청인연락처', '번식방법', '수량',
  '판매경로', '판매가', '로열티', '구매자', '구매자연락처', '사진', '발행일', '처리기록', '신청ID'];
const BREED_TEXT = new Set(['신청인연락처', '구매자연락처', '신청ID', '번식번호']);   // 0·+ 로 시작해도 글자 그대로
async function breedValues() {
  const hit = cacheGet('BREED');
  if (hit) return hit;
  const api = await getClient();
  let v = [];
  try {
    const res = await api.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${quoteTab(BREED_SHEET)}!A1:Z5000` });
    v = res.data.values || [];
  } catch (e) {
    if (!/Unable to parse range|not found|400/i.test(String(e && e.message) + String(e && e.code))) throw e;   // 탭이 아직 없음 = 신청 0건
  }
  cacheSet('BREED', v);
  return v;
}
async function ensureBreedSheet() {
  const api = await getClient();
  const tabs = await listTabs().catch(() => []);
  if (!tabs.includes(BREED_SHEET)) {
    try {
      await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: BREED_SHEET } } }] } });
    } catch (e) { if (!/already exists/i.test(String(e && e.message))) throw e; }
    cacheClear();
  }
  const v = await breedValues();
  if (!v.length || !(v[0] || []).some((c) => String(c == null ? '' : c).trim())) {   // 제목줄이 없으면 1행에
    await api.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `${quoteTab(BREED_SHEET)}!A1`, valueInputOption: 'RAW', requestBody: { values: [BREED_HEADERS] },
    });
    cacheClear();
  }
}
async function listBreedApps() {
  const v = await breedValues();
  if (!v.length) return [];
  const map = headerMap(v[0]);
  const out = [];
  for (let i = 1; i < v.length; i++) {
    const r = v[i] || [];
    if (r.every((c) => !String(c == null ? '' : c).trim())) continue;
    const o = { _row: i + 1 };
    for (const h of BREED_HEADERS) o[h] = map[h] === undefined ? '' : String(r[map[h]] == null ? '' : r[map[h]]).trim();
    out.push(o);
  }
  return out;
}
async function appendBreedApp(entry) {
  await ensureBreedSheet();
  const v = await breedValues();
  const map = headerMap(v[0] && v[0].length ? v[0] : BREED_HEADERS);
  const width = Math.max(...Object.values(map).map((x) => x + 1), BREED_HEADERS.length);
  const row = new Array(width).fill('');
  for (const h of BREED_HEADERS) if (map[h] !== undefined && entry[h] !== undefined) row[map[h]] = BREED_TEXT.has(h) ? asText(entry[h]) : String(entry[h]);
  const api = await getClient();
  await api.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: `${quoteTab(BREED_SHEET)}!A1`, valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS', requestBody: { values: [row] },
  });
  cacheClear();
}
async function updateBreedApp(rowNumber, updates) {
  const v = await breedValues();
  const map = headerMap(v[0] || BREED_HEADERS);
  const data = [];
  for (const k of Object.keys(updates)) {
    if (map[k] === undefined) continue;
    data.push({ range: `${quoteTab(BREED_SHEET)}!${columnLetter(map[k] + 1)}${rowNumber}`, values: [[BREED_TEXT.has(k) ? asText(updates[k]) : String(updates[k])]] });
  }
  if (!data.length) return;
  const api = await getClient();
  await api.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'USER_ENTERED', data } });
  cacheClear();
}
// 발급 대장(Plants)에서 이 모체로 이미 나간 번식 넘버 (…-RG0506-P03 → 3)
async function breedNumbersOf(motherFull) {
  const pre = String(motherFull || '').trim().toUpperCase() + '-P';
  const out = [];
  for (const r of await getAllRows()) {
    const id = String(r['고유번호'] || '').trim().toUpperCase();
    if (id.startsWith(pre) && /^\d{1,3}$/.test(id.slice(pre.length))) out.push(parseInt(id.slice(pre.length), 10));
  }
  return out;
}
module.exports.BREED_SHEET = BREED_SHEET;
module.exports.BREED_HEADERS = BREED_HEADERS;
module.exports.listBreedApps = listBreedApps;
module.exports.appendBreedApp = appendBreedApp;
module.exports.updateBreedApp = updateBreedApp;
module.exports.breedNumbersOf = breedNumbersOf;
module.exports.refreshCache = cacheClear;

// =============================================================
// v37.15 (2026-12-20 사장님: 「번호가 중복되는 게 있어서… 새로운 번호로 재발행」 · 「새 번호는 내가 알아서 적을게」)
//  제출승인 「🔁 재발행」 — 사장님이 적은 새 번호(RG0850 · 850 · G0123 · 전체 넘버)로
//   · 장부에 그 번호 줄이 있으면: 라벨이 있는 줄이면 그 줄(품종명이 맞아야) · 번호만 있는 빈 줄이면 라벨 글자를 채움
//   · 없으면 그 탭 맨 아래에 새 줄 (A열 번호 + 예전 줄 라벨 글자를 복사하고 넘버만 바꿈 · 서식도 복사)
//   · 손님 등록(K~O) 옮기기 · 예전 줄 표시 · 「재발행」 탭 기록은 server.js 에서
// =============================================================
const REISSUE_HEADERS = ['일시', '등급', '예전 번호', '새 번호', '품종명', '성함', '연락처', '예전 줄', '새 줄', '어떻게'];
const strc = (c) => String(c == null ? '' : c);
async function readTabFresh(tab) {
  const api = await getClient();
  const r = await api.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${quoteTab(tab)}!A1:P10000` });
  return r.data.values || [];
}
async function gradeKeyOfTab(tab) {
  for (const k of Object.keys(GRADE_TABS)) { try { if ((await resolveGradeTab(k)) === tab) return k; } catch (e) { /* 없는 등급 탭 */ } }
  return '';
}
// 새 번호 글자 → { full, code, num }  (prefix = 그 탭의 G / RG)
function parseNewNumber(input, prefix) {
  const s = nfkc(input).trim();
  const full = (s.match(NUM_RE) || [])[0] || '';
  if (full) { const code = codeOfFull(full); return { full, code, num: code ? parseInt(code.replace(/\D/g, ''), 10) : 0 }; }
  const m = /^(RG|G)?[\-_.]*0*(\d{1,5})$/i.exec(s.replace(/\s+/g, ''));
  if (!m || !parseInt(m[2], 10)) return null;
  const p = (m[1] || prefix || '').toUpperCase();
  if (!p) return null;
  return { full: '', code: shortCode(p, m[2]), num: parseInt(m[2], 10) };
}
const escRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// v37.16 (2026-12-21 사장님: 「등록 전에, 글씨가 제대로 확인되지 않아 심사 중인 것도 재발행」 → A안 후보 줄 복사)
//  opt.fromLog = 🔎 검토 카드에서 옴 — tab/rowNumber 는 「본보기 줄」(라벨 글자만 빌림 · 그 줄은 건드리지 않음)
//               본보기 없음(rowNumber 0)이면 새 번호 앞 글자(RG/G)로 탭을 정하고 라벨 = 새 넘버 + 손님이 적은 품종명(opt.vname)
async function reissueLabel(tab, rowNumber, input, opt) {
  opt = opt || {};
  const noTpl = !!opt.fromLog && !(rowNumber > 1);
  if (noTpl) {
    const w0 = parseNewNumber(input, '');
    if (!w0 || !w0.code) throw new Error('본보기 줄 없이 재발행할 때는 RG0850 · G0123 처럼 앞 글자까지 적거나, 전체 넘버(JY-…-RG0850)로 적어 주세요.');
    tab = await resolveGradeTab(w0.code.startsWith('RG') ? '로얄' : '골드');
    rowNumber = 0;
  } else if (!tab || !(rowNumber > 1)) throw new Error('줄 정보가 없습니다. 새로고침해 주세요.');
  const key = await gradeKeyOfTab(tab);
  const P = key === '골드' ? 'G' : key === '로얄' ? 'RG' : '';
  const want = parseNewNumber(input, P);
  if (!want) throw new Error(P ? `새 번호를 ${P}0850 · 850 처럼 적어 주세요.` : '이 등급은 새 넘버를 전체 넘버(JY-…)로 적어 주세요.');
  if (!want.full && !P) throw new Error('이 등급은 새 넘버를 전체 넘버(JY-…)로 적어 주세요.');
  if (P && want.code && !(P === 'RG' ? want.code.startsWith('RG') : (want.code.startsWith('G') && !want.code.startsWith('GR')))) throw new Error(`${key} 줄은 ${P} 번호로만 재발행합니다 (적으신 번호: ${want.code}).`);
  cacheClear();
  const idx = await goldRoyalIndex();
  const values = await readTabFresh(tab);
  const pad = (row) => { const r = (row || []).map(strc); while (r.length < 15) r.push(''); return r; };   // 시트는 줄 끝 빈칸을 안 보내 줌
  const oldRow = noTpl ? pad([]) : pad(values[rowNumber - 1]);
  const old = noTpl ? null : (idx.byPos.get(tab + '#' + rowNumber) || null);
  let col = -1;
  if (!noTpl) for (let i = 1; i < 10; i++) if ((nfkc(oldRow[i]).match(NUM_RE) || []).length) { col = i; break; }
  if (col < 0) col = 3;   // D열
  const oldText = nfkc(oldRow[col]);
  const oldNum = (oldText.match(NUM_RE) || [])[0] || '';
  const vname = noTpl ? nfkc(opt.vname || '').replace(/'/g, '').trim().slice(0, 40) : ((old && old.이름) || nameOfText(oldRow.slice(1, 10).join('\n')));
  const oldCode = codeOfFull(oldNum) || (old && old.code) || '';   // 손님 라벨에 적힌 번호 먼저 (A열이 비어 줄번호로 읽혀도 RG0548)
  const oldShown = opt.fromLog ? (nfkc(opt.inputNum || '').trim().slice(0, 60) || '(번호 없음)') : (oldCode || oldNum || `${rowNumber}행`);
  let newFull = want.full || (/-(RG|G)\d{1,5}$/i.test(oldNum) ? oldNum.replace(/-(RG|G)\d{1,5}$/i, '-' + want.code) : want.code);
  if ((oldNum && normalizeNumber(newFull) === normalizeNumber(oldNum)) || (want.code && oldCode === want.code)) throw new Error(opt.fromLog ? `새 번호(${want.code || newFull})가 본보기 줄 번호와 같습니다. 그 줄에 그대로 연결하려면 위의 후보 버튼을 눌러 주세요.` : `새 번호(${want.code || newFull})가 예전 번호와 같습니다. 다른 번호를 적어 주세요.`);
  // 다른 탭(다른 등급)에 이미 있는 넘버면 막음
  if (want.full) { const other = await findRoyalByNumber(want.full); if (other && other._sheet !== tab) throw new Error(`${want.full} 는 이미 「${other._sheet}」 탭 ${other._rowNumber}행에 있습니다.`); }
  // 그 번호 줄 찾기
  let target = null;
  if (want.code) {
    const hit = idx.byCode.get(want.code) || idx.byText.get(want.code);
    if (hit && hit._sheet !== tab) throw new Error(`${want.code} 는 「${hit._sheet}」 탭에 있습니다.`);
    if (hit) target = { rowNumber: hit._rowNumber, info: hit };
  }
  if (!target && want.full) { const hit = idx.byFull.get(normalizeNumber(want.full)) || await findRoyalByNumber(want.full); if (hit && hit._sheet === tab) target = { rowNumber: hit._rowNumber, info: hit.text ? hit : null }; }
  if (!target && want.num) {
    for (let i = 1; i < values.length; i++) {
      const a = strc((values[i] || [])[0]).trim();
      if (/^\d{1,5}(\.0+)?$/.test(a) && parseInt(a, 10) === want.num) { target = { rowNumber: i + 1 }; break; }
    }
  }
  if (target && target.rowNumber === rowNumber) throw new Error(opt.fromLog ? '새 번호가 본보기 줄 자체입니다. 그 줄에 연결하려면 위의 후보 버튼을 눌러 주세요.' : '새 번호가 가리키는 줄이 지금 줄과 같습니다.');
  const newText = noTpl ? (newFull + (vname ? `\n'${vname}'` : ''))
    : oldNum ? oldText.replace(new RegExp(escRe(oldNum) + '[\\-.]?[0-9A-Za-z]*'), newFull) : (newFull + (oldText ? '\n' + oldText : ''));
  const base = { tab, key, code: want.code || codeOfFull(newFull), oldShown, oldFull: opt.fromLog ? '' : oldNum, vname, tplShown: opt.fromLog && !noTpl ? (oldCode || oldNum || `${rowNumber}행`) : '' };
  if (target) {
    const r = pad(values[target.rowNumber - 1]);
    if (r[10].trim() || r[11].trim()) throw new Error(`${base.code || newFull} 줄(${target.rowNumber}행)에는 이미 ${r[10] || '다른 분'} 님의 등록(${r[13] || '상태 없음'})이 있습니다. 다른 번호를 적어 주세요.`);
    const bodyEmpty = !r.slice(1, 10).join('').replace(/\s/g, '');
    if (!bodyEmpty) {
      const info = target.info || { text: nfkc(r.slice(0, 10).join('\n')), 이름: nameOfText(r.slice(1, 10).join('\n')) };
      if (vname && !noTpl && !nameFits(info, vname)) throw new Error(`${base.code || newFull} 줄(${target.rowNumber}행)은 「${info.이름 || '다른 품종'}」 라벨입니다. 「${vname}」 번호가 맞는지 확인해 주세요.`);
      const full = (target.info && target.info.넘버) || (nfkc(r.slice(0, 10).join('\n')).match(NUM_RE) || [])[0] || newFull;
      return Object.assign(base, { rowNumber: target.rowNumber, full, made: '장부에 있던 줄' });
    }
    await writeLabelRow(tab, target.rowNumber, null, col, newText, rowNumber || 0);
    return Object.assign(base, { rowNumber: target.rowNumber, full: newFull, made: '번호만 있던 빈 줄에 라벨 글자 채움' });
  }
  let last = 0;
  for (let i = values.length - 1; i >= 0; i--) if ((values[i] || []).some((c) => strc(c).trim())) { last = i + 1; break; }
  const newRow = last + 1;
  await writeLabelRow(tab, newRow, want.num ? want.num : '', col, newText, noTpl ? last : rowNumber);   // 본보기 없으면 바로 윗줄 서식
  return Object.assign(base, { rowNumber: newRow, full: newFull, made: '맨 아래 새 줄' });
}
// 라벨 줄 쓰기 — A열 번호(숫자로) · 라벨 글자 칸 · (새 줄이면) 예전 줄 서식 복사
async function writeLabelRow(tab, rowNumber, no, col, text, fromRow) {
  const api = await getClient();
  try {
    const meta = await api.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: 'sheets.properties(sheetId,title,gridProperties.rowCount)' });
    const sh = (meta.data.sheets || []).map((x) => x.properties).find((p) => p.title === tab);
    if (sh) {
      const reqs = [];
      const rc = (sh.gridProperties && sh.gridProperties.rowCount) || 0;
      if (rc && rowNumber > rc) reqs.push({ appendDimension: { sheetId: sh.sheetId, dimension: 'ROWS', length: rowNumber - rc } });
      if (no !== null && fromRow) reqs.push({ copyPaste: { source: { sheetId: sh.sheetId, startRowIndex: fromRow - 1, endRowIndex: fromRow, startColumnIndex: 0, endColumnIndex: 10 },
        destination: { sheetId: sh.sheetId, startRowIndex: rowNumber - 1, endRowIndex: rowNumber, startColumnIndex: 0, endColumnIndex: 10 }, pasteType: 'PASTE_FORMAT' } });
      if (reqs.length) await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: reqs } });
    }
  } catch (e) { console.warn('[재발행] 줄 서식 복사 건너뜀:', e.message); }
  if (no !== null && no !== '') await api.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${quoteTab(tab)}!A${rowNumber}`, valueInputOption: 'USER_ENTERED', requestBody: { values: [[no]] } });
  await api.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${quoteTab(tab)}!${String.fromCharCode(65 + col)}${rowNumber}`, valueInputOption: 'RAW', requestBody: { values: [[text]] } });
  cacheClear();
}
async function ensureReissueSheet() {
  const api = await getClient();
  const tabs = await listTabs().catch(() => []);
  if (!tabs.includes(REISSUE_SHEET)) {
    try { await api.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: REISSUE_SHEET } } }] } }); }
    catch (e) { if (!/already exists/i.test(String(e && e.message))) throw e; }
    cacheClear();
  }
  const r = await api.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${quoteTab(REISSUE_SHEET)}!A1:J1` });
  if (!((r.data.values || [])[0] || []).some((c) => strc(c).trim())) {
    await api.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${quoteTab(REISSUE_SHEET)}!A1`, valueInputOption: 'RAW', requestBody: { values: [REISSUE_HEADERS] } });
  }
}
async function appendReissue(rec) {
  await ensureReissueSheet();
  const api = await getClient();
  await api.spreadsheets.values.append({ spreadsheetId: SHEET_ID, range: `${quoteTab(REISSUE_SHEET)}!A1`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [REISSUE_HEADERS.map((h) => asText(rec[h] == null ? '' : rec[h]))] } });
  cacheClear();
}
async function listReissues(limit) {
  const tabs = await listTabs().catch(() => []);
  if (!tabs.includes(REISSUE_SHEET)) return [];
  const api = await getClient();
  const r = await api.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${quoteTab(REISSUE_SHEET)}!A1:J5000` });
  const v = r.data.values || [];
  const head = (v[0] || []).map(strc);
  const out = v.slice(1).filter((row) => (row || []).some((c) => strc(c).trim())).map((row) => {
    const o = {}; REISSUE_HEADERS.forEach((h, i) => { const j = head.indexOf(h); o[h] = strc((row || [])[j >= 0 ? j : i]).replace(/^'/, ''); }); return o;
  });
  return out.reverse().slice(0, limit || 100);
}
module.exports.reissueLabel = reissueLabel;
module.exports.appendReissue = appendReissue;
module.exports.listReissues = listReissues;
module.exports.gradeKeyOfTab = gradeKeyOfTab;
module.exports._parseNewNumber = parseNewNumber;
module.exports.REISSUE_SHEET = REISSUE_SHEET;
