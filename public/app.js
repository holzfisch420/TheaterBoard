// TheaterBoard – Oberfläche, Synchronisation und Fernsteuerung
import { AudioEngine, settingsOf, randomId } from './engine.js';

// ---------- Hilfen ----------
const $ = (sel, root = document) => root.querySelector(sel);

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') {
      for (const [prop, val] of Object.entries(v)) {
        if (prop.startsWith('--')) el.style.setProperty(prop, val);
        else el.style[prop] = val;
      }
    }
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  if (sec < 10) return `${sec.toFixed(1)} s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function textColorFor(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
  if (!m) return '#fff';
  const [r, g, b] = [m[1], m[2], m[3]].map((x) => parseInt(x, 16) / 255);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.62 ? '#111' : '#fff';
}

const vibrate = (ms) => { try { navigator.vibrate?.(ms); } catch { /* */ } };

const COLORS = ['#e74c3c', '#e67e22', '#f1c40f', '#2ecc71', '#1abc9c', '#3498db', '#4f5bd5', '#9b59b6', '#e84393', '#95a5a6', '#5d6d7e', '#8d6e63'];
const MODES = {
  boombox: { icon: '🔊', label: 'Boombox', desc: 'Dieses Gerät ist an der Boombox angeschlossen und spielt ab – auch Befehle von den Fernbedienungen.' },
  remote: { icon: '📱', label: 'Fernbedienung', desc: 'Dieses Handy steuert die Boombox. Ton kommt aus der Boombox, nicht aus dem Handy.' },
  local: { icon: '🎧', label: 'Nur dieses Gerät', desc: 'Spielt direkt auf diesem Gerät ab, ohne Boombox. Gut zum Proben und Ausprobieren.' },
};
const PLAY_MODES = [
  ['toggle', 'Start / Stopp', 'Nochmal tippen stoppt den Sound.'],
  ['restart', 'Neu starten', 'Nochmal tippen startet von vorne.'],
  ['overlap', 'Überlagern', 'Jedes Tippen spielt zusätzlich (z.B. Schüsse, Klatschen).'],
];
const SIZES = { S: '100px', M: '150px', L: '260px' };
const ALL = '__all';

// ---------- Einstellungen (pro Gerät) ----------
const PREFS_KEY = 'theaterboard.prefs.v1';
const prefs = Object.assign({
  mode: null, deviceName: '', size: 'M', locked: false, cueMode: false, wakeLock: true,
  previewLocal: false, pin: '', filter: ALL, localMaster: 1,
}, (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; } })());
function savePrefs() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* */ } }
if (!prefs.deviceName) { prefs.deviceName = guessDeviceName(); savePrefs(); }

function guessDeviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'PC';
  return 'Gerät';
}

// ---------- Zustand ----------
const state = {
  sounds: [],
  master: 1,
  config: { pinRequired: false, maxUploadMb: 80 },
  conn: 'connecting',
  myId: null,
  players: [],
  remotes: 0,
  remoteNow: { items: [], at: 0 },
  editing: false,
  cueIndex: 0,
  sheet: null,           // { kind, onClose, ... }
  pending: new Map(),    // soundId -> Zeitpunkt (Feedback in Fernbedienung)
};

const engine = new AudioEngine({
  mediaUrl: (file) => `/media/${encodeURIComponent(file)}`,
  fetchOptions: () => ({ headers: authHeaders() }),
});
engine.setMaster(1);

function authHeaders() { return prefs.pin ? { 'x-pin': prefs.pin } : {}; }
const playsHere = () => prefs.mode === 'boombox' || prefs.mode === 'local';

// ---------- Server-API ----------
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { ...authHeaders(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { showPin(); throw new Error('PIN erforderlich'); }
  if (!res.ok) throw new Error(data.error || `Fehler ${res.status}`);
  return data;
}

async function loadSounds() {
  const data = await api('GET', '/api/sounds');
  setSounds(data.sounds);
  if (typeof data.master === 'number') setMaster(data.master, false);
}

function setSounds(list) {
  const prevById = new Map(state.sounds.map((s) => [s.id, s]));
  state.sounds = Array.isArray(list) ? list : [];
  for (const s of state.sounds) {
    const prev = prevById.get(s.id);
    if (prev && prev.updatedAt !== s.updatedAt) engine.updateSound(s);
  }
  if (playsHere()) {
    engine.preloadAll(state.sounds);
    engine.prune(state.sounds);
  }
  if (prefs.filter !== ALL && !categories().some((c) => c.toLowerCase() === prefs.filter.toLowerCase())) { prefs.filter = ALL; savePrefs(); }
  // Editor eines gelöschten Sounds schliessen
  if (state.sheet?.kind === 'editor' && !state.sounds.some((s) => s.id === state.sheet.soundId)) {
    closeSheet(true);
    toast('Dieser Sound wurde gelöscht.', 'warn');
  }
  renderAll();
}

function setMaster(v, send) {
  state.master = Math.min(1, Math.max(0, Number(v) || 0));
  if (prefs.mode === 'boombox') engine.setMaster(state.master);
  if (send) conn.send({ type: 'master', value: state.master });
  const slider = $('#masterSlider');
  if (slider && prefs.mode !== 'local' && document.activeElement !== slider) {
    slider.value = Math.round(state.master * 100);
    $('#masterVal').textContent = `${Math.round(state.master * 100)} %`;
  }
}

// ---------- WebSocket ----------
const conn = {
  ws: null, retry: 0, timer: null, lastMsg: 0, pingTimer: null,
  connect() {
    clearTimeout(this.timer);
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const q = prefs.pin ? `?pin=${encodeURIComponent(prefs.pin)}` : '';
    let ws;
    try { ws = new WebSocket(`${proto}://${location.host}/ws${q}`); } catch { this.schedule(); return; }
    this.ws = ws;
    state.conn = 'connecting';
    renderStatus();
    ws.onopen = () => {
      this.retry = 0;
      this.lastMsg = Date.now();
      state.conn = 'online';
      sendHello();
      loadSounds().catch(() => {});
      renderStatus();
      renderBanner();
    };
    ws.onmessage = (e) => {
      this.lastMsg = Date.now();
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      handleMessage(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      state.conn = 'offline';
      state.players = [];
      state.remoteNow = { items: [], at: performance.now() };
      renderStatus();
      renderBanner();
      this.schedule();
    };
    ws.onerror = () => {};
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === 1) {
          if (Date.now() - this.lastMsg > 45000) { try { this.ws.close(); } catch { /* */ } return; }
          this.send({ type: 'ping' });
        }
      }, 15000);
    }
  },
  schedule() {
    clearTimeout(this.timer);
    const delay = Math.min(5000, 400 * 2 ** this.retry++);
    this.timer = setTimeout(() => this.connect(), delay);
  },
  send(obj) {
    if (this.ws?.readyState !== 1) return false;
    try { this.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  },
  reconnect() {
    try { this.ws?.close(); } catch { /* */ }
    this.ws = null;
    this.retry = 0;
    this.connect();
  },
};

function sendHello() {
  conn.send({ type: 'hello', role: prefs.mode || 'remote', name: prefs.deviceName });
  if (prefs.mode === 'boombox') sendState(true);
}

let lastNoPlayerWarn = 0;
function handleMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      state.myId = msg.id;
      if (typeof msg.master === 'number') setMaster(msg.master, false);
      break;
    case 'sounds':
      setSounds(msg.sounds);
      if (typeof msg.master === 'number') setMaster(msg.master, false);
      break;
    case 'master':
      setMaster(msg.value, false);
      break;
    case 'presence':
      state.players = msg.players || [];
      state.remotes = msg.remotes || 0;
      renderStatus();
      renderBanner();
      if (state.sheet?.kind === 'settings') renderDeviceList();
      break;
    case 'nowPlaying':
      state.remoteNow = { items: msg.items || [], at: performance.now() };
      if (prefs.mode === 'remote') renderNow();
      break;
    case 'cmd':
      if (prefs.mode === 'boombox') execCmd(msg.cmd);
      break;
    case 'cmdAck':
      if (msg.players === 0 && prefs.mode === 'remote' && Date.now() - lastNoPlayerWarn > 3000) {
        lastNoPlayerWarn = Date.now();
        toast('Keine Boombox verbunden – es wird nichts abgespielt!', 'error');
      }
      break;
    default:
  }
}

