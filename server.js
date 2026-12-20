// TheaterBoard – Server
// Speichert Sounds (Dateien + Einstellungen) und verbindet alle Handys per WebSocket,
// damit Fernbedienungen die Boombox steuern können.
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createBackup } from './backup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const NOT_PERSISTENT = 'Speicher ist nicht dauerhaft eingerichtet: hochgeladene Sounds gehen beim nächsten Neustart des Servers verloren.';

// Datenordner bestimmen; ist er nicht beschreibbar (z.B. Render-Disk fehlt), lieber
// mit ./data starten als abstürzen – aber laut warnen.
export function resolveDataDir(dir) {
  let dataDir = path.resolve(dir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  try {
    fs.mkdirSync(path.join(dataDir, 'sounds'), { recursive: true });
    fs.accessSync(dataDir, fs.constants.W_OK);
    return { dataDir, fellBack: false };
  } catch (err) {
    const fallback = path.join(__dirname, 'data');
    console.error(`WARNUNG: ${dataDir} ist nicht beschreibbar (${err.code || err.message}). Nutze ${fallback}.`);
    dataDir = fallback;
    fs.mkdirSync(path.join(dataDir, 'sounds'), { recursive: true });
    return { dataDir, fellBack: true };
  }
}

export function createApp(options = {}) {
  const resolved = options.resolved || resolveDataDir(options.dataDir);
  const DATA_DIR = resolved.dataDir;
  const backup = options.backup || null;
  // Auf Render ohne Disk/Datenbank ist das Dateisystem flüchtig
  const ephemeral = resolved.fellBack || (!backup && !!process.env.RENDER && !options.dataDir && !process.env.DATA_DIR);
  if (ephemeral && !backup) console.error(`WARNUNG: ${NOT_PERSISTENT}`);
  const storageWarning = () => {
    if (backup) return backup.failed ? 'Sicherung in die Datenbank ist fehlgeschlagen – neue Änderungen könnten bei einem Neustart verloren gehen.' : '';
    return ephemeral ? NOT_PERSISTENT : '';
  };
  const SOUND_DIR = path.join(DATA_DIR, 'sounds');
  const DB_FILE = path.join(DATA_DIR, 'db.json');
  const PIN = String(options.pin ?? process.env.PIN ?? '').trim();
  const MAX_UPLOAD_MB = Number(options.maxUploadMb || process.env.MAX_UPLOAD_MB || 80);

  fs.mkdirSync(SOUND_DIR, { recursive: true });

  // ---------- Datenbank (JSON-Datei) ----------
  let db = { sounds: [], master: 1 };
  try {
    if (fs.existsSync(DB_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.sounds)) {
        db = { sounds: parsed.sounds, master: clampNum(parsed.master, 0, 1, 1) };
      }
    }
  } catch (err) {
    const backup = `${DB_FILE}.corrupt-${Date.now()}`;
    console.error(`db.json konnte nicht gelesen werden, Sicherung unter ${backup}:`, err.message);
    try { fs.renameSync(DB_FILE, backup); } catch { /* ignore */ }
  }

  let saving = Promise.resolve();
  function save() {
    const snapshot = JSON.stringify(db, null, 2);
    saving = saving.then(async () => {
      const tmp = `${DB_FILE}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, snapshot);
      await fsp.rename(tmp, DB_FILE);
      if (backup) await backup.saveState(snapshot).catch(() => {});
    }).catch((err) => console.error('Speichern fehlgeschlagen:', err));
    return saving;
  }

  const sortedSounds = () => [...db.sounds].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);

  // ---------- HTTP ----------
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const checkPin = (value) => !PIN || (typeof value === 'string' && safeEqual(value, PIN));
  const requirePin = (req, res, next) => {
    if (checkPin(req.get('x-pin') || req.query.pin)) return next();
    res.status(401).json({ error: 'PIN erforderlich' });
  };

  app.get('/api/config', (req, res) => {
    res.json({ pinRequired: !!PIN, maxUploadMb: MAX_UPLOAD_MB, storageWarning: storageWarning() });
  });

  app.post('/api/auth', (req, res) => {
    if (checkPin(req.body?.pin)) return res.json({ ok: true });
    res.status(401).json({ error: 'Falsche PIN' });
  });

  app.use('/api', requirePin);
  app.use('/media', requirePin, express.static(SOUND_DIR, {
    immutable: true,
    maxAge: '365d',
    index: false,
    fallthrough: false,
  }));

  app.get('/api/sounds', (req, res) => {
    res.json({ sounds: sortedSounds(), master: db.master });
  });

  const upload = multer({
    storage: multer.diskStorage({
      destination: SOUND_DIR,
      filename: (req, file, cb) => {
        const id = newId();
        req.newSoundId = id;
        cb(null, id + audioExt(file));
      },
    }),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      const ok = (file.mimetype || '').startsWith('audio/') || ALLOWED_EXT.includes(ext) ||
        file.mimetype === 'video/mp4' || file.mimetype === 'video/webm';
      if (!ok) return cb(new HttpError(400, 'Das ist keine Audiodatei.'));
      cb(null, true);
    },
  });

  app.post('/api/sounds', (req, res, next) => {
    upload.single('file')(req, res, async (err) => {
      if (err) {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: `Datei zu gross (max. ${MAX_UPLOAD_MB} MB).` });
        }
        return next(err);
      }
      if (!req.file) return res.status(400).json({ error: 'Keine Datei erhalten.' });
      let meta = {};
      try { meta = JSON.parse(req.body.meta || '{}'); } catch { meta = {}; }
      const now = Date.now();
      const maxOrder = db.sounds.reduce((m, s) => Math.max(m, s.order), 0);
      const sound = sanitize({
        ...DEFAULTS,
        name: path.parse(req.file.originalname || 'Sound').name,
        ...meta,
      }, null);
      Object.assign(sound, {
        id: req.newSoundId,
        file: req.file.filename,
        mime: req.file.mimetype || '',
        size: req.file.size,
        duration: clampNum(meta.duration, 0, 24 * 3600, 0),
        order: maxOrder + 1,
        createdAt: now,
        updatedAt: now,
      });
      if (backup) await backup.putFile(req.file.filename, req.file.path).catch(() => {});
      db.sounds.push(sound);
      await save();
      broadcastSounds();
      res.status(201).json(sound);
    });
  });

  app.patch('/api/sounds/:id', async (req, res) => {
    const sound = db.sounds.find((s) => s.id === req.params.id);
    if (!sound) return res.status(404).json({ error: 'Sound nicht gefunden.' });
    Object.assign(sound, sanitize({ ...sound, ...(req.body || {}) }, sound), { updatedAt: Date.now() });
    await save();
    broadcastSounds();
    res.json(sound);
  });

  app.post('/api/sounds/:id/duplicate', async (req, res) => {
    const src = db.sounds.find((s) => s.id === req.params.id);
    if (!src) return res.status(404).json({ error: 'Sound nicht gefunden.' });
    const now = Date.now();
    const copy = {
      ...src,
      id: newId(),
      name: `${src.name} (Kopie)`.slice(0, 60),
      order: src.order + 0.5,
      createdAt: now,
      updatedAt: now,
    };
    db.sounds.push(copy);
    renumber();
    await save();
    broadcastSounds();
    res.status(201).json(copy);
  });

  app.delete('/api/sounds/:id', async (req, res) => {
    const idx = db.sounds.findIndex((s) => s.id === req.params.id);
    if (idx < 0) return res.status(404).json({ error: 'Sound nicht gefunden.' });
    const [removed] = db.sounds.splice(idx, 1);
    await save();
    // Datei nur löschen, wenn keine Kopie sie noch verwendet
    if (!db.sounds.some((s) => s.file === removed.file)) {
      fsp.unlink(path.join(SOUND_DIR, removed.file)).catch(() => {});
      if (backup) backup.deleteFile(removed.file).catch(() => {});
    }
    broadcastSounds();
    res.json({ ok: true });
  });

  app.post('/api/order', async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    if (!ids) return res.status(400).json({ error: 'ids fehlen' });
    const pos = new Map(ids.map((id, i) => [id, i]));
    for (const s of db.sounds) {
      s.order = pos.has(s.id) ? pos.get(s.id) : ids.length + s.order;
    }
    renumber();
    await save();
    broadcastSounds();
    res.json({ ok: true });
  });

  app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, file) => {
      // App-Dateien immer frisch laden, damit Updates sofort ankommen
      if (/\.(html|js|css|webmanifest)$/.test(file)) res.setHeader('Cache-Control', 'no-cache');
    },
  }));

  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status === 404 ? 'Nicht gefunden.' : (err.expose || err instanceof HttpError ? err.message : 'Serverfehler') });
  });

  function renumber() {
    sortedSounds().forEach((s, i) => { s.order = i + 1; });
  }

  // ---------- WebSocket ----------
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const clients = new Map(); // ws -> info

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') return socket.destroy();
    if (!checkPin(url.searchParams.get('pin') || '')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const broadcast = (msg, except) => {
    const data = JSON.stringify(msg);
    for (const ws of clients.keys()) if (ws !== except && ws.readyState === 1) ws.send(data);
  };
  function broadcastSounds() { broadcast({ type: 'sounds', sounds: sortedSounds(), master: db.master }); }
  const players = () => [...clients.values()].filter((c) => c.role === 'boombox');
  function presence() {
    const all = [...clients.values()];
    return {
      type: 'presence',
      players: players().map((c) => ({ id: c.id, name: c.name, audioOk: c.audioOk, loading: c.loading })),
      remotes: all.filter((c) => c.role === 'remote').length,
      total: all.length,
    };
  }
  function nowPlaying() {
    const items = [];
    for (const c of players()) for (const p of c.playing) items.push({ ...p, playerId: c.id, playerName: c.name });
    return { type: 'nowPlaying', items };
  }

  wss.on('connection', (ws) => {
    const info = { id: newId(), role: 'remote', name: '', audioOk: false, loading: 0, playing: [], alive: true };
    clients.set(ws, info);
    ws.on('pong', () => { info.alive = true; });

    ws.on('message', (raw) => {
      info.alive = true;
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'hello': {
          const wasPlayer = info.role === 'boombox';
          info.role = ['boombox', 'remote', 'local'].includes(msg.role) ? msg.role : 'remote';
          info.name = String(msg.name || '').slice(0, 40);
          if (info.role !== 'boombox') { info.playing = []; info.audioOk = false; }
          send(ws, { type: 'welcome', id: info.id, master: db.master });
          broadcast(presence());
          if (wasPlayer || info.role === 'boombox') broadcast(nowPlaying());
          else send(ws, nowPlaying());
          break;
        }
        case 'cmd': {
          const cmd = sanitizeCmd(msg.cmd);
          if (!cmd) return;
          const targets = [...clients.entries()].filter(([w, c]) => w !== ws && c.role === 'boombox');
          for (const [w] of targets) send(w, { type: 'cmd', cmd, from: info.name });
          send(ws, { type: 'cmdAck', ref: msg.ref, players: targets.length });
          break;
        }
        case 'master': {
          db.master = clampNum(msg.value, 0, 1, db.master);
          save();
          broadcast({ type: 'master', value: db.master }, ws);
          break;
        }
        case 'state': {
          if (info.role !== 'boombox') return;
          const before = `${info.audioOk}|${info.loading}`;
          info.audioOk = !!msg.audioOk;
          info.loading = clampNum(msg.loading, 0, 100000, 0);
          info.playing = Array.isArray(msg.playing) ? msg.playing.slice(0, 50).map(sanitizePlaying) : [];
          if (before !== `${info.audioOk}|${info.loading}`) broadcast(presence());
          broadcast(nowPlaying());
          break;
        }
        case 'ping':
          send(ws, { type: 'pong' });
          break;
        default:
      }
    });

    ws.on('close', () => {
      const wasPlayer = info.role === 'boombox';
      clients.delete(ws);
      broadcast(presence());
      if (wasPlayer) broadcast(nowPlaying());
    });
    ws.on('error', () => {});
  });

  const heartbeat = setInterval(() => {
    for (const [ws, info] of clients) {
      if (!info.alive) { ws.terminate(); continue; }
      info.alive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 25000);
  server.on('close', () => { clearInterval(heartbeat); wss.close(); });

  return { app, server, dataDir: DATA_DIR, flush: () => saving };
}

// ---------- Hilfsfunktionen ----------
const ALLOWED_EXT = ['.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.mp4', '.webm', '.flac', '.weba', '.caf', '.aif', '.aiff'];
const MIME_EXT = {
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav',
  'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac',
  'audio/webm': '.webm', 'audio/flac': '.flac', 'audio/x-flac': '.flac', 'video/mp4': '.mp4', 'video/webm': '.webm',
};
const COLORS = ['#e74c3c', '#e67e22', '#f1c40f', '#2ecc71', '#1abc9c', '#3498db', '#9b59b6', '#e84393', '#95a5a6', '#34495e'];
const DEFAULTS = {
  name: 'Sound', category: '', note: '', color: '#3498db',
  volume: 1, pitch: 0, speed: 1, loop: false, mode: 'toggle',
  fadeIn: 0, fadeOut: 0, start: 0, end: 0,
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function audioExt(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ALLOWED_EXT.includes(ext)) return ext;
  return MIME_EXT[(file.mimetype || '').split(';')[0]] || '.bin';
}

function newId() {
  return crypto.randomBytes(9).toString('base64url');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Mehrere Szenen pro Sound: kommagetrennt, ohne Leere und Doppelte
export function normalizeCategories(v) {
  if (typeof v !== 'string') return '';
  const seen = [];
  for (const part of v.split(',')) {
    const c = part.trim().replace(/\s+/g, ' ').slice(0, 30);
    if (c && !seen.some((x) => x.toLowerCase() === c.toLowerCase())) seen.push(c);
  }
  return seen.slice(0, 10).join(', ');
}

function str(v, max, fallback = '') {
  return typeof v === 'string' ? v.trim().slice(0, max) : fallback;
}

export function sanitize(input, existing) {
  const base = existing || DEFAULTS;
  const color = typeof input.color === 'string' && /^#[0-9a-f]{6}$/i.test(input.color)
    ? input.color.toLowerCase()
    : (base.color || COLORS[Math.floor(Math.random() * COLORS.length)]);
  const start = clampNum(input.start, 0, 24 * 3600, 0);
  let end = clampNum(input.end, 0, 24 * 3600, 0);
  if (end && end <= start + 0.05) end = 0;
  return {
    name: str(input.name, 60) || base.name || 'Sound',
    category: normalizeCategories(input.category),
    note: str(input.note, 140),
    color,
    volume: clampNum(input.volume, 0, 1.5, base.volume ?? 1),
    pitch: Math.round(clampNum(input.pitch, -12, 12, base.pitch ?? 0) * 10) / 10,
    speed: Math.round(clampNum(input.speed, 0.5, 2, base.speed ?? 1) * 100) / 100,
    loop: typeof input.loop === 'boolean' ? input.loop : !!base.loop,
    mode: ['toggle', 'restart', 'overlap'].includes(input.mode) ? input.mode : (base.mode || 'toggle'),
    fadeIn: clampNum(input.fadeIn, 0, 20, 0),
    fadeOut: clampNum(input.fadeOut, 0, 20, 0),
    start,
    end,
  };
}

const PLAY_SETTING_KEYS = ['volume', 'pitch', 'speed', 'loop', 'mode', 'fadeIn', 'fadeOut', 'start', 'end'];
function sanitizeSettings(s) {
  if (!s || typeof s !== 'object') return undefined;
  const clean = sanitize({ ...DEFAULTS, ...s }, DEFAULTS);
  const out = {};
  for (const k of PLAY_SETTING_KEYS) if (k in s) out[k] = clean[k];
  return out;
}

const ID_RE = /^[\w-]{1,40}$/;
function sanitizeCmd(c) {
  if (!c || typeof c !== 'object') return null;
  const id = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : undefined);
  const fade = clampNum(c.fade, 0, 20, 0);
  switch (c.action) {
    case 'trigger':
    case 'play':
      if (!id(c.soundId)) return null;
      return { action: c.action, soundId: c.soundId, playId: id(c.playId), settings: sanitizeSettings(c.settings), preview: !!c.preview };
    case 'stop':
      if (!id(c.playId)) return null;
      return { action: 'stop', playId: c.playId, fade };
    case 'stopSound':
      if (!id(c.soundId)) return null;
      return { action: 'stopSound', soundId: c.soundId, fade };
    case 'stopAll':
      return { action: 'stopAll', fade };
    case 'update':
      if (!id(c.playId)) return null;
      return { action: 'update', playId: c.playId, settings: sanitizeSettings(c.settings) || {} };
    default:
      return null;
  }
}

function sanitizePlaying(p) {
  const n = (v) => clampNum(v, 0, 24 * 3600, 0);
  return {
    playId: typeof p?.playId === 'string' ? p.playId.slice(0, 40) : '',
    soundId: typeof p?.soundId === 'string' ? p.soundId.slice(0, 40) : '',
    name: str(p?.name, 60),
    state: p?.state === 'loading' ? 'loading' : 'playing',
    pos: n(p?.pos), start: n(p?.start), end: n(p?.end),
    rate: clampNum(p?.rate, 0, 4, 1),
    loop: !!p?.loop, stopping: !!p?.stopping, preview: !!p?.preview,
  };
}

// ---------- Start ----------
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const resolved = resolveDataDir();
  let backup = null;
  const dbUrl = (process.env.DATABASE_URL || '').trim();
  if (dbUrl) {
    try {
      backup = await createBackup(dbUrl, { soundDir: path.join(resolved.dataDir, 'sounds'), dbFile: path.join(resolved.dataDir, 'db.json') });
    } catch (err) {
      // Ohne Wiederherstellung NICHT starten: sonst würde ein leerer Stand die Sicherung überschreiben
      console.error('Postgres-Sicherung konnte nicht geladen werden:', err.message);
      process.exit(1);
    }
  }
  const { server, dataDir } = createApp({ resolved, backup });
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => {
    console.log(`TheaterBoard läuft auf http://localhost:${port}  (Daten: ${dataDir}${backup ? ', gesichert in Postgres' : ''})`);
  });
}
