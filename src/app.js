'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');
const { DatabaseSync } = require('node:sqlite');

const SESSION_COOKIE = 'forja_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ADDON_SIZE = 50 * 1024 * 1024;
const MAX_COVER_SIZE = 5 * 1024 * 1024;
const MAX_TEXT = 500;
const ADDON_EXTENSIONS = new Set(['.mcaddon', '.mcpack']);
const COVER_TYPES = {
  'image/png': { ext: '.png', magic: [0x89, 0x50, 0x4e, 0x47] },
  'image/jpeg': { ext: '.jpg', magic: [0xff, 0xd8, 0xff] },
  'image/gif': { ext: '.gif', magic: [0x47, 0x49, 0x46, 0x38] },
  'image/webp': { ext: '.webp', magic: [0x52, 0x49, 0x46, 0x46] },
};
const NICKNAME_RE = /^[\p{L}\p{N} _.-]{2,20}$/u;
const PIN_RE = /^\d{4}$/;

function nowIso() {
  return new Date().toISOString();
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(pin, salt, 64);
  return `${salt.toString('hex')}:${derived.toString('hex')}`;
}

function verifyPin(pin, stored) {
  const parts = String(stored).split(':');
  if (parts.length !== 2) return false;
  const salt = Buffer.from(parts[0], 'hex');
  const expected = Buffer.from(parts[1], 'hex');
  const derived = crypto.scryptSync(pin, salt, expected.length);
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function readMagic(filePath, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function hasMagic(filePath, magic) {
  const buf = readMagic(filePath, magic.length);
  return buf.length === magic.length && magic.every((byte, i) => buf[i] === byte);
}

function isZip(filePath) {
  const buf = readMagic(filePath, 2);
  return buf.length === 2 && buf[0] === 0x50 && buf[1] === 0x4b;
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function cleanMultiline(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function cleanupFiles(files) {
  const list = Array.isArray(files) ? files : Object.values(files || {}).flat();
  for (const file of list) {
    if (file && file.path) {
      try {
        fs.unlinkSync(file.path);
      } catch {
        /* ignore */
      }
    }
  }
}

function createApp(options = {}) {
  const rootDir = path.join(__dirname, '..');
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(rootDir, 'data'));
  const seedDir = path.resolve(options.seedDir || path.join(rootDir, 'seed'));
  const adminNick = (options.adminNick || process.env.ADMIN_NICK || '').trim();
  const adminPin = String(options.adminPin || process.env.ADMIN_PIN || '').trim();

  if (!adminNick || !adminPin) {
    throw new Error('Faltan las variables de entorno ADMIN_NICK y ADMIN_PIN.');
  }
  if (!NICKNAME_RE.test(adminNick)) {
    throw new Error('ADMIN_NICK no es válido: usa entre 2 y 20 letras, números, espacios, _, . o -.');
  }
  if (!PIN_RE.test(adminPin)) {
    throw new Error('ADMIN_PIN debe tener exactamente 4 dígitos.');
  }

  const uploadsDir = path.join(dataDir, 'uploads');
  const coversDir = path.join(dataDir, 'covers');
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(coversDir, { recursive: true });

  const db = new DatabaseSync(path.join(dataDir, 'forja.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nickname TEXT NOT NULL UNIQUE COLLATE NOCASE,
      pin_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS addons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      version TEXT NOT NULL,
      tag TEXT NOT NULL,
      description TEXT NOT NULL,
      filename TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      cover_name TEXT,
      size INTEGER NOT NULL,
      seed_key TEXT UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS likes (
      addon_id INTEGER NOT NULL REFERENCES addons(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (addon_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      addon_id INTEGER NOT NULL REFERENCES addons(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // --- Admin y semilla inicial ---
  const findUserByNick = db.prepare('SELECT * FROM users WHERE nickname = ?');
  let admin = findUserByNick.get(adminNick);
  if (!admin) {
    const info = db
      .prepare('INSERT INTO users (nickname, pin_hash, role, created_at) VALUES (?, ?, ?, ?)')
      .run(adminNick, hashPin(adminPin), 'admin', nowIso());
    admin = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  } else {
    if (admin.role !== 'admin') {
      db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(admin.id);
    }
    if (!verifyPin(adminPin, admin.pin_hash)) {
      db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(hashPin(adminPin), admin.id);
    }
  }

  const seeded = db.prepare("SELECT value FROM meta WHERE key = 'seeded_addons_v1'").get();
  if (!seeded) {
    const catalogPath = path.join(seedDir, 'catalog.json');
    if (fs.existsSync(catalogPath)) {
      const entries = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
      const insertAddon = db.prepare(`
        INSERT INTO addons (user_id, title, version, tag, description, filename, stored_name, cover_name, size, seed_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const entry of entries) {
        const srcFile = path.join(seedDir, entry.file);
        if (!fs.existsSync(srcFile)) continue;
        const ext = path.extname(entry.file).toLowerCase();
        const storedName = `${crypto.randomUUID()}${ext}`;
        const destFile = path.join(uploadsDir, storedName);
        fs.copyFileSync(srcFile, destFile);

        let coverName = null;
        if (entry.cover) {
          const srcCover = path.join(seedDir, entry.cover);
          if (fs.existsSync(srcCover)) {
            coverName = `${crypto.randomUUID()}${path.extname(srcCover).toLowerCase()}`;
            fs.copyFileSync(srcCover, path.join(coversDir, coverName));
          }
        }
        const stat = fs.statSync(destFile);
        insertAddon.run(
          admin.id,
          entry.title,
          entry.version,
          entry.tag || 'Addon',
          entry.description,
          entry.originalFile || path.basename(entry.file),
          storedName,
          coverName,
          stat.size,
          entry.seedKey,
          nowIso()
        );
      }
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('seeded_addons_v1', '1')").run();
  }

  // --- Middlewares ---
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    res.set('X-Frame-Options', 'DENY');
    next();
  });

  app.use((req, res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    req.user = null;
    req.sessionTokenHash = null;
    if (token) {
      const tokenHash = sha256(token);
      const row = db
        .prepare(
          `SELECT u.id, u.nickname, u.role, u.created_at, s.expires_at
           FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token_hash = ?`
        )
        .get(tokenHash);
      if (row && row.expires_at > Date.now()) {
        req.user = { id: row.id, nickname: row.nickname, role: row.role, createdAt: row.created_at };
        req.sessionTokenHash = tokenHash;
      } else if (row) {
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      }
    }
    next();
  });

  function requireAuth(req, res, next) {
    if (!req.user) return res.status(401).json({ error: 'Tienes que iniciar sesión.' });
    next();
  }

  // Límite simple de intentos en memoria
  const attempts = new Map();
  function rateLimit(key, max, windowMs) {
    const now = Date.now();
    const entry = attempts.get(key);
    if (!entry || entry.reset < now) {
      attempts.set(key, { count: 1, reset: now + windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  }

  const lastChatAt = new Map();

  // Factoría de la respuesta de sesión
  const insertSessionStmt = db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)');
  function startSession(req, res, userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    insertSessionStmt.run(sha256(token), userId, Date.now() + SESSION_TTL_MS);
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      path: '/',
      maxAge: SESSION_TTL_MS,
    });
  }

  function publicUser(row) {
    return { id: row.id, nickname: row.nickname, role: row.role, createdAt: row.created_at || row.createdAt };
  }

  // --- Autenticación ---
  app.get('/api/me', (req, res) => {
    res.json({ user: req.user || null });
  });

  app.post('/api/register', (req, res) => {
    if (!rateLimit(`auth:${req.ip}`, 30, 10 * 60 * 1000)) {
      return res.status(429).json({ error: 'Demasiados intentos. Espera un poco.' });
    }
    const nickname = typeof req.body?.nickname === 'string' ? req.body.nickname.trim() : '';
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!NICKNAME_RE.test(nickname)) {
      return res.status(400).json({ error: 'El apodo debe tener entre 2 y 20 caracteres (letras, números, espacios, _, . o -).' });
    }
    if (!PIN_RE.test(pin)) {
      return res.status(400).json({ error: 'El PIN debe tener exactamente 4 dígitos.' });
    }
    const existing = findUserByNick.get(nickname);
    if (existing) {
      return res.status(409).json({ error: 'Ese apodo ya está en uso. Elige otro.' });
    }
    try {
      const info = db
        .prepare('INSERT INTO users (nickname, pin_hash, role, created_at) VALUES (?, ?, ?, ?)')
        .run(nickname, hashPin(pin), 'user', nowIso());
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
      startSession(req, res, user.id);
      res.status(201).json({ user: publicUser({ ...user, createdAt: user.created_at }) });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return res.status(409).json({ error: 'Ese apodo ya está en uso. Elige otro.' });
      }
      throw err;
    }
  });

  app.post('/api/login', (req, res) => {
    if (!rateLimit(`auth:${req.ip}`, 30, 10 * 60 * 1000)) {
      return res.status(429).json({ error: 'Demasiados intentos. Espera un poco.' });
    }
    const nickname = typeof req.body?.nickname === 'string' ? req.body.nickname.trim() : '';
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    const user = nickname ? findUserByNick.get(nickname) : null;
    if (!user || !PIN_RE.test(pin) || !verifyPin(pin, user.pin_hash)) {
      return res.status(401).json({ error: 'Apodo o PIN incorrecto.' });
    }
    startSession(req, res, user.id);
    res.json({ user: publicUser({ ...user, createdAt: user.created_at }) });
  });

  app.post('/api/logout', (req, res) => {
    if (req.sessionTokenHash) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(req.sessionTokenHash);
    }
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  // --- Serialización de addons ---
  function likedIdsFor(user) {
    if (!user) return new Set();
    const rows = db.prepare('SELECT addon_id FROM likes WHERE user_id = ?').all(user.id);
    return new Set(rows.map((r) => r.addon_id));
  }

  const addonsBaseQuery = `
    SELECT a.*, u.nickname AS author_nickname,
      (SELECT COUNT(*) FROM likes l WHERE l.addon_id = a.id) AS likes,
      (SELECT COUNT(*) FROM comments c WHERE c.addon_id = a.id) AS comments_count
    FROM addons a JOIN users u ON u.id = a.user_id
  `;

  function serializeAddon(row, likedSet) {
    return {
      id: row.id,
      title: row.title,
      version: row.version,
      tag: row.tag,
      description: row.description,
      filename: row.filename,
      size: row.size,
      createdAt: row.created_at,
      author: { id: row.user_id, nickname: row.author_nickname },
      likes: row.likes,
      commentsCount: row.comments_count,
      liked: likedSet ? likedSet.has(row.id) : false,
      coverUrl: row.cover_name ? `/api/addons/${row.id}/cover` : null,
      downloadUrl: `/api/addons/${row.id}/download`,
    };
  }

  function getAddonRow(id) {
    return db.prepare(`${addonsBaseQuery} WHERE a.id = ?`).get(id);
  }

  // --- Addons ---
  app.get('/api/addons', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const rows = db.prepare(`${addonsBaseQuery} ORDER BY a.created_at DESC, a.id DESC`).all();
    const likedSet = likedIdsFor(req.user);
    const list = rows
      .filter((row) => {
        if (!q) return true;
        const haystack = `${row.title} ${row.description} ${row.tag} ${row.version} ${row.author_nickname}`.toLowerCase();
        return haystack.includes(q);
      })
      .map((row) => serializeAddon(row, likedSet));
    res.json({ addons: list });
  });

  app.get('/api/addons/:id/cover', (req, res) => {
    const row = db.prepare('SELECT cover_name FROM addons WHERE id = ?').get(req.params.id);
    if (!row || !row.cover_name) return res.status(404).json({ error: 'Portada no encontrada.' });
    const filePath = path.join(coversDir, row.cover_name);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Portada no encontrada.' });
    res.set('Cache-Control', 'public, max-age=86400');
    res.sendFile(filePath);
  });

  app.get('/api/addons/:id/download', (req, res) => {
    const row = db.prepare('SELECT filename, stored_name FROM addons WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Addon no encontrado.' });
    const filePath = path.join(uploadsDir, row.stored_name);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'El archivo del addon no está disponible.' });
    res.download(filePath, row.filename);
  });

  app.get('/api/addons/:id', (req, res) => {
    const row = getAddonRow(req.params.id);
    if (!row) return res.status(404).json({ error: 'Addon no encontrado.' });
    const likedSet = likedIdsFor(req.user);
    const comments = db
      .prepare(
        `SELECT c.id, c.body, c.created_at, c.user_id, u.nickname
         FROM comments c JOIN users u ON u.id = c.user_id
         WHERE c.addon_id = ? ORDER BY c.id ASC`
      )
      .all(row.id)
      .map((c) => ({
        id: c.id,
        body: c.body,
        createdAt: c.created_at,
        author: { id: c.user_id, nickname: c.nickname },
      }));
    res.json({ addon: serializeAddon(row, likedSet), comments });
  });

  const upload = multer({
    storage: multer.diskStorage({
      destination(req, file, cb) {
        cb(null, file.fieldname === 'cover' ? coversDir : uploadsDir);
      },
      filename(req, file, cb) {
        let ext;
        if (file.fieldname === 'cover') {
          ext = COVER_TYPES[file.mimetype]?.ext || '.img';
        } else {
          ext = path.extname(file.originalname || '').toLowerCase();
        }
        cb(null, `${crypto.randomUUID()}${ext}`);
      },
    }),
    limits: { fileSize: MAX_ADDON_SIZE, files: 2, fields: 20 },
    fileFilter(req, file, cb) {
      if (file.fieldname === 'file') {
        const ext = path.extname(file.originalname || '').toLowerCase();
        if (!ADDON_EXTENSIONS.has(ext)) {
          return cb(new Error('El archivo debe ser .mcaddon o .mcpack.'));
        }
        return cb(null, true);
      }
      if (file.fieldname === 'cover') {
        if (!COVER_TYPES[file.mimetype]) {
          return cb(new Error('La portada debe ser una imagen PNG, JPG, GIF o WEBP.'));
        }
        return cb(null, true);
      }
      return cb(new Error('Campo de archivo no permitido.'));
    },
  });

  app.post('/api/addons', requireAuth, (req, res, next) => {
    upload.fields([{ name: 'file', maxCount: 1 }, { name: 'cover', maxCount: 1 }])(req, res, (err) => {
      if (err) {
        cleanupFiles(req.files);
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: 'El archivo supera el tamaño máximo permitido (50 MB).' });
        }
        return res.status(400).json({ error: err.message || 'No se pudo subir el archivo.' });
      }
      try {
        const files = req.files || {};
        const addonFile = files.file?.[0];
        let coverFile = files.cover?.[0];

        const title = cleanText(req.body?.title, 80);
        const version = cleanText(req.body?.version, 30) || 'Sin versión';
        const tag = cleanText(req.body?.tag, 40) || 'Addon';
        const description = cleanMultiline(req.body?.description, 1000) || 'Addon de la comunidad.';

        if (!addonFile) {
          cleanupFiles(req.files);
          return res.status(400).json({ error: 'Selecciona un archivo .mcaddon o .mcpack.' });
        }
        if (!title) {
          cleanupFiles(req.files);
          return res.status(400).json({ error: 'Escribe un nombre para el addon.' });
        }
        if (!isZip(addonFile.path)) {
          cleanupFiles(req.files);
          return res.status(400).json({ error: 'El archivo no parece un addon válido (.mcaddon/.mcpack).' });
        }
        if (coverFile) {
          const coverStat = fs.statSync(coverFile.path);
          const typeInfo = Object.entries(COVER_TYPES).find(([mime]) => mime === coverFile.mimetype);
          if (coverStat.size > MAX_COVER_SIZE) {
            cleanupFiles(req.files);
            return res.status(413).json({ error: 'La portada supera el tamaño máximo permitido (5 MB).' });
          }
          if (!typeInfo || !hasMagic(coverFile.path, typeInfo[1].magic)) {
            cleanupFiles(req.files);
            return res.status(400).json({ error: 'La portada no es una imagen válida.' });
          }
        } else {
          coverFile = null;
        }

        const addonStat = fs.statSync(addonFile.path);
        const info = db
          .prepare(
            `INSERT INTO addons (user_id, title, version, tag, description, filename, stored_name, cover_name, size, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            req.user.id,
            title,
            version,
            tag,
            description,
            path.basename(addonFile.originalname),
            addonFile.filename,
            coverFile ? coverFile.filename : null,
            addonStat.size,
            nowIso()
          );
        const row = getAddonRow(info.lastInsertRowid);
        res.status(201).json({ addon: serializeAddon(row, likedIdsFor(req.user)) });
      } catch (e) {
        cleanupFiles(req.files);
        next(e);
      }
    });
  });

  app.delete('/api/addons/:id', requireAuth, (req, res) => {
    const row = db.prepare('SELECT * FROM addons WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Addon no encontrado.' });
    if (row.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'No puedes borrar este addon.' });
    }
    db.prepare('DELETE FROM addons WHERE id = ?').run(row.id);
    const filesToDelete = [[uploadsDir, row.stored_name]];
    if (row.cover_name) filesToDelete.push([coversDir, row.cover_name]);
    for (const [dir, name] of filesToDelete) {
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        /* ignore */
      }
    }
    res.json({ ok: true });
  });

  app.post('/api/addons/:id/like', requireAuth, (req, res) => {
    const addon = db.prepare('SELECT id FROM addons WHERE id = ?').get(req.params.id);
    if (!addon) return res.status(404).json({ error: 'Addon no encontrado.' });
    const existing = db
      .prepare('SELECT 1 FROM likes WHERE addon_id = ? AND user_id = ?')
      .get(addon.id, req.user.id);
    let liked;
    if (existing) {
      db.prepare('DELETE FROM likes WHERE addon_id = ? AND user_id = ?').run(addon.id, req.user.id);
      liked = false;
    } else {
      db.prepare('INSERT INTO likes (addon_id, user_id, created_at) VALUES (?, ?, ?)').run(
        addon.id,
        req.user.id,
        nowIso()
      );
      liked = true;
    }
    const likes = db.prepare('SELECT COUNT(*) AS n FROM likes WHERE addon_id = ?').get(addon.id).n;
    res.json({ liked, likes });
  });

  // --- Comentarios ---
  app.post('/api/addons/:id/comments', requireAuth, (req, res) => {
    const addon = db.prepare('SELECT id FROM addons WHERE id = ?').get(req.params.id);
    if (!addon) return res.status(404).json({ error: 'Addon no encontrado.' });
    const body = cleanMultiline(req.body?.body, MAX_TEXT + 1);
    if (!body || body.length > MAX_TEXT) {
      return res.status(400).json({ error: `El comentario debe tener entre 1 y ${MAX_TEXT} caracteres.` });
    }
    const info = db
      .prepare('INSERT INTO comments (addon_id, user_id, body, created_at) VALUES (?, ?, ?, ?)')
      .run(addon.id, req.user.id, body, nowIso());
    res.status(201).json({
      comment: {
        id: Number(info.lastInsertRowid),
        body,
        createdAt: nowIso(),
        author: { id: req.user.id, nickname: req.user.nickname },
      },
    });
  });

  app.delete('/api/comments/:id', requireAuth, (req, res) => {
    const comment = db.prepare('SELECT * FROM comments WHERE id = ?').get(req.params.id);
    if (!comment) return res.status(404).json({ error: 'Comentario no encontrado.' });
    if (comment.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'No puedes borrar este comentario.' });
    }
    db.prepare('DELETE FROM comments WHERE id = ?').run(comment.id);
    res.json({ ok: true });
  });

  // --- Perfiles ---
  app.get('/api/users/:nickname', (req, res) => {
    const user = db.prepare('SELECT id, nickname, role, created_at FROM users WHERE nickname = ?').get(req.params.nickname);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });
    const rows = db
      .prepare(`${addonsBaseQuery} WHERE a.user_id = ? ORDER BY a.created_at DESC, a.id DESC`)
      .all(user.id);
    const likedSet = likedIdsFor(req.user);
    res.json({
      user: { id: user.id, nickname: user.nickname, role: user.role, createdAt: user.created_at },
      addons: rows.map((row) => serializeAddon(row, likedSet)),
    });
  });

  // --- Chat de la comunidad ---
  function serializeMessage(row) {
    return {
      id: row.id,
      body: row.body,
      createdAt: row.created_at,
      author: { id: row.user_id, nickname: row.nickname },
    };
  }

  app.get('/api/chat', requireAuth, (req, res) => {
    const after = Number.parseInt(req.query.after, 10);
    let rows;
    if (Number.isFinite(after) && after > 0) {
      rows = db
        .prepare(
          `SELECT m.id, m.body, m.created_at, m.user_id, u.nickname
           FROM messages m JOIN users u ON u.id = m.user_id
           WHERE m.id > ? ORDER BY m.id ASC LIMIT 200`
        )
        .all(after);
    } else {
      rows = db
        .prepare(
          `SELECT * FROM (
             SELECT m.id, m.body, m.created_at, m.user_id, u.nickname
             FROM messages m JOIN users u ON u.id = m.user_id
             ORDER BY m.id DESC LIMIT 100
           ) ORDER BY id ASC`
        )
        .all();
    }
    res.json({ messages: rows.map(serializeMessage) });
  });

  app.post('/api/chat', requireAuth, (req, res) => {
    const now = Date.now();
    const last = lastChatAt.get(req.user.id) || 0;
    if (now - last < 700) {
      return res.status(429).json({ error: 'Ve un poco más despacio al escribir.' });
    }
    const body = cleanMultiline(req.body?.body, MAX_TEXT + 1);
    if (!body || body.length > MAX_TEXT) {
      return res.status(400).json({ error: `El mensaje debe tener entre 1 y ${MAX_TEXT} caracteres.` });
    }
    lastChatAt.set(req.user.id, now);
    const createdAt = nowIso();
    const info = db
      .prepare('INSERT INTO messages (user_id, body, created_at) VALUES (?, ?, ?)')
      .run(req.user.id, body, createdAt);
    res.status(201).json({
      message: {
        id: Number(info.lastInsertRowid),
        body,
        createdAt,
        author: { id: req.user.id, nickname: req.user.nickname },
      },
    });
  });

  app.delete('/api/chat/:id', requireAuth, (req, res) => {
    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.id);
    if (!msg) return res.status(404).json({ error: 'Mensaje no encontrado.' });
    if (msg.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'No puedes borrar este mensaje.' });
    }
    db.prepare('DELETE FROM messages WHERE id = ?').run(msg.id);
    res.json({ ok: true });
  });

  // --- Frontend ---
  app.get(['/', '/index.html'], (req, res) => {
    res.sendFile(path.join(rootDir, 'index.html'));
  });
  app.get('/og-image.jpg', (req, res) => {
    res.sendFile(path.join(rootDir, 'og-image.jpg'));
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'No encontrado.' });
  });

  // Errores
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'La petición es demasiado grande.' });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Datos inválidos.' });
    }
    console.error(err);
    res.status(500).json({ error: 'Error interno del servidor.' });
  });

  return { app, db };
}

module.exports = { createApp };