// Befehl einer Fernbedienung auf der Boombox ausführen
async function execCmd(cmd) {
  if (!cmd) return;
  let sound = cmd.soundId ? state.sounds.find((s) => s.id === cmd.soundId) : null;
  if (cmd.soundId && !sound) {
    try { await loadSounds(); } catch { /* */ }
    sound = state.sounds.find((s) => s.id === cmd.soundId);
    if (!sound) return;
  }
  switch (cmd.action) {
    case 'trigger': engine.trigger(sound, cmd.settings, cmd.playId, cmd.preview); break;
    case 'play': engine.play(sound, cmd.settings, cmd.playId || randomId(), cmd.preview); break;
    case 'stop': engine.stop(cmd.playId, cmd.fade); break;
    case 'stopSound': engine.stopSound(cmd.soundId, cmd.fade); break;
    case 'stopAll': engine.stopAll(cmd.fade); break;
    case 'update': engine.update(cmd.playId, cmd.settings); break;
    default:
  }
  flashTile(cmd.soundId);
}

// Boombox meldet, was gerade läuft
let stateTimer = null;
let lastStateSent = 0;
function sendState(force) {
  if (prefs.mode !== 'boombox') return;
  const doSend = () => {
    stateTimer = null;
    lastStateSent = Date.now();
    conn.send({ type: 'state', audioOk: engine.running, loading: engine.loadingCount, playing: engine.snapshot() });
  };
  if (force) { clearTimeout(stateTimer); doSend(); return; }
  if (stateTimer) return;
  stateTimer = setTimeout(doSend, Math.max(0, 120 - (Date.now() - lastStateSent)));
}
setInterval(() => { if (prefs.mode === 'boombox' && engine.playbacks.size) sendState(); }, 2000);

engine.on(() => {
  sendState();
  renderNow();
  renderTileStates();
  renderUnlock();
  renderBanner();
});

// ---------- Steuerbefehle ----------
function sendCmd(cmd) {
  const ok = conn.send({ type: 'cmd', cmd, ref: randomId() });
  if (!ok) toast('Keine Verbindung zum Server – Befehl wurde NICHT gesendet.', 'error');
  return ok;
}

function triggerSound(sound) {
  if (!sound) return;
  vibrate(12);
  if (prefs.mode === 'remote') {
    if (sendCmd({ action: 'trigger', soundId: sound.id, playId: randomId() })) {
      state.pending.set(sound.id, performance.now());
      flashTile(sound.id);
    }
  } else {
    engine.unlock();
    engine.trigger(sound, null, randomId());
  }
}

function stopPlayback(playId, fade) {
  if (prefs.mode === 'remote' && !engine.playbacks.has(playId)) sendCmd({ action: 'stop', playId, fade });
  else engine.stop(playId, fade);
}

function stopAll(fade) {
  vibrate(30);
  engine.stopAll(fade);
  if (prefs.mode === 'remote') sendCmd({ action: 'stopAll', fade });
}

// ---------- Darstellung ----------
// Ein Sound kann zu mehreren Szenen gehören: «Akt 1, Akt 3»
function catsOf(value) {
  const out = [];
  for (const part of String(value || '').split(',')) {
    const c = part.trim().replace(/\s+/g, ' ');
    if (c && !out.some((x) => x.toLowerCase() === c.toLowerCase())) out.push(c);
  }
  return out;
}

// Natürliche Reihenfolge: «Akt 2» vor «Akt 10», «Szene 1a» nach «Szene 1»
const sceneCollator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });
const sceneOrder = (a, b) => sceneCollator.compare(a, b);

function categories() {
  const seen = [];
  for (const s of state.sounds) for (const c of catsOf(s.category)) if (!seen.some((x) => x.toLowerCase() === c.toLowerCase())) seen.push(c);
  return seen.sort(sceneOrder);
}

// Eingabefeld + antippbare Szenen-Knöpfe (Komma tippen ist auf dem Handy mühsam)
function sceneField(label, value, onChange, placeholder) {
  const input = h('input', { class: 'text-input', value, maxlength: 200, placeholder, autocapitalize: 'sentences' });
  const chips = h('div', { class: 'scene-chips' });
  const render = () => {
    const current = catsOf(input.value).map((c) => c.toLowerCase());
    const all = categories();
    for (const c of catsOf(input.value)) if (!all.some((x) => x.toLowerCase() === c.toLowerCase())) all.push(c);
    all.sort(sceneOrder);
    chips.replaceChildren(...all.map((c) => h('button', {
      type: 'button', class: `scene-chip${current.includes(c.toLowerCase()) ? ' sel' : ''}`,
      'aria-pressed': String(current.includes(c.toLowerCase())),
      onclick: () => {
        const list = catsOf(input.value);
        const i = list.findIndex((x) => x.toLowerCase() === c.toLowerCase());
        if (i >= 0) list.splice(i, 1); else list.push(c);
        input.value = list.join(', ');
        onChange(input.value);
        render();
      },
    }, `${current.includes(c.toLowerCase()) ? '✓ ' : ''}${c}`)));
    chips.hidden = all.length === 0;
  };
  input.addEventListener('input', () => { onChange(input.value); render(); });
  render();
  return h('div', { class: 'field' }, h('label', {}, label), input, chips,
    h('p', { class: 'hint' }, 'Mehrere Szenen mit Komma trennen, z.B. «Akt 1, Akt 3» – oder die Knöpfe antippen.'));
}

function visibleSounds() {
  if (prefs.filter === ALL) return state.sounds;
  const f = prefs.filter.toLowerCase();
  return state.sounds.filter((s) => catsOf(s.category).some((c) => c.toLowerCase() === f));
}

function renderAll() {
  document.documentElement.style.setProperty('--tile-min', SIZES[prefs.size] || SIZES.M);
  renderHeader();
  renderTabs();
  renderGrid();
  renderNow();
  renderStatus();
  renderBanner();
  renderUnlock();
  renderCue();
}

function renderHeader() {
  const m = MODES[prefs.mode] || MODES.remote;
  $('#modeBtn').replaceChildren(m.icon, h('span', { class: 'lbl' }, ` ${m.label}`));
  $('#modeBtn').setAttribute('aria-label', `Modus: ${m.label} (wechseln)`);
  const lock = $('#lockBtn');
  lock.textContent = prefs.locked ? '🔒' : '🔓';
  lock.classList.toggle('locked', prefs.locked);
  lock.setAttribute('aria-pressed', String(prefs.locked));
  lock.title = prefs.locked ? 'Show-Sperre aktiv (tippen zum Entsperren)' : 'Show-Sperre: verhindert versehentliches Bearbeiten';
  const edit = $('#editBtn');
  edit.hidden = prefs.locked;
  edit.classList.toggle('active', state.editing);
  edit.setAttribute('aria-pressed', String(state.editing));
  $('#addBtn').hidden = prefs.locked;
  $('#editHint').hidden = !state.editing || prefs.locked;
  $('#grid').classList.toggle('editing', state.editing && !prefs.locked);
}

function renderTabs() {
  const cats = categories();
  const tabs = $('#tabs');
  tabs.replaceChildren();
  tabs.hidden = cats.length === 0;
  const mk = (key, label) => h('button', {
    class: `tab${prefs.filter === key ? ' active' : ''}`, type: 'button',
    onclick: () => { prefs.filter = key; state.cueIndex = 0; savePrefs(); renderTabs(); renderGrid(); renderCue(); },
  }, label);
  tabs.append(mk(ALL, 'Alle'), ...cats.map((c) => mk(c, c)));
}

