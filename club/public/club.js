// 하월시아 클럽 — 화면 동작 (좋아요·댓글·사진 올리기·# 자동완성·로그인·운영자)
(function () {
  var B = document.documentElement.getAttribute('data-b') || '';
  var LOGGED = document.documentElement.getAttribute('data-me') === '1';

  // 화면 언어 (서버가 window.CLUB_I18N 에 번역을 넣어 줌. 없으면 한국어 그대로)
  var I18 = window.CLUB_I18N || {};
  function L(s, v) { var o = I18[s] || s; if (v) o = o.replace(/\{(\w+)\}/g, function (m, k) { return v[k] !== undefined ? v[k] : m; }); return o; }
  function $(s, el) { return (el || document).querySelector(s); }
  function $$(s, el) { return Array.prototype.slice.call((el || document).querySelectorAll(s)); }
  function toast(msg) {
    var t = $('#toast'); if (!t) return;
    t.textContent = msg; t.classList.add('on');
    clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove('on'); }, 2600);
  }
  window.clubToast = toast;
  function api0(url, body) {
    return fetch(B + url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}), credentials: 'same-origin',
    }).then(function (r) { return r.json().catch(function () { return { ok: false, error: L('서버 응답 오류') }; }); });
  }
  // v33.6 이용약관: 서버가 「동의가 필요합니다」(need:'terms')라고 하면 동의 창을 띄우고, 동의하면 같은 요청을 다시 보낸다
  var termsBusy = null;
  function termsGate() {
    if (termsBusy) return termsBusy;
    termsBusy = new Promise(function (done) {
      var bg = document.createElement('div'); bg.className = 'tgate';
      bg.innerHTML = '<div class="tbox"><h3></h3><p></p><a target="_blank"></a><div class="tbtns"><button type="button" class="btn line s tno"></button><button type="button" class="btn gold s tyes"></button></div></div>';
      bg.querySelector('h3').textContent = L('이용약관 동의');
      bg.querySelector('p').textContent = L('게시물과 댓글을 등록하려면 이용약관에 동의해 주세요. 다른 사람의 사진·욕설·광고·불법 게시물은 올릴 수 없으며, 위반 시 삭제·이용 제한될 수 있습니다.');
      var a = bg.querySelector('a'); a.href = B + '/terms'; a.textContent = L('이용약관 보기');
      bg.querySelector('.tno').textContent = L('취소'); bg.querySelector('.tyes').textContent = L('동의합니다');
      function close(ok) { bg.remove(); termsBusy = null; done(ok); }
      bg.querySelector('.tno').onclick = function () { close(false); };
      bg.querySelector('.tyes').onclick = function () {
        api0('/api/terms/agree').then(function (r) { if (r.ok) close(true); else { toast(r.error || L('실패했습니다.')); close(false); } });
      };
      document.body.appendChild(bg);
    });
    return termsBusy;
  }
  window.clubTermsGate = termsGate;
  // v37.14 흐린 사진 경고 — canGo=false 면 「다시 고르기」만
  function blurAsk(nums, canGo) {
    return new Promise(function (done) {
      var bg = document.createElement('div'); bg.className = 'tgate';
      bg.innerHTML = '<div class="tbox"><h3></h3><p></p><div class="tbtns"></div></div>';
      bg.querySelector('h3').textContent = '📷 ' + L('초점이 맞지 않은 것 같습니다');
      bg.querySelector('p').textContent = canGo ? L('{n}번 사진이 흐리거나 작습니다. 올릴 수는 있지만, 이벤트 점수는 운영자가 확인한 뒤에 들어갑니다.', { n: nums.join(', ') })
        : L('{n}번 사진이 많이 흐립니다. 잎 무늬가 보이도록 다시 찍어 주세요.', { n: nums.join(', ') });
      var bx = bg.querySelector('.tbtns');
      function close(ok) { bg.remove(); done(ok); }
      if (canGo) { var g = document.createElement('button'); g.type = 'button'; g.className = 'btn line s'; g.textContent = L('그래도 올리기'); g.onclick = function () { close(true); }; bx.appendChild(g); }
      var a = document.createElement('button'); a.type = 'button'; a.className = 'btn gold s'; a.textContent = L('다시 고르기'); a.onclick = function () { close(false); }; bx.appendChild(a);
      document.body.appendChild(bg);
    });
  }
  function api(url, body) {
    return api0(url, body).then(function (r) {
      if (r && r.need === 'terms') return termsGate().then(function (ok) { return ok ? api0(url, body) : r; });
      return r;
    });
  }
  window.clubApi = api;
  // v37.14 사진 선명도: 긴 쪽 640px 로 줄여 4×4 칸 → 두 번째로 선명한 칸의 라플라시안 표준편차 (서버 index.js BLUR 주석 참고)
  function clubSharp(img) {
    var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height; if (!w || !h) return null;
    var sc = Math.min(1, 640 / Math.max(w, h)), W = Math.max(16, Math.round(w * sc)), H = Math.max(16, Math.round(h * sc));
    var c = document.createElement('canvas'); c.width = W; c.height = H;
    var x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0, W, H);
    var d = x.getImageData(0, 0, W, H).data, n = W * H, g = new Float32Array(n), i, j;
    for (i = 0, j = 0; i < n; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
    var s = new Float64Array(16), q2 = new Float64Array(16), k = new Float64Array(16);
    for (var y = 1; y < H - 1; y++) {
      var ty = Math.min(3, (y * 4 / H) | 0) * 4, row = y * W;
      for (var xx = 1; xx < W - 1; xx++) { var p = row + xx, v = g[p - 1] + g[p + 1] + g[p - W] + g[p + W] - 4 * g[p], t = ty + Math.min(3, (xx * 4 / W) | 0); s[t] += v; q2[t] += v * v; k[t]++; }
    }
    var vs = []; for (var t2 = 0; t2 < 16; t2++) if (k[t2]) { var m = s[t2] / k[t2]; vs.push(q2[t2] / k[t2] - m * m); }
    vs.sort(function (a, b) { return b - a; });
    return Math.round(Math.sqrt(Math.max(0, vs[1] != null ? vs[1] : (vs[0] || 0))) * 10) / 10;
  }
  window.clubSharp = clubSharp;
  function sharpOfBlob(blob) {
    var p = window.createImageBitmap ? createImageBitmap(blob) : new Promise(function (ok, no) { var im = new Image(); im.onload = function () { ok(im); }; im.onerror = no; im.src = URL.createObjectURL(blob); });
    return p.then(function (im) { var v = clubSharp(im); if (im.close) im.close(); return v; }).catch(function () { return null; });
  }
  function needLogin() {
    if (LOGGED) return false;
    location.href = B + '/login?next=' + encodeURIComponent(location.pathname + location.search);
    return true;
  }

  // ---- 사진 넘기기: 점 + PC 화살표 ----
  function bindStrips(root) {
    $$('.ph .strip', root).forEach(function (st) {
      if (st._b) return; st._b = 1;
      var ph = st.closest('.ph');
      var dots = $$('.dots i', ph);
      var n = dots.length;
      if (n < 2) return;
      var tgt = null, tgtT = 0;   // 부드럽게 넘어가는 중에 또 누르면 목표 장 기준으로 계산
      function cur() { return Math.max(0, Math.min(n - 1, Math.round(st.scrollLeft / (st.clientWidth || 1)))); }
      function here() { return tgt !== null ? tgt : cur(); }
      function go(i) {
        i = Math.max(0, Math.min(n - 1, i));
        tgt = i; clearTimeout(tgtT); tgtT = setTimeout(function () { tgt = null; }, 700);
        st.scrollTo({ left: i * st.clientWidth, behavior: 'smooth' });
      }
      var prev = document.createElement('button');
      prev.type = 'button'; prev.className = 'pnav prev'; prev.textContent = '‹';
      prev.setAttribute('aria-label', L('이전 사진'));
      var next = document.createElement('button');
      next.type = 'button'; next.className = 'pnav next'; next.textContent = '›';
      next.setAttribute('aria-label', L('다음 사진'));
      ph.appendChild(prev); ph.appendChild(next);
      function mark() {
        var i = cur();
        dots.forEach(function (d, j) { d.classList.toggle('on', j === i); });
        prev.classList.toggle('off', i === 0);
        next.classList.toggle('off', i === n - 1);
      }
      prev.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); go(here() - 1); });
      next.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); go(here() + 1); });
      dots.forEach(function (d, j) {
        d.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); go(j); });
      });
      st.addEventListener('scroll', mark, { passive: true });
      mark();
    });
  }

  // ---- 좋아요 ----
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-like]');
    if (!b) return;
    e.preventDefault();
    if (needLogin()) return;
    var id = b.getAttribute('data-like');
    api('/api/posts/' + id + '/like').then(function (r) {
      if (!r.ok) return toast(r.error);
      $$('[data-like="' + id + '"]').forEach(function (x) {
        x.classList.toggle('liked', r.liked);
        var h = $('.heart', x); if (h) h.textContent = r.liked ? '♥' : '♡';
        var n = $('.n', x); if (n) n.textContent = r.n;
        if (r.liked) { x.classList.add('pop'); setTimeout(function () { x.classList.remove('pop'); }, 220); }
      });
    });
  });
  // v37.8 댓글 좋아요
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-clike]');
    if (!b) return;
    e.preventDefault();
    if (needLogin()) return;
    if (b.disabled) return; b.disabled = true;
    api('/api/comments/' + b.getAttribute('data-clike') + '/like').then(function (r) {
      b.disabled = false;
      if (!r.ok) return toast(r.error);
      b.classList.toggle('on', r.liked);
      $('.h', b).textContent = r.liked ? '♥' : '♡';
      $('.n', b).textContent = r.n || '';
      if (r.liked) { b.classList.add('pop'); setTimeout(function () { b.classList.remove('pop'); }, 220); }
    });
  });
  // 사진 두 번 누르면 좋아요
  document.addEventListener('dblclick', function (e) {
    var ph = e.target.closest('.ph[data-post]');
    if (!ph || e.target.closest('.pnav, .dots')) return;
    var b = $('[data-like="' + ph.getAttribute('data-post') + '"]');
    if (b && !b.classList.contains('liked')) b.click();
  });

  // ---- 공유 ----
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-share]');
    if (!b) return;
    e.preventDefault();
    var url = location.origin + b.getAttribute('data-share');
    if (navigator.share) navigator.share({ title: '하월시아 클럽', url: url }).catch(function () {});
    else if (navigator.clipboard) navigator.clipboard.writeText(url).then(function () { toast(L('주소를 복사했습니다.')); });
  });

  // ---- … 메뉴 ----
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-menu]');
    if (b) {
      e.preventDefault();
      var sh = $('#sheet-' + b.getAttribute('data-menu'));
      if (sh) sh.classList.add('on');
      return;
    }
    if (e.target.classList && e.target.classList.contains('sheet')) e.target.classList.remove('on');
    var c = e.target.closest('[data-close]');
    if (c) { var s = c.closest('.sheet'); if (s) s.classList.remove('on'); }
  });

  // ---- 회원 탈퇴 (「탈퇴」라고 적어야 버튼이 동작) ----
  var lb = $('#leavebtn');
  if (lb) lb.onclick = function () {
    var v = ($('#leaveconfirm').value || '').trim(), er = $('#leaveerr');
    if (v !== '탈퇴' && v !== L('탈퇴')) { er.textContent = L('확인란에 「탈퇴」를 입력해 주세요.'); er.style.display = 'block'; return; }
    if (!confirm(L('정말 탈퇴하시겠습니까? 삭제된 정보는 복구할 수 없습니다.'))) return;
    lb.disabled = true;
    api('/api/me/leave', { confirm: '탈퇴' }).then(function (r) {
      lb.disabled = false;
      if (!r.ok) { er.textContent = r.error || L('실패했습니다.'); er.style.display = 'block'; return; }
      location.href = B + '/bye';
    });
  };
  // ---- 운영자 설정 폼 (data-api="주소" data-extra='{"action":"save"}') → 저장 후 새로고침 ----
  $$('form[data-api]').forEach(function (f) {
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var body = {}; try { body = JSON.parse(f.getAttribute('data-extra') || '{}'); } catch (x) {}
      new FormData(f).forEach(function (v, k) { body[k] = v; });
      var bt = f.querySelector('[type=submit]'); if (bt) bt.disabled = true;
      api(f.getAttribute('data-api'), body).then(function (r) {
        if (bt) bt.disabled = false;
        if (!r.ok) return toast(r.error || L('실패했습니다.'));
        toast('저장되었습니다.'); setTimeout(function () { location.reload(); }, 400);
      });
    });
  });
  // ---- 일반 동작 버튼 (data-act="주소" data-body='{"a":1}' data-confirm="…" data-go="이동할 곳") ----
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-act]');
    if (!b) return;
    e.preventDefault();
    if (b.hasAttribute('data-login') && needLogin()) return;
    var cf = b.getAttribute('data-confirm');
    if (cf && !confirm(cf)) return;
    var body = {};
    try { body = JSON.parse(b.getAttribute('data-body') || '{}'); } catch (x) {}
    var ask = b.getAttribute('data-prompt');
    if (ask) { var v = prompt(ask, b.getAttribute('data-prompt-value') || ''); if (v === null) return; body[b.getAttribute('data-prompt-key') || 'value'] = v; }
    b.disabled = true;
    api(b.getAttribute('data-act'), body).then(function (r) {
      b.disabled = false;
      if (!r.ok) return toast(r.error || L('실패했습니다.'));
      if (b.getAttribute('data-done')) toast(b.getAttribute('data-done'));
      var go = b.getAttribute('data-go');
      if (go === 'reload') setTimeout(function () { location.reload(); }, 350);
      else if (go === 'back') setTimeout(function () { history.length > 1 ? history.back() : (location.href = B + '/'); }, 350);
      else if (go) setTimeout(function () { location.href = go.indexOf('/') === 0 ? B + go : go; }, 350);
      else if (r.url) setTimeout(function () { location.href = r.url; }, 350);
    });
  });

  // ---- 댓글 ----
  // v36.0 프로필 아이콘 사진: 가운데 정사각으로 잘라 320px JPEG 로 보냄
  var avf = $('#avfile');
  if (avf) avf.addEventListener('change', function () {
    var f = avf.files && avf.files[0]; if (!f) return;
    var img = new Image(), url = URL.createObjectURL(f);
    img.onload = function () {
      var s = Math.min(img.naturalWidth, img.naturalHeight), N = 320, cv = document.createElement('canvas'); cv.width = N; cv.height = N;
      var cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, N, N);
      cx.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, N, N);
      URL.revokeObjectURL(url);
      cv.toBlob(function (bl) {
        var fd = new FormData(); fd.append('f', bl, 'avatar.jpg');
        toast(L('올리는 중…'));
        fetch(B + '/api/me/avatar', { method: 'POST', body: fd, credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (r) {
          if (!r.ok) return toast(r.error || L('실패했습니다.'));
          location.reload();
        }).catch(function () { toast(L('인터넷 연결을 확인해 주세요.')); });
      }, 'image/jpeg', 0.88);
    };
    img.onerror = function () { toast(L('사진을 열 수 없습니다.')); };
    img.src = url;
  });

  var cf = $('#cform');
  var cta = cf ? $('textarea', cf) : null;
  if (cf && !LOGGED) cta.addEventListener('click', needLogin);
  // v36.0 대댓글: 「답글」 → 아래 칸이 그 댓글에 다는 답글로 (✕ 로 취소)
  var replyTo = 0;
  function setReply(id, nick) {
    replyTo = id || 0; var rb = $('#rbar'); if (!rb) return;
    rb.hidden = !replyTo; $('#rbarnick').textContent = nick || '';
    if (replyTo) { if (document.documentElement.classList.contains('cs-on')) cta.focus({ preventScroll: true }); else { cta.focus(); cf.scrollIntoView({ block: 'center', behavior: 'smooth' }); } }
  }
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-reply]'); if (!b) return;
    if (needLogin()) return;
    setReply(parseInt(b.getAttribute('data-reply'), 10), b.getAttribute('data-nick'));
  });
  if ($('#rbarx')) $('#rbarx').addEventListener('click', function () { setReply(0); });
  // v36.0 댓글 칸 여러 줄: 글자만큼 늘어남 · PC 는 Enter 등록 / Shift+Enter 줄바꿈 · 폰은 줄바꿈 키 = 줄바꿈 (등록 버튼으로)
  function grow() { cta.style.height = 'auto'; cta.style.height = Math.min(cta.scrollHeight, 160) + 'px'; }
  var TOUCH = window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
  if (cta) {
    cta.addEventListener('input', grow);
    cta.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || TOUCH) return;
      e.preventDefault(); if (cf.requestSubmit) cf.requestSubmit(); else cf.dispatchEvent(new Event('submit', { cancelable: true }));
    });
  }
  // v36.2 내 댓글 고치기: 「수정」 → 그 자리에서 여러 줄 칸 · PC 는 Enter 저장 / Shift+Enter 줄바꿈 · Esc 취소
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-cedit]'); if (!b) return;
    var row = b.closest('.cmt'); if (!row || row.querySelector('.cedbox')) return;
    var raw = row.querySelector('.craw'), shown = row.querySelector('.cbody'); if (!raw || !shown) return;
    var box = document.createElement('div'); box.className = 'cedbox';
    box.innerHTML = '<textarea rows="2"></textarea><div class="cedbtn"><button type="button" class="cancel">' + L('취소') + '</button><button type="button" class="save">' + L('저장') + '</button></div>';
    var ta = box.querySelector('textarea'); ta.value = raw.value;
    shown.hidden = true; shown.parentNode.insertBefore(box, shown.nextSibling);
    function fit() { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 320) + 'px'; }
    fit(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
    function close() { box.remove(); shown.hidden = false; }
    function save() {
      var v = ta.value.replace(/\n{3,}/g, '\n\n').trim(); if (!v) return toast(L('댓글을 입력해 주세요.'));
      var sb = box.querySelector('.save'); if (sb.disabled) return; sb.disabled = true;
      api('/api/comments/' + b.getAttribute('data-cedit') + '/edit', { body: v }).then(function (r) {
        sb.disabled = false;
        if (!r.ok) return toast(r.error || L('실패했습니다.'));
        hashReload('#c' + r.id);
      });
    }
    ta.addEventListener('input', fit);
    ta.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { ev.preventDefault(); return close(); }
      if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing || ev.keyCode === 229 || TOUCH) return;
      ev.preventDefault(); save();
    });
    box.querySelector('.cancel').addEventListener('click', close);
    box.querySelector('.save').addEventListener('click', save);
  });
  if (cf) cf.addEventListener('submit', function (e) {
    e.preventDefault();
    if (needLogin()) return;
    var v = cta.value.replace(/\n{3,}/g, '\n\n').trim();
    if (!v) return;
    var btn = $('button', cf); if (btn.disabled) return; btn.disabled = true;
    var body = { body: v }; if (replyTo) body.parent_id = replyTo;
    api('/api/posts/' + cf.getAttribute('data-post') + '/comments', body).then(function (r) {
      btn.disabled = false;
      if (!r.ok) return toast(r.error);
      hashReload(r.id ? '#c' + r.id : '');
    });
  });
  // v37.13 새로고침 전에 #c123 을 붙이되 주소 기록은 늘리지 않음 (전에는 location.hash → 뒤로 가기를 한 번 더 눌러야 했음)
  function hashReload(h) {
    try { history.replaceState(history.state, '', location.pathname + location.search + (h || '')); } catch (e) { location.hash = h || ''; }
    location.reload();
  }

  // ---- v37.13 (사장님 12-18 「B + D」) 폰: 사진을 보면서 댓글 보기 — 댓글 칸이 아래에서 올라오는 창이 됨 ----
  //  · 🖼 단추 · 사진 아래 💬 · 목록의 💬 로 들어오면(#cmts) 열림 → 사진은 위에 그대로, 옆으로 넘기기도 됨
  //  · 손잡이를 끌어 높이 조절 · 아래로 끌거나 ✕ · 폰 뒤로 가기 = 닫기 · 댓글을 달고 새로고침돼도 창 유지
  //  · 넓은 화면(960px 이상)은 CSS 로 왼쪽 사진 · 오른쪽 댓글 (이 창은 안 씀)
  (function () {
    var cs = $('#cmts'); if (!cs || !cs.hasAttribute('data-ph')) return;
    var H = document.documentElement, pid = cs.getAttribute('data-ph'), KEY = 'clubcs:' + pid;
    var MQ = window.matchMedia ? window.matchMedia('(max-width: 959px)') : { matches: false };
    var list = $('.cmts', cs), hd = $('#cshd'), spacer = null;
    function on() { return H.classList.contains('cs-on'); }
    function topH() { var t = $('.top'); return t ? t.getBoundingClientRect().height : 56; }
    function maxH() { return window.innerHeight - topH() - 24; }
    function setH(h) { h = Math.max(window.innerHeight * 0.25, Math.min(h, maxH())); cs.style.setProperty('--cs-h', Math.round(h) + 'px'); }
    function kb() {
      var v = window.visualViewport, k = v ? Math.max(0, window.innerHeight - v.height - v.offsetTop) : 0;
      cs.style.setProperty('--cs-kb', Math.round(k) + 'px');
    }
    function toHash() {
      var m = /^#c(\d+)$/.exec(location.hash), el = m && document.getElementById('c' + m[1]);
      if (el && list) list.scrollTop = Math.max(0, el.offsetTop - list.offsetTop - 8);
    }
    function open() {
      if (!MQ.matches || on()) return;
      // 댓글 칸이 화면 밖 창으로 빠지면 글 길이가 줄어 화면이 튐 → 같은 높이의 빈칸을 남겨 둠
      if (!spacer) { spacer = document.createElement('div'); spacer.className = 'cs-spacer'; }
      spacer.style.height = cs.offsetHeight + 'px'; cs.parentNode.insertBefore(spacer, cs.nextSibling);
      var p = document.querySelector('#post-' + pid + ' .ph'), vh = window.innerHeight, h = vh * 0.6;
      if (p) {
        window.scrollTo({ top: Math.max(0, p.getBoundingClientRect().top + window.pageYOffset - topH()), behavior: 'instant' });
        h = vh - p.getBoundingClientRect().bottom;   // 사진 바로 아래부터
      }
      setH(Math.max(vh * 0.38, Math.min(h, vh * 0.8))); kb();
      H.classList.add('cs-on');
      try { sessionStorage.setItem(KEY, String(Date.now())); } catch (e) {}
      if (!(history.state && history.state.cs)) { try { history.pushState({ cs: 1 }, ''); } catch (e) {} }
      requestAnimationFrame(toHash);
    }
    function close(viaBack) {
      if (!on()) return;
      H.classList.remove('cs-on');
      if (spacer && spacer.parentNode) spacer.parentNode.removeChild(spacer);
      try { sessionStorage.removeItem(KEY); } catch (e) {}
      if (!viaBack && history.state && history.state.cs) history.back();
    }
    window.addEventListener('popstate', function () { if (on()) close(true); });
    window.addEventListener('hashchange', function () { if (location.hash === '#cmts') open(); });
    if ($('#csgo')) $('#csgo').addEventListener('click', open);
    if ($('#csx')) $('#csx').addEventListener('click', function () { close(); });
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('#post-' + pid + ' .acts a');
      if (!a || !/#cmts$/.test(a.getAttribute('href') || '') || !MQ.matches) return;
      e.preventDefault(); open();
    });
    // 손잡이 끌기: 위로 = 크게 · 아래로 = 작게 · 많이 내리면 닫힘
    var dy = 0, dh = 0, dragging = false;
    hd.addEventListener('pointerdown', function (e) {
      if (!on() || (e.target.closest && e.target.closest('button'))) return;
      dragging = true; dy = e.clientY; dh = cs.getBoundingClientRect().height; cs.classList.add('drag');
      try { hd.setPointerCapture(e.pointerId); } catch (x) {}
    });
    hd.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      cs.style.setProperty('--cs-h', Math.round(Math.max(60, Math.min(dh + dy - e.clientY, maxH()))) + 'px');
    });
    function endDrag() {
      if (!dragging) return; dragging = false; cs.classList.remove('drag');
      var h = cs.getBoundingClientRect().height;
      if (h < window.innerHeight * 0.22) close(); else setH(h);
    }
    hd.addEventListener('pointerup', endDrag); hd.addEventListener('pointercancel', endDrag);
    if (window.visualViewport) { visualViewport.addEventListener('resize', kb); visualViewport.addEventListener('scroll', kb); }
    window.addEventListener('resize', function () { if (on()) setH(cs.getBoundingClientRect().height); });
    if (MQ.addEventListener) MQ.addEventListener('change', function () { if (!MQ.matches) close(); });
    // 다시 열기: 댓글을 달고 새로고침됐을 때(같은 주소 기록) · 목록의 💬 로 들어왔을 때
    var t = 0; try { t = +sessionStorage.getItem(KEY) || 0; } catch (e) {}
    if ((t && Date.now() - t < 30 * 60 * 1000 && history.state && history.state.cs) || location.hash === '#cmts') open();
  })();

  // ---- 사진 벽돌판: 짧은 줄에 차례로 넣기 (사진 비율을 미리 알아서 화면이 덜 흔들림) ----
  function masonry(el) {
    if (el._m) return;
    var n = window.innerWidth >= 700 ? 3 : 2;
    var pins = $$('.pin', el);
    el.innerHTML = ''; el.classList.add('mjs');
    var cols = [];
    for (var i = 0; i < n; i++) { var c = document.createElement('div'); c.className = 'mcol'; el.appendChild(c); cols.push({ el: c, h: 0 }); }
    el._m = { cols: cols };
    masonryAdd(el, pins);
  }
  function masonryAdd(el, pins) {
    pins.forEach(function (p) {
      var ar = parseFloat(p.getAttribute('data-ar')) || 1;
      var c = el._m.cols.reduce(function (a, b) { return b.h < a.h ? b : a; });
      c.el.appendChild(p); c.h += ar + 0.3;
    });
  }
  $$('.masonry').forEach(masonry);

  // ---- v37.11 태그 검색 (/search) — 치는 동안 후보 · 최근 찾은 태그는 이 폰(localStorage)에만 ----
  (function () {
    var f = document.getElementById('schf'); if (!f) return;
    var inp = document.getElementById('schq'), res = document.getElementById('schres'), none = document.getElementById('schnone');
    var ures = document.getElementById('schures'), uh = document.getElementById('schuh'), th = document.getElementById('schth');   // v37.20 회원
    var home = document.getElementById('schhome'), clr = document.getElementById('schclr');
    var RK = 'clubRecentTags', seq = 0, tm = 0;
    function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function rGet() { try { var a = JSON.parse(localStorage.getItem(RK) || '[]'); return Array.isArray(a) ? a.filter(function (x) { return x && x.k; }) : []; } catch (x) { return []; } }
    function rSet(a) { try { localStorage.setItem(RK, JSON.stringify(a.slice(0, 12))); } catch (x) {} }
    function remember(k, w) { if (!k) return; rSet([{ k: k, w: w || k }].concat(rGet().filter(function (x) { return x.k !== k; }))); }
    function tagUrl(k) { return B + '/t/' + encodeURIComponent(k); }
    function drawRecent() {
      var a = rGet(), box = document.getElementById('schrc');
      document.getElementById('schrecent').hidden = !a.length;
      box.innerHTML = a.map(function (x) { return '<span class="chip rchip"><a href="' + tagUrl(x.k) + '" data-tk="' + esc(x.k) + '" data-tw="' + esc(x.w) + '">#' + esc(x.w) + '</a><button type="button" data-rdel="' + esc(x.k) + '" aria-label="' + esc(L('지우기')) + '">✕</button></span>'; }).join('');
    }
    function show(list, v, us) {
      us = us || [];
      res.innerHTML = list.map(function (x) {
        return '<li><a href="' + tagUrl(x.key) + '" data-tk="' + esc(x.key) + '" data-tw="' + esc(x.word) + '"><b>#' + esc(x.word) + '</b><small>' +
          esc(x.n ? L('{n}장', { n: x.n }) : L('아직 사진 없음')) + '</small></a></li>';
      }).join('');
      ures.innerHTML = us.map(function (u) {   // v37.20 회원 — 누르면 그 온실
        return '<li><a href="' + esc(u.url) + '"><span class="ava' + (u.av ? ' img' : '') + '">' + (u.av ? '<img src="' + esc(u.av) + '" alt="">' : esc(String(u.nick).slice(0, 1))) + '</span><b>' + esc(u.nick) +
          (u.old ? ' <i class="old">' + esc(L('예전: {n}', { n: u.old })) + '</i>' : '') + '</b><small>' + esc(L('글 {n}', { n: u.n })) + (u.tier ? ' · ' + esc(u.tier) : '') + '</small></a></li>';
      }).join('');
      uh.hidden = !us.length; th.hidden = !(us.length && list.length);
      none.hidden = !!list.length || !!us.length || !v;
    }
    function norm(v) { return String(v || '').replace(/^[#＃@＠\s]+/, '').trim(); }
    function run() {
      var v = norm(inp.value), my = ++seq;
      clr.hidden = !inp.value;
      home.hidden = !!v;
      if (!v) { res.innerHTML = ''; ures.innerHTML = ''; uh.hidden = th.hidden = true; none.hidden = true; return; }
      fetch(B + '/api/tags?for=search&q=' + encodeURIComponent(v), { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (r) {
        if (my !== seq) return;   // 늦게 온 옛 결과는 버림
        show((r && r.list) || [], v, (r && r.users) || []);
      }).catch(function () {});
    }
    inp.addEventListener('input', function () { clearTimeout(tm); tm = setTimeout(run, 140); });
    clr.addEventListener('click', function () { inp.value = ''; run(); inp.focus(); });
    f.addEventListener('submit', function (e) {   // 엔터: 똑같은 태그가 있으면 바로 그 화면(최근 찾은 태그에도) · 없으면 비슷한 태그 목록
      e.preventDefault();
      var v = norm(inp.value); if (!v) return;
      var go = function () { location.href = B + '/search?q=' + encodeURIComponent(v); };
      fetch(B + '/api/tags?for=search&q=' + encodeURIComponent(v), { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (r) {
        if (r && !r.exact && r.exactUser) { location.href = r.exactUser; return; }   // v37.20 똑같은 닉네임 → 그 온실
        if (!r || !r.exact) return go();
        var hit = (r.list || []).filter(function (x) { return x.key === r.exact; })[0];
        remember(r.exact, hit ? hit.word : v);
        location.href = tagUrl(r.exact);
      }).catch(go);
    });
    document.addEventListener('click', function (e) {
      var d = e.target.closest('[data-rdel]');
      if (d) { var k = d.getAttribute('data-rdel'); rSet(rGet().filter(function (x) { return x.k !== k; })); drawRecent(); return; }
      var a = e.target.closest('.sch a[data-tk]');
      if (a) remember(a.getAttribute('data-tk'), a.getAttribute('data-tw'));
    });
    document.getElementById('schrclr').addEventListener('click', function () { rSet([]); drawRecent(); });
    drawRecent();
    if (norm(inp.value)) { home.hidden = true; clr.hidden = false; }
    try { inp.focus(); var n = inp.value.length; inp.setSelectionRange(n, n); } catch (x) {}
  })();

  // ---- v37.10 글쓰기 화면의 꺼진 글쓰기 단추 → 「등록」 단추로 안내 ----
  document.addEventListener('click', function (e) {
    var off = e.target.closest('.plus.off, .btn-w.off');
    if (!off) return;
    e.preventDefault();
    var sb = document.getElementById('wsubmit');
    if (!sb) return;
    toast(L('글을 다 쓰셨으면 아래 「{b}」을 눌러 주세요.', { b: sb.textContent.trim() }));
    sb.scrollIntoView({ behavior: 'smooth', block: 'center' });
    sb.classList.remove('nudge'); void sb.offsetWidth; sb.classList.add('nudge');
  });
  // ---- 더 보기 ----
  // v37.9 (2026-12-10 사장님: 「더보기로 늘린 상태에서 글에 들어갔다 나오면 맨 위로 가고 늘린 게 다시 줄어요」)
  //  더 보기로 몇 번 늘렸는지 · 보던 위치를 이 창(sessionStorage)에 적어 두고, 「뒤로」로 돌아오면 같은 만큼 다시 불러와 그 위치로
  var MKEY = 'clubmore:' + location.pathname + location.search;
  function mGet() { try { var s = JSON.parse(sessionStorage.getItem(MKEY) || 'null'); return s && Date.now() - (s.t || 0) < 3 * 3600e3 ? s : null; } catch (x) { return null; } }
  function mSet(s) { try { s.t = Date.now(); sessionStorage.setItem(MKEY, JSON.stringify(s)); } catch (x) {} }
  function moreLoad(b) {
    b.disabled = true; b.textContent = L('불러오는 중…');
    return fetch(b.getAttribute('data-more'), { credentials: 'same-origin' }).then(function (r) { if (!r.ok) throw new Error('more'); return r.text(); }).then(function (html) {
      var tmp = document.createElement('div'); tmp.innerHTML = html;
      var target = document.getElementById(b.getAttribute('data-target'));
      var nb = tmp.querySelector('[data-more]');
      $$('[data-more]', tmp).forEach(function (x) { x.parentNode.removeChild(x); });
      // v37.17 페이지 번호 줄도 새로 받은 칸으로 (지금 화면에 보이는 칸은 다 진하게 · ‹ 는 처음 들어온 칸 앞으로)
      var np = tmp.querySelector('[data-pager]');
      $$('[data-pager]', tmp).forEach(function (x) { x.parentNode.removeChild(x); });
      var holder = tmp.querySelector('.grid') || tmp;
      if (target._m) masonryAdd(target, $$('.pin', holder));
      else while (holder.firstChild) target.appendChild(holder.firstChild);
      bindStrips(target);
      var op = document.querySelector('[data-pager="' + b.getAttribute('data-target') + '"]');
      if (np && op) {
        var shown = $$('.pgn.on', op).map(function (x) { return x.textContent.trim(); });
        $$('a.pgn', np).forEach(function (x) { if (shown.indexOf(x.textContent.trim()) >= 0) x.classList.add('on'); });
        var opv = op.querySelector('.pgp.prev'), npv = np.querySelector('.pgp.prev');
        if (opv && npv) npv.parentNode.replaceChild(opv.cloneNode(true), npv);
        op.parentNode.replaceChild(np, op);
      }
      if (nb) { b.setAttribute('data-more', nb.getAttribute('data-more')); b.disabled = false; b.textContent = L('더 보기'); }
      else b.parentNode.removeChild(b);
      return true;
    }).catch(function () { b.disabled = false; b.textContent = L('더 보기'); return false; });
  }
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-more]');
    if (!b) return;
    e.preventDefault();
    if (b.disabled) return;
    var tg = b.getAttribute('data-target');
    moreLoad(b).then(function (ok) {
      if (!ok) return;
      var s = mGet() || { n: {} }; s.n = s.n || {}; s.n[tg] = (s.n[tg] || 0) + 1; mSet(s);
    });
  });
  function mSaveY() { if (!document.querySelector('[data-more]') && !mGet()) return; var s = mGet() || { n: {} }; s.y = window.scrollY || window.pageYOffset || 0; mSet(s); }
  window.addEventListener('pagehide', mSaveY);
  document.addEventListener('click', function (e) { if (e.target.closest('a[href]')) mSaveY(); }, true);
  (function () {
    var nv = (performance.getEntriesByType && performance.getEntriesByType('navigation')[0]) || null;
    var back = nv ? nv.type === 'back_forward' : !!(performance.navigation && performance.navigation.type === 2);
    var st = mGet();
    if (!back) { try { sessionStorage.removeItem(MKEY); } catch (x) {} return; }   // 새로 들어온 목록은 처음부터
    if (!st) return;
    var jobs = Object.keys(st.n || {}).filter(function (tg) { return st.n[tg] > 0 && document.querySelector('[data-more][data-target="' + tg + '"]'); });
    if (!jobs.length && !st.y) return;
    try { history.scrollRestoration = 'manual'; } catch (x) {}
    var seq = Promise.resolve();
    jobs.forEach(function (tg) {
      for (var i = 0; i < st.n[tg]; i++) seq = seq.then(function () {
        var b = document.querySelector('[data-more][data-target="' + tg + '"]');
        return b ? moreLoad(b) : false;
      });
    });
    seq.then(function () {
      var y = st.y || 0;
      window.scrollTo(0, y);
      setTimeout(function () { if (Math.abs((window.scrollY || 0) - y) > 40) window.scrollTo(0, y); }, 250);   // 사진이 늦게 자리를 잡는 폰
    });
  })();

  // =============================================================
  // # 자동완성 (글쓰기 칸)
  // =============================================================
  function bindTagInput(ta) {
    var box = document.createElement('div'); box.className = 'ac';
    ta.parentNode.appendChild(box);
    var items = [], sel = 0, tok = null, timer = null, seq = 0;
    function current() {
      var pos = ta.selectionStart, txt = ta.value.slice(0, pos);
      var m = /#([\p{L}\p{N}_]*)$/u.exec(txt);
      if (m) return { start: pos - m[0].length, end: pos, q: m[1] };
      // v34.8: 띄어 쓰는 중 (#나이트 오브) — 붙인 글자로 찾되, 진짜 후보가 있을 때만 상자를 띄움
      var m2 = /#([\p{L}\p{N}_]+(?:[ \t]+[\p{L}\p{N}_]+){1,3})$/u.exec(txt);
      return m2 ? { start: pos - m2[0].length, end: pos, q: m2[1].replace(/[ \t]+/g, ''), spaced: true } : null;
    }
    function hide() { box.style.display = 'none'; items = []; }
    function render() {
      if (!items.length) return hide();
      box.innerHTML = items.map(function (it, i) {
        return '<div data-i="' + i + '" class="' + (i === sel ? 'on' : '') + '"><b>#' + esc(it.word) + '</b>' +
          '<small>' + (it.fresh ? L('새 태그로 입력') : it.mine ? L('내 온실') : it.n ? L('게시물 {n}개', { n: it.n }) : L('품종명')) + '</small></div>';
      }).join('');
      box.style.display = 'block';
    }
    function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function pick(i) {
      var it = items[i]; if (!it || !tok) return;
      var v = ta.value;
      ta.value = v.slice(0, tok.start) + '#' + it.word + ' ' + v.slice(tok.end);
      var p = tok.start + it.word.length + 2;
      ta.setSelectionRange(p, p); ta.focus(); hide();
      ta.dispatchEvent(new Event('input'));
    }
    function lookup() {
      tok = current();
      if (!tok) return hide();
      var my = ++seq, qv = tok.q;
      clearTimeout(timer);
      timer = setTimeout(function () {
        fetch(B + '/api/tags?q=' + encodeURIComponent(qv), { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (r) {
          if (my !== seq || !tok) return;
          items = (r.list || []).slice(0, 8);
          // 띄어 쓰는 중이면 붙인 이름으로 시작하는 진짜 후보만 (「#만상 예뻐요」 같은 글에 상자가 뜨지 않게)
          if (tok && tok.spaced) { var qk = tok.q.toLowerCase(); items = items.filter(function (x) { return String(x.key).indexOf(qk) === 0; }); if (!items.length) return hide(); }
          // 지금 치고 있는 글자 그대로도 고를 수 있게 (새 품종명)
          else if (tok && tok.q && !items.some(function (x) { return x.key === tok.q.toLowerCase(); })) items.push({ word: tok.q, key: tok.q.toLowerCase(), n: 0, ark: false, fresh: true });
          sel = 0; render();
        }).catch(hide);
      }, 140);
    }
    ta.addEventListener('input', lookup);
    ta.addEventListener('click', lookup);
    ta.addEventListener('keydown', function (e) {
      if (box.style.display !== 'block') return;
      if (e.key === 'ArrowDown') { sel = Math.min(items.length - 1, sel + 1); render(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); render(); e.preventDefault(); }
      else if (e.key === 'Enter' || e.key === 'Tab') { pick(sel); e.preventDefault(); }
      else if (e.key === 'Escape') hide();
    });
    box.addEventListener('mousedown', function (e) { var d = e.target.closest('[data-i]'); if (d) { e.preventDefault(); pick(+d.getAttribute('data-i')); } });
    ta.addEventListener('blur', function () { setTimeout(hide, 150); });
  }
  $$('textarea[data-tags]').forEach(bindTagInput);
  // 인기 태그 단추 → 글에 넣기
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-addtag]');
    if (!b) return;
    e.preventDefault();
    var ta = $('textarea[data-tags]'); if (!ta) return;
    var w = '#' + b.getAttribute('data-addtag');
    if (ta.value.indexOf(w) === -1) ta.value = (ta.value.replace(/\s+$/, '') + (ta.value.trim() ? ' ' : '') + w + ' ');
    ta.focus();
  });

  // =============================================================
  // 글쓰기 — 사진 줄여서 올리기
  // =============================================================
  var wf = $('#writeform');
  if (wf) {
    var shots = [];
    var thumbs = $('#thumbs');
    var rq = Promise.resolve();   // 다시 자른 사진 만들기 차례 (올리기 전에 끝날 때까지 기다림)
    // v37.14 흐린 사진 기준 (서버가 글쓰기 화면에 적어 줌) · 게시판 글은 검사 안 함
    var BL = (wf.getAttribute('data-blur') || '').split(',').map(Number), BL_ON = BL.length === 3 && !wf.getAttribute('data-board');
    function blurLv(s) {   // 2 = 막음 · 1 = 점수 보류 · 0 = 괜찮음
      if (!BL_ON) return 0;
      if (s.sharp != null && s.sharp < BL[0]) return 2;
      if ((s.sharp != null && s.sharp < BL[1]) || (s.w > 0 && s.h > 0 && Math.min(s.w, s.h) < BL[2])) return 1;
      return 0;
    }
    function drawThumbs() {
      thumbs.innerHTML = ''; wf._blurOk = false;
      shots.forEach(function (s, i) {
        var d = document.createElement('div'); d.className = 't' + (blurLv(s) === 2 ? ' blurx' : '');
        d.innerHTML = '<img src="' + s.url + '" alt="">' + (i === 0 ? '<span class="one">' + L('대표') + '</span>' : '') + (blurLv(s) ? '<span class="blurb">' + L('흐림') + '</span>' : '') +
          '<button type="button" class="rm" aria-label="' + L('삭제') + '">✕</button>' +
          (s.src ? '<button type="button" class="cut" aria-label="' + L('사진 편집') + '">✂</button>' : '');
        d.querySelector('.rm').onclick = function () { URL.revokeObjectURL(s.url); shots.splice(i, 1); drawThumbs(); };
        // v34.9 사진을 누르면 대표(첫 번째)로
        d.querySelector('img').onclick = function () { if (i === 0) return; shots.unshift(shots.splice(i, 1)[0]); drawThumbs(); };
        if (s.src) d.querySelector('.cut').onclick = function () { cropOpen([s]); };
        thumbs.appendChild(d);
      });
      var c = $('#photocount'); if (c) c.textContent = shots.length ? L('{n}/10장', { n: shots.length }) : '';
    }
    function loadImg(file) {
      if (window.createImageBitmap) {
        return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return createImageBitmap(file); });
      }
      return new Promise(function (ok, no) { var im = new Image(); im.onload = function () { ok(im); }; im.onerror = no; im.src = URL.createObjectURL(file); });
    }
    function shrink(img, max, q) {
      var w = img.width, h = img.height, r = Math.min(1, max / Math.max(w, h));
      var c = document.createElement('canvas'); c.width = Math.round(w * r); c.height = Math.round(h * r);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return new Promise(function (ok) { c.toBlob(function (b) { ok({ blob: b, w: c.width, h: c.height }); }, 'image/jpeg', q); });
    }

    // ---- 사진 편집 (2026-11-16 사장님 A안: 정사각형 자르기 → v37.9 2026-12-10 사장님: 「자유 비율 · 전체 사진 · 밝기·대비·감마」) ----
    // 사진마다 src(긴 쪽 2000px 이하 사본) · mode(sq 1:1 · r45 4:5 · free 자유 · full 원본 전체) · crop{x,y,w,h}(src 기준) · adj{b 밝기, c 대비, g 감마×100}
    //  올릴 사진(긴 쪽 1600)·작은 사진(520)은 crop 으로 자르고 adj 로 색을 고쳐서 만든다 — 원본(src)은 그대로 두니 몇 번이고 다시 고칠 수 있음
    var CK_R = { sq: 1, r45: 0.8, free: 0, full: 0 };
    var ADJ0 = { b: 0, c: 0, g: 100 };
    function adjCopy(a) { a = a || ADJ0; return { b: a.b || 0, c: a.c || 0, g: a.g || 100 }; }
    function adjOn(a) { return !!a && (a.b || a.c || (a.g || 100) !== 100); }
    function modeDef() { try { var m = localStorage.getItem('clubCkMode'); return CK_R[m] !== undefined ? m : 'sq'; } catch (x) { return 'sq'; } }
    function cropFor(mode, w, h) {
      var r = CK_R[mode];
      if (!r) return { x: 0, y: 0, w: w, h: h };   // 자유 · 원본: 처음엔 사진 전체
      var cw = Math.min(w, h * r), ch = cw / r;
      return { x: (w - cw) / 2, y: (h - ch) / 2, w: cw, h: ch };
    }
    function makeLut(a) {   // 밝기(−50~50: 밝게는 흰색 쪽으로, 어둡게는 검은색 쪽으로) → 대비(0.5~1.5배) → 감마(0.5~2.0, 1보다 크면 중간 밝기가 밝아짐)
      var lut = new Uint8ClampedArray(256), b = (a.b || 0) / 100, c = 1 + (a.c || 0) / 100, g = (a.g || 100) / 100;
      for (var v = 0; v < 256; v++) {
        var x = v / 255;
        x = b >= 0 ? x + b * (1 - x) : x * (1 + b);
        x = (x - 0.5) * c + 0.5;
        x = Math.min(1, Math.max(0, x));
        lut[v] = Math.round(Math.pow(x, 1 / g) * 255);
      }
      return lut;
    }
    function lutInto(src, dst, lut) { var p = src.data, q = dst.data; for (var i = 0; i < p.length; i += 4) { q[i] = lut[p[i]]; q[i + 1] = lut[p[i + 1]]; q[i + 2] = lut[p[i + 2]]; q[i + 3] = p[i + 3]; } }
    function cutRect(img, c, k, max, q, lut) {
      var sw = c.w * k, sh = c.h * k, r = Math.min(1, max / Math.max(sw, sh));
      var W = Math.max(1, Math.round(sw * r)), H = Math.max(1, Math.round(sh * r));
      var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      var g = cv.getContext('2d'); g.imageSmoothingQuality = 'high';
      g.drawImage(img, c.x * k, c.y * k, sw, sh, 0, 0, W, H);
      if (lut) { var d = g.getImageData(0, 0, W, H); lutInto(d, d, lut); g.putImageData(d, 0, 0); }
      return new Promise(function (ok) { cv.toBlob(function (b) { ok({ blob: b, w: W, h: H }); }, 'image/jpeg', q); });
    }
    function render(s, img, k) {   // k = img 크기 / src 크기
      var lut = adjOn(s.adj) ? makeLut(s.adj) : null;
      return Promise.all([cutRect(img, s.crop, k, 1600, 0.86, lut), cutRect(img, s.crop, k, 520, 0.8, lut)]).then(function (r) {
        if (s.url) URL.revokeObjectURL(s.url);
        s.full = r[0].blob; s.thumb = r[1].blob; s.w = r[0].w; s.h = r[0].h; s.url = URL.createObjectURL(r[1].blob);
        return sharpOfBlob(r[0].blob).then(function (v) { s.sharp = v; });   // v37.14 흐린 사진 검사
      });
    }
    function rerender(s) {
      rq = rq.then(function () {
        return loadImg(s.src).then(function (im) { return render(s, im, im.width / s.sw).then(function () { if (im.close) im.close(); drawThumbs(); }); });
      }).catch(function () {});
    }
    function addFiles(list) {
      var files = Array.prototype.slice.call(list || []);
      if (shots.length + files.length > 10) { toast(L('사진은 10장까지 올릴 수 있습니다.')); files = files.slice(0, 10 - shots.length); }
      var added = [];
      var chain = Promise.resolve();
      var md = modeDef();
      files.forEach(function (f) {
        chain = chain.then(function () {
          return loadImg(f).then(function (img) {
            return shrink(img, 2000, 0.9).then(function (r) {
              var s = { src: r.blob, sw: r.w, sh: r.h, mode: md, crop: cropFor(md, r.w, r.h), adj: adjCopy() };
              return render(s, img, img.width / r.w).then(function () { if (img.close) img.close(); shots.push(s); added.push(s); drawThumbs(); });
            });
          }).catch(function () {
            // 줄이기를 못 하는 사진(일부 HEIC 등)은 원본 그대로 (편집 없음)
            shots.push({ full: f, thumb: f, w: 0, h: 0, url: URL.createObjectURL(f) }); drawThumbs();
          });
        });
      });
      // 사진을 고르면 편집 화면이 바로 한 장씩 열림 — 그대로 두려면 「완료」만
      chain.then(function () { if (added.length) cropOpen(added); });
    }

    var ck = null;
    function cropOpen(list) {
      if (ck || !list.length) return;
      var touch = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
      var el = document.createElement('div'); el.className = 'ck'; el.setAttribute('role', 'dialog');
      var hs = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map(function (h) { return '<b class="ck-h ' + h + '" data-h="' + h + '"></b>'; }).join('');
      var sl = function (k, lab, min, max, step) { return '<label class="ck-sl"><span>' + L(lab) + '</span><input type="range" data-adj="' + k + '" min="' + min + '" max="' + max + '" step="' + step + '"><button type="button" class="ck-v" data-adj0="' + k + '"></button></label>'; };
      el.innerHTML = '<div class="ck-bar"><button type="button" class="ck-x" aria-label="' + L('닫기') + '">✕</button><b class="ck-t"></b><button type="button" class="ck-ok"></button></div>' +
        '<div class="ck-stage"><canvas class="ck-img"></canvas><div class="ck-fr"><i class="v1"></i><i class="v2"></i><i class="h1"></i><i class="h2"></i>' + hs + '</div>' +
        '<div class="ck-hint"></div></div>' +
        '<div class="ck-adj" hidden>' + sl('b', '밝기', -50, 50, 1) + sl('c', '대비', -50, 50, 1) + sl('g', '감마', 50, 200, 5) +
          '<div class="ck-adjall"><button type="button" class="ck-all">' + L('모든 사진에 똑같이') + '</button></div></div>' +
        '<div class="ck-modes">' + [['sq', '1:1'], ['r45', '4:5'], ['free', L('자유 비율')], ['full', L('원본 전체')]].map(function (m) { return '<button type="button" data-mode="' + m[0] + '">' + m[1] + '</button>'; }).join('') + '</div>' +
        '<div class="ck-tools"><button type="button" class="ck-reset">↺ ' + L('원래대로') + '</button><button type="button" class="ck-fx">☀ ' + L('밝기·대비·감마') + '</button></div><div class="ck-strip"></div>';
      document.body.appendChild(el);
      document.documentElement.classList.add('ck-open');
      ck = { el: el, list: list, i: -1, cv: el.querySelector('.ck-img'), fr: el.querySelector('.ck-fr'), stage: el.querySelector('.ck-stage'), touch: touch,
        k: 1, kmin: 1, tx: 0, ty: 0, fx: 0, fy: 0, fw: 0, fh: 0, ptrs: {}, g: null, hd: null, pushed: false, ready: false, seq: 0,
        mode: 'sq', crop: null, adj: adjCopy(), lastMode: '', base: null, out: null, raf: 0 };
      try { history.pushState({ ck: 1 }, ''); ck.pushed = true; } catch (x) {}
      var st = ck.stage;
      st.addEventListener('pointerdown', function (e) {
        if (!ck || !ck.ready) return;
        var h = e.target.closest('[data-h]');
        try { (h || st).setPointerCapture(e.pointerId); } catch (x) {}
        e.preventDefault();
        if (h && ck.mode === 'free') { ck.hd = { h: h.getAttribute('data-h'), id: e.pointerId, x: e.clientX, y: e.clientY, fx: ck.fx, fy: ck.fy, fw: ck.fw, fh: ck.fh }; return; }
        if (ck.mode === 'full') return;
        ck.ptrs[e.pointerId] = { x: e.clientX, y: e.clientY }; ck.g = null;
      });
      st.addEventListener('pointermove', function (e) {
        if (!ck) return;
        if (ck.hd && ck.hd.id === e.pointerId) { ckResize(e.clientX - ck.hd.x, e.clientY - ck.hd.y); return; }
        var p = ck.ptrs[e.pointerId]; if (!p) return;
        var ids = Object.keys(ck.ptrs);
        if (ids.length === 1) { ck.tx += e.clientX - p.x; ck.ty += e.clientY - p.y; p.x = e.clientX; p.y = e.clientY; ckApply(); return; }
        p.x = e.clientX; p.y = e.clientY;
        var a = ck.ptrs[ids[0]], b = ck.ptrs[ids[1]], r = st.getBoundingClientRect();
        var d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mx = (a.x + b.x) / 2 - r.left, my = (a.y + b.y) / 2 - r.top;
        if (ck.g) { ckZoom(ck.k * d / ck.g.d, ck.g.mx, ck.g.my); ck.tx += mx - ck.g.mx; ck.ty += my - ck.g.my; ckApply(); }
        ck.g = { d: d, mx: mx, my: my };
      });
      function up(e) {
        if (!ck) return;
        if (ck.hd && ck.hd.id === e.pointerId) { ck.hd = null; ck.crop = ckCrop(); ckLayout(); return; }   // 손을 떼면 고른 부분이 화면 가운데에 크게
        delete ck.ptrs[e.pointerId]; ck.g = null;
      }
      st.addEventListener('pointerup', up); st.addEventListener('pointercancel', up);
      st.addEventListener('wheel', function (e) {
        if (!ck || !ck.ready || ck.mode === 'full') return; e.preventDefault();
        var r = st.getBoundingClientRect(); ckZoom(ck.k * Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top); ckApply();
      }, { passive: false });
      el.querySelector('.ck-x').onclick = function () { ckClose(); };
      el.querySelector('.ck-ok').onclick = function () { ckSave(); if (ck.i < ck.list.length - 1) ckShow(ck.i + 1); else ckClose(); };
      el.querySelector('.ck-reset').onclick = function () { if (!ck.ready) return; var s = ck.list[ck.i]; ck.adj = adjCopy(); ckSliders(); ckPaint(); ck.crop = cropFor(ck.mode, s.sw, s.sh); ckLayout(); };
      $$('[data-mode]', el).forEach(function (b) {
        b.onclick = function () {
          if (!ck.ready) return;
          var m = b.getAttribute('data-mode'), s = ck.list[ck.i];
          if (m === ck.mode && m !== 'full') { ck.crop = cropFor(m, s.sw, s.sh); ckLayout(); return; }
          var cur = ckCrop();
          ck.mode = m; ck.lastMode = m;
          try { localStorage.setItem('clubCkMode', m); } catch (x) {}
          ck.crop = m === 'free' ? cur : cropFor(m, s.sw, s.sh);
          ckModeUi(); ckLayout();
        };
      });
      el.querySelector('.ck-fx').onclick = function () {
        var p = el.querySelector('.ck-adj'); p.hidden = !p.hidden; el.querySelector('.ck-fx').classList.toggle('on', !p.hidden);
        if (ck.ready) ckLayout(true);
      };
      $$('input[data-adj]', el).forEach(function (inp) {
        inp.addEventListener('input', function () { ck.adj[inp.getAttribute('data-adj')] = parseInt(inp.value, 10); ckSliders(); ckPaint(); });
      });
      $$('[data-adj0]', el).forEach(function (b) {   // 숫자를 누르면 그 항목만 처음 값으로
        b.onclick = function () { var k = b.getAttribute('data-adj0'); ck.adj[k] = ADJ0[k]; ckSliders(); ckPaint(); };
      });
      el.querySelector('.ck-all').onclick = function () {
        var a = adjCopy(ck.adj);
        ck.list.forEach(function (x, j) { if (j === ck.i || !x.src) return; x.adj = adjCopy(a); rerender(x); });
        toast(L('모든 사진에 같은 밝기·대비·감마를 넣었습니다.'));
      };
      ckShow(0);
    }
    function ckModeUi() {
      var free = ck.mode === 'free', full = ck.mode === 'full';
      ck.el.classList.toggle('free', free); ck.el.classList.toggle('full', full);
      $$('[data-mode]', ck.el).forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-mode') === ck.mode); });
      ck.el.querySelector('.ck-hint').textContent = full ? L('사진 전체를 자르지 않고 올립니다') :
        free ? L(ck.touch ? '모서리를 끌어 자를 크기 조정 · 두 손가락으로 확대' : '모서리를 끌어 자를 크기 조정 · 휠로 확대') :
        L(ck.touch ? '끌어서 위치 조정 · 두 손가락으로 크기 조정' : '끌어서 위치 조정 · 휠로 크기 조정');
    }
    function ckSliders() {
      $$('input[data-adj]', ck.el).forEach(function (inp) { inp.value = ck.adj[inp.getAttribute('data-adj')]; });
      $$('[data-adj0]', ck.el).forEach(function (b) {
        var k = b.getAttribute('data-adj0'), v = ck.adj[k];
        b.textContent = k === 'g' ? (v / 100).toFixed(2) : (v > 0 ? '+' + v : String(v));
        b.classList.toggle('ch', v !== ADJ0[k]);
      });
      ck.el.querySelector('.ck-fx').classList.toggle('dot', adjOn(ck.adj));
    }
    function ckPaint() {   // 미리보기에 밝기·대비·감마 — 한 화면에 한 번만 (손가락 움직이는 동안 몰리지 않게)
      if (!ck || !ck.base || ck.raf) return;
      ck.raf = requestAnimationFrame(function () {
        if (!ck) return; ck.raf = 0;
        var g = ck.cv.getContext('2d');
        if (!adjOn(ck.adj)) { g.putImageData(ck.base, 0, 0); return; }
        if (!ck.out) ck.out = g.createImageData(ck.base.width, ck.base.height);
        lutInto(ck.base, ck.out, makeLut(ck.adj)); g.putImageData(ck.out, 0, 0);
      });
    }
    function ckShow(i) {
      ck.i = i; ck.ready = false; ck.ptrs = {}; ck.g = null; ck.hd = null; ck.base = null; ck.out = null;
      var s = ck.list[i], n = ck.list.length, my = ++ck.seq;
      ck.mode = s.mode || 'sq'; ck.crop = s.crop; ck.adj = adjCopy(s.adj);
      if (!s.seen && ck.lastMode && ck.lastMode !== ck.mode) { ck.mode = ck.lastMode; ck.crop = cropFor(ck.mode, s.sw, s.sh); }   // 앞 사진에서 바꾼 비율을 아직 안 본 사진에도
      s.seen = true;
      ck.el.querySelector('.ck-t').textContent = n > 1 ? L('사진 편집 {i}/{n}', { i: i + 1, n: n }) : L('사진 편집');
      ck.el.querySelector('.ck-ok').textContent = i < n - 1 ? L('다음') : L('완료');
      ck.el.querySelector('.ck-all').parentNode.style.display = n > 1 ? '' : 'none';
      var sp = ck.el.querySelector('.ck-strip'); sp.innerHTML = '';
      if (n > 1) ck.list.forEach(function (x, j) {
        var b = document.createElement('button'); b.type = 'button'; b.className = j === i ? 'on' : '';
        b.innerHTML = '<img src="' + x.url + '" alt="">'; b.onclick = function () { if (j !== ck.i) { ckSave(); ckShow(j); } };
        sp.appendChild(b);
      });
      ckModeUi(); ckSliders();
      var cv = ck.cv; cv.style.visibility = 'hidden';
      loadImg(s.src).then(function (im) {
        if (!ck || ck.seq !== my) { if (im.close) im.close(); return; }
        var pk = Math.min(1, 1400 / Math.max(s.sw, s.sh));   // 미리보기 그림은 긴 쪽 1400 까지 (보정을 빨리 그리려고)
        cv.width = Math.max(1, Math.round(s.sw * pk)); cv.height = Math.max(1, Math.round(s.sh * pk));
        cv.style.width = s.sw + 'px'; cv.style.height = s.sh + 'px';
        var g = cv.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(im, 0, 0, cv.width, cv.height);
        if (im.close) im.close();
        try { ck.base = g.getImageData(0, 0, cv.width, cv.height); } catch (x) { ck.base = null; }
        ck.ready = true; ckLayout(); ckPaint(); cv.style.visibility = 'visible';
      }).catch(function () { toast(L('사진을 열 수 없습니다.')); });
    }
    function ckLayout(resized) {   // 틀 크기 — 사진을 열 때·비율을 바꿀 때는 ck.crop, 화면이 바뀔 때는 지금 고른 부분 그대로
      var s = ck.list[ck.i], keep = resized ? ckCrop() : ck.crop;
      var W = ck.stage.clientWidth, H = ck.stage.clientHeight, a = keep.w / keep.h;
      var mw = Math.max(80, Math.min(W - 32, 640)), mh = Math.max(80, H - 64);
      ck.fw = Math.min(mw, mh * a); ck.fh = ck.fw / a;
      ck.fx = (W - ck.fw) / 2; ck.fy = (H - ck.fh) / 2;
      ckFrame();
      ck.kmin = Math.max(ck.fw / s.sw, ck.fh / s.sh);
      ckFrom(keep);
    }
    function ckFrame() { var f = ck.fr.style; f.left = ck.fx + 'px'; f.top = ck.fy + 'px'; f.width = ck.fw + 'px'; f.height = ck.fh + 'px'; }
    function ckFrom(c) { ck.k = ck.fw / c.w; ck.tx = ck.fx - c.x * ck.k; ck.ty = ck.fy - c.y * ck.k; ckApply(); }
    function ckZoom(nk, px, py) {
      nk = Math.min(ck.kmin * 5, Math.max(ck.kmin, nk));
      ck.tx = px - (px - ck.tx) * nk / ck.k; ck.ty = py - (py - ck.ty) * nk / ck.k; ck.k = nk;
    }
    function ckApply() {
      var s = ck.list[ck.i];
      ck.k = Math.min(ck.kmin * 5, Math.max(ck.kmin, ck.k));
      ck.tx = Math.min(ck.fx, Math.max(ck.fx + ck.fw - s.sw * ck.k, ck.tx));
      ck.ty = Math.min(ck.fy, Math.max(ck.fy + ck.fh - s.sh * ck.k, ck.ty));
      ck.cv.style.transform = 'translate(' + ck.tx + 'px,' + ck.ty + 'px) scale(' + ck.k + ')';
    }
    function ckResize(dx, dy) {   // 자유 비율: 손잡이를 끄는 동안 틀만 움직임 (사진 밖·화면 밖으로는 못 나감)
      var d = ck.hd, s = ck.list[ck.i], m = 48, h = d.h;
      var W = ck.stage.clientWidth, H = ck.stage.clientHeight;
      var Lb = Math.max(ck.tx, 0), Rb = Math.min(ck.tx + s.sw * ck.k, W), Tb = Math.max(ck.ty, 0), Bb = Math.min(ck.ty + s.sh * ck.k, H);
      var x1 = d.fx, y1 = d.fy, x2 = d.fx + d.fw, y2 = d.fy + d.fh;
      if (h.indexOf('w') >= 0) x1 = Math.min(x2 - m, Math.max(Lb, d.fx + dx));
      if (h.indexOf('e') >= 0) x2 = Math.max(x1 + m, Math.min(Rb, d.fx + d.fw + dx));
      if (h.indexOf('n') >= 0) y1 = Math.min(y2 - m, Math.max(Tb, d.fy + dy));
      if (h.indexOf('s') >= 0) y2 = Math.max(y1 + m, Math.min(Bb, d.fy + d.fh + dy));
      ck.fx = x1; ck.fy = y1; ck.fw = x2 - x1; ck.fh = y2 - y1; ckFrame();
    }
    function ckCrop() {
      var s = ck.list[ck.i], w = Math.min(s.sw, ck.fw / ck.k), h = Math.min(s.sh, ck.fh / ck.k);
      if (ck.mode === 'full') return { x: 0, y: 0, w: s.sw, h: s.sh };
      return { x: Math.min(s.sw - w, Math.max(0, (ck.fx - ck.tx) / ck.k)), y: Math.min(s.sh - h, Math.max(0, (ck.fy - ck.ty) / ck.k)), w: w, h: h };
    }
    function ckSave() {
      if (!ck || !ck.ready) return;
      var s = ck.list[ck.i], c = ckCrop(), o = s.crop, a = s.adj || ADJ0;
      var same = Math.abs(c.x - o.x) + Math.abs(c.y - o.y) + Math.abs(c.w - o.w) + Math.abs(c.h - o.h) < 1 && ck.mode === s.mode &&
        ck.adj.b === (a.b || 0) && ck.adj.c === (a.c || 0) && ck.adj.g === (a.g || 100);
      s.mode = ck.mode;
      if (same) return;
      s.crop = c; s.adj = adjCopy(ck.adj); rerender(s);
    }
    function ckClose(fromBack) {   // ✕ = 지금 사진의 바꾼 것은 버리고 닫기 (앞에서 「다음」 누른 것은 남음)
      if (!ck) return;
      var c = ck; ck = null;
      if (c.raf) cancelAnimationFrame(c.raf);
      c.el.remove(); document.documentElement.classList.remove('ck-open');
      if (c.pushed && !fromBack) history.back();
    }
    window.addEventListener('popstate', function () { if (ck) ckClose(true); });   // 폰 「뒤로」 = 닫기 (글쓰기 화면은 그대로)
    window.addEventListener('resize', function () { if (ck && ck.ready) ckLayout(true); });
    document.addEventListener('keydown', function (e) {
      if (!ck) return;
      if (e.key === 'Escape') ckClose();
      else if (e.key === 'Enter' && !(e.target && e.target.type === 'range')) { e.preventDefault(); ck.el.querySelector('.ck-ok').click(); }
    });
    $$('input[type=file]', wf).forEach(function (inp) {
      inp.addEventListener('change', function () { addFiles(inp.files); inp.value = ''; });
    });

    // 내 식물 고르기
    var plantId = wf.getAttribute('data-plant') || '';
    var newBox = $('#newplant');
    $$('.plpick button', wf).forEach(function (b) {
      b.addEventListener('click', function () {
        $$('.plpick button', wf).forEach(function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        plantId = b.getAttribute('data-id');
        if (newBox) newBox.style.display = plantId === 'new' ? 'block' : 'none';
      });
    });

    // ---- 종 고르기: #품종이나 고른 식물로 자동, 손으로 누르면 그 뒤로는 손으로 고른 것 ----
    var spBox = $('#sppick');
    var spChoice = '', spManual = false, spMap = {};
    function tkey(x) { return String(x || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); }
    function spShow() { $$('#sppick button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-sp') === String(spChoice)); }); }
    function spAuto() {
      if (!spBox || spManual) return;
      var keys = [];
      var pb = $('.plpick button.on[data-tag]', wf); if (pb) keys.push(pb.getAttribute('data-tag'));
      if (plantId === 'new' && $('#newplantname')) keys.push(tkey($('#newplantname').value));
      var txt = $('#body').value, re = /#([\p{L}\p{N}_]{1,40})((?:[ \t]+[\p{L}\p{N}_]{1,20}){0,3})/gu, m;
      while ((m = re.exec(txt))) {
        var ws = m[2].trim() ? m[2].trim().split(/[ \t]+/) : [];
        for (var n = ws.length; n >= 0; n--) { var k = tkey(m[1] + ws.slice(0, n).join('')); if (spMap[k]) { keys.push(k); break; } if (n === 0) keys.push(tkey(m[1])); }
      }
      var found = '';
      for (var i = 0; i < keys.length; i++) if (keys[i] && spMap[keys[i]]) { found = spMap[keys[i]]; break; }
      spChoice = found ? String(found) : (keys.length ? 'etc' : '');
      spShow();
    }
    if (spBox) {
      try { spMap = JSON.parse(spBox.getAttribute('data-map') || '{}'); } catch (x) {}
      if (spBox.getAttribute('data-cur')) { spChoice = spBox.getAttribute('data-cur'); spManual = spBox.getAttribute('data-src') === 'user'; spShow(); }
      $$('#sppick button').forEach(function (b) { b.addEventListener('click', function () { spChoice = b.getAttribute('data-sp'); spManual = true; spShow(); }); });
      $('#body').addEventListener('input', spAuto);
      $$('.plpick button', wf).forEach(function (b) { b.addEventListener('click', function () { setTimeout(spAuto, 0); }); });
      if ($('#newplantname')) $('#newplantname').addEventListener('input', spAuto);
      if (!spBox.getAttribute('data-cur')) spAuto();
    }

    // v34.9 수정 화면: 사진을 누르면 대표로 (저장할 때 순서를 보냄)
    var eth = $('#ethumbs');
    if (eth) eth.addEventListener('click', function (e) {
      var b = e.target.closest('[data-ph]'); if (!b || b === eth.firstElementChild) return;
      eth.insertBefore(b, eth.firstElementChild);
      $$('[data-ph]', eth).forEach(function (x, i) {
        x.classList.toggle('rep', i === 0);
        var one = x.querySelector('.one'); if (one) one.parentNode.removeChild(one);
        if (i === 0) { var sp = document.createElement('span'); sp.className = 'one'; sp.textContent = L('대표'); x.appendChild(sp); }
      });
    });
    // v34.9 수정 화면 태그 칸: 내용 속 #태그를 칩으로 · ✕ = 내용에서 빼기 · ＋ = 내용 끝에 # (자동완성이 뜸)
    var etags = $('#etags');
    if (etags) {
      var tlist = []; try { tlist = JSON.parse(etags.getAttribute('data-list') || '[]'); } catch (x) {}
      var chips = $('#etagchips'), bodyEl = $('#body');
      var drawTags = function () {
        var v = bodyEl.value;
        var live = tlist.filter(function (tg) { return tg.raws.some(function (r) { return v.indexOf(r) !== -1; }); });
        // 새로 친 #태그(한 낱말)도 보이게
        var seen = {}; live.forEach(function (tg) { seen[tg.key] = 1; });
        (v.match(/#[\p{L}\p{N}_]{1,40}/gu) || []).forEach(function (h) {
          var k = h.slice(1).toLowerCase(); if (/^\d+$/.test(k) || seen[k]) return;
          if (live.some(function (tg) { return tg.raws.some(function (r) { return r.indexOf(h) === 0; }); })) return;
          seen[k] = 1; live.push({ key: k, word: h.slice(1), raws: [h], fresh: true });
        });
        chips.innerHTML = live.length ? live.map(function (tg, i) {
          return '<span class="chip">#' + esc2(tg.word) + '<button type="button" data-ti="' + i + '" aria-label="' + L('빼기') + '">✕</button></span>';
        }).join('') : '<small style="color:var(--sub)">' + L('태그가 없습니다') + '</small>';
        chips._live = live;
      };
      var esc2 = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
      chips.addEventListener('click', function (e) {
        var b = e.target.closest('[data-ti]'); if (!b) return;
        var tg = (chips._live || [])[+b.getAttribute('data-ti')]; if (!tg) return;
        var v = bodyEl.value;
        tg.raws.slice().sort(function (a, b2) { return b2.length - a.length; }).forEach(function (r) { v = v.split(r).join(''); });
        bodyEl.value = v.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+/gm, '');
        drawTags();
      });
      $('#etagadd').addEventListener('click', function () {
        var v = bodyEl.value.replace(/\s+$/, '');
        bodyEl.value = v + (v ? ' ' : '') + '#';
        bodyEl.focus(); var p = bodyEl.value.length; bodyEl.setSelectionRange(p, p);
        bodyEl.dispatchEvent(new Event('input'));
      });
      bodyEl.addEventListener('input', drawTags);
      drawTags();
    }

    // v36.0 게시판 글 꾸미기 — 굵게 · 크기 4단계 · 색 7가지 · 밑줄 · 취소선 (서버에서 허용한 꾸밈만 남김)
    var rbody = $('#rbody'), rtool = $('#rtool');
    if (rbody && rtool) {
      try { document.execCommand('styleWithCSS', false, false); } catch (x) {}
      var savedRange = null;
      function keepSel() { var sel = window.getSelection(); if (sel.rangeCount && rbody.contains(sel.anchorNode)) savedRange = sel.getRangeAt(0).cloneRange(); }
      function backSel() { rbody.focus(); if (savedRange) { var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(savedRange); } }
      document.addEventListener('selectionchange', function () {
        keepSel();
        if (!rbody.contains(document.activeElement) && document.activeElement !== rbody) return;
        $$('[data-cmd]', rtool).forEach(function (b) { var on = false; try { on = document.queryCommandState(b.getAttribute('data-cmd')); } catch (x) {} b.classList.toggle('on', !!on); });
      });
      rtool.addEventListener('pointerdown', function (e) { if (e.target.closest('button')) e.preventDefault(); });   // 버튼을 눌러도 고른 글자가 풀리지 않게
      rtool.addEventListener('mousedown', function (e) { if (e.target.closest('button')) e.preventDefault(); });
      function closePops() { $$('.rpop', rtool).forEach(function (x) { x.classList.remove('open'); }); }
      rtool.addEventListener('click', function (e) {
        var b = e.target.closest('button'); if (!b) return;
        if (b.hasAttribute('data-open')) { var pp = $('#' + b.getAttribute('data-open')); var was = pp.classList.contains('open'); closePops(); if (!was) pp.classList.add('open'); return; }
        backSel();
        if (b.hasAttribute('data-cmd')) document.execCommand(b.getAttribute('data-cmd'), false, null);
        else if (b.hasAttribute('data-size')) document.execCommand('fontSize', false, b.getAttribute('data-size'));
        else if (b.hasAttribute('data-color')) document.execCommand('foreColor', false, b.getAttribute('data-color') || '#2b2a24');
        closePops(); keepSel();
      });
      document.addEventListener('click', function (e) { if (!e.target.closest('#rtool')) closePops(); });
      // 붙여넣기는 글자만 (다른 곳의 글꼴·표·그림이 따라오지 않게)
      rbody.addEventListener('paste', function (e) {
        var tx = (e.clipboardData || window.clipboardData).getData('text/plain'); if (tx == null) return;
        e.preventDefault(); document.execCommand('insertText', false, tx);
      });
      rbody.addEventListener('drop', function (e) { e.preventDefault(); });
    }
    function richText() { return rbody ? String(rbody.innerText || '').replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim() : null; }

    // v35.8 게시판 말머리
    var bcat = $('#bcat');
    if (bcat) bcat.addEventListener('click', function (e) {
      var b = e.target.closest('[data-c]'); if (!b) return;
      $$('[data-c]', bcat).forEach(function (x) { x.classList.toggle('on', x === b); });
      wf.setAttribute('data-board', b.getAttribute('data-c'));
    });
    // v37.7 다른 사람 사진 체크 → 출처 칸 · 오늘 남은 개수
    var srcOn = $('#src_on'), srcBox = $('#srcbox');
    if (srcOn) {
      var srcSync = function () {
        srcBox.classList.toggle('on', srcOn.checked);
        if (srcOn.checked) { $('#srcin').focus(); if (!wf.getAttribute('data-edit')) fetch(B + '/api/me/pace?kind=post', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (r) { if (r && r.srcLeft != null && r.srcLeft < 99) $('#srchint').textContent = r.srcLeft > 0 ? L('오늘 다른 사람 사진을 {n}개 더 올릴 수 있습니다.', { n: r.srcLeft }) : r.srcMsg; }).catch(function () {}); }
      };
      srcOn.addEventListener('change', srcSync);
    }
    wf.addEventListener('submit', function (e) {
      e.preventDefault();
      if (rbody) { $('#body').value = richText(); if ($('#body').value.length > 2000) { var er0 = $('#werr'); er0.textContent = L('내용이 너무 깁니다. 2,000자까지 쓸 수 있습니다.'); er0.style.display = 'block'; return; } }
      var body = $('#body').value.trim();
      var editId = wf.getAttribute('data-edit');
      var err = $('#werr'); err.style.display = 'none';
      var bd = wf.getAttribute('data-board') || '', bt = $('#btitle') ? $('#btitle').value.trim() : '';
      if (bd && bt.length < 2) { err.textContent = L('제목을 2자 이상 입력해 주세요.'); err.style.display = 'block'; return; }
      if (bd && !body && !shots.length) { err.textContent = L('내용을 입력해 주세요.'); err.style.display = 'block'; return; }
      var fd = new FormData();
      fd.append('body', body);
      if (bd) { fd.append('board', bd); fd.append('title', bt); if (rbody) fd.append('rich', rbody.innerHTML); }
      fd.append('species', spChoice || ''); fd.append('species_pick', spManual ? 'user' : 'auto');
      if (srcOn) {
        if (srcOn.checked && $('#srcin').value.trim().length < 2) { err.textContent = L('다른 사람 사진은 출처를 적어 주세요. (예: @닉네임 · 인스타그램)'); err.style.display = 'block'; $('#srcin').focus(); return; }
        fd.append('src_on', srcOn.checked ? '1' : '0'); fd.append('src', srcOn.checked ? $('#srcin').value.trim() : '');
      }
      if (plantId === 'new') {
        var nm = $('#newplantname').value.trim();
        if (!nm) { err.textContent = L('새 식물 이름을 입력해 주세요.'); err.style.display = 'block'; return; }
        fd.append('new_plant', nm);
      } else if (plantId) fd.append('plant_id', plantId);
      var btn = $('#wsubmit'); btn.disabled = true;
      if (editId) {
        var o = { body: body, species: spChoice || '', species_pick: spManual ? 'user' : 'auto' };
        if (bd) { o.board = bd; o.title = bt; if (rbody) o.rich = rbody.innerHTML; }
        if (eth) o.order = $$('[data-ph]', eth).map(function (x) { return x.getAttribute('data-ph'); }).join(',');
        if (plantId === 'new') o.new_plant = $('#newplantname').value.trim(); else if (plantId) o.plant_id = plantId;
        if (srcOn) { o.src_on = srcOn.checked ? '1' : '0'; o.src = srcOn.checked ? $('#srcin').value.trim() : ''; }
        btn.textContent = L('저장하는 중…');
        api('/api/posts/' + editId + '/edit', o).then(function (r) {
          if (!r.ok) { btn.disabled = false; btn.textContent = L('저장'); err.textContent = r.error; err.style.display = 'block'; return; }
          location.href = r.url;
        });
        return;
      }
      if (!shots.length && !body) { btn.disabled = false; err.textContent = L('사진 또는 내용을 입력해 주세요.'); err.style.display = 'block'; return; }
      // v37.14 흐린 사진: 아주 흐리면 다시 고르기만 · 조금 흐리거나 작으면 「그래도 올리기」(이벤트 점수는 운영자 확인 뒤)
      var bx = [], bh = [];
      shots.forEach(function (s, i) { var lv = blurLv(s); if (lv === 2) bx.push(i + 1); else if (lv === 1) bh.push(i + 1); });
      if (bx.length || (bh.length && !wf._blurOk)) {
        btn.disabled = false;
        blurAsk(bx.length ? bx : bh, !bx.length).then(function (go) { if (go) { wf._blurOk = true; if (wf.requestSubmit) wf.requestSubmit(); else btn.click(); } });
        return;
      }
      // v37.7 사진을 다 올리기 전에 속도 제한·다른 사람 사진 개수를 먼저 확인
      fetch(B + '/api/me/pace?kind=post', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).catch(function () { return {}; }).then(function (pc) {
      if (pc && pc.wait) { btn.disabled = false; err.textContent = pc.msg; err.style.display = 'block'; return; }
      if (pc && srcOn && srcOn.checked && pc.srcLeft === 0) { btn.disabled = false; err.textContent = pc.srcMsg; err.style.display = 'block'; return; }
      rq.then(function () {
      shots.forEach(function (s, i) {
        fd.append('f' + i, s.full, 'p' + i + '.jpg');
        fd.append('t' + i, s.thumb, 't' + i + '.jpg');
        fd.append('w' + i, s.w); fd.append('h' + i, s.h);
        if (s.sharp != null) fd.append('s' + i, s.sharp);   // v37.14
      });
      function send() {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', B + '/api/posts');
      xhr.upload.onprogress = function (ev) { if (ev.lengthComputable) btn.textContent = L('올리는 중… {p}%', { p: Math.round(ev.loaded / ev.total * 100) }); };
      xhr.onload = function () {
        var r = {}; try { r = JSON.parse(xhr.responseText); } catch (x) { r = { ok: false, error: L('서버 응답 오류') }; }
        if (r.need === 'terms') {   // v33.6 처음 올릴 때 이용약관 동의 → 동의하면 다시 올림
          termsGate().then(function (ok) { if (ok) send(); else { btn.disabled = false; btn.textContent = L('등록'); } });
          return;
        }
        if (!r.ok) { btn.disabled = false; btn.textContent = L('등록'); err.textContent = r.error; err.style.display = 'block'; return; }
        location.href = r.url;
      };
      xhr.onerror = function () { btn.disabled = false; btn.textContent = L('등록'); err.textContent = L('인터넷 연결을 확인해 주세요.'); err.style.display = 'block'; };
      btn.textContent = L('올리는 중…');
      xhr.send(fd);
      }
      send();
      });
      });
    });
  }

  // =============================================================
  // 로그인 (번호 → 인증번호 → 처음이면 닉네임)
  // =============================================================
  var lg = $('#login');
  if (lg) {
    var next = lg.getAttribute('data-next') || (B + '/');
    var kakao = lg.getAttribute('data-kakao') || '';   // 카카오로 처음 온 분: 휴대폰 확인 뒤 계정에 카카오를 이어 둠
    var phone = '', signup = lg.getAttribute('data-signup') || '', email = '';
    var mode = lg.getAttribute('data-mode') || 'phone';   // v37.0 phone | email
    var e1 = $('#lerr');
    function show(step) { $$('[data-step]', lg).forEach(function (x) { x.style.display = (' ' + x.getAttribute('data-step') + ' ').indexOf(' ' + step + ' ') >= 0 ? (x.classList.contains('ltabs') ? 'flex' : 'block') : 'none'; }); }
    function who() { return mode === 'email' ? { email: email } : { phone: phone, country: country() }; }
    function setMode(m) {
      mode = m; good();
      $$('[data-lmode]', lg).forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-lmode') === m); });
      show(m); var rl = $('#resendlbl'); if (rl) rl.textContent = m === 'email' ? L('메일이 오지 않으면') : L('문자가 오지 않으면');
      var rs = $('#resend'); if (rs) rs.textContent = m === 'email' ? L('주소 다시 입력') : L('번호 다시 입력');
    }
    $$('[data-lmode]', lg).forEach(function (b) { b.onclick = function () { setMode(b.getAttribute('data-lmode')); }; });
    function bad(m) { e1.textContent = m; e1.style.display = 'block'; }
    function good() { e1.style.display = 'none'; }
    var cty = $('#country');
    function country() { return cty ? (cty.value || '82') : '82'; }
    if (cty) cty.onchange = function () {
      var h = $('#intlhint'); if (h) h.style.display = cty.value === '82' ? 'none' : 'block';
      $('#phone').placeholder = cty.value === '82' ? '010-1234-5678' : L('휴대폰 번호');
    };
    $('#sendbtn').onclick = function () {
      phone = $('#phone').value; good();
      if (cty && !cty.value) return bad(L('국가를 먼저 선택해 주세요.'));
      if (country() === '86' && $('#mailbtn')) { setMode('email'); return bad(L('중국(+86) 번호로는 인증 문자를 보낼 수 없습니다. 「이메일」로 로그인해 주세요.')); }
      var b = this; b.disabled = true; b.textContent = L('보내는 중…');
      api('/api/auth/send', { phone: phone, country: country() }).then(function (r) {
        b.disabled = false; b.textContent = L('인증번호 받기');
        if (!r.ok) return bad(r.error);
        show('code'); $('#code').focus();
        $('#sentto').textContent = r.sent_to || ((country() === '82' ? '' : '+' + country() + ' ') + phone);
        if (r.dev_code) { $('#code').value = r.dev_code; toast(L('시험 모드: 인증번호 {code}', { code: r.dev_code })); }
      });
    };
    var mb = $('#mailbtn');
    if (mb) mb.onclick = function () {
      email = $('#email').value.trim(); good();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad(L('이메일 주소를 확인해 주세요.'));
      var b = this; b.disabled = true; b.textContent = L('보내는 중…');
      api('/api/auth/send', { email: email }).then(function (r) {
        b.disabled = false; b.textContent = L('인증번호 받기');
        if (!r.ok) return bad(r.error);
        show('code'); $('#code').focus();
        $('#sentto').textContent = r.sent_to || email;
        if (r.dev_code) { $('#code').value = r.dev_code; toast(L('시험 모드: 인증번호 {code}', { code: r.dev_code })); }
      });
    };
    $('#resend').onclick = function (e) { e.preventDefault(); show(mode); };
    if (signup) show('nick');               // LINE·구글로 처음 온 분 → 바로 닉네임
    else if (mb) setMode(mode);
    $('#codebtn').onclick = function () {
      good(); var b = this; b.disabled = true;
      var body = who(); body.code = $('#code').value; body.kakao = kakao;
      api('/api/auth/verify', body).then(function (r) {
        b.disabled = false;
        if (!r.ok) return bad(r.error);
        if (r.signup) { signup = r.signup; show('nick'); $('#nick').focus(); return; }
        location.href = next;
      });
    };
    $('#nickbtn').onclick = function () {
      good(); var b = this; b.disabled = true;
      api('/api/auth/signup', { signup: signup, nick: $('#nick').value, agree: $('#agree').checked, agree_terms: !!($('#agree2') && $('#agree2').checked), kakao: kakao }).then(function (r) {
        b.disabled = false;
        if (!r.ok) return bad(r.error);
        if (r.ark) toast(L('방주 멤버로 확인되었습니다 ✦'));
        setTimeout(function () { location.href = next; }, r.ark ? 900 : 0);
      });
    };
    ['phone', 'email', 'code', 'nick'].forEach(function (id) {
      var el = $('#' + id); if (!el) return;
      el.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('#' + (id === 'phone' ? 'sendbtn' : id === 'email' ? 'mailbtn' : id === 'code' ? 'codebtn' : 'nickbtn')).click(); } });
    });
  }

  // ---- v37.0 설정: 이메일 연결 (인증번호 → 확인) ----
  var eml = $('#emlink');
  if (eml) {
    eml.onclick = function () { eml.style.display = 'none'; $('#embox').style.display = 'flex'; $('#em_addr').focus(); };
    $('#em_send').onclick = function () {
      var b = this, em = $('#em_addr').value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return toast(L('이메일 주소를 확인해 주세요.'));
      b.disabled = true;
      api('/api/auth/send', { email: em }).then(function (r) {
        b.disabled = false;
        if (!r.ok) return toast(r.error);
        $('#em_code').style.display = ''; $('#em_ok').style.display = ''; $('#em_code').focus();
        if (r.dev_code) { $('#em_code').value = r.dev_code; toast(L('시험 모드: 인증번호 {code}', { code: r.dev_code })); }
        else toast(L('인증번호를 보냈습니다. 메일함(스팸함 포함)을 확인해 주세요.'));
      });
    };
    $('#em_ok').onclick = function () {
      var b = this; b.disabled = true;
      api('/api/auth/verify', { email: $('#em_addr').value.trim(), code: $('#em_code').value, link: 1 }).then(function (r) {
        b.disabled = false;
        if (!r.ok) return toast(r.error);
        location.reload();
      });
    };
  }

  // ---- 보증서 연결 ----
  var cform = $('#certform');
  if (cform) cform.addEventListener('submit', function (e) {
    e.preventDefault();
    var b = $('button', cform); b.disabled = true; b.textContent = L('보증서 확인 중…');
    api('/api/plants/' + cform.getAttribute('data-plant') + '/cert', { input: $('#certinput').value }).then(function (r) {
      b.disabled = false; b.textContent = L('보증서 연결하기');
      if (!r.ok) return toast(r.error);
      toast(r.status === 'ok' ? L('🛡 정품으로 연결되었습니다 ({how})', { how: L(r.how) }) : L('연결 신청이 접수되었습니다. 운영자 확인 후 🛡 배지가 붙습니다.'));
      setTimeout(function () { location.reload(); }, 1100);
    });
  });

  // ---- 홈 화면에 설치 ----
  var deferred = null;
  var bar = $('#install');
  function dismissed() { try { return localStorage.getItem('club_inst_x') === '1'; } catch (x) { return false; } }
  var standalone = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault(); deferred = e;
    if (bar && !dismissed() && !standalone) bar.classList.add('on');
  });
  if (bar && !standalone && !dismissed() && /iphone|ipad|ipod/i.test(navigator.userAgent)) {
    $('.how', bar).textContent = L('아래 공유 버튼 → 「홈 화면에 추가」');
    $('button.go', bar).style.display = 'none';
    bar.classList.add('on');
  }
  if (bar) {
    $('button.go', bar).onclick = function () { if (deferred) { deferred.prompt(); deferred = null; bar.classList.remove('on'); } };
    $('button.x', bar).onclick = function () { bar.classList.remove('on'); try { localStorage.setItem('club_inst_x', '1'); } catch (x) {} };
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register(B + '/sw.js', { scope: B + '/' }).catch(function () {});

  bindStrips(document);
  // 성장일기 줄 — 지금 보는 글이 가운데 오도록 (세로 스크롤은 건드리지 않음)
  $$('.diary').forEach(function (d) {
    var st = $('.dstrip', d), cur = $('.ditem.cur', d);
    if (st && cur) st.scrollLeft = Math.max(0, cur.offsetLeft - st.offsetLeft - (st.clientWidth - cur.clientWidth) / 2);
  });
  // =============================================================
  // v29 — 팔로우 · 폰 알림 · 앱 아이콘 숫자 · 성장일기 공유 카드
  // =============================================================

  // ---- 팔로우 버튼 (온실 · 글 닉네임 옆 · 팔로워 목록) ----
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-follow]');
    if (!b) return;
    e.preventDefault();
    if (needLogin()) return;
    var on = !b.classList.contains('on');
    b.disabled = true;
    api('/api/follow', { nick: b.getAttribute('data-follow'), on: on }).then(function (r) {
      b.disabled = false;
      if (!r.ok) return toast(r.error || L('실패했습니다.'));
      if (b.classList.contains('fmini')) { b.textContent = L('팔로잉'); b.classList.add('on'); b.disabled = true; return; }
      b.classList.toggle('on', !!r.following);
      b.textContent = r.following ? L('팔로잉') : L('＋ 팔로우');
      var c = $('[data-fcount]'); if (c && b.closest('.follow-row')) c.textContent = r.followers;
    });
  });

  // ---- 앱 아이콘 숫자 (홈 화면에 놓은 클럽 아이콘에 안 읽은 알림 수) ----
  try {
    if (LOGGED && 'setAppBadge' in navigator) {
      var nb = $('.top .bell .nb'), n = nb ? parseInt(nb.textContent, 10) || 0 : 0;
      (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(function () {});
    }
  } catch (x) {}

  // ---- 폰 알림 켜기·끄기 (알림 화면) ----
  var pc = $('#pushcard');
  if (pc) (function () {
    var btn = $('[data-pb]', pc), title = $('[data-pt]', pc), sub = $('[data-ps]', pc);
    var key = pc.getAttribute('data-key');
    var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
    var ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var ok = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    function b64u(s) { var p = '='.repeat((4 - s.length % 4) % 4); var r = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); var a = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) a[i] = r.charCodeAt(i); return a; }
    function show(state) {
      pc.classList.toggle('on', state === 'on');
      if (state === 'on') { title.textContent = L('휴대폰 알림이 설정되었습니다.'); btn.textContent = L('끄기'); }
      else { btn.textContent = L('켜기'); }
    }
    if (!ok) {
      if (ios && !standalone) { $('#pushios').style.display = 'block'; btn.style.display = 'none'; }
      else { sub.textContent = L('이 기기는 알림을 지원하지 않습니다.'); btn.style.display = 'none'; }
      return;
    }
    if (ios && !standalone) { $('#pushios').style.display = 'block'; btn.style.display = 'none'; return; }
    navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (s) { show(s && Notification.permission === 'granted' ? 'on' : 'off'); }).catch(function () {});
    btn.onclick = function () {
      btn.disabled = true;
      navigator.serviceWorker.ready.then(function (reg) {
        return reg.pushManager.getSubscription().then(function (s) {
          if (s && pc.classList.contains('on')) {
            return s.unsubscribe().then(function () { return api('/api/push/unsub', { endpoint: s.endpoint }); }).then(function () { show('off'); toast(L('휴대폰 알림이 해제되었습니다.')); });
          }
          btn.textContent = L('켜는 중…');
          return Notification.requestPermission().then(function (perm) {
            if (perm !== 'granted') { show('off'); toast(L('알림을 받으려면 권한 허용이 필요합니다. 휴대폰 설정에서 허용해 주세요.')); return; }
            return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(key) }).then(function (ns) {
              return api('/api/push/sub', { sub: ns.toJSON() }).then(function (r) { if (!r.ok) { show('off'); return toast(r.error || L('실패했습니다.')); } show('on'); toast(L('휴대폰 알림이 설정되었습니다.')); });
            });
          });
        });
      }).catch(function () { show('off'); toast(L('실패했습니다.')); }).then(function () { btn.disabled = false; });
    };
  })();

  // ---- 🎬 성장일기 공유 카드 (폰에서 그림으로 만든다 · 폰 글꼴 사용) ----
  var cbtn = $('#cardbtn'), cdata = $('#carddata');
  if (cbtn && cdata) (function () {
    var D; try { D = JSON.parse(cdata.textContent); } catch (x) { return; }
    var sheet = $('#csheet'), img = $('#cimg'), fmt = 'square', blob = null, busy = false;
    var SANS = '"Apple SD Gothic Neo","Noto Sans KR","Noto Sans CJK KR","Malgun Gothic","PingFang TC","PingFang SC","Microsoft JhengHei",sans-serif';
    var SERIF = '"Playfair Display",Georgia,"Times New Roman",serif';
    var G = '#1F4129', G2 = '#2D6A3E', GOLD = '#B8913F', GOLD2 = '#E2C27A', BG = '#F4F1E8', SUB = '#6b7368', INK = '#1d2a20';
    var cache = {};
    function load(src) {
      if (cache[src]) return cache[src];
      return (cache[src] = new Promise(function (ok, no) { var i = new Image(); i.onload = function () { ok(i); }; i.onerror = no; i.src = src; }));
    }
    function rr(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
    function cover(c, im, x, y, w, h, r) {
      c.save(); rr(c, x, y, w, h, r); c.clip(); c.fillStyle = '#ddd'; c.fillRect(x, y, w, h);
      var s = Math.max(w / im.width, h / im.height), iw = im.width * s, ih = im.height * s;
      c.drawImage(im, x + (w - iw) / 2, y + (h - ih) / 2, iw, ih); c.restore();
    }
    function pill(c, text, x, y, size, bg, fg, alignRight) {
      c.font = '800 ' + size + 'px ' + SANS; var w = c.measureText(text).width + size * 1.2, h = size * 1.7;
      var px = alignRight ? x - w : x; c.fillStyle = bg; rr(c, px, y, w, h, h / 2); c.fill();
      c.fillStyle = fg; c.textBaseline = 'middle'; c.fillText(text, px + size * 0.6, y + h / 2 + 1); c.textBaseline = 'alphabetic';
    }
    function logo(c, x, y, size, color) {
      c.fillStyle = color; c.font = '700 ' + size + 'px ' + SERIF; c.letterSpacing = (size * 0.14) + 'px';
      c.fillText('HAWORTHIA CLUB', x, y); c.font = '700 ' + Math.round(size * 0.42) + 'px ' + SERIF; c.letterSpacing = (size * 0.13) + 'px';
      c.fillStyle = GOLD; c.fillText('BY JIYANG', x, y + size * 0.75); c.letterSpacing = '0px';
    }
    function fit(c, text, maxW) { var t = String(text || ''); if (c.measureText(t).width <= maxW) return t; while (t.length > 1 && c.measureText(t + '…').width > maxW) t = t.slice(0, -1); return t + '…'; }
    function dLabel(e) { return 'D+' + e.day; }
    function draw() {
      var size = fmt === 'story' ? [1080, 1920] : fmt === 'tl' ? [1080, 1350] : [1080, 1080];
      var cv = document.createElement('canvas'); cv.width = size[0]; cv.height = size[1];
      var c = cv.getContext('2d');
      var srcs = [D.first.src, D.last.src].concat(D.tl.map(function (e) { return e.src; }));
      return Promise.all(srcs.map(load).concat([load(D.qr), document.fonts && document.fonts.load ? document.fonts.load('700 40px "Playfair Display"').catch(function () {}) : null])).then(function (ims) {
        var A = ims[0], Z = ims[1], TL = ims.slice(2, 2 + D.tl.length), QR = ims[2 + D.tl.length];
        var tagTxt = '#' + D.tag;
        if (fmt === 'story') {
          c.fillStyle = BG; c.fillRect(0, 0, 1080, 1920);
          logo(c, 64, 118, 44, G);
          c.font = '800 62px ' + SANS; c.fillStyle = G2; c.fillText(fit(c, tagTxt, 950), 64, 268);
          c.fillStyle = INK; c.fillText(fit(c, D.L.days, 950), 64, 344);
          c.font = '500 30px ' + SANS; c.fillStyle = SUB; c.fillText('@' + D.nick + ' · ' + D.L.count, 64, 396);
          cover(c, A, 64, 440, 952, 600, 28); pill(c, dLabel(D.first), 88, 464, 34, 'rgba(31,65,41,.88)', '#fff'); pill(c, D.first.date, 88, 966, 24, 'rgba(255,255,255,.9)', INK);
          c.font = '800 38px ' + SANS; c.fillStyle = GOLD; c.textAlign = 'center'; c.fillText(D.L.after, 540, 1092); c.textAlign = 'left';
          cover(c, Z, 64, 1120, 952, 600, 28); pill(c, dLabel(D.last), 88, 1144, 34, GOLD, '#fff'); pill(c, D.last.date, 88, 1646, 24, 'rgba(255,255,255,.9)', INK);
          c.fillStyle = '#fff'; rr(c, 64, 1748, 952, 120, 26); c.fill();
          c.drawImage(QR, 84, 1758, 100, 100);
          c.fillStyle = INK; c.font = '800 32px ' + SANS; c.fillText(fit(c, D.L.foot, 780), 208, 1802);
          c.fillStyle = SUB; c.font = '500 26px ' + SANS; c.fillText(D.host, 208, 1844);
        } else if (fmt === 'tl') {
          c.fillStyle = G; c.fillRect(0, 0, 1080, 1350);
          logo(c, 60, 104, 34, '#fff');
          c.font = '800 50px ' + SANS; c.fillStyle = GOLD2; var tw = c.measureText(tagTxt).width;
          c.fillText(fit(c, tagTxt, 640), 60, 210); c.fillStyle = '#fff'; c.fillText(' ' + D.L.diary, 60 + Math.min(tw, 640), 210);
          var n = TL.length, top = 250, bottom = 1350 - 190, gap = 22, h = Math.min(300, Math.floor((bottom - top - gap * (n - 1)) / n)), w = Math.round(h * 4 / 3);
          TL.forEach(function (im, i) {
            var y = top + i * (h + gap), e = D.tl[i];
            cover(c, im, 60, y, w, h, 22);
            c.fillStyle = GOLD2; c.font = '800 44px ' + SANS; c.fillText(dLabel(e), 60 + w + 30, y + h / 2 - 14);
            c.fillStyle = 'rgba(255,255,255,.88)'; c.font = '500 28px ' + SANS; c.fillText(e.date, 60 + w + 30, y + h / 2 + 30);
            if (e.note) c.fillText(fit(c, e.note, 1080 - (60 + w + 30) - 50), 60 + w + 30, y + h / 2 + 68);
          });
          c.fillStyle = 'rgba(255,255,255,.9)'; c.font = '500 26px ' + SANS; c.fillText(fit(c, '@' + D.nick + ' · ' + D.host, 800), 60, 1300);
          c.fillStyle = '#fff'; rr(c, 920, 1180, 110, 110, 10); c.fill(); c.drawImage(QR, 925, 1185, 100, 100);
        } else {
          c.fillStyle = BG; c.fillRect(0, 0, 1080, 1080);
          logo(c, 54, 100, 36, G);
          c.font = '500 28px ' + SANS; c.fillStyle = SUB; c.textAlign = 'right'; c.fillText(fit(c, '@' + D.nick, 360), 1026, 110); c.textAlign = 'left';
          c.font = '800 46px ' + SANS; c.fillStyle = G2; var t1 = fit(c, tagTxt, 640); c.fillText(t1, 54, 210);
          var w1 = c.measureText(t1).width; c.fillStyle = INK; c.fillText(fit(c, ' · ' + D.L.change, 1026 - 54 - w1), 54 + w1, 210);
          cover(c, A, 54, 252, 452, 560, 28); pill(c, dLabel(D.first), 76, 274, 34, 'rgba(31,65,41,.88)', '#fff'); pill(c, D.first.date, 76, 762, 24, 'rgba(255,255,255,.9)', INK);
          c.fillStyle = GOLD; c.font = '900 40px ' + SANS; c.textAlign = 'center'; c.fillText('→', 540, 546); c.textAlign = 'left';
          cover(c, Z, 574, 252, 452, 560, 28); pill(c, dLabel(D.last), 596, 274, 34, GOLD, '#fff'); pill(c, D.last.date, 596, 762, 24, 'rgba(255,255,255,.9)', INK);
          c.fillStyle = SUB; c.font = '500 28px ' + SANS; c.fillText(fit(c, D.host + ' · ' + D.L.club, 760), 54, 950);
          c.drawImage(QR, 916, 860, 110, 110);
        }
        return new Promise(function (ok) { cv.toBlob(function (b) { ok(b); }, 'image/jpeg', 0.9); });
      });
    }
    function render() {
      if (busy) return; busy = true; blob = null;
      sheet.classList.add('wait');
      draw().then(function (b) {
        blob = b; if (img._u) URL.revokeObjectURL(img._u);
        img._u = URL.createObjectURL(b); img.src = img._u;
      }).catch(function () { toast(L('사진을 만들지 못했습니다.')); }).then(function () { busy = false; sheet.classList.remove('wait'); });
    }
    function fileName() { return 'haworthia-' + String(D.tag).replace(/[^\w가-힣]/g, '') + '-D' + D.span + '-' + fmt + '.jpg'; }
    cbtn.onclick = function () { sheet.hidden = false; document.body.classList.add('noscroll'); if (!blob) render(); };
    $$('[data-close]', sheet).forEach(function (x) { x.onclick = function () { sheet.hidden = true; document.body.classList.remove('noscroll'); }; });
    $$('[data-fmt]', sheet).forEach(function (x) {
      x.onclick = function () { if (busy || fmt === x.getAttribute('data-fmt')) return; fmt = x.getAttribute('data-fmt'); $$('[data-fmt]', sheet).forEach(function (y) { y.classList.toggle('on', y === x); }); render(); };
    });
    $('#csave').onclick = function () {
      if (!blob) return;
      var a = document.createElement('a'); a.href = img._u; a.download = fileName(); document.body.appendChild(a); a.click(); a.remove();
      toast(L('사진이 저장되었습니다.'));
    };
    $('#cshare').onclick = function () {
      if (!blob) return;
      var file = null;
      try { file = new File([blob], fileName(), { type: 'image/jpeg' }); } catch (x) {}
      var text = '#' + D.tag + ' ' + D.L.days + '\n' + D.url;
      if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], text: text }).catch(function () {});
      } else if (navigator.share) {
        navigator.share({ title: '#' + D.tag, text: text, url: D.url }).catch(function () {});
      } else if (navigator.clipboard) {
        navigator.clipboard.writeText(D.url).then(function () { toast(L('주소를 복사했습니다.')); });
      }
    };
    window.__clubCard = { draw: function (f) { fmt = f; return draw(); } }; // 시험용
  })();
})();
