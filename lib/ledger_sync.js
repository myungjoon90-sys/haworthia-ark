// =============================================================
// lib/ledger_sync.js — 장부 맞추기 (v34.1, 2026-12-07 사장님 A안 · 앞으로는 구글 시트에서만 관리)
//  사장님 PC 엑셀(★2025-06-07)의 장부 탭 내용으로 방주 구글 시트의 장부 탭을 한 번 맞춘다.
//  - 바꾸는 칸: 각 탭의 A~J 열만 (사람이 적는 칸). K열부터(손님 제출 기록 K~N · 사진 등 방주가 적는 칸)는 그대로
//  - 탭 이름도 엑셀대로 바꿈 (녹박·적박·골드·로얄은 이름 속 글자로 짝을 찾음)
//  - 방주 전용 탭(Plants·방주리스트·가입신청·제출로그·설정)은 건드리지 않음
//  - 바꾸기 전에 지금 내용(A~P)을 서버 /data/backups 에 JSON 으로 남김 (백업 창고로도 복사됨)
//  올리는 파일: 엑셀을 JSON 으로 바꾼 것 { kind:'ark-ledger', tabs:[{ name, values:[[…]] }] } — 장부 내용이 공개 저장소에 들어가지 않게 코드와 따로 둠
// =============================================================
const fs = require('fs');
const path = require('path');

const KEYS = ['녹박', '적박', '골드', '로얄'];
const COLS = 10; // A~J
const norm = (v) => String(v == null ? '' : v).trim();
const gradeKeyOf = (name) => KEYS.find((k) => String(name || '').includes(k)) || null;
const isEmptyAJ = (r) => !(r || []).slice(0, COLS).some((x) => norm(x));
function trimRows(vals) {
  const out = (vals || []).map((r) => (Array.isArray(r) ? r.slice() : []));
  while (out.length && isEmptyAJ(out[out.length - 1])) out.pop();
  return out;
}
function sameAJ(a, b) { for (let c = 0; c < COLS; c++) if (norm((a || [])[c]) !== norm((b || [])[c])) return false; return true; }
function cellOut(v) { if (v == null) return ''; if (typeof v === 'number' || typeof v === 'boolean') return v; return String(v); }

function readFile(buf) {
  let j;
  try { j = JSON.parse(String(buf || '')); } catch (e) { throw new Error('장부 맞추기 파일을 읽지 못했습니다. 받은 .json 파일을 그대로 올려 주세요.'); }
  if (!j || j.kind !== 'ark-ledger' || !Array.isArray(j.tabs)) throw new Error('장부 맞추기 파일이 아닙니다.');
  return j;
}

// 미리보기: 어떤 탭이 어떻게 바뀌는지 (아직 시트는 안 고침)
async function plan(file, sh) {
  const metas = await sh.tabsMeta();
  const used = new Set();
  const items = [];
  for (const t of file.tabs) {
    const name = String(t.name || '');
    const vals = trimRows(t.values);
    if (!vals.length) continue;                                   // 빈 탭(Sheet1 등)은 건너뜀
    let m = metas.find((x) => x.title.trim() === name.trim());
    const key = gradeKeyOf(name);
    if (!m && key) m = metas.find((x) => gradeKeyOf(x.title) === key && !/백업|사본|copy/i.test(x.title));
    if (!m) { items.push({ name, skip: '방주 시트에 짝이 되는 탭이 없어 건너뜀' }); continue; }
    if (used.has(m.title)) { items.push({ name, target: m.title, skip: '같은 탭에 두 번 맞추게 되어 건너뜀' }); continue; }
    used.add(m.title);
    const cur = trimRows(await sh.readTab(m.title));
    let changed = 0, added = 0, cleared = 0; const ex = [];
    for (let i = 0; i < Math.max(cur.length, vals.length); i++) {
      if (i >= cur.length) added++;
      else if (i >= vals.length) { if (!isEmptyAJ(cur[i])) cleared++; }
      else if (!sameAJ(cur[i], vals[i])) { changed++; if (ex.length < 6) ex.push(i + 1); }
    }
    const rename = m.title.trim() !== name.trim() ? name.trim() : null;
    items.push({ name, key, target: m.title, rename, curRows: cur.length, newRows: vals.length, changed, added, cleared, examples: ex, same: !rename && !changed && !added && !cleared, values: vals });
  }
  return items;
}

// 적용: 백업 → A~J 쓰기 → 탭 이름 바꾸기
async function apply(items, sh, backupDir) {
  const todo = items.filter((x) => !x.skip && !x.same);
  if (!todo.length) return { done: 0, backup: '' };
  const metas = await sh.tabsMeta();
  // 1) 백업 (지금 내용 그대로 A~P)
  const snap = { kind: 'ark-ledger-backup', at: new Date().toISOString(), tabs: [] };
  for (const it of todo) snap.tabs.push({ name: it.target, values: await sh.readTab(it.target) });
  fs.mkdirSync(backupDir, { recursive: true });
  const bfile = path.join(backupDir, `ledger-before-sync-${Date.now()}.json`);
  fs.writeFileSync(bfile, JSON.stringify(snap));
  // 2) 쓰기 · 3) 이름
  let done = 0;
  for (const it of todo) {
    const m = metas.find((x) => x.title === it.target);
    if (!m) throw new Error(`「${it.target}」 탭이 그 사이 없어졌습니다. 다시 올려 주세요.`);
    const cur = await sh.readTab(m.title);
    const n = Math.max(it.values.length, trimRows(cur).length);
    const rows = [];
    for (let i = 0; i < n; i++) { const r = (it.values[i] || []).slice(0, COLS).map(cellOut); while (r.length < COLS) r.push(''); rows.push(r); }
    await sh.writeAJ(m, rows);
    if (it.rename) await sh.renameTab(m, it.rename);
    done++;
  }
  return { done, backup: path.basename(bfile) };
}

module.exports = { plan, apply, readFile, trimRows, gradeKeyOf };