function renderGrid() {
  const grid = $('#grid');
  const list = visibleSounds();
  grid.replaceChildren(...list.map((s, i) => {
    const meta = [];
    if (s.loop) meta.push('🔁');
    if (s.mode === 'overlap') meta.push('⧉');
    if (s.pitch) meta.push(`${s.pitch > 0 ? '+' : ''}${s.pitch} HT`);
    if (s.speed !== 1) meta.push(`${s.speed}×`);
    const len = s.duration ? (((s.end || s.duration) - (s.start || 0)) / (s.speed || 1)) : 0;
    if (len > 0) meta.push(fmtTime(len));
    return h('button', {
      class: 'tile', type: 'button', dataset: { id: s.id },
      style: { '--c': s.color, '--fg': textColorFor(s.color) },
      'aria-label': s.name,
    },
    h('span', { class: 'tile-progress' }),
    i < 10 ? h('span', { class: 'tile-key', 'aria-hidden': 'true' }, String((i + 1) % 10)) : null,
    h('span', { class: 'tile-name' }, s.name),
    s.note ? h('span', { class: 'tile-note' }, s.note) : null,
    meta.length ? h('span', { class: 'tile-meta' }, meta.join(' · ')) : null);
  }));
  const empty = $('#empty');
  empty.hidden = list.length > 0;
  if (!list.length) {
    empty.replaceChildren(state.sounds.length
      ? h('div', {}, 'In dieser Kategorie gibt es noch keine Sounds.')
      : h('div', {}, h('b', {}, 'Noch keine Sounds.'), h('br'),
        prefs.locked ? 'Entsperre die Show-Sperre 🔒 oben, um Sounds hinzuzufügen.' : 'Tippe unten rechts auf ＋, um Sounds hochzuladen oder aufzunehmen.'));
  }
  renderTileStates();
}

function nowItems() {
  if (prefs.mode !== 'remote') return engine.snapshot();
  const dt = (performance.now() - state.remoteNow.at) / 1000;
  const local = engine.snapshot();
  const remote = state.remoteNow.items.map((it) => {
    let pos = it.state === 'playing' ? it.pos + dt * it.rate : it.pos;
    const len = it.end - it.start;
    if (it.loop && len > 0 && pos >= it.end) pos = it.start + ((pos - it.start) % len);
    else if (it.end > 0) pos = Math.min(pos, it.end);
    return { ...it, pos };
  });
  return [...remote, ...local.map((x) => ({ ...x, local: true }))];
}

function renderTileStates() {
  const items = nowItems();
  const bySound = new Map();
  for (const it of items) if (!bySound.has(it.soundId) || !it.stopping) bySound.set(it.soundId, it);
  const visible = visibleSounds();
  const nextCueId = prefs.cueMode ? visible[state.cueIndex]?.id : null;
  const now = performance.now();
  for (const tile of $('#grid').children) {
    const id = tile.dataset.id;
    const sound = state.sounds.find((s) => s.id === id);
    const it = bySound.get(id);
    tile.classList.toggle('playing', !!it && it.state === 'playing');
    tile.classList.toggle('stopping', !!it && it.stopping);
    tile.classList.toggle('next-cue', id === nextCueId);
    const pend = state.pending.get(id);
    if (pend && (it || now - pend > 1500)) state.pending.delete(id);
    tile.classList.toggle('pending', state.pending.has(id));
    if (playsHere() && sound) {
      const st = engine.fileStatus(sound.file);
      tile.classList.toggle('loading', st === 'loading' || (!!it && it.state === 'loading'));
      tile.classList.toggle('error', st === 'error');
    } else {
      tile.classList.toggle('loading', !!it && it.state === 'loading');
      tile.classList.remove('error');
    }
    const bar = tile.firstChild;
    const len = it ? it.end - it.start : 0;
    bar.style.transform = `scaleX(${it && len > 0 ? Math.min(1, Math.max(0, (it.pos - it.start) / len)) : 0})`;
  }
}

let nowKey = '';
function renderNow() {
  const items = nowItems();
  const list = $('#nowList');
  const key = items.map((i) => `${i.playId}:${i.state}:${i.stopping}`).join('|');
  if (key !== nowKey) {
    nowKey = key;
    if (!items.length) {
      list.replaceChildren(h('div', { class: 'now-empty' }, 'Gerade läuft nichts'));
    } else {
      list.replaceChildren(...items.map((it) => {
        const sound = state.sounds.find((s) => s.id === it.soundId);
        const fadeSec = Math.max(2, sound?.fadeOut || 0);
        return h('div', { class: 'now-item', dataset: { pid: it.playId }, style: { '--c': sound?.color || '#4f8cff' } },
          h('span', { class: 'swatch' }),
          h('div', { class: 'info' },
            h('div', { class: 'nm' }, `${it.preview ? '👂 ' : ''}${it.local && prefs.mode === 'remote' ? '📱 ' : ''}${it.name || sound?.name || 'Sound'}`),
            h('div', { class: 'tm' }, it.state === 'loading' ? 'lädt…' : '')),
          h('button', { type: 'button', onclick: () => stopPlayback(it.playId, fadeSec), 'aria-label': 'Ausblenden' }, '↘'),
          h('button', { type: 'button', class: 'x', onclick: () => stopPlayback(it.playId, 0), 'aria-label': 'Stopp' }, '✕'),
          h('span', { class: 'bar' }));
      }));
    }
    updateDockHeight();
  }
  // Fortschritt aktualisieren
  for (const it of items) {
    const row = list.querySelector(`[data-pid="${CSS.escape(it.playId)}"]`);
    if (!row) continue;
    const len = it.end - it.start;
    const p = len > 0 ? Math.min(1, Math.max(0, (it.pos - it.start) / len)) : 0;
    row.querySelector('.bar').style.transform = `scaleX(${p})`;
    if (it.state === 'playing') {
      const rem = len > 0 ? (it.end - it.pos) / (it.rate || 1) : 0;
      row.querySelector('.tm').textContent = it.stopping ? 'blendet aus…'
        : `${fmtTime((it.pos - it.start) / (it.rate || 1))}${len > 0 ? ` / noch ${it.loop ? '∞ (Loop)' : fmtTime(rem)}` : ''}`;
    }
  }
}

function updateDockHeight() {
  const hgt = $('#dock').getBoundingClientRect().height;
  document.documentElement.style.setProperty('--dock-h', `${Math.ceil(hgt)}px`);
}

function renderStatus() {
  const dot = $('#statusLine .dot');
  const txt = $('#statusLine .txt');
  let cls = 'ok';
  let t = '';
  if (state.conn !== 'online') {
    cls = prefs.mode === 'local' ? 'warn' : 'bad';
    t = state.conn === 'connecting' ? 'Verbinde…' : 'Offline';
  } else if (prefs.mode === 'remote') {
    const ps = state.players;
    if (!ps.length) { cls = 'bad'; t = 'Keine Boombox'; } else {
      cls = ps.every((p) => p.audioOk) ? 'ok' : 'bad';
      t = `→ ${ps.map((p) => p.name || 'Boombox').join(', ')}`;
    }
  } else if (prefs.mode === 'boombox') {
    cls = engine.running ? 'ok' : 'bad';
    t = `${state.remotes} Fernbedienung${state.remotes === 1 ? '' : 'en'}`;
  } else if (prefs.mode === 'local') {
    t = 'Nur dieses Gerät';
  } else {
    t = '';
  }
  dot.className = `dot ${cls === 'warn' ? '' : cls}`;
  txt.textContent = t;
}

function renderBanner() {
  const b = $('#banner');
  let msg = null;
  let cls = '';
  if (state.conn === 'offline' && prefs.mode !== 'local') {
    msg = 'Keine Verbindung zum Server – verbinde neu…'; cls = 'bad';
  } else if (prefs.mode === 'remote' && state.conn === 'online') {
    const ps = state.players;
    const locked = ps.filter((p) => !p.audioOk);
    if (!ps.length) { msg = 'Keine Boombox verbunden. Öffne TheaterBoard auf dem Gerät an der Boombox und wähle den Modus «🔊 Boombox».'; cls = 'bad'; }
    else if (locked.length) { msg = `Boombox «${locked[0].name || 'Boombox'}» ist stumm: Dort einmal auf den Bildschirm tippen.`; cls = 'bad'; }
    else if (ps.some((p) => p.loading > 0)) { msg = 'Boombox lädt noch Sounds…'; cls = 'info'; }
    else if (ps.length > 1) { msg = `Hinweis: ${ps.length} Boomboxen verbunden – alle spielen gleichzeitig.`; cls = 'info'; }
  } else if (playsHere()) {
    const n = engine.loadingCount;
    if (n > 0) { msg = `Lade Sounds… (${n} übrig)`; cls = 'info'; }
    else if (prefs.mode === 'boombox' && state.players.filter((p) => p.id !== state.myId).length) {
      msg = 'Hinweis: Es ist noch eine weitere Boombox verbunden – beide spielen ab.'; cls = 'info';
    }
  }
  if (!msg && state.config.storageWarning && !prefs.locked) { msg = `⚠ ${state.config.storageWarning}`; cls = 'bad'; }
  b.hidden = !msg;
  if (msg) { b.textContent = msg; b.className = `banner ${cls}`; }
}

