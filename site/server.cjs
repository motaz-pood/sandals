/**
 * موقع المنشورات والمنتجات — خادم Node.js بدون أي اعتماديات خارجية.
 * قاعدة البيانات: SQLite مدمجة (node:sqlite) داخل مجلد data/.
 * الصور المرفوعة تُحفظ داخل data/uploads/.
 *
 * المتغيرات الاختيارية:
 *   PORT            رقم المنفذ (الافتراضي 3000)
 *   ADMIN_PASSWORD  كلمة مرور لوحة الإدارة (الافتراضي admin123)
 *   DATA_DIR        مجلد البيانات (الافتراضي ./data)
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// ---------------- الإعدادات ----------------
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'site.db');
const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const SESSION_HOURS = 24;
const MAX_BODY_BYTES = 14 * 1024 * 1024; // حد حجم الطلب الكامل (يشمل الصورة)
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // حد حجم الصورة بعد فك base64
const ALLOWED_IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg']);

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ---------------- قاعدة البيانات ----------------
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
  CREATE TABLE IF NOT EXISTS posts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    type       TEXT    NOT NULL DEFAULT 'post' CHECK (type IN ('post','product')),
    title      TEXT    NOT NULL,
    body       TEXT    NOT NULL DEFAULT '',
    price      TEXT,
    image      TEXT,
    created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now'))
  );
`);

// محتوى تجريبي عند أول تشغيل فقط
function seedIfEmpty() {
  const row = db.prepare('SELECT COUNT(*) AS n FROM posts').get();
  if (row.n > 0) return;

  const svgName = crypto.randomBytes(8).toString('hex') + '.svg';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000" viewBox="0 0 800 1000">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#4f46e5"/><stop offset="1" stop-color="#0ea5e9"/>
  </linearGradient></defs>
  <rect width="800" height="1000" fill="url(#g)"/>
  <circle cx="400" cy="400" r="150" fill="rgba(255,255,255,0.18)"/>
  <path d="M340 400h120M400 340v120" stroke="#ffffff" stroke-width="16" stroke-linecap="round"/>
  <text x="400" y="660" text-anchor="middle" font-family="sans-serif" font-size="42" fill="#ffffff" font-weight="bold">صورة منتج تجريبية</text>
  <text x="400" y="715" text-anchor="middle" font-family="sans-serif" font-size="26" fill="rgba(255,255,255,0.85)">ارفع صورك الحقيقية من لوحة الإدارة</text>
</svg>`;
  fs.writeFileSync(path.join(UPLOADS_DIR, svgName), svg, 'utf8');

  const insert = db.prepare(
    'INSERT INTO posts (type, title, body, price, image) VALUES (?, ?, ?, ?, ?)'
  );
  insert.run(
    'post',
    'أهلاً بك في موقعك الجديد 👋',
    'هذا منشور تجريبي لعرض شكل الموقع. افتح لوحة الإدارة على المسار /admin ثم أدخل كلمة المرور لتضيف منشورات ومنتجات جديدة مع الصور، ويمكنك حذف أي عنصر لا تريده. جميع البيانات تُحفظ في قاعدة بيانات SQLite صغيرة داخل مجلد data، والصور المرفوعة تُخزَّن داخل data/uploads.',
    null,
    null
  );
  insert.run(
    'product',
    'منتج تجريبي — مثال لشكل البطاقة',
    'هذا منتج تجريبي لعرض شكل بطاقات المنتجات مع السعر. احذفه من لوحة الإدارة وأضف منتجاتك الحقيقية.',
    '1500 ريال',
    '/uploads/' + svgName
  );
  console.log('تمت تهيئة قاعدة البيانات بمحتوى تجريبي.');
}
seedIfEmpty();

// ---------------- الجلسات ----------------
const sessions = new Map(); // token -> وقت الانتهاء (ms)
const loginFails = new Map(); // ip -> عدد المحاولات الفاشلة

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req) {
  const t = parseCookies(req).session;
  if (!t) return false;
  const exp = sessions.get(t);
  if (!exp || exp < Date.now()) {
    sessions.delete(t);
    return false;
  }
  return true;
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- أدوات مساعدة ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function sendFile(res, filePath, cacheable) {
  let data;
  try {
    data = await fsp.readFile(filePath);
  } catch {
    sendJson(res, 404, { error: 'الملف غير موجود' });
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': cacheable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('حجم الطلب كبير جداً'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    const err = new Error('صيغة الطلب غير صحيحة');
    err.status = 400;
    throw err;
  }
}

function imageMatchesExt(buf, ext) {
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
    case 'png':
      return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    case 'gif':
      return buf.length > 6 && buf.slice(0, 3).toString('latin1') === 'GIF';
    case 'webp':
      return buf.length > 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP';
    case 'svg':
      return buf.slice(0, 300).toString('utf8').trimStart().startsWith('<');
    default:
      return false;
  }
}

// ---------------- مسارات الـ API ----------------
async function handleApi(req, res, pathname) {
  // --- جلسة / تسجيل الدخول ---
  if (pathname === '/api/session' && req.method === 'GET') {
    return sendJson(res, 200, { authed: isAuthed(req) });
  }

  if (pathname === '/api/login' && req.method === 'POST') {
    const body = await readJson(req, 4096);
    const ip = req.socket.remoteAddress || '?';
    const fails = loginFails.get(ip) || 0;
    if (fails >= 5) await sleep(1500); // تباطؤ بسيط ضد المحاولات المتكررة
    if (!body.password || !safeEqual(body.password, ADMIN_PASSWORD)) {
      loginFails.set(ip, fails + 1);
      return sendJson(res, 401, { error: 'كلمة المرور غير صحيحة' });
    }
    loginFails.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_HOURS * 3600 * 1000);
    res.setHeader(
      'Set-Cookie',
      `session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_HOURS * 3600}`
    );
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/logout' && req.method === 'POST') {
    const t = parseCookies(req).session;
    if (t) sessions.delete(t);
    res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return sendJson(res, 200, { ok: true });
  }

  // --- عرض المنشورات (عام) ---
  if (pathname === '/api/posts' && req.method === 'GET') {
    const type = new URL(req.url, 'http://x').searchParams.get('type');
    let rows;
    if (type === 'post' || type === 'product') {
      rows = db.prepare('SELECT * FROM posts WHERE type = ? ORDER BY id DESC').all(type);
    } else {
      rows = db.prepare('SELECT * FROM posts ORDER BY id DESC').all();
    }
    return sendJson(res, 200, { posts: rows });
  }

  // --- إضافة منشور/منتج (يتطلب تسجيل الدخول) ---
  if (pathname === '/api/posts' && req.method === 'POST') {
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'غير مصرح — سجّل الدخول أولاً' });

    const body = await readJson(req, MAX_BODY_BYTES);
    const type = body.type === 'product' ? 'product' : 'post';
    const title = String(body.title ?? '').trim();
    const text = String(body.body ?? '').trim();
    const price = String(body.price ?? '').trim();

    if (!title) return sendJson(res, 400, { error: 'العنوان مطلوب' });
    if (title.length > 150) return sendJson(res, 400, { error: 'العنوان طويل جداً (الحد 150 حرفاً)' });
    if (text.length > 5000) return sendJson(res, 400, { error: 'النص طويل جداً (الحد 5000 حرف)' });
    if (price.length > 60) return sendJson(res, 400, { error: 'حقل السعر طويل جداً' });

    let imagePath = null;
    if (body.image && typeof body.image === 'object') {
      const ext = String(body.image.ext || '').toLowerCase();
      const data = String(body.image.data || '').replace(/\s/g, '');
      if (!ALLOWED_IMAGE_EXT.has(ext)) {
        return sendJson(res, 400, { error: 'صيغة الصورة غير مدعومة (المسموح: jpg, png, webp, gif, svg)' });
      }
      const buf = Buffer.from(data, 'base64');
      if (!buf.length) return sendJson(res, 400, { error: 'ملف الصورة فارغ أو تالف' });
      if (buf.length > MAX_IMAGE_BYTES) return sendJson(res, 400, { error: 'حجم الصورة يتجاوز 8 ميغابايت' });
      if (!imageMatchesExt(buf, ext)) return sendJson(res, 400, { error: 'محتوى الملف لا يطابق صيغة الصورة' });

      const name = crypto.randomBytes(8).toString('hex') + '.' + (ext === 'jpeg' ? 'jpg' : ext);
      await fsp.writeFile(path.join(UPLOADS_DIR, name), buf);
      imagePath = '/uploads/' + name;
    }

    const result = db
      .prepare('INSERT INTO posts (type, title, body, price, image) VALUES (?, ?, ?, ?, ?)')
      .run(type, title, text, price || null, imagePath);

    const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(result.lastInsertRowid);
    return sendJson(res, 201, { post });
  }

  // --- حذف منشور/منتج (يتطلب تسجيل الدخول) ---
  const delMatch = pathname.match(/^\/api\/posts\/(\d+)$/);
  if (delMatch && req.method === 'DELETE') {
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'غير مصرح — سجّل الدخول أولاً' });
    const id = Number(delMatch[1]);
    const row = db.prepare('SELECT * FROM posts WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: 'العنصر غير موجود' });
    db.prepare('DELETE FROM posts WHERE id = ?').run(id);
    if (row.image) {
      const imgName = path.basename(row.image);
      fsp.unlink(path.join(UPLOADS_DIR, imgName)).catch(() => {});
    }
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'المسار غير موجود' });
}

// ---------------- الخادم ----------------
const server = http.createServer(async (req, res) => {
  let pathname = '/';
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }

  try {
    // صفحة الزوار
    if (pathname === '/' || pathname === '/index.html') {
      return await sendFile(res, path.join(ROOT, 'public', 'index.html'), false);
    }
    // لوحة الإدارة
    if (pathname === '/admin' || pathname === '/admin/') {
      return await sendFile(res, path.join(ROOT, 'admin', 'index.html'), false);
    }
    // الصور المرفوعة
    if (pathname.startsWith('/uploads/')) {
      const name = pathname.slice('/uploads/'.length);
      if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) {
        return sendJson(res, 403, { error: 'طلب غير مسموح' });
      }
      const full = path.join(UPLOADS_DIR, name);
      if (!full.startsWith(UPLOADS_DIR + path.sep)) {
        return sendJson(res, 403, { error: 'طلب غير مسموح' });
      }
      return await sendFile(res, full, true);
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (pathname.startsWith('/api/')) {
      return await handleApi(req, res, pathname);
    }
    return sendJson(res, 404, { error: 'الصفحة غير موجودة' });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('خطأ:', err);
    if (!res.headersSent) {
      sendJson(res, status, { error: status === 500 ? 'خطأ داخلي في الخادم' : err.message });
    } else {
      res.end();
    }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`الخادم يعمل الآن على المنفذ ${PORT}`);
  console.log(`صفحة الزوار:  /`);
  console.log(`لوحة الإدارة: /admin`);
});
