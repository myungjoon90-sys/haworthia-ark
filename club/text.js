// =============================================================
// club/text.js — 해시태그·글 표시·전화번호 같은 글자 처리
// =============================================================

// 태그 열쇠: 띄어쓰기·기호·대소문자를 무시한다  (#미카엘의 심장 = #미카엘의심장 = #미카엘의-심장)
function tagKey(s) {
  return String(s || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').slice(0, 40);
}
// 글 안에 넣는 태그 글자: 띄어쓰기·기호를 뺀 모양 (대소문자는 살림)
function tagWord(s) {
  return String(s || '').normalize('NFC').replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 40);
}

// 글에서 #태그 뽑기 (# 다음 띄어쓰기·문장부호 전까지)
//  - 띄어 쓴 품종명도 알아본다: "#미카엘의 심장" → 뒤 1~3 낱말을 붙인 「미카엘의심장」이
//    방주 품종명이나 이미 있는 태그면 그것으로 (가장 긴 것 먼저)
const HASH_RE = /#([\p{L}\p{N}_]{1,40})/gu;
const NEXT_WORDS = /^(?:[ \t]+[\p{L}\p{N}_]{1,20}){1,3}/u;
let knownFn = null;
function setKnown(fn) { knownFn = fn; }
function hashSpans(body) {
  const s = String(body || '');
  const out = [];
  for (const m of s.matchAll(HASH_RE)) {
    let end = m.index + m[0].length;
    let label = m[1];
    let key = tagKey(m[1]);
    if (knownFn) {
      const more = NEXT_WORDS.exec(s.slice(end));
      if (more) {
        const words = more[0].split(/[ \t]+/).filter(Boolean);
        for (let n = words.length; n >= 1; n--) {
          const cand = tagKey(m[1] + words.slice(0, n).join(''));
          if (cand.length <= 40 && knownFn(cand)) {
            const phrase = [m[1]].concat(words.slice(0, n));
            // 원문에서 그 구간 길이 찾기
            let pos = end, w = 0;
            while (w < n) { const mm = /^[ \t]+([\p{L}\p{N}_]{1,20})/u.exec(s.slice(pos)); if (!mm) break; pos += mm[0].length; w++; }
            end = pos; label = phrase.join(' '); key = cand;
            break;
          }
        }
      }
    }
    out.push({ start: m.index, end, key, label, num: /^\d+$/.test(key) });
  }
  // 앞의 태그가 뒤로 늘어나 다음 #과 겹치면 겹친 것은 버린다
  const clean = [];
  for (const x of out) { if (clean.length && x.start < clean[clean.length - 1].end) continue; clean.push(x); }
  return clean;
}
function parseTags(body) {
  const out = [];
  const seen = new Set();
  for (const sp of hashSpans(body)) {
    if (!sp.key || sp.num || seen.has(sp.key)) continue; // 숫자만 있는 태그(#1, #2025)는 품종명이 아니라서 뺀다
    seen.add(sp.key);
    out.push({ key: sp.key, label: sp.label });
    if (out.length >= 10) break;
  }
  return out;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 글 본문 → 화면용 HTML (태그는 태그 페이지로 가는 링크, 줄바꿈 살림)
//  - 글자를 먼저 조각내고 조각마다 따로 escape 해서 &#39; 같은 것이 태그로 오인되지 않게 한다
function renderBody(body, base) {
  const s = String(body || '');
  let out = '';
  let last = 0;
  for (const sp of hashSpans(s)) {
    out += esc(s.slice(last, sp.start));
    const raw = s.slice(sp.start, sp.end);
    out += (sp.key && !sp.num) ? `<a class="htag" href="${base}/t/${encodeURIComponent(sp.key)}">${esc(raw)}</a>` : esc(raw);
    last = sp.end;
  }
  out += esc(s.slice(last));
  return out.replace(/\r?\n/g, '<br>');
}

function digits(s) { return String(s || '').replace(/[^0-9]/g, ''); }
// 한국 휴대폰만 (010…)
function normPhone(s) {
  let d = digits(s);
  if (d.startsWith('82')) d = '0' + d.slice(2);
  return /^01[016789]\d{7,8}$/.test(d) ? d : '';
}
// v37.0 이메일 가리기 (ab***@qq.com)
function maskEmail(e) { const [a, d] = String(e || '').split('@'); if (!d) return ''; return a.slice(0, Math.min(2, a.length)) + '***@' + d; }
function maskPhone(p) {
  if (String(p || '').startsWith('em:')) return maskEmail(String(p).slice(3));
  if (String(p || '').startsWith('line:')) return 'LINE';
  if (String(p || '').startsWith('gg:')) return 'Google';
  if (String(p || '').startsWith('+')) { const s = String(p); return s.slice(0, Math.min(5, s.length - 4)) + '-****-' + s.slice(-4); }
  const d = digits(p);
  if (d.length < 8) return d;
  return d.slice(0, 3) + '-****-' + d.slice(-4);
}
// 실명 가리기: 김철수 → 김**
function maskName(n) {
  const s = String(n || '').trim();
  if (!s) return '';
  return s[0] + '*'.repeat(Math.max(1, Math.min(3, s.length - 1)));
}

// 닉네임: 2~16자, 글자·숫자·_ . 만
function checkNick(n) {
  const s = String(n || '').normalize('NFC').trim();
  if (s.length < 2 || s.length > 16) return { error: '닉네임은 2~16자로 입력해 주세요.' };
  if (!/^[\p{L}\p{N}_.]+$/u.test(s)) return { error: '닉네임에는 문자·숫자·_ . 만 사용할 수 있습니다. (띄어쓰기 불가)' };
  if (/^(admin|관리자|운영자|지양|jiyang|방주|ark)/i.test(s) || /^(브리더|breeder)$/i.test(s)) return { error: '운영자로 오해될 수 있는 닉네임은 사용할 수 없습니다.' };  // v35.9 「브리더」 = 운영 계정 표시 이름
  return { nick: s, key: s.toLowerCase() };
}

function timeAgo(ms, now) {
  const d = Math.max(0, (now || Date.now()) - ms);
  const m = Math.floor(d / 60000);
  if (m < 1) return '방금';
  if (m < 60) return m + '분 전';
  const h = Math.floor(m / 60);
  if (h < 24) return h + '시간 전';
  const day = Math.floor(h / 24);
  if (day < 7) return day + '일 전';
  return ymd(ms);
}
function ymd(ms) {
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '.');
}