function renderUnlock() {
  $('#unlockOverlay').hidden = !(prefs.mode === 'boombox' && !engine.running && $('#pinOverlay').hidden && !state.sheet);
}

function renderCue() {
  const bar = $('#cueBar');
  bar.hidden = !prefs.cueMode;
  if (prefs.cueMode) {
    const list = visibleSounds();
    const next = list[state.cueIndex];
    $('#cueNext').textContent = next ? `${state.cueIndex + 1}/${list.length}: ${next.name}` : (list.length ? 'Ende der Liste' : 'Keine Sounds');
    $('#cueGo').disabled = !next;
  }
  updateDockHeight();
  renderTileStates();
}

function flashTile(soundId) {
  if (!soundId) return;
  const tile = $(`#grid [data-id="${CSS.escape(soundId)}"]`);
  if (!tile) return;
  tile.animate?.([{ filter: 'brightness(1.6)' }, { filter: 'brightness(1)' }], { duration: 300 });
}

// Animationsschleife für Fortschrittsbalken
function frame() {
  if (engine.playbacks.size || state.remoteNow.items.length || state.pending.size) {
    renderTileStates();
    renderNow();
  }
  requestAnimationFrame(frame);
}

// ---------- Toasts ----------
function toast(text, type = '') {
  const el = h('div', { class: `toast ${type}`, role: type === 'error' ? 'alert' : 'status' }, text);
  const box = $('#toasts');
  box.append(el);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => el.remove(), type === 'error' ? 5000 : 2800);
}

// ---------- Sheets ----------
function openSheet(kind, title, body, opts = {}) {
  closeSheet(true);
  const sheet = $('#sheet');
  state.sheet = { kind, ...opts };
  sheet.replaceChildren(
    h('div', { class: 'sheet-head' },
      h('h2', {}, title),
      opts.headAction ? h('button', { class: 'btn btn-primary', type: 'button', onclick: opts.headAction.onClick }, opts.headAction.label) : null,
      opts.noClose ? null : h('button', { class: 'sheet-close', type: 'button', 'aria-label': 'Schliessen', onclick: () => closeSheet() }, '✕')),
    body,
  );
  sheet.hidden = false;
  $('#backdrop').hidden = false;
  sheet.scrollTop = 0;
  renderUnlock();
}

function closeSheet(force = false) {
  const s = state.sheet;
  if (!s) return;
  if (!force && s.noClose) return;
  if (!force && s.beforeClose && s.beforeClose() === false) return;
  state.sheet = null;
  try { s.onClose?.(); } catch (e) { console.error(e); }
  $('#sheet').hidden = true;
  $('#sheet').replaceChildren();
  $('#backdrop').hidden = true;
  renderUnlock();
}

function slider({ label, min, max, step, value, format, onInput, resetTo }) {
  const val = h('span', { class: 'val' }, format(value));
  const input = h('input', { type: 'range', min, max, step, value, 'aria-label': label });
  input.addEventListener('input', () => { val.textContent = format(+input.value); onInput(+input.value); });
  const children = [input];
  if (resetTo !== undefined) {
    children.push(h('button', {
      class: 'reset-btn', type: 'button', 'aria-label': `${label} zurücksetzen`,
      onclick: () => { input.value = resetTo; input.dispatchEvent(new Event('input')); },
    }, '↺'));
  }
  const wrap = h('div', { class: 'field' },
    h('div', { class: 'field-label' }, h('span', {}, label), val),
    h('div', { class: 'slider-row' }, children));
  wrap.setValue = (v) => { input.value = v; val.textContent = format(+input.value); };
  wrap.input = input;
  return wrap;
}

function switchRow(label, checked, onChange, hint) {
  const input = h('input', { type: 'checkbox', role: 'switch', 'aria-label': label });
  input.checked = !!checked;
  input.addEventListener('change', () => onChange(input.checked));
  return h('div', { class: 'field' },
    h('label', { class: 'switch-row' }, h('span', {}, label), h('span', { class: 'switch' }, input, h('i'))),
    hint ? h('p', { class: 'hint' }, hint) : null);
}

function seg(options, current, onPick) {
  const wrap = h('div', { class: 'seg', role: 'radiogroup' });
  const render = (cur) => {
    wrap.replaceChildren(...options.map(([key, label]) => h('button', {
      type: 'button', class: key === cur ? 'sel' : '', role: 'radio', 'aria-checked': String(key === cur),
      onclick: () => { render(key); onPick(key); },
    }, label)));
  };
  render(current);
  return wrap;
}

