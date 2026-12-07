// 백업 창고(Railway 저장 버킷)로 /data 를 복사해 두는 일 — v33.6 (2026-12-05, 사장님 「백업창고」)
//
//  - 볼륨(/data)이 망가져도 회원·글·사진·방주 백업을 되살릴 수 있게, 6시간마다 바뀐 파일만 버킷에 올린다
//  - 버킷 변수가 없으면 아무것도 하지 않는다 (꺼짐)
//      BACKUP_BUCKET / BACKUP_ACCESS_KEY_ID / BACKUP_SECRET_ACCESS_KEY / BACKUP_ENDPOINT / BACKUP_REGION
//      (Railway 버킷을 서비스에 바로 연결해 BUCKET / ACCESS_KEY_ID / SECRET_ACCESS_KEY / ENDPOINT / REGION 으로 들어와도 됨)
//  - 쓰고 있는 데이터베이스 파일(club.db, -wal, -shm)은 올리지 않는다. 대신 클럽이 매일 만드는 사본(club/backups/club-날짜.db)을 올린다
//  - 버킷 안 위치: <BACKUP_PREFIX 기본 haworthia-ark>/<볼륨 안 경로>  (예: haworthia-ark/club/photos/ab12….jpg)
//  - 지운 파일은 버킷에서 지우지 않는다 (실수로 지운 것도 되살릴 수 있게)
//  - 외부 라이브러리 없이 S3 서명(AWS Signature V4)을 직접 만든다 → package.json 을 건드리지 않음
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function cfgFromEnv(env = process.env) {
  const g = (k) => env['BACKUP_' + k] || env[k] || '';
  const c = {
    bucket: g('BUCKET'), key: g('ACCESS_KEY_ID'), secret: g('SECRET_ACCESS_KEY'),
    endpoint: String(g('ENDPOINT')).replace(/\/+$/, ''), region: g('REGION') || 'auto',
    prefix: String(env.BACKUP_PREFIX || 'haworthia-ark').replace(/^\/+|\/+$/g, ''),
    pathStyle: env.BACKUP_PATH_STYLE === '1',
  };
  c.on = !!(c.bucket && c.key && c.secret && c.endpoint);
  return c;
}

