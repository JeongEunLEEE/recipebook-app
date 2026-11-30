/* 우리집 레시피북 (공개용) — Supabase 연결층
   레시피북 화면 코드는 그대로 두고, 저장소(db)·사진(assets)·사용자(user)를 Supabase로 연결해요.
   - 가입한 사람마다 레시피북(books)이 하나 생기고, 짝꿍은 초대 코드로 같은 레시피북에 들어와요.
   - docs: (book_id, col, id, data) 한 줄 = 기록 하나 / photos 버킷: <book_id>/<사진id>
   - AI 기능(sample)은 꺼져 있어요. */
(function () {
  var cfg = window.RECIPEBOOK_CONFIG || {};
  var configured = cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY && !/YOUR-/.test(cfg.SUPABASE_URL + cfg.SUPABASE_ANON_KEY);
  var sb = configured && window.supabase ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY) : null;
  window.__sb = sb;
  var BUCKET = 'photos';
  var me = null, book = null, members = [];

  /* ---------- 사진 주소 (서명된 URL, 7일) ---------- */
  var signed = {}, requested = {}, queue = [], timer = null;
  function path(id) { return book.id + '/' + id; }
  function flush() {
    timer = null;
    var ids = queue.splice(0, queue.length);
    if (!ids.length || !sb || !book) return;
    var chunks = [];
    for (var i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
    Promise.all(chunks.map(function (c) {
      return sb.storage.from(BUCKET).createSignedUrls(c.map(path), 60 * 60 * 24 * 7).then(function (r) {
        (r.data || []).forEach(function (d) { if (d && d.signedUrl) signed[String(d.path).split('/').pop()] = d.signedUrl; });
      });
    })).then(function () { window.dispatchEvent(new Event('media-signed')); });
  }
  window.__mediaUrl = function (id) {
    if (!id) return '';
    if (signed[id]) return signed[id];
    if (!requested[id]) { requested[id] = 1; queue.push(id); if (!timer) timer = setTimeout(flush, 30); }
    return '';
  };

  /* ---------- db: 아티팩트와 같은 모양 ---------- */
  function q(p) { return p.then(function (r) { if (r && r.error) throw r.error; return r ? r.data : null; }); }
  var cols = {}, channel = null;
  function colState(col) { if (!cols[col]) cols[col] = { map: new Map(), subs: [] }; return cols[col]; }
  function emit(col) {
    var st = colState(col);
    var snap = { docs: Array.from(st.map, function (e) { var d = e[1]; return { id: e[0], exists: true, data: function () { return d; } }; }), metadata: { fromCache: false } };
    st.subs.forEach(function (cb) { try { cb(snap); } catch (e) { console.error(e); } });
  }
  function refetch(col, id) {
    return sb.from('docs').select('id,data').eq('book_id', book.id).eq('col', col).eq('id', id).maybeSingle().then(function (r) {
      var st = colState(col);
      if (r.data) st.map.set(id, r.data.data); else st.map.delete(id);
      emit(col);
    });
  }
  function startRealtime() {
    if (channel) return;
    channel = sb.channel('docs-' + book.id)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs', filter: 'book_id=eq.' + book.id }, function (p) {
        var row = p.eventType === 'DELETE' ? p.old : p.new;
        if (!row || !row.col) return;
        var st = colState(row.col);
        if (p.eventType === 'DELETE') st.map.delete(row.id); else st.map.set(row.id, row.data);
        emit(row.col);
      })
      .subscribe();
  }
  var db = {
    collection: function (col) {
      return {
        doc: function (id) {
          return {
            set: function (data) { return q(sb.from('docs').upsert({ book_id: book.id, col: col, id: id, data: data })).then(function () { return refetch(col, id); }); },
            update: function (data) { return q(sb.rpc('merge_doc', { p_col: col, p_id: id, p_patch: data })).then(function () { return refetch(col, id); }); },
            delete: function () { return q(sb.from('docs').delete().eq('book_id', book.id).eq('col', col).eq('id', id)).then(function () { return refetch(col, id); }); }
          };
        },
        onSnapshot: function (cb, onErr) {
          var st = colState(col);
          st.subs.push(cb);
          if (!st.started) {
            st.started = true;
            sb.from('docs').select('id,data').eq('book_id', book.id).eq('col', col).limit(5000).then(function (r) {
              if (r.error) { if (onErr) onErr(r.error); return; }
              (r.data || []).forEach(function (row) { st.map.set(row.id, row.data); });
              emit(col);
            });
            startRealtime();
          } else if (st.map.size) { setTimeout(function () { emit(col); }, 0); }
          return function () { st.subs = st.subs.filter(function (f) { return f !== cb; }); };
        }
      };
    }
  };

  /* ---------- 사진 업로드 ---------- */
  function newId() { return (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/[^a-z0-9]/gi, '').slice(0, 32); }
  var assets = {
    upload: function (blob) {
      var id = newId();
      return q(sb.storage.from(BUCKET).upload(path(id), blob, { contentType: blob.type || 'image/jpeg', upsert: false }))
        .then(function () { return sb.storage.from(BUCKET).createSignedUrl(path(id), 60 * 60 * 24 * 7); })
        .then(function (r) { if (r && r.data && r.data.signedUrl) signed[id] = r.data.signedUrl; requested[id] = 1; return { id: id, url: null }; });
    }
  };

  /* ---------- 사용자 ---------- */
  var user = {
    id: function () { return Promise.resolve(me ? me.user_id : null); },
    profiles: function (ids) {
      var out = {};
      (ids || []).forEach(function (i) { var p = members.find(function (m) { return m.user_id === i; }); if (p) out[i] = { name: p.name || '' }; });
      return Promise.resolve(out);
    }
  };

  /* ---------- 화면: 로그인 · 가입 · 레시피북 만들기 · 설정 ---------- */
  var readyResolve, ready = new Promise(function (r) { readyResolve = r; });
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function css() {
    var st = document.createElement('style');
    st.textContent = '[hidden]{display:none!important}.aibox,[data-act=reffill],[data-act=refpend],#bkbtn{display:none!important}' +
      '.sbov{position:fixed;inset:0;z-index:100;background:var(--wall,#faf7f1);display:grid;place-items:center;padding:20px;overflow:auto}' +
      '.sbov.dim{background:rgba(40,34,60,.45)}' +
      '.sbcard{background:#fff;border:1px solid #e8e3da;border-radius:14px;padding:28px 24px;width:min(400px,100%);display:grid;gap:12px;color:#3b3742;font-family:"Noto Sans KR",system-ui,sans-serif}' +
      '.sbcard h1{font-family:"Noto Serif KR",serif;font-weight:400;font-size:26px;margin:0 0 2px}' +
      '.sbcard h2{font-family:"Noto Serif KR",serif;font-weight:500;font-size:17px;margin:6px 0 0}' +
      '.sbcard p{margin:0;color:#8b8590;font-size:13.5px;line-height:1.6}' +
      '.sbcard input{height:44px;border:1px solid #e8e3da;border-radius:10px;padding:0 12px;font-size:16px;width:100%;box-sizing:border-box}' +
      '.sbcard button{height:46px;border:0;border-radius:999px;background:#f7b9cb;color:#3d3650;font-weight:600;font-size:15px;cursor:pointer}' +
      '.sbcard button.ghost{background:transparent;border:1px solid #e8e3da;font-weight:500}' +
      '.sbcard .link{background:none;border:0;height:auto;color:#d4628a;font-weight:500;font-size:13.5px;padding:0;text-align:left}' +
      '.sbcard .err{color:#c2416b;font-size:13px;min-height:18px}' +
      '.sbcard .code{font:600 26px/1.2 ui-monospace,Menlo,monospace;letter-spacing:.12em;text-align:center;padding:12px;border:1px dashed #e8e3da;border-radius:10px;background:#fcfbf8}' +
      '.sbcard .tabs2{display:flex;border-bottom:1px solid #e8e3da}.sbcard .tabs2 button{flex:1;background:none;border-radius:0;height:40px;color:#8b8590;font-weight:500;border-bottom:2px solid transparent}.sbcard .tabs2 button.on{color:#3b3742;border-bottom-color:#3b3742}' +
      '.sbcard ul{margin:0;padding:0;list-style:none;font-size:14px}.sbcard li{padding:6px 0;border-bottom:1px solid #f0ece4}' +
      '.sbfoot{font-size:12px;color:#8b8590;text-align:center}.sbfoot a{color:#8b8590}' +
      '#sb-menu{position:fixed;right:12px;bottom:12px;z-index:30;border:1px solid #e8e3da;background:#fff;border-radius:999px;padding:7px 13px;font-size:12.5px;color:#6b6574;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.05)}';
    document.head.appendChild(st);
  }
  function overlay(id, html, dim) {
    var el = document.getElementById(id);
    if (!el) { el = document.createElement('div'); el.id = id; el.className = 'sbov' + (dim ? ' dim' : ''); document.body.appendChild(el); }
    el.innerHTML = '<div class="sbcard">' + html + '</div>';
    el.hidden = false;
    return el;
  }
  function hide(id) { var el = document.getElementById(id); if (el) el.hidden = true; }
  var FOOT = '<div class="sbfoot"><a href="privacy.html" target="_blank">개인정보처리방침</a></div>';

  function showAuth(mode, msg) {
    mode = mode || 'login';
    var el = overlay('sb-auth',
      '<h1>♡ 우리집 레시피북</h1><p>유튜브 보고 만든 요리, 둘이 함께 기록하는 레시피북이에요.</p>' +
      '<div class="tabs2"><button type="button" data-m="login" class="' + (mode === 'login' ? 'on' : '') + '">로그인</button><button type="button" data-m="signup" class="' + (mode === 'signup' ? 'on' : '') + '">회원가입</button></div>' +
      '<form id="sb-f" style="display:grid;gap:10px">' +
      '<input type="email" id="sb-email" placeholder="이메일" autocomplete="username" required>' +
      '<input type="password" id="sb-pw" placeholder="비밀번호 (6자 이상)" minlength="6" autocomplete="' + (mode === 'login' ? 'current-password' : 'new-password') + '" required>' +
      '<div class="err" id="sb-err">' + esc(msg || '') + '</div>' +
      '<button type="submit">' + (mode === 'login' ? '로그인' : '가입하기') + '</button></form>' +
      (mode === 'login' ? '<button type="button" class="link" id="sb-forgot">비밀번호를 잊었어요</button>' : '<p>가입하면 <a href="privacy.html" target="_blank">개인정보처리방침</a>에 동의하는 것으로 봐요.</p>') + FOOT);
    el.querySelectorAll('[data-m]').forEach(function (b) { b.onclick = function () { showAuth(b.dataset.m); }; });
    var err = el.querySelector('#sb-err');
    el.querySelector('#sb-f').onsubmit = function (e) {
      e.preventDefault();
      var email = el.querySelector('#sb-email').value.trim(), pw = el.querySelector('#sb-pw').value;
      err.textContent = mode === 'login' ? '로그인 중…' : '가입 중…';
      if (mode === 'login') {
        sb.auth.signInWithPassword({ email: email, password: pw }).then(function (r) {
          if (r.error) { err.textContent = /confirm/i.test(r.error.message) ? '메일함에서 가입 확인 링크를 먼저 눌러 주세요.' : '이메일이나 비밀번호가 맞지 않아요.'; return; }
          afterLogin(r.data.session);
        });
      } else {
        sb.auth.signUp({ email: email, password: pw, options: { emailRedirectTo: location.href.split('#')[0] } }).then(function (r) {
          if (r.error) { err.textContent = /registered|exists/i.test(r.error.message) ? '이미 가입된 이메일이에요. 로그인해 주세요.' : '가입하지 못했어요: ' + r.error.message; return; }
          if (r.data.session) afterLogin(r.data.session);
          else showAuth('login', '가입 확인 메일을 보냈어요. 메일의 링크를 누른 뒤 로그인해 주세요.');
        });
      }
    };
    var fg = el.querySelector('#sb-forgot');
    if (fg) fg.onclick = function () {
      var email = el.querySelector('#sb-email').value.trim();
      if (!email) { err.textContent = '이메일을 먼저 적어 주세요.'; return; }
      sb.auth.resetPasswordForEmail(email, { redirectTo: location.href.split('#')[0] }).then(function () { err.textContent = '비밀번호 재설정 메일을 보냈어요.'; });
    };
  }

  function showOnboard(msg) {
    var el = overlay('sb-onb',
      '<h1>레시피북 시작하기</h1><p>처음이면 새 레시피북을 만들고, 짝꿍이 이미 만들었다면 초대 코드로 들어가세요.</p>' +
      '<input id="sb-myname" placeholder="내 이름 (예: 지민)" maxlength="20">' +
      '<h2>새 레시피북 만들기</h2><input id="sb-bookname" placeholder="레시피북 이름 (예: 지민이네)" maxlength="20">' +
      '<button type="button" id="sb-create">만들기</button>' +
      '<h2>초대 코드로 참여하기</h2><input id="sb-code" placeholder="초대 코드 8자리" maxlength="8" style="text-transform:uppercase;letter-spacing:.1em">' +
      '<button type="button" class="ghost" id="sb-join">참여하기</button>' +
      '<div class="err" id="sb-err2">' + esc(msg || '') + '</div>' +
      '<button type="button" class="link" id="sb-out1">다른 계정으로 로그인</button>');
    var err = el.querySelector('#sb-err2');
    function name() { return el.querySelector('#sb-myname').value.trim(); }
    el.querySelector('#sb-create').onclick = function () {
      if (!name()) { err.textContent = '내 이름을 적어 주세요.'; return; }
      err.textContent = '만드는 중…';
      sb.rpc('create_book', { p_book_name: el.querySelector('#sb-bookname').value.trim() || name(), p_my_name: name() }).then(function (r) {
        if (r.error) { err.textContent = '만들지 못했어요: ' + r.error.message; return; }
        hide('sb-onb'); loadBook();
      });
    };
    el.querySelector('#sb-join').onclick = function () {
      var code = el.querySelector('#sb-code').value.trim();
      if (!name()) { err.textContent = '내 이름을 적어 주세요.'; return; }
      if (code.length < 8) { err.textContent = '초대 코드 8자리를 넣어 주세요.'; return; }
      err.textContent = '들어가는 중…';
      sb.rpc('join_book', { p_code: code, p_my_name: name() }).then(function (r) {
        if (r.error) { err.textContent = /invalid_code/.test(r.error.message) ? '초대 코드가 맞지 않아요. 짝꿍에게 다시 확인해 주세요.' : '참여하지 못했어요: ' + r.error.message; return; }
        hide('sb-onb'); loadBook();
      });
    };
    el.querySelector('#sb-out1').onclick = function () { sb.auth.signOut().then(function () { location.reload(); }); };
  }

  function applyBookName() {
    var n = (book && book.name) || '우리집';
    var a = document.getElementById('bookname'); if (a) a.textContent = n;
    var b = document.getElementById('bookintro'); if (b) b.textContent = n + ' 레시피 끄적끄적';
    document.title = n + '의 레시피북';
  }

  function showSettings(msg) {
    var mine = members.find(function (m) { return m.user_id === me.user_id; }) || {};
    var el = overlay('sb-set',
      '<h1>설정</h1>' +
      '<h2>짝꿍 초대 코드</h2><p>짝꿍이 가입한 뒤 \'초대 코드로 참여하기\'에 이 코드를 넣으면 같은 레시피북을 함께 써요.</p>' +
      '<div class="code" id="sb-codev">' + esc(book.invite_code) + '</div>' +
      '<div style="display:flex;gap:8px"><button type="button" id="sb-copy" style="flex:1">코드 복사</button><button type="button" class="ghost" id="sb-reset" style="flex:1">새 코드 만들기</button></div>' +
      '<h2>함께 쓰는 사람</h2><ul>' + members.map(function (m) { return '<li>' + esc(m.name || '이름 없음') + (m.user_id === me.user_id ? ' (나)' : '') + '</li>'; }).join('') + '</ul>' +
      '<h2>레시피북 이름</h2><input id="sb-bn" value="' + esc(book.name) + '" maxlength="20">' +
      '<h2>내 이름</h2><input id="sb-mn" value="' + esc(mine.name || '') + '" maxlength="20">' +
      '<div class="err" id="sb-err3">' + esc(msg || '') + '</div>' +
      '<button type="button" id="sb-save">저장</button>' +
      '<div style="display:flex;gap:8px"><button type="button" class="ghost" id="sb-close" style="flex:1">닫기</button><button type="button" class="ghost" id="sb-out2" style="flex:1">로그아웃</button></div>' + FOOT, true);
    var err = el.querySelector('#sb-err3');
    el.onclick = function (e) { if (e.target === el) hide('sb-set'); };
    el.querySelector('#sb-close').onclick = function () { hide('sb-set'); };
    el.querySelector('#sb-out2').onclick = function () { sb.auth.signOut().then(function () { location.reload(); }); };
    el.querySelector('#sb-copy').onclick = function () {
      var t = book.invite_code;
      (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { err.textContent = '복사했어요. 짝꿍에게 보내 주세요.'; }, function () { err.textContent = '코드를 길게 눌러 복사해 주세요.'; });
    };
    el.querySelector('#sb-reset').onclick = function () {
      sb.rpc('reset_invite_code').then(function (r) { if (r.error) { err.textContent = '바꾸지 못했어요.'; return; } book.invite_code = r.data; el.querySelector('#sb-codev').textContent = r.data; err.textContent = '새 코드로 바꿨어요. 예전 코드는 더 이상 안 돼요.'; });
    };
    el.querySelector('#sb-save').onclick = function () {
      var bn = el.querySelector('#sb-bn').value.trim() || '우리집', mn = el.querySelector('#sb-mn').value.trim();
      err.textContent = '저장 중…';
      Promise.all([
        sb.from('books').update({ name: bn }).eq('id', book.id),
        sb.from('profiles').update({ name: mn }).eq('user_id', me.user_id)
      ]).then(function (rs) {
        if (rs.some(function (r) { return r.error; })) { err.textContent = '저장하지 못했어요.'; return; }
        book.name = bn; mine.name = mn; applyBookName(); err.textContent = '저장했어요.';
        window.dispatchEvent(new Event('media-signed'));
      });
    };
  }

  function loadBook() {
    return Promise.all([
      sb.from('profiles').select('user_id,book_id,name').eq('user_id', me.user_id).maybeSingle(),
    ]).then(function (rs) {
      var p = rs[0].data;
      if (!p) { showOnboard(); return; }
      return Promise.all([
        sb.from('books').select('id,name,invite_code').eq('id', p.book_id).maybeSingle(),
        sb.from('profiles').select('user_id,name').eq('book_id', p.book_id)
      ]).then(function (r2) {
        book = r2[0].data; members = r2[1].data || [];
        if (!book) { showOnboard('레시피북을 불러오지 못했어요.'); return; }
        applyBookName();
        if (!document.getElementById('sb-menu')) {
          var b = document.createElement('button'); b.id = 'sb-menu'; b.textContent = '⚙ 설정 · 짝꿍 초대';
          b.onclick = function () { showSettings(); };
          document.body.appendChild(b);
        }
        readyResolve(true);
      });
    });
  }

  function afterLogin(session) {
    if (!session) { showAuth('login'); return; }
    me = { user_id: session.user.id, email: session.user.email };
    hide('sb-auth');
    loadBook();
  }

  function start() {
    css();
    if (!sb) { overlay('sb-auth', '<h1>설정이 필요해요</h1><p>config.js에 Supabase 주소와 publishable(anon) 키를 넣어 주세요. (README 3단계)</p>'); return; }
    sb.auth.getSession().then(function (r) { afterLogin(r.data && r.data.session); });
    sb.auth.onAuthStateChange(function (ev, session) {
      if (ev === 'PASSWORD_RECOVERY') {
        var pw = prompt('새 비밀번호를 입력해 주세요 (6자 이상)');
        if (pw) sb.auth.updateUser({ password: pw }).then(function (r) { alert(r.error ? '바꾸지 못했어요.' : '비밀번호를 바꿨어요.'); });
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  window.claude = {
    use: function (name) {
      if (!sb) return new Promise(function () {});
      return ready.then(function () { return { db: db, user: user, assets: assets }[name] || null; });
    }
  };
})();