// ---------- Sound bearbeiten ----------
function openEditor(soundId) {
  const sound = state.sounds.find((s) => s.id === soundId);
  if (!sound) return;
  const draft = { ...sound };
  const original = JSON.stringify(editableFields(sound));
  let previewId = null;
  let saving = false;

  const dirty = () => JSON.stringify(editableFields(draft)) !== original;
  const previewLocal = () => prefs.mode !== 'remote' || prefs.previewLocal;
  const liveUpdate = () => {
    if (!previewId) return;
    const settings = { volume: draft.volume, pitch: draft.pitch, speed: draft.speed };
    if (engine.playbacks.has(previewId)) engine.update(previewId, settings);
    else if (prefs.mode === 'remote') conn.send({ type: 'cmd', cmd: { action: 'update', playId: previewId, settings } });
  };
  const stopPreview = () => {
    if (!previewId) return;
    if (engine.playbacks.has(previewId)) engine.stop(previewId, 0);
    else if (prefs.mode === 'remote') conn.send({ type: 'cmd', cmd: { action: 'stop', playId: previewId, fade: 0 } });
    previewId = null;
  };
  const preview = () => {
    stopPreview();
    previewId = randomId();
    const settings = settingsOf(draft);
    const current = state.sounds.find((s) => s.id === soundId) || sound;
    if (previewLocal()) {
      engine.unlock();
      engine.play(current, settings, previewId, true);
    } else {
      sendCmd({ action: 'play', soundId, playId: previewId, settings, preview: true });
    }
  };

  const dur = sound.duration || 0;
  const nameInput = h('input', { class: 'text-input', value: draft.name, maxlength: 60, enterkeyhint: 'done' });
  nameInput.addEventListener('input', () => { draft.name = nameInput.value; });
  const noteInput = h('input', { class: 'text-input', value: draft.note || '', maxlength: 140, placeholder: 'z.B. Einsatz: nach «Gute Nacht»' });
  noteInput.addEventListener('input', () => { draft.note = noteInput.value; });

  const swatches = h('div', { class: 'swatches' });
  const renderSwatches = () => swatches.replaceChildren(...COLORS.map((c) => h('button', {
    type: 'button', class: `swatch-btn${draft.color === c ? ' sel' : ''}`, style: { background: c }, 'aria-label': `Farbe ${c}`,
    onclick: () => { draft.color = c; renderSwatches(); },
  })));
  renderSwatches();

  const pct = (v) => `${Math.round(v * 100)} %`;
  const startSlider = dur > 0 ? slider({
    label: 'Startpunkt', min: 0, max: Math.max(0.1, dur - 0.1).toFixed(1), step: 0.1, value: draft.start || 0, format: fmtTime, resetTo: 0,
    onInput: (v) => {
      draft.start = v;
      if (draft.end && draft.end <= v + 0.1) { draft.end = 0; endSlider.setValue(dur); }
    },
  }) : null;
  const endSlider = dur > 0 ? slider({
    label: 'Endpunkt', min: 0.1, max: dur.toFixed(1), step: 0.1, value: draft.end || dur,
    format: (v) => (v >= dur - 0.05 ? 'Ende' : fmtTime(v)), resetTo: dur.toFixed(1),
    onInput: (v) => {
      draft.end = v >= dur - 0.05 ? 0 : v;
      if (draft.end && draft.end <= (draft.start || 0) + 0.1) { draft.start = 0; startSlider.setValue(0); }
    },
  }) : null;

  const previewWhere = prefs.mode === 'remote' ? switchRow('Vorhören auf diesem Handy (Kopfhörer)', prefs.previewLocal, (v) => {
    stopPreview(); prefs.previewLocal = v; savePrefs();
  }, 'Aus: Vorhören über die Boombox.') : null;

  const body = h('div', {},
    h('div', { class: 'preview-bar' },
      h('button', { class: 'btn btn-play', type: 'button', onclick: preview }, '▶ Vorhören'),
      h('button', { class: 'btn', type: 'button', onclick: stopPreview }, '■ Stopp')),
    previewWhere,
    h('p', { class: 'hint' }, 'Lautstärke, Tonhöhe und Tempo ändern sich beim Vorhören live.'),

    h('div', { class: 'section-title' }, 'Klang'),
    slider({ label: 'Lautstärke', min: 0, max: 1.5, step: 0.01, value: draft.volume, format: pct, resetTo: 1, onInput: (v) => { draft.volume = v; liveUpdate(); } }),
    slider({ label: 'Tonhöhe', min: -12, max: 12, step: 0.5, value: draft.pitch, resetTo: 0,
      format: (v) => (v === 0 ? 'normal' : `${v > 0 ? '+' : ''}${v} Halbtöne`), onInput: (v) => { draft.pitch = v; liveUpdate(); } }),
    slider({ label: 'Tempo', min: 0.5, max: 2, step: 0.05, value: draft.speed, resetTo: 1,
      format: (v) => (v === 1 ? 'normal' : `${v.toFixed(2)}×`), onInput: (v) => { draft.speed = v; liveUpdate(); } }),

    h('div', { class: 'section-title' }, 'Wiedergabe'),
    h('div', { class: 'field' },
      h('div', { class: 'field-label' }, 'Beim Antippen'),
      seg(PLAY_MODES.map(([k, l]) => [k, l]), draft.mode, (k) => { draft.mode = k; modeHint.textContent = PLAY_MODES.find((m) => m[0] === k)[2]; })),
    h('p', { class: 'hint', id: 'modeHint' }),
    switchRow('Endlos wiederholen (Loop)', draft.loop, (v) => { draft.loop = v; }),
    slider({ label: 'Einblenden', min: 0, max: 10, step: 0.1, value: draft.fadeIn, resetTo: 0, format: (v) => (v ? `${v.toFixed(1)} s` : 'aus'), onInput: (v) => { draft.fadeIn = v; } }),
    slider({ label: 'Ausblenden', min: 0, max: 10, step: 0.1, value: draft.fadeOut, resetTo: 0, format: (v) => (v ? `${v.toFixed(1)} s` : 'aus'), onInput: (v) => { draft.fadeOut = v; } }),
    h('p', { class: 'hint' }, 'Ausblenden gilt am Ende und beim Stoppen durch erneutes Tippen.'),
    startSlider, endSlider,
    dur > 0 ? h('p', { class: 'hint' }, `Länge der Datei: ${fmtTime(dur)}. Mit Start-/Endpunkt spielst du nur einen Ausschnitt.`) : null,

    h('div', { class: 'section-title' }, 'Beschriftung'),
    h('div', { class: 'field' }, h('label', {}, 'Name'), nameInput),
    sceneField('Szenen / Kategorien', draft.category || '', (v) => { draft.category = v; }, 'z.B. Akt 1, Musik'),
    h('div', { class: 'field' }, h('label', {}, 'Notiz (wird auf dem Knopf angezeigt)'), noteInput),
    h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Farbe'), swatches),

    h('div', { class: 'row', style: { margin: '18px 0 10px' } },
      h('button', { class: 'btn btn-primary', type: 'button', style: { minHeight: '56px', fontSize: '18px' }, onclick: () => save() }, '✓ Speichern')),

    h('div', { class: 'section-title' }, 'Weitere Aktionen'),
    h('div', { class: 'row' },
      h('button', { class: 'btn', type: 'button', onclick: () => move(-1) }, '← Früher'),
      h('button', { class: 'btn', type: 'button', onclick: () => move(1) }, 'Später →')),
    h('div', { class: 'row', style: { marginTop: '8px' } },
      h('button', { class: 'btn', type: 'button', onclick: duplicate }, '⧉ Duplizieren'),
      h('button', { class: 'btn btn-danger', type: 'button', onclick: remove }, '🗑 Löschen')),
    h('p', { class: 'hint' }, 'Duplizieren: gleiche Datei mit anderen Einstellungen (z.B. tiefer/schneller).'),
  );
  const modeHint = body.querySelector('#modeHint');
  modeHint.textContent = PLAY_MODES.find((m) => m[0] === draft.mode)?.[2] || '';

  async function save(close = true) {
    if (saving) return false;
    saving = true;
    try {
      await api('PATCH', `/api/sounds/${encodeURIComponent(soundId)}`, editableFields(draft));
      toast('Gespeichert ✓', 'ok');
      if (close) closeSheet(true);
      return true;
    } catch (e) {
      toast(`Speichern fehlgeschlagen: ${e.message}`, 'error');
      return false;
    } finally { saving = false; }
  }

  async function move(dir) {
    const all = state.sounds.map((s) => s.id);
    const vis = visibleSounds().map((s) => s.id);
    const vi = vis.indexOf(soundId);
    const neighbor = vis[vi + dir];
    if (!neighbor) { toast(dir < 0 ? 'Ist schon ganz vorne.' : 'Ist schon ganz hinten.'); return; }
    const a = all.indexOf(soundId);
    const b = all.indexOf(neighbor);
    [all[a], all[b]] = [all[b], all[a]];
    try { await api('POST', '/api/order', { ids: all }); } catch (e) { toast(e.message, 'error'); }
  }

  async function duplicate() {
    if (dirty() && !(await save(false))) return;
    try {
      const copy = await api('POST', `/api/sounds/${encodeURIComponent(soundId)}/duplicate`);
      await loadSounds();
      toast('Kopie erstellt', 'ok');
      openEditor(copy.id);
    } catch (e) { toast(e.message, 'error'); }
  }

  async function remove() {
    if (!confirm(`«${sound.name}» wirklich für alle löschen?`)) return;
    try {
      stopPreview();
      if (prefs.mode === 'remote') sendCmd({ action: 'stopSound', soundId }); else engine.stopSound(soundId, 0);
      await api('DELETE', `/api/sounds/${encodeURIComponent(soundId)}`);
      closeSheet(true);
      toast('Gelöscht');
    } catch (e) { toast(e.message, 'error'); }
  }

  openSheet('editor', 'Bearbeiten', body, {
    soundId,
    headAction: { label: '✓ Speichern', onClick: () => save() },
    beforeClose: () => !dirty() || confirm('Änderungen verwerfen?'),
    onClose: stopPreview,
  });
}

function editableFields(s) {
  const keys = ['name', 'category', 'note', 'color', 'volume', 'pitch', 'speed', 'loop', 'mode', 'fadeIn', 'fadeOut', 'start', 'end'];
  const o = {};
  for (const k of keys) o[k] = typeof s[k] === 'string' ? s[k].trim() : s[k];
  return o;
}

// ---------- Hinzufügen / Hochladen ----------
function probeDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const a = new Audio();
    let done = false;
    const finish = (v) => { if (done) return; done = true; URL.revokeObjectURL(url); a.removeAttribute('src'); resolve(v); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => finish(Number.isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => finish(null);
    setTimeout(() => finish(0), 8000);
    a.src = url;
  });
}