// 두 태그 열쇠가 한 글자만 다른지 (오타 후보 찾기)
function nearlySame(a, b) {
  if (a === b) return false;
  const la = [...a], lb = [...b];
  if (Math.abs(la.length - lb.length) > 1) return false;
  if (Math.min(la.length, lb.length) < 3) return false;
  // 편집 거리 1 이하
  let i = 0, j = 0, diff = 0;
  while (i < la.length && j < lb.length) {
    if (la[i] === lb[j]) { i++; j++; continue; }
    if (++diff > 1) return false;
    if (la.length > lb.length) i++;
    else if (la.length < lb.length) j++;
    else { i++; j++; }
  }
  return diff + (la.length - i) + (lb.length - j) <= 1;
}


// =============================================================
// v36.0 게시판 글 꾸미기 (사장님: 「글씨 크기, 볼드체 등을 수정할 수 있게」 → A안 쓰는 사람이 꾸미기)
//  편집 칸(contenteditable)이 만든 HTML 에서 허용한 것만 남긴다 — 나머지 태그·속성·스크립트는 전부 버림 (글자는 남김)
//  남기는 것: b i u s br p · span.fs-s/fs-l/fs-xl (크기) · span.fc-* (색 6가지)
// =============================================================
const RICH_COLORS = { red: [210, 59, 47], orange: [217, 130, 43], green: [44, 110, 73], blue: [44, 95, 136], purple: [122, 78, 154], gray: [138, 132, 112] };
const RICH_CLASS = /^(fs-(s|l|xl)|fc-(red|orange|green|blue|purple|gray))$/;
function richColor(v) {
  v = String(v || '').trim().toLowerCase(); let c = null, m;
  if ((m = /^#([0-9a-f]{3})$/.exec(v))) c = m[1].split('').map((x) => parseInt(x + x, 16));
  else if ((m = /^#([0-9a-f]{6})$/.exec(v))) c = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
  else if ((m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(v))) c = [m[1], m[2], m[3]].map(Number);
  if (!c) return '';
  let best = '', bd = 1e9;
  for (const [k, x] of Object.entries(RICH_COLORS)) { const d = (x[0] - c[0]) ** 2 + (x[1] - c[1]) ** 2 + (x[2] - c[2]) ** 2; if (d < bd) { bd = d; best = k; } }
  return bd <= 2500 ? 'fc-' + best : '';
}
function richSize(v, isFont) {
  v = String(v || '').trim().toLowerCase();
  if (isFont) { const n = parseInt(v, 10); if (!(n >= 1 && n <= 7)) return ''; return n <= 2 ? 'fs-s' : n === 3 ? '' : n <= 5 ? 'fs-l' : 'fs-xl'; }
  if (/^(xx?-small|small|smaller)$/.test(v)) return 'fs-s';
  if (/^(large|larger)$/.test(v)) return 'fs-l';
  if (/^(x{1,3}-large)$/.test(v)) return 'fs-xl';
  const m = /^([\d.]+)(px|em|rem|pt)?$/.exec(v); if (!m) return '';
  let px = parseFloat(m[1]); if (m[2] === 'em' || m[2] === 'rem') px *= 15; if (m[2] === 'pt') px *= 4 / 3;
  return px <= 13.5 ? 'fs-s' : px < 17 ? '' : px < 22 ? 'fs-l' : 'fs-xl';
}
function decodeEnt(t) {
  return String(t).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|#39);/gi, (all, e) => {
    const l = e.toLowerCase();
    if (l === 'amp') return '&'; if (l === 'lt') return '<'; if (l === 'gt') return '>'; if (l === 'quot') return '"'; if (l === 'apos' || l === '#39') return "'"; if (l === 'nbsp') return ' ';
    const n = l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
    return n > 0 && n < 0x110000 && !(n >= 0xD800 && n <= 0xDFFF) ? String.fromCodePoint(n) : '';
  });
}
function cleanRich(input, maxLen) {
  const src = String(input || '').slice(0, 60000);
  const out = []; const stack = []; let text = ''; let skip = 0;
  const SIMPLE = { b: 'b', strong: 'b', i: 'i', em: 'i', u: 'u', ins: 'u', s: 's', strike: 's', del: 's' };
  const BLOCK = { p: 1, div: 1, li: 1, h1: 1, h2: 1, h3: 1, h4: 1, blockquote: 1 };
  const DROP = /^(script|style|iframe|object|embed|noscript|template|head|title|svg|math|textarea|select)$/;
  const attr = (a, name) => { const m = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i').exec(a); return m ? decodeEnt(m[2] != null ? m[2] : m[3] != null ? m[3] : m[4]) : null; };
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+)|</g; let m;
  const openBlock = () => stack.filter((x) => x.block).length;
  while ((m = re.exec(src))) {
    if (m[0].startsWith('<!--')) continue;
    if (m[4] != null || m[0] === '<') {
      if (skip) continue;
      const t = decodeEnt(m[4] != null ? m[4] : '<');
      out.push(esc(t)); text += t; continue;
    }
    const close = m[1] === '/'; const tag = m[2].toLowerCase(); const a = m[3] || '';
    if (DROP.test(tag)) { if (!/\/\s*$/.test(a)) skip += close ? -1 : 1; if (skip < 0) skip = 0; continue; }
    if (skip) continue;
    if (tag === 'br') { out.push('<br>'); text += '\n'; continue; }
    if (!close) {
      const outs = [];
      if (BLOCK[tag]) { if (stack.length > 40) continue; if (openBlock()) { /* 블록 안 블록 → 줄바꿈만 */ } else outs.push('p'); }
      if (SIMPLE[tag]) outs.push(SIMPLE[tag]);
      if (tag === 'font') { const sz = richSize(attr(a, 'size'), true); if (sz) outs.push('span.' + sz); const col = richColor(attr(a, 'color')); if (col) outs.push('span.' + col); }
      if (tag === 'span' || tag === 'font' || BLOCK[tag] || SIMPLE[tag]) {
        const cls = String(attr(a, 'class') || '').split(/\s+/).filter((c) => RICH_CLASS.test(c));
        for (const c of cls) outs.push('span.' + c);
        const st = String(attr(a, 'style') || '');
        const get = (k) => { const x = new RegExp('(?:^|;)\\s*' + k + '\\s*:\\s*([^;]+)', 'i').exec(st); return x ? x[1].trim() : ''; };
        const fw = get('font-weight'); if (/bold|[6-9]00/.test(fw) && !outs.includes('b')) outs.push('b');
        if (/italic/i.test(get('font-style')) && !outs.includes('i')) outs.push('i');
        const td = get('text-decoration') + ' ' + get('text-decoration-line');
        if (/underline/i.test(td) && !outs.includes('u')) outs.push('u');
        if (/line-through/i.test(td) && !outs.includes('s')) outs.push('s');
        const col = richColor(get('color')); if (col && !outs.includes('span.' + col)) outs.push('span.' + col);
        const sz = richSize(get('font-size'), false); if (sz && !outs.includes('span.' + sz)) outs.push('span.' + sz);
      }
      if (stack.length > 60) continue;
      for (const o of outs) out.push(o.startsWith('span.') ? '<span class="' + o.slice(5) + '">' : '<' + o + '>');
      stack.push({ tag, outs, block: outs.includes('p') });
      if (BLOCK[tag] && !outs.includes('p') && text && !text.endsWith('\n')) { out.push('<br>'); text += '\n'; }
    } else {
      let k = stack.length - 1; while (k >= 0 && stack[k].tag !== tag) k--;
      if (k < 0) continue;
      while (stack.length > k) {
        const x = stack.pop();
        for (const o of x.outs.slice().reverse()) out.push(o.startsWith('span.') ? '</span>' : '</' + o + '>');
        if (x.block && !text.endsWith('\n')) text += '\n';
      }
    }
  }
  while (stack.length) { const x = stack.pop(); for (const o of x.outs.slice().reverse()) out.push(o.startsWith('span.') ? '</span>' : '</' + o + '>'); }
  let html = out.join('').replace(/<(b|i|u|s|span class="[^"]*")><\/(b|i|u|s|span)>/g, '');
  text = text.replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const lim = maxLen || 2000;
  if (text.length > lim) return { html: '', text: text.slice(0, lim), tooLong: true };
  if (!/<(b|i|u|s|span)\b/.test(html)) html = '';   // 꾸밈이 하나도 없으면 그냥 글자로 저장
  return { html, text };
}

module.exports = { maskEmail, cleanRich, tagKey, tagWord, parseTags, hashSpans, setKnown, renderBody, esc, digits, normPhone, maskPhone, maskName, checkNick, timeAgo, ymd, nearlySame };
