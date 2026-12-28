/**
 * StreamLink — Render.com / Node.js Sunucusu
 * (Gerçek Tek Cihaz Kilidi + Gizli M3U8 Proxy + Yönetim Paneli)
 *
 * Sıfır harici paket gerektirir (Node.js 18+ yerleşik modülleri ile çalışır).
 *
 * Render.com Ortam Değişkeni (Environment Variable):
 * - ADMIN_KEY = (kendi yönetim şifreniz, örn: YayinAdmin2026!)
 *
 * Kullanım:
 * - Yönetim Paneli: https://<render-adresiniz>/
 * - İzleyici Linki: https://<render-adresiniz>/watch/<TOKEN>
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ADMIN_KEY = (process.env.ADMIN_KEY || '').trim();
const DATA_FILE = path.join(__dirname, 'sessions.json');

// Bellek + disk üzerinde oturum saklama
const sessions = new Map();

function loadSessions() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        Object.entries(parsed).forEach(([k, v]) => sessions.set(k, v));
      }
    }
  } catch (e) {
    console.error('sessions.json okunamadı:', e.message);
  }
}

function persistSessions() {
  try {
    const obj = {};
    for (const [k, v] of sessions.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (e) {
    console.error('sessions.json yazılamadı:', e.message);
  }
}

loadSessions();

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key, X-Device-Id',
};

function sendJson(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS });
  res.end(JSON.stringify(data));
}

function sendHtml(res, html, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function sendText(res, text, status = 200) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function getBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function randomToken(len = 16) {
  return crypto.randomBytes(len).toString('hex').slice(0, len);
}

function toBase64Url(str) {
  return Buffer.from(str, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function fromBase64Url(b64u) {
  let b64 = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64').toString('utf8');
}

function requireAdmin(req, res) {
  if (!ADMIN_KEY) {
    sendJson(res, { error: 'Render Environment kısmında ADMIN_KEY ayarlanmamış.' }, 500);
    return false;
  }
  const sent = String(req.headers['x-admin-key'] || '').trim();
  if (sent !== ADMIN_KEY) {
    sendJson(res, { error: 'Yönetim şifresi hatalı.' }, 401);
    return false;
  }
  return true;
}

function checkSession(record, deviceId) {
  if (!record) return { ok: false, status: 404, msg: 'Yayın linki geçersiz veya iptal edildi.' };
  if (record.expiresAt && Date.now() > record.expiresAt) {
    return { ok: false, status: 410, msg: 'Bu yayın linkinin süresi dolmuş.' };
  }
  if (!deviceId || deviceId.length < 8) {
    return { ok: false, status: 403, msg: 'Cihaz kimliği doğrulanamadı.' };
  }
  if (record.lockedDeviceId && record.lockedDeviceId !== deviceId) {
    return {
      ok: false,
      status: 403,
      msg: 'Bu link başka bir cihazda zaten kullanıldı. Yalnızca ilk giriş yapan tek cihaz izleyebilir.',
    };
  }
  return { ok: true };
}

function rewriteM3u8(body, upstreamUrl, token, deviceId) {
  return body
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          const abs = new URL(uri, upstreamUrl).href;
          return `URI="/hls/${token}/seg?d=${encodeURIComponent(deviceId)}&u=${encodeURIComponent(toBase64Url(abs))}"`;
        });
      }
      const abs = new URL(trimmed, upstreamUrl).href;
      const enc = toBase64Url(abs);
      if (/\.m3u8(\?|$)/i.test(trimmed)) {
        return `/hls/${token}/playlist.m3u8?d=${encodeURIComponent(deviceId)}&u=${encodeURIComponent(enc)}`;
      }
      return `/hls/${token}/seg?d=${encodeURIComponent(deviceId)}&u=${encodeURIComponent(enc)}`;
    })
    .join('\n');
}

const server = http.createServer(async (req, res) => {
  try {
    const parsed = new URL(req.url, getBaseUrl(req));
    const pathname = parsed.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      return res.end();
    }

    // Sağlık kontrolü (Render için)
    if (pathname === '/health') {
      return sendJson(res, { ok: true });
    }

    // 1. Yönetim Paneli
    if (pathname === '/' || pathname === '/admin') {
      return sendHtml(res, ADMIN_HTML);
    }

    // 2. İzleyici Sayfası
    const watchMatch = pathname.match(/^\/watch\/([a-zA-Z0-9_-]+)$/);
    if (watchMatch) {
      const token = watchMatch[1];
      const record = sessions.get(token);
      if (!record) return sendHtml(res, ERROR_HTML('Yayın bulunamadı veya link iptal edildi.'), 404);
      if (record.expiresAt && Date.now() > record.expiresAt) {
        return sendHtml(res, ERROR_HTML('Bu yayın linkinin süresi dolmuş.'), 410);
      }
      return sendHtml(res, VIEWER_HTML(token, record.title || 'Canlı Yayın', record.mode || 'auth'));
    }

    // 3. Admin API: Token Oluştur
    if (pathname === '/api/create' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const body = await readJsonBody(req);
      const m3u8Url = String(body.m3u8Url || '').trim();
      if (!/^https?:\/\//i.test(m3u8Url)) {
        return sendJson(res, { error: 'Geçerli bir http/https M3U8 adresi girin.' }, 400);
      }
      const mode = body.mode === 'single_device' ? 'single_device' : 'auth';
      const title = String(body.title || 'Canlı Yayın').trim().slice(0, 80);
      const username = mode === 'auth' ? String(body.username || '').trim().toLowerCase() : '';
      const password = mode === 'auth' ? String(body.password || '').trim() : '';
      if (mode === 'auth' && (!username || !password)) {
        return sendJson(res, { error: 'Kullanıcı adı ve şifre zorunludur.' }, 400);
      }
      const hours = Number(body.hours || 24);
      const expiresAt = hours > 0 ? Date.now() + hours * 3600 * 1000 : null;
      const token = randomToken(16);
      const record = {
        token,
        title,
        m3u8Url,
        mode,
        username,
        password,
        createdAt: Date.now(),
        expiresAt,
        lockedDeviceId: null,
        lockedAt: null,
      };
      sessions.set(token, record);
      persistSessions();
      return sendJson(res, {
        ok: true,
        token,
        title,
        mode,
        username,
        password,
        expiresAt,
        watchUrl: `${getBaseUrl(req)}/watch/${token}`,
      });
    }

    // 4. Admin API: Listele
    if (pathname === '/api/list' && req.method === 'GET') {
      if (!requireAdmin(req, res)) return;
      const base = getBaseUrl(req);
      const items = Array.from(sessions.values())
        .map((r) => ({
          token: r.token,
          title: r.title,
          mode: r.mode,
          username: r.username,
          createdAt: r.createdAt,
          expiresAt: r.expiresAt,
          locked: !!r.lockedDeviceId,
          lockedAt: r.lockedAt,
          watchUrl: `${base}/watch/${r.token}`,
        }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      return sendJson(res, { items });
    }

    // 5. Admin API: Cihaz Kilidini Sıfırla
    if (pathname === '/api/reset' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const { token } = await readJsonBody(req);
      const record = sessions.get(token);
      if (!record) return sendJson(res, { error: 'Token bulunamadı.' }, 404);
      record.lockedDeviceId = null;
      record.lockedAt = null;
      sessions.set(token, record);
      persistSessions();
      return sendJson(res, { ok: true });
    }

    // 6. Admin API: İptal Et / Sil
    if (pathname === '/api/delete' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const { token } = await readJsonBody(req);
      sessions.delete(token);
      persistSessions();
      return sendJson(res, { ok: true });
    }

    // 7. İzleyici API: Doğrula ve İlk Cihaza Kilitle
    if (pathname === '/api/viewer-auth' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const token = String(body.token || '');
      const deviceId = String(body.deviceId || '');
      const record = sessions.get(token);
      const check = checkSession(record, deviceId);
      if (!check.ok) {
        return sendJson(
          res,
          { error: check.msg, locked: check.status === 403 && !!(record && record.lockedDeviceId) },
          check.status
        );
      }
      if (record.mode === 'auth') {
        const u = String(body.username || '').trim().toLowerCase();
        const p = String(body.password || '').trim();
        if (u !== record.username || p !== record.password) {
          return sendJson(res, { error: 'Kullanıcı adı veya şifre hatalı.' }, 401);
        }
      }
      if (!record.lockedDeviceId) {
        record.lockedDeviceId = deviceId;
        record.lockedAt = Date.now();
        sessions.set(token, record);
        persistSessions();
      }
      return sendJson(res, {
        ok: true,
        title: record.title,
        playlistUrl: `/hls/${token}/playlist.m3u8?d=${encodeURIComponent(deviceId)}`,
      });
    }

    // 8. HLS Proxy: Playlist (M3U8 sadece sunucuda çekilir!)
    const plMatch = pathname.match(/^\/hls\/([a-zA-Z0-9_-]+)\/playlist\.m3u8$/);
    if (plMatch) {
      const token = plMatch[1];
      const deviceId = parsed.searchParams.get('d') || '';
      const subEnc = parsed.searchParams.get('u');
      const record = sessions.get(token);
      const check = checkSession(record, deviceId);
      if (!check.ok) return sendText(res, check.msg, check.status);
      if (!record.lockedDeviceId) return sendText(res, 'Önce giriş yapmalısınız.', 403);
      let targetUrl = record.m3u8Url;
      if (subEnc) {
        try {
          targetUrl = fromBase64Url(subEnc);
        } catch {
          return sendText(res, 'Geçersiz akış adresi.', 400);
        }
      }
      const upstream = await fetch(targetUrl, {
        headers: { 'User-Agent': req.headers['user-agent'] || 'StreamLink/1.0' },
      });
      if (!upstream.ok) return sendText(res, 'Yayın kaynağına ulaşılamadı.', 502);
      const text = await upstream.text();
      const rewritten = rewriteM3u8(text, targetUrl, token, deviceId);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
        ...CORS_HEADERS,
      });
      return res.end(rewritten);
    }

    // 9. HLS Proxy: Video Segmentleri
    const segMatch = pathname.match(/^\/hls\/([a-zA-Z0-9_-]+)\/seg$/);
    if (segMatch) {
      const token = segMatch[1];
      const deviceId = parsed.searchParams.get('d') || '';
      const subEnc = parsed.searchParams.get('u') || '';
      const record = sessions.get(token);
      const check = checkSession(record, deviceId);
      if (!check.ok) return sendText(res, check.msg, check.status);
      if (!record.lockedDeviceId) return sendText(res, 'Önce giriş yapmalısınız.', 403);
      let targetUrl = '';
      try {
        targetUrl = fromBase64Url(subEnc);
      } catch {
        return sendText(res, 'Geçersiz segment.', 400);
      }
      const upstream = await fetch(targetUrl);
      if (!upstream.ok) return sendText(res, 'Segment yüklenemedi.', 502);
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'video/MP2T',
        'Cache-Control': 'no-store',
        ...CORS_HEADERS,
      });
      return res.end(buf);
    }

    return sendHtml(res, ERROR_HTML('Sayfa bulunamadı.'), 404);
  } catch (err) {
    console.error('Sunucu hatası:', err);
    if (!res.headersSent) sendText(res, 'Sunucu hatası oluştu.', 500);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`StreamLink sunucusu port ${PORT} üzerinde çalışıyor.`);
});

const ERROR_HTML = (msg) => `<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Erişim Engellendi</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#090b10;color:#f1f5f9;font-family:system-ui,sans-serif;padding:20px;box-sizing:border-box}
    .card{max-width:400px;width:100%;background:#0f131b;border:1px solid #273144;border-radius:18px;padding:28px;text-align:center}
    h1{font-size:20px;margin:0 0 10px;color:#fb7185}
    p{font-size:14px;color:#cbd5e1;line-height:1.5;margin:0}
  </style>
</head>
<body><div class="card"><h1>Erişim Engellendi</h1><p>${msg}</p></div></body>
</html>`;

const VIEWER_HTML = (token, title, mode) => `<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title.replace(/</g, '&lt;')}</title>
  <script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js"><\/script>
  <style>
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;background:#090b10;color:#f1f5f9;font-family:Inter,system-ui,sans-serif;display:flex;flex-direction:column}
    .top{padding:14px 18px;background:#0f131b;border-bottom:1px solid #1e293b;display:flex;align-items:center;justify-content:space-between;gap:10px}
    .badge{font-size:11px;font-weight:700;padding:4px 10px;border-radius:99px;background:#0284c733;color:#38bdf8;border:1px solid #0284c766}
    .wrap{flex:1;display:flex;align-items:center;justify-content:center;padding:12px}
    video{width:100%;max-width:1000px;aspect-ratio:16/9;background:#000;border-radius:14px;box-shadow:0 20px 60px #000}
    .modal{position:fixed;inset:0;z-index:50;overflow-y:auto;background:rgba(9,11,16,.96);backdrop-filter:blur(10px);padding:16px;display:flex;align-items:center;justify-content:center}
    .hidden{display:none!important}
    .card{width:100%;max-width:380px;background:#0f131b;border:1px solid #334155;border-radius:20px;padding:24px;box-shadow:0 24px 64px rgba(0,0,0,.6)}
    h2{margin:0 0 6px;font-size:20px;text-align:center}
    .sub{font-size:12px;color:#94a3b8;text-align:center;margin:0 0 18px;line-height:1.5}
    label{display:block;font-size:12px;color:#cbd5e1;margin-bottom:6px;font-weight:500}
    input{width:100%;padding:12px 14px;border-radius:12px;border:1px solid #334155;background:#090b10;color:#fff;font-size:14px;margin-bottom:14px;outline:none}
    input:focus{border-color:#38bdf8}
    .pwd-wrap{position:relative}
    .pwd-wrap input{padding-right:68px}
    .toggle-pwd{position:absolute;right:10px;top:9px;background:#1e293b;border:none;color:#cbd5e1;font-size:11px;padding:6px 10px;border-radius:8px;cursor:pointer}
    .btn{width:100%;padding:14px;border:none;border-radius:12px;background:#10b981;color:#fff;font-size:15px;font-weight:700;cursor:pointer}
    .btn:hover{background:#34d399}
    .err{color:#fb7185;background:rgba(244,63,94,.12);border:1px solid rgba(244,63,94,.3);padding:10px 12px;border-radius:10px;font-size:12px;margin-bottom:12px;text-align:center}
    .lock-icon{font-size:36px;text-align:center;margin-bottom:10px}
  </style>
</head>
<body>
  <header class="top">
    <strong style="font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${title.replace(/</g, '&lt;')}</strong>
    <span class="badge">🔒 Korumalı Yayın</span>
  </header>
  <main class="wrap">
    <video id="video" controls playsinline></video>
  </main>

  <div id="gateModal" class="modal">
    <div class="card">
      <div class="lock-icon">🔐</div>
      <h2>Korumalı Yayın Girişi</h2>
      <p class="sub">${mode === 'auth' ? 'Bu yayını izlemek için kullanıcı adı ve şifrenizi girin. İlk giriş yapan cihaza kilitlenir.' : 'Bu yayın bağlantısı ilk açan tek cihaza kilitlenecektir.'}</p>
      <div id="errBox" class="err hidden"></div>
      <form id="loginForm">
        ${mode === 'auth' ? `
        <label>Kullanıcı Adı</label>
        <input id="userInput" type="text" required autocapitalize="none" autocomplete="off" placeholder="Kullanıcı adınız">
        <label>Şifre / PIN</label>
        <div class="pwd-wrap">
          <input id="passInput" type="password" required autocomplete="off" placeholder="Şifreniz">
          <button type="button" class="toggle-pwd" id="togglePwd">Göster</button>
        </div>` : ''}
        <button class="btn" type="submit" id="submitBtn">✅ Onayla ve İzle</button>
      </form>
    </div>
  </div>

  <div id="lockedModal" class="modal hidden">
    <div class="card" style="border-color:#f59e0b66;text-align:center">
      <div class="lock-icon">📵</div>
      <h2 style="color:#fbbf24">Tek Cihaz Sınırı Aşıldı</h2>
      <p class="sub" id="lockedMsg">Bu link başka bir cihazda zaten kullanıldı. Yalnızca ilk giriş yapan cihaz izleyebilir.</p>
    </div>
  </div>

  <script>
    const TOKEN = ${JSON.stringify(token)};
    const MODE = ${JSON.stringify(mode)};
    function getDeviceId() {
      const k = 'sl_device_id_v3';
      let id = '';
      try { id = localStorage.getItem(k) || ''; } catch {}
      if (!id) {
        id = 'dev_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
        try { localStorage.setItem(k, id); } catch {}
      }
      return id;
    }

    const errBox = document.getElementById('errBox');
    const togglePwd = document.getElementById('togglePwd');
    if (togglePwd) {
      togglePwd.addEventListener('click', () => {
        const p = document.getElementById('passInput');
        p.type = p.type === 'password' ? 'text' : 'password';
        togglePwd.textContent = p.type === 'password' ? 'Göster' : 'Gizle';
      });
    }

    function playStream(playlistUrl) {
      const video = document.getElementById('video');
      if (window.Hls && Hls.isSupported()) {
        const hls = new Hls({ enableWorker: true, lowLatencyMode: true });
        hls.loadSource(playlistUrl);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = playlistUrl;
        video.play().catch(() => {});
      }
    }

    async function authenticate(username, password) {
      const res = await fetch('/api/viewer-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, deviceId: getDeviceId(), username, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.locked || res.status === 403 || res.status === 410) {
          document.getElementById('gateModal').classList.add('hidden');
          document.getElementById('lockedMsg').textContent = data.error || 'Bu link başka bir cihazda kullanılıyor.';
          document.getElementById('lockedModal').classList.remove('hidden');
          return;
        }
        errBox.textContent = data.error || 'Giriş başarısız.';
        errBox.classList.remove('hidden');
        return;
      }
      document.getElementById('gateModal').classList.add('hidden');
      playStream(data.playlistUrl);
    }

    document.getElementById('loginForm').addEventListener('submit', (e) => {
      e.preventDefault();
      errBox.classList.add('hidden');
      const u = MODE === 'auth' ? document.getElementById('userInput').value.trim() : '';
      const p = MODE === 'auth' ? document.getElementById('passInput').value.trim() : '';
      authenticate(u, p);
    });
  <\/script>
</body>
</html>`;

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>StreamLink — Yönetim Paneli</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;background:#090b10;color:#f1f5f9;font-family:Inter,system-ui,sans-serif;padding:20px}
    .container{max-width:860px;margin:0 auto}
    .card{background:#0f131b;border:1px solid #1e293b;border-radius:18px;padding:20px;margin-bottom:18px}
    h1{margin:0 0 4px;font-size:20px}
    h2{margin:0 0 14px;font-size:16px}
    p.muted{margin:0;color:#94a3b8;font-size:12px}
    label{display:block;font-size:12px;color:#cbd5e1;margin:10px 0 5px}
    input,select{width:100%;padding:11px 12px;border-radius:10px;border:1px solid #334155;background:#090b10;color:#fff;font-size:14px}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    @media(max-width:600px){.grid{grid-template-columns:1fr}}
    button{cursor:pointer;border:none;border-radius:10px;padding:11px 16px;font-weight:600;font-size:13px}
    .primary{background:#0ea5e9;color:#fff;margin-top:14px;width:100%}
    .green{background:#10b981;color:#fff}
    .wa{background:#25D366;color:#052e16}
    .tg{background:#0284c7;color:#fff}
    .danger{background:#e11d48;color:#fff;padding:6px 10px;font-size:12px}
    .warn{background:#d97706;color:#fff;padding:6px 10px;font-size:12px}
    .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;align-items:center}
    .item{padding:12px;border:1px solid #1e293b;border-radius:12px;background:#090b10;margin-bottom:10px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center}
    .tag{font-size:11px;padding:3px 8px;border-radius:99px;font-weight:700}
    .tag-lock{background:#f59e0b22;color:#fbbf24;border:1px solid #f59e0b55}
    .tag-open{background:#10b98122;color:#34d399;border:1px solid #10b98155}
    .hidden{display:none!important}
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <h1>🔒 StreamLink Yönetim Paneli</h1>
      <p class="muted">Gerçek tek cihaz kilidi + gizli M3U8 proxy (Render.com)</p>
      <label>Yönetim Şifresi (ADMIN_KEY)</label>
      <div class="row">
        <input id="adminKey" type="password" placeholder="Render Environment'da ayarladığınız ADMIN_KEY" style="flex:1">
        <button class="green" id="saveKeyBtn" type="button">Bağlan</button>
      </div>
    </div>

    <div id="panel" class="hidden">
      <div class="card">
        <h2>Yeni Tek Cihazlık İzleyici Linki Oluştur</h2>
        <label>M3U8 Yayın Adresi (Sadece sunucuda saklanır, izleyici göremez)</label>
        <input id="m3u8Url" type="url" placeholder="https://ornek.com/yayin/master.m3u8">
        <div class="grid">
          <div>
            <label>Yayın Başlığı</label>
            <input id="title" type="text" placeholder="Örn: Canlı Maç">
          </div>
          <div>
            <label>Erişim Modu</label>
            <select id="mode">
              <option value="auth">Kullanıcı Adı + Şifre + Tek Cihaz Kilidi</option>
              <option value="single_device">Sadece Linke İlk Dokunan Tek Cihaz</option>
            </select>
          </div>
        </div>
        <div id="authFields" class="grid">
          <div>
            <label>İzleyici Kullanıcı Adı</label>
            <input id="user" type="text" placeholder="Örn: ahmet1">
          </div>
          <div>
            <label>Şifre / PIN</label>
            <input id="pass" type="text" value="123456">
          </div>
        </div>
        <label>Geçerlilik Süresi (Saat, 0 = sınırsız)</label>
        <input id="hours" type="number" value="24" min="0">
        <button class="primary" id="createBtn" type="button">Güvenli Link Oluştur</button>

        <div id="resultBox" class="hidden" style="margin-top:16px;padding:14px;border-radius:12px;background:#090b10;border:1px solid #10b98166">
          <p class="muted" style="color:#34d399;margin-bottom:6px"><strong>✅ Link Hazır (Tek Cihaz Korumalı):</strong></p>
          <input id="createdUrl" type="text" readonly>
          <div class="row">
            <button class="green" id="copyBtn" type="button">Linki Kopyala</button>
            <button class="wa" id="waBtn" type="button">WhatsApp'ta Paylaş</button>
            <button class="tg" id="tgBtn" type="button">Telegram'da Paylaş</button>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="row" style="justify-content:space-between;margin-top:0">
          <h2 style="margin:0">Oluşturulan Linkler</h2>
          <button id="refreshBtn" type="button" style="background:#1e293b;color:#fff">Yenile</button>
        </div>
        <div id="listBox" style="margin-top:12px"></div>
      </div>
    </div>
  </div>

  <script>
    let lastCreated = null;
    const keyInput = document.getElementById('adminKey');
    try { keyInput.value = sessionStorage.getItem('sl_admin_key') || ''; } catch {}

    function hdrs() {
      return { 'Content-Type': 'application/json', 'X-Admin-Key': keyInput.value.trim() };
    }

    document.getElementById('mode').addEventListener('change', (e) => {
      document.getElementById('authFields').classList.toggle('hidden', e.target.value !== 'auth');
    });

    async function loadList() {
      const res = await fetch('/api/list', { headers: hdrs() });
      if (!res.ok) { alert('Yönetim şifresi hatalı veya ADMIN_KEY ayarlanmamış.'); return false; }
      const data = await res.json();
      document.getElementById('panel').classList.remove('hidden');
      const box = document.getElementById('listBox');
      if (!data.items.length) { box.innerHTML = '<p class="muted">Henüz oluşturulmuş link yok.</p>'; return true; }
      box.innerHTML = '';
      data.items.forEach((item) => {
        const div = document.createElement('div');
        div.className = 'item';
        div.innerHTML = \`
          <div>
            <strong>\${item.title}</strong>
            <span class="tag \${item.locked ? 'tag-lock' : 'tag-open'}">\${item.locked ? 'KİLİTLİ (Kullanıldı)' : 'BEKLİYOR'}</span>
            <div class="muted" style="margin-top:4px">\${item.username ? 'Kullanıcı: ' + item.username + ' · ' : ''}\${item.watchUrl}</div>
          </div>
          <div class="row" style="margin:0">
            <button class="warn" data-reset="\${item.token}">Kilidi Sıfırla</button>
            <button class="danger" data-del="\${item.token}">İptal Et</button>
          </div>\`;
        box.appendChild(div);
      });
      box.querySelectorAll('[data-reset]').forEach((b) => b.addEventListener('click', async () => {
        await fetch('/api/reset', { method: 'POST', headers: hdrs(), body: JSON.stringify({ token: b.dataset.reset }) });
        loadList();
      }));
      box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
        await fetch('/api/delete', { method: 'POST', headers: hdrs(), body: JSON.stringify({ token: b.dataset.del }) });
        loadList();
      }));
      return true;
    }

    document.getElementById('saveKeyBtn').addEventListener('click', async () => {
      try { sessionStorage.setItem('sl_admin_key', keyInput.value.trim()); } catch {}
      await loadList();
    });
    document.getElementById('refreshBtn').addEventListener('click', loadList);

    document.getElementById('createBtn').addEventListener('click', async () => {
      const payload = {
        m3u8Url: document.getElementById('m3u8Url').value.trim(),
        title: document.getElementById('title').value.trim(),
        mode: document.getElementById('mode').value,
        username: document.getElementById('user').value.trim(),
        password: document.getElementById('pass').value.trim(),
        hours: Number(document.getElementById('hours').value || 24),
      };
      const res = await fetch('/api/create', { method: 'POST', headers: hdrs(), body: JSON.stringify(payload) });
      const data = await res.json();
      if (!res.ok) { alert(data.error || 'Hata oluştu'); return; }
      lastCreated = data;
      document.getElementById('createdUrl').value = data.watchUrl;
      document.getElementById('resultBox').classList.remove('hidden');
      loadList();
    });

    function shareMsg() {
      if (!lastCreated) return '';
      const lines = [\`📺 *\${lastCreated.title}*\`, \`▶️ İzlemek için dokunun: \${lastCreated.watchUrl}\`];
      if (lastCreated.mode === 'auth') {
        lines.push('', \`👤 Kullanıcı Adı: \${lastCreated.username}\`, \`🔑 Şifre / PIN: \${lastCreated.password}\`);
      }
      lines.push('🔒 Bu bağlantı yalnızca tek cihazda çalışır.');
      return lines.join('\\n');
    }

    document.getElementById('copyBtn').addEventListener('click', () => {
      navigator.clipboard.writeText(document.getElementById('createdUrl').value);
      alert('Link kopyalandı!');
    });
    document.getElementById('waBtn').addEventListener('click', () => {
      window.open('https://wa.me/?text=' + encodeURIComponent(shareMsg()), '_blank');
    });
    document.getElementById('tgBtn').addEventListener('click', () => {
      window.open('https://t.me/share/url?url=' + encodeURIComponent(lastCreated.watchUrl) + '&text=' + encodeURIComponent(shareMsg()), '_blank');
    });

    if (keyInput.value.trim()) loadList();
  <\/script>
</body>
</html>`;