function uploadFile(file, meta, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append('meta', JSON.stringify(meta));
    fd.append('file', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/sounds');
    for (const [k, v] of Object.entries(authHeaders())) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || `Fehler ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('Netzwerkfehler'));
    xhr.send(fd);
  });
}

function openAdd() {
  if (prefs.locked) return;
  const defaultCat = prefs.filter !== ALL ? prefs.filter : '';
  let newCats = defaultCat;
  const catInput = { get value() { return newCats; } };
  const fileInput = h('input', {
    type: 'file', multiple: true, hidden: true,
    accept: 'audio/*,.mp3,.wav,.m4a,.aac,.ogg,.oga,.opus,.flac,.webm,.mp4,.aif,.aiff,.caf',
  });
  const list = h('div', { class: 'upload-list' });
  const canRecord = !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && window.isSecureContext);

  fileInput.addEventListener('change', async () => {
    const files = [...fileInput.files];
    fileInput.value = '';
    if (!files.length) return;
    const created = [];
    for (const file of files) {
      const bar = h('i');
      const status = h('span', {}, ' – prüfe…');
      const item = h('div', { class: 'upload-item' }, h('b', {}, file.name), status, h('div', { class: 'pbar' }, bar));
      list.append(item);
      if (file.size > state.config.maxUploadMb * 1024 * 1024) {
        item.classList.add('fail'); status.textContent = ` – zu gross (max. ${state.config.maxUploadMb} MB)`; continue;
      }
      const duration = await probeDuration(file);
      if (duration === null && !confirm(`«${file.name}» kann dieses Gerät nicht abspielen. Evtl. funktioniert es auf anderen Geräten nicht. Trotzdem hochladen?\n\nTipp: MP3, M4A oder WAV funktionieren überall.`)) {
        item.classList.add('fail'); status.textContent = ' – übersprungen'; continue;
      }
      status.textContent = ' – lädt hoch…';
      try {
        const s = await uploadFile(file, {
          name: file.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim().slice(0, 60) || 'Sound',
          category: catInput.value.trim(),
          duration: duration || 0,
          color: COLORS[(state.sounds.length + created.length) % COLORS.length],
        }, (p) => { bar.style.width = `${Math.round(p * 100)}%`; });
        created.push(s);
        item.classList.add('done'); bar.style.width = '100%'; status.textContent = ' – fertig ✓';
      } catch (e) {
        item.classList.add('fail'); status.textContent = ` – ${e.message}`;
      }
    }
    if (created.length) {
      await loadSounds().catch(() => {});
      const cats = catsOf(catInput.value);
      if (cats.length && prefs.filter !== ALL && !cats.some((c) => c.toLowerCase() === prefs.filter.toLowerCase())) {
        prefs.filter = cats[0]; savePrefs(); renderAll();
      }
      toast(created.length === 1 ? 'Sound hinzugefügt ✓' : `${created.length} Sounds hinzugefügt ✓`, 'ok');
      if (created.length === 1 && files.length === 1) openEditor(created[0].id);
    }
  });

  const body = h('div', {},
    h('div', { class: 'big-choice' },
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => fileInput.click() }, '📁 Datei(en) auswählen'),
      h('button', {
        class: 'btn', type: 'button', disabled: !canRecord,
        onclick: () => openRecorder(catInput.value.trim()),
      }, '🎙 Aufnehmen')),
    canRecord ? null : h('p', { class: 'hint' }, 'Aufnehmen braucht eine sichere Verbindung (https) und einen aktuellen Browser.'),
    fileInput,
    h('div', { style: { marginTop: '16px' } }, sceneField('Szenen für neue Sounds (optional)', defaultCat, (v) => { newCats = v; }, 'z.B. Akt 1')),
    h('p', { class: 'hint' }, `MP3, M4A/AAC und WAV funktionieren auf allen Geräten. Max. ${state.config.maxUploadMb} MB pro Datei. Neue Sounds sind sofort auf allen Handys verfügbar.`),
    list);
  openSheet('add', 'Sound hinzufügen', body);
}

// ---------- Aufnehmen ----------
function openRecorder(category) {
  let stream = null;
  let rec = null;
  let chunks = [];
  let t0 = 0;
  let timer = null;
  let analyser = null;
  let srcNode = null;
  let result = null; // { file, url, duration }
  let previewAudio = null;
  const MAX_SEC = 120;

  const time = h('div', { class: 'rec-time' }, '0.0 s');
  const meterBar = h('i');
  const recBtn = h('button', { class: 'rec-btn', type: 'button', 'aria-label': 'Aufnahme starten' });
  const info = h('p', { class: 'hint' }, 'Tippe auf den roten Knopf, um aufzunehmen. Stille am Anfang und Ende wird automatisch entfernt.');
  const nameInput = h('input', { class: 'text-input', value: `Aufnahme ${new Date().toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' })}`, maxlength: 60 });
  const after = h('div', { hidden: true },
    h('div', { class: 'preview-bar' },
      h('button', { class: 'btn btn-play', type: 'button', onclick: () => { previewAudio?.pause(); previewAudio = new Audio(result.url); previewAudio.play().catch(() => {}); } }, '▶ Anhören'),
      h('button', { class: 'btn', type: 'button', onclick: () => { reset(); } }, '↺ Neu')),
    h('div', { class: 'field' }, h('label', {}, 'Name'), nameInput),
    h('button', { class: 'btn btn-primary', type: 'button', style: { width: '100%', minHeight: '56px' }, onclick: () => saveRec() }, '✓ Speichern'));

  function cleanupStream() {
    clearInterval(timer);
    try { srcNode?.disconnect(); } catch { /* */ }
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  function reset() {
    previewAudio?.pause();
    if (result) URL.revokeObjectURL(result.url);
    result = null;
    after.hidden = true;
    recBtn.hidden = false;
    time.textContent = '0.0 s';
    info.textContent = 'Tippe auf den roten Knopf, um aufzunehmen.';
  }

  async function start() {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch {
      toast('Kein Zugriff aufs Mikrofon. Bitte in den Browser-Einstellungen erlauben.', 'error');
      return;
    }
    engine.unlock();
    const ctx = engine.ensureCtx();
    srcNode = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    srcNode.connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    chunks = [];
    try { rec = new MediaRecorder(stream); } catch (e) { toast(`Aufnahme nicht möglich: ${e.message}`, 'error'); cleanupStream(); return; }
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = () => finishRec();
    rec.start();
    t0 = performance.now();
    recBtn.classList.add('on');
    recBtn.setAttribute('aria-label', 'Aufnahme stoppen');
    info.textContent = 'Aufnahme läuft… Tippe zum Beenden.';
    timer = setInterval(() => {
      const sec = (performance.now() - t0) / 1000;
      time.textContent = `${sec.toFixed(1)} s`;
      analyser.getFloatTimeDomainData(data);
      let peak = 0;
      for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
      meterBar.style.width = `${Math.min(100, peak * 140)}%`;
      if (sec >= MAX_SEC) stop();
    }, 80);
  }
  function stop() {
    if (rec && rec.state !== 'inactive') rec.stop();
    recBtn.classList.remove('on');
    cleanupStream();
    meterBar.style.width = '0';
  }
  async function finishRec() {
    info.textContent = 'Verarbeite…';
    try {
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      const ctx = engine.ensureCtx();
      const buf = await new Promise((res, rej) => {
        blob.arrayBuffer().then((ab) => {
          const p = ctx.decodeAudioData(ab, res, rej);
          if (p?.then) p.then(res, rej);
        }, rej);
      });
      const wav = encodeWav(trimSilence(buf));
      const duration = (wav.size - 44) / 2 / buf.sampleRate;
      if (duration < 0.05) { info.textContent = 'Nichts aufgenommen (nur Stille). Nochmal versuchen.'; return; }
      result = { file: new File([wav], 'aufnahme.wav', { type: 'audio/wav' }), url: URL.createObjectURL(wav), duration };
      recBtn.hidden = true;
      after.hidden = false;
      info.textContent = `Aufnahme: ${fmtTime(duration)}`;
      time.textContent = fmtTime(duration);
    } catch (e) {
      console.error(e);
      info.textContent = 'Aufnahme konnte nicht verarbeitet werden.';
    }
  }
  async function saveRec() {
    if (!result) return;
    info.textContent = 'Lade hoch…';
    try {
      const s = await uploadFile(result.file, {
        name: nameInput.value.trim() || 'Aufnahme', category, duration: result.duration,
        color: COLORS[state.sounds.length % COLORS.length],
      }, () => {});
      await loadSounds().catch(() => {});
      toast('Aufnahme gespeichert ✓', 'ok');
      openEditor(s.id);
    } catch (e) {
      info.textContent = `Fehler: ${e.message}`;
    }
  }

  recBtn.addEventListener('click', () => { if (rec && rec.state === 'recording') stop(); else start(); });

  openSheet('recorder', 'Aufnehmen', h('div', { class: 'rec-box' }, time, h('div', { class: 'meter' }, meterBar), recBtn, info, after), {
    onClose: () => { if (rec && rec.state === 'recording') { rec.onstop = null; rec.stop(); } cleanupStream(); previewAudio?.pause(); if (result) URL.revokeObjectURL(result.url); },
  });
}

function trimSilence(buf) {
  const ch = buf.numberOfChannels;
  const n = buf.length;
  const mono = new Float32Array(n);
  for (let c = 0; c < ch; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
  }
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(mono[i]));
  const thr = Math.max(0.004, peak * 0.03);
  let a = 0; while (a < n && Math.abs(mono[a]) < thr) a++;
  let b = n - 1; while (b > a && Math.abs(mono[b]) < thr) b--;
  const margin = Math.round(buf.sampleRate * 0.08);
  a = Math.max(0, a - margin);
  b = Math.min(n, b + margin);
  const out = mono.slice(a, Math.max(a, b));
  // leicht normalisieren, damit Aufnahmen nicht zu leise sind
  const gain = peak > 0 ? Math.min(4, 0.9 / peak) : 1;
  for (let i = 0; i < out.length; i++) out[i] *= gain;
  return { data: out, sampleRate: buf.sampleRate };
}

function encodeWav({ data, sampleRate }) {
  const buffer = new ArrayBuffer(44 + data.length * 2);
  const v = new DataView(buffer);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + data.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, data.length * 2, true);
  for (let i = 0; i < data.length; i++) {
    const s = Math.max(-1, Math.min(1, data[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

// ---------- Modus & Einstellungen ----------
function modeCards(onPick) {
  return h('div', { class: 'mode-cards' }, Object.entries(MODES).map(([key, m]) => h('button', {
    type: 'button', class: `mode-card${prefs.mode === key ? ' sel' : ''}`,
    onclick: () => onPick(key),
  }, h('span', { class: 'ic' }, m.icon), h('span', {}, h('b', {}, m.label), h('small', {}, m.desc)))));
}

function setMode(mode) {
  const prev = prefs.mode;
  prefs.mode = mode;
  savePrefs();
  if (mode === 'boombox' || mode === 'local') engine.unlock(); // wir sind in einem Klick
  if (prev === 'boombox' && mode !== 'boombox') engine.stopAll(0.3);
  engine.setMaster(mode === 'local' ? prefs.localMaster : mode === 'boombox' ? state.master : 1);
  if (playsHere()) engine.preloadAll(state.sounds);
  sendHello();
  updateWakeLock();
  nowKey = '';
  renderAll();
}

function openModeChooser(first = false) {
  openSheet('mode', first ? 'Willkommen bei TheaterBoard 🎭' : 'Wie nutzt du dieses Gerät?', h('div', {},
    first ? h('p', { class: 'hint', style: { fontSize: '15px', marginTop: 0 } }, 'Wie nutzt du dieses Gerät? Du kannst das später jederzeit oben links ändern.') : null,
    modeCards((key) => { setMode(key); closeSheet(true); }),
    h('p', { class: 'hint' }, 'Typisch: Ein Gerät (Laptop oder Handy) hängt per Kabel/Bluetooth an der Boombox und ist «Boombox». Alle anderen Handys sind «Fernbedienung».')),
  { noClose: first });
}

let deviceListEl = null;
function renderDeviceList() {
  if (!deviceListEl) return;
  const items = [];
  if (state.conn !== 'online') items.push(h('li', {}, '⚠ Keine Verbindung zum Server'));
  for (const p of state.players) {
    items.push(h('li', {}, '🔊', h('span', { style: { flex: 1 } }, `${p.name || 'Boombox'}${p.id === state.myId ? ' (dieses Gerät)' : ''}`),
      p.audioOk ? h('span', { style: { color: 'var(--ok)' } }, 'bereit') : h('span', { style: { color: '#ff8e8f' } }, 'stumm – dort tippen')));
  }
  if (state.conn === 'online' && !state.players.length) items.push(h('li', {}, '🔇 Keine Boombox verbunden'));
  items.push(h('li', {}, '📱', h('span', {}, `${state.remotes} Fernbedienung${state.remotes === 1 ? '' : 'en'} verbunden`)));
  deviceListEl.replaceChildren(...items);
}

function openSettings() {
  const nameInput = h('input', { class: 'text-input', value: prefs.deviceName, maxlength: 40 });
  nameInput.addEventListener('change', () => { prefs.deviceName = nameInput.value.trim() || guessDeviceName(); savePrefs(); sendHello(); });
  const isLocal = prefs.mode === 'local';
  const masterVal = isLocal ? prefs.localMaster : state.master;
  const masterLabel = h('span', { class: 'val', id: 'masterVal' }, `${Math.round(masterVal * 100)} %`);
  const masterInput = h('input', { type: 'range', min: 0, max: 100, step: 1, value: Math.round(masterVal * 100), id: 'masterSlider', 'aria-label': 'Gesamtlautstärke' });
  let masterSendTimer = null;
  masterInput.addEventListener('input', () => {
    const v = +masterInput.value / 100;
    masterLabel.textContent = `${masterInput.value} %`;
    if (isLocal) { prefs.localMaster = v; savePrefs(); engine.setMaster(v); return; }
    state.master = v;
    if (prefs.mode === 'boombox') engine.setMaster(v);
    clearTimeout(masterSendTimer);
    masterSendTimer = setTimeout(() => conn.send({ type: 'master', value: v }), 60);
  });
  deviceListEl = h('ul', { class: 'device-list' });
  renderDeviceList();
  const wakeSupported = 'wakeLock' in navigator;

  const body = h('div', {},
    h('div', { class: 'section-title', style: { marginTop: 0 } }, 'Dieses Gerät'),
    modeCards((key) => { setMode(key); openSettings(); }),
    h('div', { class: 'field', style: { marginTop: '14px' } }, h('label', {}, 'Gerätename (sehen die anderen)'), nameInput),

    h('div', { class: 'section-title' }, 'Lautstärke'),
    h('div', { class: 'field' },
      h('div', { class: 'field-label' }, h('span', {}, isLocal ? 'Gesamtlautstärke (dieses Gerät)' : 'Gesamtlautstärke der Boombox'), masterLabel),
      masterInput),

    h('div', { class: 'section-title' }, 'Bedienung'),
    h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Grösse der Knöpfe'),
      seg([['S', 'Klein'], ['M', 'Mittel'], ['L', 'Gross']], prefs.size, (k) => { prefs.size = k; savePrefs(); renderAll(); })),
    switchRow('Cue-Liste mit GO-Taste', prefs.cueMode, (v) => { prefs.cueMode = v; state.cueIndex = 0; savePrefs(); renderCue(); },
      'Spielt die Sounds der gewählten Kategorie der Reihe nach ab – ein grosser GO-Knopf, ideal für den Ablauf einer Szene.'),
    switchRow('Show-Sperre', prefs.locked, (v) => { setLocked(v); },
      'Verhindert versehentliches Bearbeiten oder Löschen während der Vorstellung.'),
    switchRow('Bildschirm anlassen', prefs.wakeLock, (v) => { prefs.wakeLock = v; savePrefs(); updateWakeLock(); },
      wakeSupported ? 'Wichtig für die Boombox: Gesperrte Handys spielen keine Befehle mehr ab.' : 'Wird von diesem Browser nicht unterstützt (braucht https). Stelle die automatische Sperre in den Handy-Einstellungen ab.'),

    h('div', { class: 'section-title' }, 'Verbundene Geräte'),
    deviceListEl,

    h('div', { class: 'section-title' }, 'Hilfe & Tipps'),
    help(),
    state.config.pinRequired ? h('button', {
      class: 'btn', type: 'button', style: { width: '100%', marginTop: '10px' },
      onclick: () => { prefs.pin = ''; savePrefs(); location.reload(); },
    }, 'PIN vergessen (abmelden)') : null,
    h('button', { class: 'btn', type: 'button', style: { width: '100%', marginTop: '10px' }, onclick: () => location.reload() }, '↻ App neu laden'),
  );
  openSheet('settings', 'Einstellungen', body, { onClose: () => { deviceListEl = null; } });
}

function help() {
  const d = (title, ...content) => h('details', { class: 'help' }, h('summary', {}, title), ...content);
  return h('div', {},
    d('So funktioniert es',
      h('ol', {},
        h('li', {}, 'Das Gerät an der Boombox öffnet TheaterBoard und wählt «🔊 Boombox». Einmal auf den Bildschirm tippen, damit Ton erlaubt ist.'),
        h('li', {}, 'Alle anderen öffnen dieselbe Adresse und wählen «📱 Fernbedienung».'),
        h('li', {}, 'Tippen auf einen Knopf spielt den Sound auf der Boombox. Unten siehst du, was läuft, und kannst stoppen.'))),
    d('Sounds anpassen',
      h('p', {}, 'Tippe oben auf ✎ und dann auf einen Sound (oder halte einen Sound lange gedrückt). Dort stellst du Lautstärke, Tonhöhe, Tempo, Loop, Ein-/Ausblenden und Start-/Endpunkt ein. Gespeicherte Änderungen gelten sofort für alle.')),
    d('Vor der Vorstellung',
      h('ul', {},
        h('li', {}, 'Boombox-Gerät: Bildschirm anlassen, Ladekabel anschliessen, Benachrichtigungen aus (Nicht stören).'),
        h('li', {}, 'iPhone als Boombox: Lautlos-Schalter aus und Lautstärke-Tasten hoch.'),
        h('li', {}, 'Warten, bis «Lade Sounds…» verschwindet – danach läuft alles auch bei kurzem WLAN-Ausfall.'),
        h('li', {}, '🔒 Show-Sperre aktivieren, damit nichts versehentlich verändert wird.'),
        h('li', {}, 'Tastatur (Laptop): 1–0 = erste zehn Sounds, Leertaste = GO, Esc = alles stoppen.'))),
    d('Probleme?',
      h('ul', {},
        h('li', {}, 'Kein Ton: Auf dem Boombox-Gerät einmal tippen. Prüfen, ob oben «→ Name» grün ist.'),
        h('li', {}, 'Roter Punkt oben: keine Verbindung. WLAN prüfen, die App verbindet sich automatisch neu.'),
        h('li', {}, 'Datei lässt sich nicht abspielen: als MP3 oder M4A speichern und neu hochladen.'))));
}

function setLocked(v) {
  prefs.locked = v;
  if (v) state.editing = false;
  savePrefs();
  renderHeader();
  renderGrid();
  toast(v ? 'Show-Sperre an 🔒' : 'Show-Sperre aus 🔓', v ? 'ok' : '');
}

// ---------- Bildschirm anlassen ----------
let wakeLock = null;
async function updateWakeLock() {
  const want = prefs.wakeLock && document.visibilityState === 'visible';
  if (!('wakeLock' in navigator)) return;
  if (want && !wakeLock) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { wakeLock = null; }
  } else if (!want && wakeLock) {
    try { await wakeLock.release(); } catch { /* */ }
    wakeLock = null;
  }
}

// ---------- PIN ----------
let pinResolve = null;
function showPin() {
  $('#pinOverlay').hidden = false;
  renderUnlock();
  setTimeout(() => $('#pinInput').focus(), 50);
  return new Promise((res) => { pinResolve = res; });
}
$('#pinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pin = $('#pinInput').value.trim();
  try {
    const res = await fetch('/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin }) });
    if (!res.ok) throw new Error('bad');
    prefs.pin = pin;
    savePrefs();
    $('#pinOverlay').hidden = true;
    $('#pinError').hidden = true;
    renderUnlock();
    conn.reconnect();
    pinResolve?.();
    pinResolve = null;
  } catch {
    $('#pinError').hidden = false;
    $('#pinInput').select();
  }
});

// ---------- Eingaben ----------
let suppressClicksUntil = 0;
document.addEventListener('click', (e) => {
  if (performance.now() < suppressClicksUntil) { e.preventDefault(); e.stopPropagation(); }
}, true);
const endSuppress = () => { if (suppressClicksUntil === Infinity) suppressClicksUntil = performance.now() + 300; };
document.addEventListener('pointerup', endSuppress, true);
document.addEventListener('pointercancel', endSuppress, true);

function setupGrid() {
  const grid = $('#grid');
  let pressTimer = null;
  let startX = 0;
  let startY = 0;
  let longPressed = false;
  grid.addEventListener('pointerdown', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile) return;
    longPressed = false;
    startX = e.clientX; startY = e.clientY;
    clearTimeout(pressTimer);
    if (prefs.locked || state.editing) return;
    pressTimer = setTimeout(() => {
      longPressed = true;
      suppressClicksUntil = Infinity; // Finger-Loslassen soll den Editor nicht gleich wieder schliessen
      vibrate(25);
      openEditor(tile.dataset.id);
    }, 600);
  });
  const cancel = () => clearTimeout(pressTimer);
  grid.addEventListener('pointermove', (e) => {
    if (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10) cancel();
  });
  grid.addEventListener('pointerup', cancel);
  grid.addEventListener('pointercancel', cancel);
  grid.addEventListener('pointerleave', cancel);
  grid.addEventListener('contextmenu', (e) => { if (e.target.closest('.tile')) e.preventDefault(); });
  grid.addEventListener('click', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile) return;
    if (longPressed) { longPressed = false; return; }
    const id = tile.dataset.id;
    if (state.editing && !prefs.locked) { openEditor(id); return; }
    const list = visibleSounds();
    const idx = list.findIndex((s) => s.id === id);
    if (idx >= 0) state.cueIndex = idx + 1;
    triggerSound(state.sounds.find((s) => s.id === id));
    renderCue();
  });
}

