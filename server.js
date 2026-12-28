/**
 * StreamLink v3 — Render.com / Node.js Sunucusu
 * - Tek müşteriye çoklu kanal paketi (Kanal 1, Kanal 2... karışık M3U8 + Web Player)
 * - Hem M3U8 (gizli sunucu proxy) hem Web Player / Embed sayfa desteği
 * - Tek seferde birden fazla (1-50 adet) tek cihazlık müşteri linki üretimi
 * - Kayıtlı Kanallar kütüphanesi + Link Yönetimi + JSON Yedekle/Geri Yükle
 * - Gerçek sunucu taraflı tek cihaz kilidi (sessions.json & channels.json)
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ADMIN_KEY = (process.env.ADMIN_KEY || '').trim();
const cleanEnv = (v) => String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
const UPSTASH_URL = cleanEnv(process.env.UPSTASH_REDIS_REST_URL).replace(/\/+$/, '');
const UPSTASH_TOKEN = cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN);
const USE_REDIS = !!(UPSTASH_URL && UPSTASH_TOKEN);

const SESSIONS_FILE = path.join(__dirname, 'sessions.json');
const CHANNELS_FILE = path.join(__dirname, 'channels.json');
const REDIS_SESSIONS_KEY = 'sl:sessions';
const REDIS_CHANNELS_KEY = 'sl:channels';

const sessions = new Map();
const channels = new Map();
let storageReady = false;
let lastRedisError = '';

async function redisCommand(cmdArray) {
  if (!USE_REDIS) return null;
  const res = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(cmdArray),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data.error || `Upstash HTTP ${res.status}`);
  }
  return data.result;
}

function loadLocalMap(filePath, targetMap) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        Object.entries(parsed).forEach(([k, v]) => targetMap.set(k, v));
      }
    }
  } catch (e) {
    console.error(`${path.basename(filePath)} okunamadı:`, e.message);
  }
}

function persistLocalMap(filePath, sourceMap) {
  try {
    const obj = {};
    for (const [k, v] of sourceMap.entries()) obj[k] = v;
    fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
  } catch (e) {
    console.error(`${path.basename(filePath)} yazılamadı:`, e.message);
  }
}

async function initStorage() {
  if (USE_REDIS) {
    try {
      const res = await redisCommand(['MGET', REDIS_SESSIONS_KEY, REDIS_CHANNELS_KEY]);
      const [rawSessions, rawChannels] = Array.isArray(res) ? res : [null, null];
      if (rawSessions) {
        const parsed = JSON.parse(rawSessions);
        if (parsed && typeof parsed === 'object') {
          Object.entries(parsed).forEach(([k, v]) => sessions.set(k, v));
        }
      }
      if (rawChannels) {
        const parsed = JSON.parse(rawChannels);
        if (parsed && typeof parsed === 'object') {
          Object.entries(parsed).forEach(([k, v]) => channels.set(k, v));
        }
      }
      lastRedisError = '';
      storageReady = true;
      console.log(`Upstash Redis bağlı: ${sessions.size} link, ${channels.size} kanal yüklendi.`);
      return;
    } catch (e) {
      lastRedisError = e.message;
      console.error('Upstash Redis bağlantı hatası:', e.message);
    }
  }
  loadLocalMap(SESSIONS_FILE, sessions);
  loadLocalMap(CHANNELS_FILE, channels);
  storageReady = true;
  console.log('Yerel disk yaddaşı istifadə olunur (Upstash bağlı deyil).');
}

async function persistMap(filePath, sourceMap) {
  persistLocalMap(filePath, sourceMap);
  if (USE_REDIS) {
    const key = filePath === SESSIONS_FILE ? REDIS_SESSIONS_KEY : REDIS_CHANNELS_KEY;
    const obj = {};
    for (const [k, v] of sourceMap.entries()) obj[k] = v;
    try {
      await redisCommand(['SET', key, JSON.stringify(obj)]);
      lastRedisError = '';
    } catch (e) {
      lastRedisError = e.message;
      console.error(`Upstash SET (${key}) hatası:`, e.message);
      throw e;
    }
  }
}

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
      if (raw.length > 5 * 1024 * 1024) {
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

function randomPin() {
  return String(crypto.randomInt(100000, 999999));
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

function normalizeSourceType(t) {
  if (t === 'player') return 'player';
  if (t === 'm3u8_direct') return 'm3u8_direct';
  return 'm3u8';
}

function getRecordChannels(record) {
  if (Array.isArray(record.channels) && record.channels.length > 0) {
    return record.channels;
  }
  return [
    {
      name: record.title || 'Kanal 1',
      sourceType: record.sourceType || 'm3u8',
      sourceUrl: record.sourceUrl || record.m3u8Url || '',
    },
  ];
}

function rewriteM3u8(body, upstreamUrl, token, deviceId, chIndex) {
  return body
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          const abs = new URL(uri, upstreamUrl).href;
          return `URI="/hls/${token}/seg?d=${encodeURIComponent(deviceId)}&ch=${chIndex}&u=${encodeURIComponent(toBase64Url(abs))}"`;
        });
      }
      const abs = new URL(trimmed, upstreamUrl).href;
      const enc = toBase64Url(abs);
      if (/\.m3u8(\?|$)/i.test(trimmed)) {
        return `/hls/${token}/playlist.m3u8?d=${encodeURIComponent(deviceId)}&ch=${chIndex}&u=${encodeURIComponent(enc)}`;
      }
      return `/hls/${token}/seg?d=${encodeURIComponent(deviceId)}&ch=${chIndex}&u=${encodeURIComponent(enc)}`;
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

    if (pathname === '/health') return sendJson(res, { ok: true, redis: USE_REDIS, ready: storageReady });

    // 1. Admin UI
    if (pathname === '/' || pathname === '/admin') {
      return sendHtml(res, ADMIN_HTML);
    }

    // 2. Viewer UI
    const watchMatch = pathname.match(/^\/watch\/([a-zA-Z0-9_-]+)$/);
    if (watchMatch) {
      const token = watchMatch[1];
      const record = sessions.get(token);
      if (!record) return sendHtml(res, ERROR_HTML('Yayın bulunamadı veya link iptal edildi.'), 404);
      if (record.expiresAt && Date.now() > record.expiresAt) {
        return sendHtml(res, ERROR_HTML('Bu yayın linkinin süresi dolmuş.'), 410);
      }
      return sendHtml(
        res,
        VIEWER_HTML(token, record.title || 'Canlı Yayın', record.mode || 'auth')
      );
    }

    // 3. Admin API: Save Channel
    if (pathname === '/api/channels/save' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const body = await readJsonBody(req);
      const sourceUrl = String(body.sourceUrl || '').trim();
      const sourceType = normalizeSourceType(body.sourceType);
      const title = String(body.title || 'Yayın').trim().slice(0, 80);
      if (!/^https?:\/\//i.test(sourceUrl)) {
        return sendJson(res, { error: 'Geçerli bir http/https adresi girin.' }, 400);
      }
      const id = body.id && channels.has(body.id) ? body.id : 'ch_' + randomToken(8);
      const ch = { id, title, sourceType, sourceUrl, createdAt: Date.now() };
      channels.set(id, ch);
      await persistMap(CHANNELS_FILE, channels);
      return sendJson(res, { ok: true, channel: ch });
    }

    // 4. Admin API: Delete Channel
    if (pathname === '/api/channels/delete' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const { id } = await readJsonBody(req);
      channels.delete(id);
      await persistMap(CHANNELS_FILE, channels);
      return sendJson(res, { ok: true });
    }

    // 5. Admin API: Create Single or Multi-Channel Package Links (1-50 copies)
    if (pathname === '/api/create' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const body = await readJsonBody(req);

      let packageChannels = [];
      if (Array.isArray(body.channels) && body.channels.length > 0) {
        packageChannels = body.channels
          .map((c, idx) => ({
            name: String(c.name || c.title || `Kanal ${idx + 1}`).trim().slice(0, 60),
            sourceType: normalizeSourceType(c.sourceType),
            sourceUrl: String(c.sourceUrl || '').trim(),
          }))
          .filter((c) => /^https?:\/\//i.test(c.sourceUrl));
      } else {
        const singleUrl = String(body.sourceUrl || body.m3u8Url || '').trim();
        if (/^https?:\/\//i.test(singleUrl)) {
          packageChannels.push({
            name: String(body.title || 'Kanal 1').trim().slice(0, 60),
            sourceType: normalizeSourceType(body.sourceType),
            sourceUrl: singleUrl,
          });
        }
      }

      if (!packageChannels.length) {
        return sendJson(res, { error: 'En az 1 geçerli kanal (http/https) ekleyin.' }, 400);
      }

      const mode = body.mode === 'single_device' ? 'single_device' : 'auth';
      const title =
        String(body.title || '').trim().slice(0, 80) ||
        (packageChannels.length > 1 ? `Yayın Paketi (${packageChannels.length} Kanal)` : packageChannels[0].name);
      const count = Math.max(1, Math.min(50, Math.floor(Number(body.count || 1))));
      const hours = Number(body.hours ?? 24);
      const expiresAt = hours > 0 ? Date.now() + hours * 3600 * 1000 : null;
      const baseUser = String(body.username || '').trim().toLowerCase();
      const basePass = String(body.password || '').trim();
      const randomEachPass = body.randomPass !== false && count > 1;

      if (body.saveChannel) {
        let changed = false;
        packageChannels.forEach((pc) => {
          const exists = Array.from(channels.values()).find(
            (c) => c.sourceUrl === pc.sourceUrl && c.sourceType === pc.sourceType
          );
          if (!exists) {
            const chId = 'ch_' + randomToken(8);
            channels.set(chId, {
              id: chId,
              title: pc.name,
              sourceType: pc.sourceType,
              sourceUrl: pc.sourceUrl,
              createdAt: Date.now(),
            });
            changed = true;
          }
        });
        if (changed) await persistMap(CHANNELS_FILE, channels);
      }

      const created = [];
      const base = getBaseUrl(req);
      for (let i = 1; i <= count; i++) {
        const token = randomToken(16);
        let username = '';
        let password = '';
        if (mode === 'auth') {
          if (count === 1) {
            username = baseUser || `izleyici${crypto.randomInt(10, 99)}`;
            password = basePass || randomPin();
          } else {
            username = baseUser ? `${baseUser}${i}` : `izleyici${crypto.randomInt(100, 999)}_${i}`;
            password = randomEachPass || !basePass ? randomPin() : basePass;
          }
        }
        const record = {
          token,
          title,
          channels: packageChannels,
          sourceType: packageChannels[0].sourceType,
          sourceUrl: packageChannels[0].sourceUrl,
          mode,
          username,
          password,
          createdAt: Date.now(),
          expiresAt,
          lockedDeviceId: null,
          lockedAt: null,
        };
        sessions.set(token, record);
        created.push({
          token,
          title,
          channelCount: packageChannels.length,
          mode,
          username,
          password,
          expiresAt,
          watchUrl: `${base}/watch/${token}`,
        });
      }
      await persistMap(SESSIONS_FILE, sessions);
      return sendJson(res, { ok: true, count: created.length, items: created });
    }

    // 6. Admin API: List Tokens & Channels
    if (pathname === '/api/list' && req.method === 'GET') {
      if (!requireAdmin(req, res)) return;
      if (USE_REDIS) {
        try {
          const rres = await redisCommand(['MGET', REDIS_SESSIONS_KEY, REDIS_CHANNELS_KEY]);
          const [rawS, rawC] = Array.isArray(rres) ? rres : [null, null];
          if (rawS) {
            const pS = JSON.parse(rawS);
            if (pS && typeof pS === 'object') {
              sessions.clear();
              Object.entries(pS).forEach(([k, v]) => sessions.set(k, v));
            }
          }
          if (rawC) {
            const pC = JSON.parse(rawC);
            if (pC && typeof pC === 'object') {
              channels.clear();
              Object.entries(pC).forEach(([k, v]) => channels.set(k, v));
            }
          }
          lastRedisError = '';
        } catch (e) {
          lastRedisError = e.message;
        }
      }
      const base = getBaseUrl(req);
      const items = Array.from(sessions.values())
        .map((r) => {
          const chs = getRecordChannels(r);
          return {
            token: r.token,
            title: r.title,
            channelCount: chs.length,
            sourceType: chs.length > 1 ? 'multi' : chs[0].sourceType,
            mode: r.mode,
            username: r.username,
            password: r.password,
            createdAt: r.createdAt,
            expiresAt: r.expiresAt,
            locked: !!r.lockedDeviceId,
            lockedAt: r.lockedAt,
            watchUrl: `${base}/watch/${r.token}`,
          };
        })
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      const savedChannels = Array.from(channels.values()).sort(
        (a, b) => (b.createdAt || 0) - (a.createdAt || 0)
      );
      return sendJson(res, { items, channels: savedChannels, storage: USE_REDIS ? (lastRedisError ? 'redis_error' : 'redis') : 'local', storageError: lastRedisError });
    }

    // 7. Admin API: Reset Lock
    if (pathname === '/api/reset' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const { token } = await readJsonBody(req);
      const record = sessions.get(token);
      if (!record) return sendJson(res, { error: 'Token bulunamadı.' }, 404);
      record.lockedDeviceId = null;
      record.lockedAt = null;
      sessions.set(token, record);
      await persistMap(SESSIONS_FILE, sessions);
      return sendJson(res, { ok: true });
    }

    // 8. Admin API: Delete Token
    if (pathname === '/api/delete' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const { token } = await readJsonBody(req);
      sessions.delete(token);
      await persistMap(SESSIONS_FILE, sessions);
      return sendJson(res, { ok: true });
    }

    // 9. Admin API: Clear Expired
    if (pathname === '/api/clear-expired' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      let removed = 0;
      const now = Date.now();
      for (const [k, v] of sessions.entries()) {
        if (v.expiresAt && now > v.expiresAt) {
          sessions.delete(k);
          removed++;
        }
      }
      await persistMap(SESSIONS_FILE, sessions);
      return sendJson(res, { ok: true, removed });
    }

    // 10. Admin API: Export / Import JSON Backup
    if (pathname === '/api/backup/export' && req.method === 'GET') {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, {
        exportedAt: new Date().toISOString(),
        channels: Object.fromEntries(channels.entries()),
        sessions: Object.fromEntries(sessions.entries()),
      });
    }

    if (pathname === '/api/backup/import' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const body = await readJsonBody(req);
      if (body.channels && typeof body.channels === 'object') {
        Object.entries(body.channels).forEach(([k, v]) => channels.set(k, v));
        await persistMap(CHANNELS_FILE, channels);
      }
      if (body.sessions && typeof body.sessions === 'object') {
        Object.entries(body.sessions).forEach(([k, v]) => sessions.set(k, v));
        await persistMap(SESSIONS_FILE, sessions);
      }
      return sendJson(res, { ok: true });
    }

    // 11. Viewer API: Authenticate, Lock to FIRST Device, and return Channel List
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
        await persistMap(SESSIONS_FILE, sessions);
      }

      const rawChs = getRecordChannels(record);
      const viewerChannels = rawChs.map((ch, idx) => {
        if (ch.sourceType === 'player') {
          return {
            index: idx,
            name: ch.name || `Kanal ${idx + 1}`,
            sourceType: 'player',
            embedUrl: ch.sourceUrl,
          };
        }
        if (ch.sourceType === 'm3u8_direct') {
          return {
            index: idx,
            name: ch.name || `Kanal ${idx + 1}`,
            sourceType: 'm3u8_direct',
            playlistUrl: ch.sourceUrl,
          };
        }
        return {
          index: idx,
          name: ch.name || `Kanal ${idx + 1}`,
          sourceType: 'm3u8',
          playlistUrl: `/hls/${token}/playlist.m3u8?d=${encodeURIComponent(deviceId)}&ch=${idx}`,
        };
      });

      return sendJson(res, {
        ok: true,
        title: record.title,
        channels: viewerChannels,
      });
    }

    // 12. HLS Proxy: Playlist (per channel index)
    const plMatch = pathname.match(/^\/hls\/([a-zA-Z0-9_-]+)\/playlist\.m3u8$/);
    if (plMatch) {
      const token = plMatch[1];
      const deviceId = parsed.searchParams.get('d') || '';
      const chIndex = Math.max(0, parseInt(parsed.searchParams.get('ch') || '0', 10) || 0);
      const subEnc = parsed.searchParams.get('u');
      const record = sessions.get(token);
      const check = checkSession(record, deviceId);
      if (!check.ok) return sendText(res, check.msg, check.status);
      if (!record.lockedDeviceId) return sendText(res, 'Önce giriş yapmalısınız.', 403);

      const chs = getRecordChannels(record);
      const selected = chs[chIndex] || chs[0];
      let targetUrl = selected.sourceUrl;
      if (subEnc) {
        try {
          targetUrl = fromBase64Url(subEnc);
        } catch {
          return sendText(res, 'Geçersiz akış adresi.', 400);
        }
      }
      const upstream = await fetch(targetUrl, {
        headers: { 'User-Agent': req.headers['user-agent'] || 'StreamLink/3.0' },
      });
      if (!upstream.ok) return sendText(res, 'Yayın kaynağına ulaşılamadı.', 502);
      const text = await upstream.text();
      const rewritten = rewriteM3u8(text, targetUrl, token, deviceId, chIndex);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
        ...CORS_HEADERS,
      });
      return res.end(rewritten);
    }

    // 13. HLS Proxy: Video Segments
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

initStorage().finally(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`StreamLink v6 sunucusu port ${PORT} üzerinde çalışıyor.`);
  });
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
    .top{padding:12px 16px;background:#0f131b;border-bottom:1px solid #1e293b;display:flex;align-items:center;justify-content:space-between;gap:10px}
    .badge{font-size:11px;font-weight:700;padding:4px 10px;border-radius:99px;background:#0284c733;color:#38bdf8;border:1px solid #0284c766;white-space:nowrap}
    .ch-bar{display:flex;gap:8px;overflow-x:auto;padding:10px 14px;background:#0c1018;border-bottom:1px solid #1e293b;-webkit-overflow-scrolling:touch}
    .ch-btn{padding:9px 16px;border-radius:10px;border:1px solid #334155;background:#141923;color:#cbd5e1;font-size:13px;font-weight:600;white-space:nowrap;cursor:pointer;transition:.15s}
    .ch-btn.active{background:#0ea5e9;border-color:#38bdf8;color:#fff;box-shadow:0 0 14px rgba(14,165,233,.35)}
    .wrap{flex:1;display:flex;align-items:center;justify-content:center;padding:8px}
    video,iframe{width:100%;max-width:1100px;aspect-ratio:16/9;background:#000;border-radius:14px;border:none;box-shadow:0 20px 60px #000}
    @media(max-width:640px){iframe{height:65vh;aspect-ratio:auto}}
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
    <strong id="pageTitle" style="font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${title.replace(/</g, '&lt;')}</strong>
    <span class="badge">🔒 Korumalı Yayın</span>
  </header>

  <nav id="channelBar" class="ch-bar hidden"></nav>

  <main class="wrap">
    <video id="video" class="hidden" controls playsinline></video>
    <iframe id="playerFrame" class="hidden" allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen referrerpolicy="no-referrer"></iframe>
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
    let hlsInstance = null;
    let viewerChannels = [];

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

    function stopAll() {
      if (hlsInstance) {
        try { hlsInstance.destroy(); } catch {}
        hlsInstance = null;
      }
      const video = document.getElementById('video');
      const frame = document.getElementById('playerFrame');
      try { video.pause(); video.removeAttribute('src'); video.load(); } catch {}
      video.classList.add('hidden');
      frame.src = 'about:blank';
      frame.classList.add('hidden');
    }

    function selectChannel(idx) {
      const ch = viewerChannels[idx];
      if (!ch) return;
      document.querySelectorAll('.ch-btn').forEach((b, i) => {
        b.classList.toggle('active', i === idx);
      });
      stopAll();
      if (ch.sourceType === 'player') {
        const frame = document.getElementById('playerFrame');
        frame.classList.remove('hidden');
        frame.src = ch.embedUrl;
      } else {
        const video = document.getElementById('video');
        video.classList.remove('hidden');
        if (window.Hls && Hls.isSupported()) {
          hlsInstance = new Hls({ enableWorker: true, lowLatencyMode: true });
          hlsInstance.loadSource(ch.playlistUrl);
          hlsInstance.attachMedia(video);
          hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = ch.playlistUrl;
          video.play().catch(() => {});
        }
      }
    }

    function renderChannelBar() {
      const bar = document.getElementById('channelBar');
      if (viewerChannels.length <= 1) {
        bar.classList.add('hidden');
        return;
      }
      bar.innerHTML = '';
      viewerChannels.forEach((ch, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ch-btn' + (idx === 0 ? ' active' : '');
        btn.textContent = (ch.sourceType === 'player' ? '🌐 ' : '📺 ') + (ch.name || ('Kanal ' + (idx + 1)));
        btn.addEventListener('click', () => selectChannel(idx));
        bar.appendChild(btn);
      });
      bar.classList.remove('hidden');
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
      viewerChannels = data.channels || [];
      renderChannelBar();
      if (viewerChannels.length) selectChannel(0);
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
  <title>StreamLink v6 — Yönetim Paneli</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;background:#090b10;color:#f1f5f9;font-family:Inter,system-ui,sans-serif;padding:16px}
    .container{max-width:960px;margin:0 auto}
    .card{background:#0f131b;border:1px solid #1e293b;border-radius:18px;padding:18px;margin-bottom:16px}
    h1{margin:0 0 4px;font-size:20px}
    h2{margin:0 0 12px;font-size:16px}
    p.muted{margin:0;color:#94a3b8;font-size:12px}
    label{display:block;font-size:12px;color:#cbd5e1;margin:10px 0 5px}
    input,select{width:100%;padding:11px 12px;border-radius:10px;border:1px solid #334155;background:#090b10;color:#fff;font-size:14px}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    .grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px}
    @media(max-width:640px){.grid,.grid3{grid-template-columns:1fr}}
    button{cursor:pointer;border:none;border-radius:10px;padding:10px 14px;font-weight:600;font-size:13px}
    .primary{background:#0ea5e9;color:#fff;width:100%;margin-top:14px;padding:13px}
    .green{background:#10b981;color:#fff}
    .wa{background:#25D366;color:#052e16;padding:7px 11px;font-size:12px}
    .tg{background:#0284c7;color:#fff;padding:7px 11px;font-size:12px}
    .slate{background:#1e293b;color:#e2e8f0;padding:7px 11px;font-size:12px}
    .danger{background:#e11d48;color:#fff;padding:7px 11px;font-size:12px}
    .warn{background:#d97706;color:#fff;padding:7px 11px;font-size:12px}
    .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;align-items:center}
    .tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
    .tab{background:#1e293b;color:#cbd5e1;padding:9px 14px;border-radius:10px;font-size:13px;font-weight:600}
    .tab.active{background:#0284c7;color:#fff}
    .stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:16px}
    @media(max-width:640px){.stats{grid-template-columns:repeat(2,1fr)}}
    .stat{background:#0f131b;border:1px solid #1e293b;border-radius:14px;padding:12px;text-align:center}
    .stat b{display:block;font-size:20px;color:#38bdf8}
    .stat span{font-size:11px;color:#94a3b8}
    .item{padding:12px;border:1px solid #1e293b;border-radius:12px;background:#090b10;margin-bottom:10px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center}
    .pkg-box{border:1px dashed #334155;border-radius:12px;padding:12px;background:#0b0f17;margin-top:12px}
    .tag{font-size:10px;padding:3px 7px;border-radius:99px;font-weight:700;margin-left:4px}
    .tag-lock{background:#f59e0b22;color:#fbbf24;border:1px solid #f59e0b55}
    .tag-open{background:#10b98122;color:#34d399;border:1px solid #10b98155}
    .tag-m3u8{background:#0284c722;color:#38bdf8;border:1px solid #0284c755}
    .tag-player{background:#a855f722;color:#c084fc;border:1px solid #a855f755}
    .check-row{display:flex;align-items:center;gap:8px;margin-top:10px;font-size:12px;color:#cbd5e1}
    .check-row input{width:auto}
    .hidden{display:none!important}
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <h1>🔒 StreamLink v6 Yönetim Paneli</h1>
      <p class="muted">Çoklu Kanal Paketi (Kanal 1, Kanal 2...) · M3U8 & Web Player · Gerçek Tek Cihaz Kilidi</p>
      <label>Yönetim Şifresi (ADMIN_KEY)</label>
      <div class="row">
        <input id="adminKey" type="password" placeholder="Render'da ayarladığınız ADMIN_KEY" style="flex:1">
        <button class="green" id="saveKeyBtn" type="button">Bağlan</button>
      </div>
    </div>

    <div id="panel" class="hidden">
      <div id="storageBadge" class="card" style="padding:10px 14px;font-size:12px;display:flex;align-items:center;gap:8px"></div>
      <div class="stats">
        <div class="stat"><b id="stTotal">0</b><span>Toplam Link</span></div>
        <div class="stat"><b id="stLocked" style="color:#fbbf24">0</b><span>Kilitli</span></div>
        <div class="stat"><b id="stOpen" style="color:#34d399">0</b><span>Bekleyen</span></div>
        <div class="stat"><b id="stChannels" style="color:#c084fc">0</b><span>Kayıtlı Kanal</span></div>
      </div>

      <div class="tabs">
        <button class="tab active" data-tab="create">➕ Paket / Link Oluştur</button>
        <button class="tab" data-tab="channels">📺 Kayıtlı Kanallar</button>
        <button class="tab" data-tab="links">🔗 Tüm Linkler</button>
      </div>

      <!-- TAB 1: CREATE -->
      <div id="tab-create" class="card">
        <h2>Kanal Ekle & Müşteri Linki Oluştur</h2>
        <p class="muted" style="margin-bottom:8px">Bir müşteriye birden fazla kanal (hem M3U8 hem Web Player karışık) vermek için her kanalı önce <strong>Pakete Ekle</strong> ile listeye ekleyin.</p>

        <div class="grid">
          <div>
            <label>Kanal Türü</label>
            <select id="sourceType">
              <option value="m3u8_direct">M3U8 / HLS (Birbaşa — Limitsiz Trafik)</option>
              <option value="m3u8">M3U8 / HLS (Tam Gizli Proxy — 5 GB Limitli)</option>
              <option value="player">Web Player Sayfası (Örn: channel.html?id=patron)</option>
            </select>
          </div>
          <div>
            <label>Kanal Adı (İzleyicide görünecek isim)</label>
            <input id="chName" type="text" placeholder="Örn: Kanal 1">
          </div>
        </div>
        <label id="sourceUrlLabel">M3U8 Yayın Adresi</label>
        <div class="row" style="margin-top:0">
          <input id="sourceUrl" type="url" placeholder="https://ornek.com/yayin/master.m3u8" style="flex:1">
          <button class="green" id="addToPkgBtn" type="button">➕ Pakete Ekle</button>
        </div>

        <div class="pkg-box">
          <div class="row" style="justify-content:space-between;margin:0 0 8px">
            <strong style="font-size:13px;color:#38bdf8">Seçili Kanallar (<span id="pkgCount">0</span>)</strong>
            <button class="slate" id="clearPkgBtn" type="button">Listeyi Temizle</button>
          </div>
          <div id="pkgList"><p class="muted">Henüz kanallar eklenmedi. (İsterseniz doğrudan yukarıdaki kutudan tek kanal olarak da üretebilirsiniz.)</p></div>
        </div>

        <label>Paket / Yayın Başlığı</label>
        <input id="title" type="text" placeholder="Örn: VIP Maç Paketi">

        <div class="grid3">
          <div>
            <label>Erişim Modu</label>
            <select id="mode">
              <option value="auth">Kullanıcı + Şifre + Tek Cihaz</option>
              <option value="single_device">Sadece İlk Dokunan Tek Cihaz</option>
            </select>
          </div>
          <div>
            <label>Kaç Müşteri Linki Üretilsin? (1–50)</label>
            <input id="count" type="number" value="1" min="1" max="50">
          </div>
          <div>
            <label>Geçerlilik (Saat, 0=Sınırsız)</label>
            <input id="hours" type="number" value="24" min="0">
          </div>
        </div>
        <div id="authFields" class="grid">
          <div>
            <label>Kullanıcı Adı / Önek</label>
            <input id="user" type="text" placeholder="Örn: musteri">
          </div>
          <div>
            <label>Şifre / PIN (Boş = rastgele)</label>
            <input id="pass" type="text" placeholder="Örn: 123456">
          </div>
        </div>
        <label class="check-row"><input id="randomPass" type="checkbox" checked> Toplu üretimde her müşteriye farklı rastgele şifre ver</label>
        <label class="check-row"><input id="saveChannel" type="checkbox" checked> Eklenen kanalları "Kayıtlı Kanallar" listesine kaydet</label>
        <button class="primary" id="createBtn" type="button">Güvenli Müşteri Linki Oluştur</button>

        <div id="resultBox" class="hidden" style="margin-top:16px">
          <div class="row" style="justify-content:space-between;margin-bottom:8px">
            <strong style="color:#34d399">✅ Oluşturulan Linkler:</strong>
            <button class="green" id="copyAllBtn" type="button">Tüm Mesajları Kopyala</button>
          </div>
          <div id="createdList"></div>
        </div>
      </div>

      <!-- TAB 2: SAVED CHANNELS -->
      <div id="tab-channels" class="card hidden">
        <div class="row" style="justify-content:space-between;margin-top:0">
          <h2 style="margin:0">Kayıtlı Kanallar (M3U8 & Web Player)</h2>
          <div class="row" style="margin:0">
            <button class="slate" id="exportBtn" type="button">Yedek İndir</button>
            <button class="slate" id="importBtn" type="button">Yedek Yükle</button>
            <input id="importFile" type="file" accept="application/json" class="hidden">
          </div>
        </div>
        <p class="muted" style="margin:6px 0 12px">İstediğiniz kanalları <strong>Pakete Ekle</strong> ile tek bir müşteri linkinde birleştirebilirsiniz.</p>
        <div id="channelsBox"></div>
      </div>

      <!-- TAB 3: ALL LINKS -->
      <div id="tab-links" class="card hidden">
        <div class="row" style="justify-content:space-between;margin-top:0;margin-bottom:10px">
          <h2 style="margin:0">Oluşturulan Tüm Linkler</h2>
          <div class="row" style="margin:0">
            <button class="slate" id="refreshBtn" type="button">Yenile</button>
            <button class="warn" id="clearExpBtn" type="button">Süresi Dolanları Sil</button>
          </div>
        </div>
        <div class="grid" style="margin-bottom:12px">
          <input id="searchInput" type="text" placeholder="Başlık veya kullanıcı adı ara...">
          <select id="filterSelect">
            <option value="all">Tümü</option>
            <option value="open">Bekleyenler</option>
            <option value="locked">Kilitliler</option>
            <option value="multi">Çoklu Kanal Paketleri</option>
            <option value="m3u8_direct">M3U8 (Birbaşa)</option>
            <option value="m3u8">M3U8 (Proxy)</option>
            <option value="player">Sadece Web Player</option>
          </select>
        </div>
        <div id="listBox"></div>
      </div>
    </div>
  </div>

  <script>
    let allItems = [];
    let allChannels = [];
    let lastCreated = [];
    let pkgChannels = [];
    const keyInput = document.getElementById('adminKey');
    try { keyInput.value = sessionStorage.getItem('sl_admin_key') || ''; } catch {}

    function hdrs() {
      return { 'Content-Type': 'application/json', 'X-Admin-Key': keyInput.value.trim() };
    }

    function esc(s) {
      return String(s || '').replace(/[&<>"']/g, (m) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
    }

    function switchTab(name) {
      document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
      ['create', 'channels', 'links'].forEach((t) => {
        document.getElementById('tab-' + t).classList.toggle('hidden', t !== name);
      });
    }
    document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

    document.getElementById('sourceType').addEventListener('change', (e) => {
      const isPlayer = e.target.value === 'player';
      document.getElementById('sourceUrlLabel').textContent = isPlayer
        ? 'Web Player Sayfa Adresi'
        : 'M3U8 Yayın Adresi';
      document.getElementById('sourceUrl').placeholder = isPlayer
        ? 'https://inattv1334.xyz/channel.html?id=patron'
        : 'https://ornek.com/yayin/master.m3u8';
    });

    document.getElementById('mode').addEventListener('change', (e) => {
      document.getElementById('authFields').classList.toggle('hidden', e.target.value !== 'auth');
    });

    function renderPkg() {
      document.getElementById('pkgCount').textContent = pkgChannels.length;
      const box = document.getElementById('pkgList');
      if (!pkgChannels.length) {
        box.innerHTML = '<p class="muted">Henüz kanal eklenmedi. (İsterseniz doğrudan yukarıdaki kutudan tek kanal olarak da üretebilirsiniz.)</p>';
        return;
      }
      box.innerHTML = '';
      pkgChannels.forEach((c, idx) => {
        const div = document.createElement('div');
        div.className = 'item';
        div.style.marginBottom = '6px';
        div.innerHTML = \`
          <div style="min-width:0;flex:1">
            <strong>\${idx + 1}. \${esc(c.name)}</strong>
            <span class="tag \${c.sourceType === 'player' ? 'tag-player' : 'tag-m3u8'}">\${c.sourceType === 'player' ? 'PLAYER' : 'M3U8'}</span>
            <div class="muted" style="word-break:break-all">\${esc(c.sourceUrl)}</div>
          </div>
          <button class="danger" data-rmpkg="\${idx}">Çıkar</button>\`;
        box.appendChild(div);
      });
      box.querySelectorAll('[data-rmpkg]').forEach((b) => b.addEventListener('click', () => {
        pkgChannels.splice(Number(b.dataset.rmpkg), 1);
        renderPkg();
      }));
    }

    document.getElementById('addToPkgBtn').addEventListener('click', () => {
      const sourceUrl = document.getElementById('sourceUrl').value.trim();
      const sourceType = document.getElementById('sourceType').value;
      const name = document.getElementById('chName').value.trim() || \`Kanal \${pkgChannels.length + 1}\`;
      if (!/^https?:\\/\\//i.test(sourceUrl)) {
        alert('Geçerli bir http/https yayın adresi girin.');
        return;
      }
      pkgChannels.push({ name, sourceType, sourceUrl });
      document.getElementById('sourceUrl').value = '';
      document.getElementById('chName').value = '';
      renderPkg();
    });

    document.getElementById('clearPkgBtn').addEventListener('click', () => {
      pkgChannels = [];
      renderPkg();
    });

    function buildMsg(item) {
      const lines = [\`📺 *\${item.title}*\`];
      if (item.channelCount > 1) lines.push(\`📑 Toplam \${item.channelCount} kanal (izlerken geçiş yapabilirsiniz)\`);
      lines.push(\`▶️ İzlemek için dokunun: \${item.watchUrl}\`);
      if (item.mode === 'auth') {
        lines.push('', \`👤 Kullanıcı Adı: \${item.username}\`, \`🔑 Şifre / PIN: \${item.password || '-'}\`);
      }
      lines.push('🔒 Bu bağlantı yalnızca tek cihazda çalışır.');
      return lines.join('\\n');
    }

    function renderStats() {
      document.getElementById('stTotal').textContent = allItems.length;
      document.getElementById('stLocked').textContent = allItems.filter((x) => x.locked).length;
      document.getElementById('stOpen').textContent = allItems.filter((x) => !x.locked).length;
      document.getElementById('stChannels').textContent = allChannels.length;
    }

    function renderChannels() {
      const box = document.getElementById('channelsBox');
      if (!allChannels.length) { box.innerHTML = '<p class="muted">Henüz kayıtlı kanal yok.</p>'; return; }
      box.innerHTML = '';
      allChannels.forEach((ch) => {
        const div = document.createElement('div');
        div.className = 'item';
        div.innerHTML = \`
          <div style="min-width:0;flex:1">
            <strong>\${esc(ch.title)}</strong>
            <span class="tag \${ch.sourceType === 'player' ? 'tag-player' : 'tag-m3u8'}">\${ch.sourceType === 'player' ? 'WEB PLAYER' : 'M3U8'}</span>
            <div class="muted" style="margin-top:4px;word-break:break-all">\${esc(ch.sourceUrl)}</div>
          </div>
          <div class="row" style="margin:0">
            <button class="green" data-addpkg="\${ch.id}">➕ Pakete Ekle</button>
            <button class="danger" data-delch="\${ch.id}">Sil</button>
          </div>\`;
        box.appendChild(div);
      });
      box.querySelectorAll('[data-addpkg]').forEach((b) => b.addEventListener('click', () => {
        const ch = allChannels.find((c) => c.id === b.dataset.addpkg);
        if (!ch) return;
        pkgChannels.push({ name: ch.title, sourceType: ch.sourceType, sourceUrl: ch.sourceUrl });
        renderPkg();
        switchTab('create');
      }));
      box.querySelectorAll('[data-delch]').forEach((b) => b.addEventListener('click', async () => {
        await fetch('/api/channels/delete', { method: 'POST', headers: hdrs(), body: JSON.stringify({ id: b.dataset.delch }) });
        loadAll();
      }));
    }

    function renderLinks() {
      const box = document.getElementById('listBox');
      const q = document.getElementById('searchInput').value.trim().toLowerCase();
      const f = document.getElementById('filterSelect').value;
      const filtered = allItems.filter((item) => {
        if (f === 'open' && item.locked) return false;
        if (f === 'locked' && !item.locked) return false;
        if (f === 'multi' && !(item.channelCount > 1)) return false;
        if (f === 'm3u8_direct' && item.sourceType !== 'm3u8_direct') return false;
        if (f === 'm3u8' && item.sourceType !== 'm3u8') return false;
        if (f === 'player' && item.sourceType !== 'player') return false;
        if (q) {
          const hay = \`\${item.title} \${item.username} \${item.token}\`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (!filtered.length) { box.innerHTML = '<p class="muted">Eşleşen link bulunamadı.</p>'; return; }
      box.innerHTML = '';
      filtered.forEach((item) => {
        const badge = item.channelCount > 1
          ? \`<span class="tag tag-player">\${item.channelCount} KANAL</span>\`
          : \`<span class="tag \${item.sourceType === 'player' ? 'tag-player' : 'tag-m3u8'}">\${item.sourceType === 'player' ? 'PLAYER' : 'M3U8'}</span>\`;
        const div = document.createElement('div');
        div.className = 'item';
        div.innerHTML = \`
          <div style="min-width:0;flex:1">
            <strong>\${esc(item.title)}</strong>
            \${badge}
            <span class="tag \${item.locked ? 'tag-lock' : 'tag-open'}">\${item.locked ? 'KİLİTLİ' : 'BEKLİYOR'}</span>
            <div class="muted" style="margin-top:4px;word-break:break-all">
              \${item.username ? '👤 ' + esc(item.username) + ' · 🔑 ' + esc(item.password || '-') + ' · ' : ''}\${esc(item.watchUrl)}
            </div>
          </div>
          <div class="row" style="margin:0">
            <button class="wa" data-wa="\${item.token}">WhatsApp</button>
            <button class="warn" data-reset="\${item.token}">Sıfırla</button>
            <button class="danger" data-del="\${item.token}">İptal</button>
          </div>\`;
        box.appendChild(div);
      });
      box.querySelectorAll('[data-wa]').forEach((b) => b.addEventListener('click', () => {
        const it = allItems.find((x) => x.token === b.dataset.wa);
        if (it) window.open('https://wa.me/?text=' + encodeURIComponent(buildMsg(it)), '_blank');
      }));
      box.querySelectorAll('[data-reset]').forEach((b) => b.addEventListener('click', async () => {
        await fetch('/api/reset', { method: 'POST', headers: hdrs(), body: JSON.stringify({ token: b.dataset.reset }) });
        loadAll();
      }));
      box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
        await fetch('/api/delete', { method: 'POST', headers: hdrs(), body: JSON.stringify({ token: b.dataset.del }) });
        loadAll();
      }));
    }

    async function loadAll() {
      const res = await fetch('/api/list', { headers: hdrs() });
      if (!res.ok) { alert('Yönetim şifresi hatalı veya ADMIN_KEY ayarlanmamış.'); return false; }
      const data = await res.json();
      allItems = data.items || [];
      allChannels = data.channels || [];
      document.getElementById('panel').classList.remove('hidden');
      const sb = document.getElementById('storageBadge');
      if (sb) {
        if (data.storage === 'redis') {
          sb.style.borderColor = '#10b98166';
          sb.style.color = '#34d399';
          sb.textContent = '● Bulud Yaddaş: Upstash Redis Aktiv — Heç nə silinmir';
        } else if (data.storage === 'redis_error') {
          sb.style.borderColor = '#f43f5e66';
          sb.style.color = '#fb7185';
          sb.textContent = '● Upstash Xətası: ' + (data.storageError || 'Bağlantı yoxdur');
        } else {
          sb.style.borderColor = '#f59e0b66';
          sb.style.color = '#fbbf24';
          sb.textContent = '● Müvəqqəti Yaddaş: Upstash Redis bağlanmayıb (Render yenilənəndə silinə bilər)';
        }
      }
      renderStats();
      renderChannels();
      renderLinks();
      return true;
    }

    document.getElementById('searchInput').addEventListener('input', renderLinks);
    document.getElementById('filterSelect').addEventListener('change', renderLinks);
    document.getElementById('saveKeyBtn').addEventListener('click', async () => {
      try { sessionStorage.setItem('sl_admin_key', keyInput.value.trim()); } catch {}
      await loadAll();
    });
    document.getElementById('refreshBtn').addEventListener('click', loadAll);
    document.getElementById('clearExpBtn').addEventListener('click', async () => {
      await fetch('/api/clear-expired', { method: 'POST', headers: hdrs() });
      loadAll();
    });

    document.getElementById('createBtn').addEventListener('click', async () => {
      const channelsToSend = pkgChannels.slice();
      const singleUrl = document.getElementById('sourceUrl').value.trim();
      if (!channelsToSend.length && singleUrl) {
        channelsToSend.push({
          name: document.getElementById('chName').value.trim() || 'Kanal 1',
          sourceType: document.getElementById('sourceType').value,
          sourceUrl: singleUrl,
        });
      }
      if (!channelsToSend.length) {
        alert('Lütfen en az 1 kanal ekleyin.');
        return;
      }
      const payload = {
        channels: channelsToSend,
        title: document.getElementById('title').value.trim(),
        mode: document.getElementById('mode').value,
        count: Number(document.getElementById('count').value || 1),
        username: document.getElementById('user').value.trim(),
        password: document.getElementById('pass').value.trim(),
        randomPass: document.getElementById('randomPass').checked,
        saveChannel: document.getElementById('saveChannel').checked,
        hours: Number(document.getElementById('hours').value || 24),
      };
      const res = await fetch('/api/create', { method: 'POST', headers: hdrs(), body: JSON.stringify(payload) });
      const data = await res.json();
      if (!res.ok) { alert(data.error || 'Hata oluştu'); return; }
      lastCreated = data.items || [];
      const list = document.getElementById('createdList');
      list.innerHTML = '';
      lastCreated.forEach((item) => {
        const div = document.createElement('div');
        div.className = 'item';
        div.innerHTML = \`
          <div style="min-width:0;flex:1">
            <strong>\${esc(item.title)}</strong>
            \${item.username ? \`<span class="tag tag-open">\${esc(item.username)} / \${esc(item.password)}</span>\` : ''}
            <div class="muted" style="margin-top:4px;word-break:break-all">\${esc(item.watchUrl)}</div>
          </div>
          <div class="row" style="margin:0">
            <button class="slate" data-cp="\${item.token}">Kopyala</button>
            <button class="wa" data-wa2="\${item.token}">WhatsApp</button>
            <button class="tg" data-tg2="\${item.token}">Telegram</button>
          </div>\`;
        list.appendChild(div);
      });
      list.querySelectorAll('[data-cp]').forEach((b) => b.addEventListener('click', () => {
        const it = lastCreated.find((x) => x.token === b.dataset.cp);
        if (it) navigator.clipboard.writeText(buildMsg(it));
      }));
      list.querySelectorAll('[data-wa2]').forEach((b) => b.addEventListener('click', () => {
        const it = lastCreated.find((x) => x.token === b.dataset.wa2);
        if (it) window.open('https://wa.me/?text=' + encodeURIComponent(buildMsg(it)), '_blank');
      }));
      list.querySelectorAll('[data-tg2]').forEach((b) => b.addEventListener('click', () => {
        const it = lastCreated.find((x) => x.token === b.dataset.tg2);
        if (it) window.open('https://t.me/share/url?url=' + encodeURIComponent(it.watchUrl) + '&text=' + encodeURIComponent(buildMsg(it)), '_blank');
      }));
      document.getElementById('resultBox').classList.remove('hidden');
      loadAll();
    });

    document.getElementById('copyAllBtn').addEventListener('click', () => {
      const text = lastCreated.map((it) => buildMsg(it)).join('\\n\\n---\\n\\n');
      navigator.clipboard.writeText(text);
      alert('Tüm mesajlar panoya kopyalandı!');
    });

    document.getElementById('exportBtn').addEventListener('click', async () => {
      const res = await fetch('/api/backup/export', { headers: hdrs() });
      const data = await res.json();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'streamlink-yedek.json';
      a.click();
    });

    document.getElementById('importBtn').addEventListener('click', () => document.getElementById('importFile').click());
    document.getElementById('importFile').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const text = await file.text();
      await fetch('/api/backup/import', { method: 'POST', headers: hdrs(), body: text });
      alert('Yedek geri yüklendi!');
      loadAll();
    });

    if (keyInput.value.trim()) loadAll();
  <\/script>
</body>
</html>`;