const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
// S3 경로 인코딩: 글자·숫자·-_.~ 와 / 만 그대로
const encKey = (k) => k.split('/').map((p) => encodeURIComponent(p).replace(/[!'()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase())).join('/');

// AWS Signature V4 — 헤더 방식. 돌려주는 값: { url, headers }
function signRequest(c, method, objKey, body, extraHeaders = {}, now = new Date()) {
  const ep = new URL(c.endpoint);
  const host = c.pathStyle ? ep.host : `${c.bucket}.${ep.host}`;
  const uriPath = (c.pathStyle ? `/${c.bucket}/` : '/') + encKey(objKey);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');   // 20261205T091500Z
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256hex(body || '');
  const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  for (const [k, v] of Object.entries(extraHeaders)) headers[k.toLowerCase()] = String(v);
  const names = Object.keys(headers).sort();
  const canonHeaders = names.map((n) => `${n}:${String(headers[n]).trim()}\n`).join('');
  const signedHeaders = names.join(';');
  const canonReq = [method, uriPath, '', canonHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${c.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonReq)].join('\n');
  const kDate = hmac('AWS4' + c.secret, day), kReg = hmac(kDate, c.region), kSvc = hmac(kReg, 's3'), kSig = hmac(kSvc, 'aws4_request');
  const sig = crypto.createHmac('sha256', kSig).update(toSign).digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${c.key}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
  const out = { ...headers }; delete out.host;   // fetch 가 host 를 직접 넣는다
  return { url: `${ep.protocol}//${host}${uriPath}`, headers: out };
}

async function putObject(c, objKey, body, contentType) {
  const { url, headers } = signRequest(c, 'PUT', objKey, body, contentType ? { 'content-type': contentType } : {});
  const r = await fetch(url, { method: 'PUT', headers, body });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`버킷 저장 실패 ${r.status} ${t.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
}

const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json', '.db': 'application/vnd.sqlite3' };
const SKIP = (rel) => /(^|\/)lost\+found(\/|$)/.test(rel) || /(^|\/)club\.db(-wal|-shm|-journal)?$/.test(rel) || rel === 'bucket-sync.json' || /\.tmp$/.test(rel);

function walk(root, rel = '', out = []) {
  let ents = [];
  try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (e) { return out; }
  for (const e of ents) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (SKIP(r)) continue;
    if (e.isDirectory()) walk(root, r, out);
    else if (e.isFile()) out.push(r);
  }
  return out;
}

function makeBucketBackup({ dataDir, alert = null, log = console, env = process.env }) {
  const c = cfgFromEnv(env);
  const MAN = path.join(dataDir, 'bucket-sync.json');
  let man = { files: {}, last: null };
  try { man = JSON.parse(fs.readFileSync(MAN, 'utf8')); if (!man.files) man.files = {}; } catch (e) { /* 처음 */ }
  let running = false;
  const save = () => { try { fs.writeFileSync(MAN + '.tmp', JSON.stringify(man)); fs.renameSync(MAN + '.tmp', MAN); } catch (e) { log.warn('[백업 창고] 기록 저장 실패:', e.message); } };

  async function runOnce({ max = 3000 } = {}) {
    if (!c.on || running) return { skipped: !c.on ? 'off' : 'running' };
    running = true;
    const started = Date.now();
    let up = 0, bytes = 0, fail = 0, lastErr = '';
    try {
      const list = walk(dataDir);
      const todo = [];
      for (const rel of list) {
        let st; try { st = fs.statSync(path.join(dataDir, rel)); } catch (e) { continue; }
        const sig = st.size + ':' + Math.floor(st.mtimeMs);
        if (man.files[rel] !== sig) todo.push({ rel, sig, size: st.size });
      }
      // 작은 데이터 파일(백업 사본·json)을 먼저, 사진은 그다음
      todo.sort((a, b) => (/\.(db|json)$/.test(b.rel) - /\.(db|json)$/.test(a.rel)) || a.size - b.size);
      const batch = todo.slice(0, max);
      let i = 0;
      const worker = async () => {
        while (i < batch.length) {
          const f = batch[i++];
          try {
            const body = fs.readFileSync(path.join(dataDir, f.rel));
            await putObject(c, `${c.prefix}/${f.rel}`, body, TYPES[path.extname(f.rel).toLowerCase()] || 'application/octet-stream');
            man.files[f.rel] = f.sig; up++; bytes += f.size;
            if (up % 50 === 0) save();
          } catch (e) { fail++; lastErr = e.message; }
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      man.last = { at: Date.now(), ms: Date.now() - started, up, bytes, fail, left: todo.length - batch.length + fail, total: Object.keys(man.files).length, err: lastErr };
      if (!fail) man.lastOk = man.last.at;
      save();
      if (up || fail) log.log(`☁ 백업 창고: ${up}개 올림 (${(bytes / 1e6).toFixed(1)}MB)${fail ? ` · 실패 ${fail}개: ${lastErr}` : ''}`);
      // 하루 넘게 한 번도 성공 못 하면 사장님께 문자 (하루 한 번만)
      const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
      if (fail && alert && (!man.lastOk || Date.now() - man.lastOk > 24 * 3600e3) && man.alertDay !== today) {
        man.alertDay = today; save();
        alert(`[하월시아] 백업 창고 복사가 하루 넘게 실패하고 있습니다\n${lastErr.slice(0, 80)}`);
      }
      return man.last;
    } finally { running = false; }
  }

  function status() {
    return { on: c.on, bucket: c.on ? c.bucket : '', last: man.last || null, lastOk: man.lastOk || null, files: Object.keys(man.files).length };
  }

  function start({ firstDelayMs = 10 * 60 * 1000, everyMs = 6 * 3600 * 1000 } = {}) {
    if (!c.on) { log.log('☁ 백업 창고: 꺼짐 (버킷 변수 없음)'); return; }
    log.log(`☁ 백업 창고: 켜짐 (${c.bucket}/${c.prefix})`);
    setTimeout(() => runOnce().catch((e) => log.warn('[백업 창고]', e.message)), firstDelayMs).unref();
    setInterval(() => runOnce().catch((e) => log.warn('[백업 창고]', e.message)), everyMs).unref();
  }

  return { runOnce, status, start, cfg: c };
}

module.exports = { makeBucketBackup, signRequest, cfgFromEnv };
