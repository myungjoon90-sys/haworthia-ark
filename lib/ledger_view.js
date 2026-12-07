// =============================================================
// lib/ledger_view.js — 방주 관리자 「장부」(녹박·적박·골드·로얄 탭) 한 줄 목록용 정리
//  v33.7 (2026-12-07 사장님 C안): 「E·F·G」 대신 탭마다 시트 1행의 진짜 열 이름을 쓰고,
//  D칸(넘버·영문명·한글명·학명이 여러 줄로 섞인 칸)을 넘버 / 품종명 / 영문명 / 학명으로 나눈다.
//  구글 시트는 건드리지 않는다 (읽기만).
// =============================================================
const NUM_RE = /(JYH?-[^\s'"‘’“”,]+)/;
const HANGUL = /[가-힣]/;
const QUOTED = /^["'‘’“”]+\s*(.*?)\s*["'‘’“”]+\s*(?:["'‘’“”]-["'‘’“”])?$/;

// 시트 1행 열 제목 → 짧은 이름 (모르는 제목은 그대로)
function shortLabel(h, i) {
  const s = String(h || '').replace(/\s+/g, ' ').trim();
  if (!s) return i === 9 ? '생성넘버' : '';
  if (/^뽑/.test(s)) return '뽑음';
  if (/몇\s*개/.test(s)) return '뽑은 수';
  if (/누가/.test(s)) return '가져간 사람';
  if (/가격/.test(s)) return '가격';
  if (/제출자\s*명/.test(s)) return '제출자';
  if (/연락처/.test(s)) return '연락처';
  if (/제출일/.test(s)) return '제출일';
  if (/등록\s*상태/.test(s)) return '등록 상태';
  return s.length > 14 ? s.slice(0, 14) + '…' : s;
}

// 「뽑」 칸: 시트 맨 위 설명대로 — ㅇ = 라벨 둘 다 · 1 = 영문판만 · 2 = 한글판만
function printedText(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (s === 'ㅇ' || s === 'o' || s === 'O' || s === '○') return '✓ 둘 다';
  if (s === '1') return '영문판만';
  if (s === '2') return '한글판만';
  return s;
}

// D칸 나누기
function parseD(d) {
  const out = { number: '', name: '', eng: '', latin: '', extra: [] };
  let lines = String(d || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  // 탭 첫 줄처럼 「첫째줄 … ex) 예시넘버」 안내가 앞에 붙은 칸은 안내 부분을 빼고 본다
  let ex = -1; lines.forEach((ln, k) => { if (/(^|\s)(ex|예)\)/i.test(ln)) ex = k; });
  if (ex >= 0 && ex < lines.length - 1) lines = lines.slice(ex + 1);
  for (const ln of lines) {
    const m = !out.number && ln.match(NUM_RE);
    if (m) { out.number = m[1]; const rest = ln.replace(m[1], '').replace(/^[\s\-–]+|[\s\-–]+$/g, ''); if (rest) out.extra.push(rest); continue; }
    if (!out.latin && /^(H\.|Haworthia\b)/i.test(ln)) { out.latin = ln.replace(/["'‘’“”]-["'‘’“”]|"-"/g, '').trim(); continue; }
    const q = ln.match(QUOTED);
    const t = (q ? q[1] : ln).trim();
    if (!t) continue;
    if (HANGUL.test(t) && !out.name) { out.name = t; continue; }
    if (q && !HANGUL.test(t) && !out.eng) { out.eng = t; continue; }
    out.extra.push(ln);
  }
  return out;
}

function ledgerView(values) {
  values = values || [];
  const head = values[0] || [];
  let width = 14;
  for (const r of values) if (r && r.length > width) width = r.length;
  width = Math.min(width, 26);
  // E열(4)부터 끝까지: 제목이 있거나 내용이 하나라도 있는 열만
  const used = new Set();
  for (let i = 1; i < values.length; i++) { const r = values[i] || []; for (let c = 4; c < width; c++) if (String(r[c] == null ? '' : r[c]).trim()) used.add(c); }
  const SUB = { 10: 'name', 11: 'phone', 12: 'date', 13: 'status' };   // K~N 손님 제출 기록
  const cols = [];
  for (let c = 4; c < width; c++) {
    if (SUB[c]) continue;
    const label = shortLabel(head[c], c);
    if (!used.has(c)) continue;                 // 아무것도 안 적힌 열은 숨김
    cols.push({ i: c, label: label || (String.fromCharCode(65 + c) + '열') });
  }
  const rows = [];
  let example = 0, blank = 0;
  for (let i = 1; i < values.length; i++) {
    const r = values[i] || [];
    const cell = (c) => String(r[c] == null ? '' : r[c]).trim();
    if (!r.map((x) => String(x == null ? '' : x).trim()).join('')) continue;
    const no = cell(0);
    if (no === '0') { example++; continue; }      // 탭 맨 위 「작성 예시」 줄
    if (!r.slice(1).map((x) => String(x == null ? '' : x).trim()).join('')) { blank++; continue; }   // No 만 미리 적어 둔 빈 줄 (적박 탭에 많음)
    const p = parseD(cell(3));
    const fields = [];
    for (const col of cols) {
      let v = cell(col.i);
      if (!v) continue;
      if (col.label === '뽑음') v = printedText(v);
      if (col.label === '가격' && /^\d{4,}$/.test(v)) v = Number(v).toLocaleString('en-US') + '원';
      fields.push({ label: col.label, value: v });
    }
    const sub = { name: cell(10), phone: cell(11), date: cell(12), status: cell(13) };
    const memo = cell(1);
    // 왼쪽 숫자는 시트 줄 번호로 (No 칸은 비어 있는 줄이 많음 — 로얄 330줄 · 녹박 30줄, 2026-12-07 실제 시트 확인).
    // No 칸에 줄 번호와 다른 값(예: 390, JY8888)이 적혀 있으면 작은 글씨로 따로 보여 줌
    const noTag = /^\d+(\.0+)?$/.test(no) ? '' : no;   // 숫자 No 는 줄 번호와 겹쳐 생략, 글자(JY8888 등)만 보여 줌
    rows.push({
      line: i + 1, no, noTag, memo, memoUrl: /^https?:\/\//i.test(memo), mp: cell(2), raw: cell(3),
      number: p.number || (cell(9) && NUM_RE.test(cell(9)) ? cell(9) : ''), name: p.name, eng: p.eng, latin: p.latin, extra: p.extra,
      fields, sub: (sub.name || sub.phone || sub.date || sub.status) ? sub : null,
    });
  }
  // 원본 표 보기용 열 제목 (A~)
  const rawHead = [];
  for (let c = 0; c < width; c++) rawHead.push(c === 0 ? 'No' : c === 1 ? '메모' : c === 2 ? 'MP번호' : c === 3 ? '넘버·품종명' : (SUB[c] ? ['제출자', '연락처', '제출일', '등록 상태'][c - 10] : (shortLabel(head[c], c) || String.fromCharCode(65 + c) + '열')));
  return { cols, rows, example, blank, width, rawHead };
}

module.exports = { ledgerView, parseD, shortLabel, printedText };