function goCue() {
  const list = visibleSounds();
  const next = list[state.cueIndex];
  if (!next) { toast('Ende der Cue-Liste'); return; }
  triggerSound(next);
  state.cueIndex++;
  renderCue();
}

function setupControls() {
  $('#modeBtn').addEventListener('click', () => openModeChooser());
  $('#menuBtn').addEventListener('click', openSettings);
  $('#addBtn').addEventListener('click', openAdd);
  $('#editBtn').addEventListener('click', () => { state.editing = !state.editing; renderHeader(); });
  $('#lockBtn').addEventListener('click', () => {
    if (prefs.locked && !confirm('Show-Sperre aufheben? Danach kann wieder bearbeitet werden.')) return;
    setLocked(!prefs.locked);
  });
  $('#stopAllBtn').addEventListener('click', () => stopAll(0));
  $('#fadeAllBtn').addEventListener('click', () => stopAll(3));
  $('#backdrop').addEventListener('click', () => closeSheet());
  $('#unlockBtn').addEventListener('click', () => { engine.unlock(); setTimeout(() => { renderUnlock(); sendState(true); }, 300); });
  $('#cueGo').addEventListener('click', goCue);
  $('#cuePrev').addEventListener('click', () => { state.cueIndex = Math.max(0, state.cueIndex - 1); renderCue(); });
  $('#cueNextBtn').addEventListener('click', () => { state.cueIndex = Math.min(visibleSounds().length, state.cueIndex + 1); renderCue(); });

  // Jede Berührung entsperrt Audio auf Geräten, die selbst abspielen
  const unlock = () => {
    if (playsHere()) engine.unlock();
    if (prefs.wakeLock && !wakeLock) updateWakeLock(); // Safari braucht dafür eine Berührung
  };
  document.addEventListener('pointerdown', unlock, true);
  document.addEventListener('keydown', unlock, true);

  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Escape') {
      if (state.sheet) closeSheet(); else stopAll(0);
      e.preventDefault();
      return;
    }
    if (state.sheet) return;
    if (e.key === ' ' && prefs.cueMode) { e.preventDefault(); goCue(); return; }
    if (/^[0-9]$/.test(e.key)) {
      const idx = e.key === '0' ? 9 : Number(e.key) - 1;
      const s = visibleSounds()[idx];
      if (s) { e.preventDefault(); triggerSound(s); }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      updateWakeLock();
      if (!conn.ws) conn.reconnect();
      else loadSounds().catch(() => {});
      sendState(true);
    }
  });
  window.addEventListener('online', () => conn.reconnect());
  new ResizeObserver(updateDockHeight).observe($('#dock'));
}

// ---------- Start ----------
async function init() {
  setupGrid();
  setupControls();
  renderAll();
  try {
    const cfg = await fetch('/api/config').then((r) => r.json());
    state.config = { ...state.config, ...cfg };
    renderBanner();
  } catch { /* offline */ }
  if (state.config.pinRequired && !prefs.pin) await showPin();
  if (prefs.mode === 'local') engine.setMaster(prefs.localMaster);
  conn.connect();
  try { await loadSounds(); } catch (e) { if (!/PIN/.test(e.message)) toast('Sounds konnten nicht geladen werden – versuche es erneut…', 'error'); }
  if (!prefs.mode) openModeChooser(true);
  updateWakeLock();
  requestAnimationFrame(frame);
  // Gratis-Hoster legen den Server nach ~15 Min. ohne Anfragen schlafen: solange die App offen ist, wach halten
  setInterval(() => {
    if (document.visibilityState === 'visible' || prefs.mode === 'boombox') fetch('/api/config', { cache: 'no-store' }).catch(() => {});
  }, 4 * 60 * 1000);
}

// Für Fehlersuche in der Browser-Konsole
window.__theaterboard = { engine, state, prefs };

init();
