// TheaterBoard – Audio-Engine
// Kurze Sounds (SFX) werden komplett dekodiert (sofortiger Start, mehrfach gleichzeitig),
// lange Sounds (Musik) laufen über <audio>-Elemente (wenig Speicher). Beide Wege laufen
// durch Web Audio: Tonhöhe → Fade → Lautstärke → Master.

const BUFFER_MAX_SEC = 30;      // bis zu dieser Länge: komplett dekodieren
const BUFFER_MAX_BYTES = 3e6;   // Fallback, wenn die Dauer unbekannt ist
const POOL_SIZE = 4;            // gleichzeitig laufende lange Sounds
const MIN_FADE = 0.03;          // kurze Rampe gegen Knacken

export const DEFAULT_SETTINGS = {
  volume: 1, pitch: 0, speed: 1, loop: false, mode: 'toggle', fadeIn: 0, fadeOut: 0, start: 0, end: 0,
};

export function settingsOf(sound, override) {
  const s = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (sound && sound[k] !== undefined) s[k] = sound[k];
  if (override) for (const k of Object.keys(DEFAULT_SETTINGS)) if (override[k] !== undefined) s[k] = override[k];
  s.volume = clamp(+s.volume, 0, 1.5, 1);
  s.pitch = clamp(+s.pitch, -12, 12, 0);
  s.speed = clamp(+s.speed, 0.5, 2, 1);
  s.fadeIn = clamp(+s.fadeIn, 0, 20, 0);
  s.fadeOut = clamp(+s.fadeOut, 0, 20, 0);
  s.start = clamp(+s.start, 0, 86400, 0);
  s.end = clamp(+s.end, 0, 86400, 0);
  s.loop = !!s.loop;
  return s;
}

function clamp(v, min, max, fb) {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fb;
}

export function randomId() {
  const a = new Uint8Array(9);
  crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const semis = (p) => Math.pow(2, p / 12);

function makeSilentWavUrl() {
  const sr = 8000; const n = 800; // 0.1 s Stille
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

function decode(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    let done = false;
    const ok = (b) => { if (!done) { done = true; resolve(b); } };
    const fail = (e) => { if (!done) { done = true; reject(e || new Error('decode failed')); } };
    try {
      const p = ctx.decodeAudioData(arrayBuffer, ok, fail);
      if (p && typeof p.then === 'function') p.then(ok, fail);
    } catch (e) { fail(e); }
  });
}

function waitFor(el, event, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, timeoutMs);
    const onOk = () => { cleanup(); resolve(); };
    const onErr = () => { cleanup(); reject(new Error('media error')); };
    const cleanup = () => { clearTimeout(t); el.removeEventListener(event, onOk); el.removeEventListener('error', onErr); };
    el.addEventListener(event, onOk);
    el.addEventListener('error', onErr);
  });
}

export class AudioEngine {
  constructor({ mediaUrl, fetchOptions }) {
    this.mediaUrl = mediaUrl;           // (file) => URL
    this.fetchOptions = fetchOptions;   // () => fetch-Optionen (PIN-Header)
    this.ctx = null;
    this.masterGain = null;
    this.masterVolume = 1;
    this.files = new Map();             // file -> { status, blob, url, buffer, promise }
    this.playbacks = new Map();         // playId -> Wiedergabe
    this.pool = [];
    this.workletReady = false;
    this.listeners = new Set();
    this.tickTimer = null;
    this.silentUrl = null;
    this.locked = false;                // Browser hat Wiedergabe blockiert
    this._emitQueued = false;
    this.preservesPitchSupported = (() => {
      const a = document.createElement('audio');
      return 'preservesPitch' in a || 'webkitPreservesPitch' in a || 'mozPreservesPitch' in a;
    })();
  }

  // ---------- Status / Ereignisse ----------
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  emit() {
    if (this._emitQueued) return;
    this._emitQueued = true;
    queueMicrotask(() => { this._emitQueued = false; for (const fn of this.listeners) fn(); });
  }

  get running() { return !!this.ctx && this.ctx.state === 'running' && !this.locked; }

  get loadingCount() {
    let n = 0;
    for (const f of this.files.values()) if (f.status === 'loading') n++;
    return n;
  }

  fileStatus(file) { return this.files.get(file)?.status || 'none'; }

  // ---------- Initialisierung ----------
  ensureCtx() {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('Web Audio wird von diesem Browser nicht unterstützt.');
    try { this.ctx = new AC({ latencyHint: 'interactive' }); } catch { this.ctx = new AC(); }
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = this.masterVolume;
    this.masterGain.connect(this.ctx.destination);
    this.ctx.onstatechange = () => this.emit();
    if (this.ctx.audioWorklet && window.isSecureContext) {
      this.ctx.audioWorklet.addModule('pitch-shifter.js')
        .then(() => { this.workletReady = true; })
        .catch((e) => console.warn('AudioWorklet nicht verfügbar, nutze Fallback', e));
    }
    return this.ctx;
  }

  // Muss bei jeder Benutzerinteraktion aufgerufen werden (Autoplay-Regeln der Browser).
  unlock() {
    let ctx;
    try { ctx = this.ensureCtx(); } catch { return; }
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* iOS 17+ */ }
    if (ctx.state !== 'running') {
      ctx.resume().then(() => this.emit()).catch(() => {});
      // iOS: kurzer stiller Buffer entsperrt die Ausgabe
      try {
        const b = ctx.createBuffer(1, 1, 22050);
        const s = ctx.createBufferSource();
        s.buffer = b; s.connect(ctx.destination); s.start(0);
      } catch { /* ignore */ }
    }
    if (this.locked) { this.locked = false; this.emit(); }
    this.blessPool();
  }

  // <audio>-Elemente einmal im Klick abspielen, damit sie später auch ohne Klick
  // (Befehl von der Fernbedienung) starten dürfen.
  blessPool() {
    this.ensurePool();
    for (const slot of this.pool) {
      if (slot.blessed || slot.blessing || slot.pb) continue;
      slot.blessing = true;
      const el = slot.el;
      if (el._url !== this.silentUrl) { el.src = this.silentUrl; el._url = this.silentUrl; }
      let p;
      try { p = el.play(); } catch { slot.blessing = false; continue; }
      Promise.resolve(p).then(() => {
        slot.blessed = true;
        if (!slot.pb) el.pause();
      }).catch(() => {}).finally(() => { slot.blessing = false; });
    }
  }

  ensurePool() {
    if (this.pool.length) return;
    const ctx = this.ensureCtx();
    if (!this.silentUrl) this.silentUrl = makeSilentWavUrl();
    for (let i = 0; i < POOL_SIZE; i++) {
      const el = new Audio();
      el.preload = 'auto';
      el.setAttribute('playsinline', '');
      el.crossOrigin = 'anonymous';
      const source = ctx.createMediaElementSource(el);
      const fade = ctx.createGain();
      const vol = ctx.createGain();
      source.connect(fade);
      fade.connect(vol);
      vol.connect(this.masterGain);
      const slot = { el, source, fade, vol, shifter: null, pb: null, blessed: false, blessing: false, usedAt: 0 };
      el.addEventListener('ended', () => this._onElementEnded(slot));
      el.addEventListener('error', () => { if (slot.pb && slot.pb.state === 'playing') this._finish(slot.pb); });
      this.pool.push(slot);
    }
  }

  setMaster(v) {
    this.masterVolume = clamp(+v, 0, 1, 1);
    if (this.masterGain) this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.03);
  }

  // ---------- Laden ----------
  load(sound) {
    const key = sound.file;
    const existing = this.files.get(key);
    if (existing && existing.status !== 'error') return existing.promise;
    const entry = { status: 'loading', blob: null, url: null, buffer: null, promise: null };
    this.files.set(key, entry);
    this.emit();
    entry.promise = (async () => {
      const res = await fetch(this.mediaUrl(key), this.fetchOptions());
      if (!res.ok) throw new Error(`Datei konnte nicht geladen werden (${res.status})`);
      const blob = await res.blob();
      entry.blob = blob;
      entry.url = URL.createObjectURL(blob);
      const short = sound.duration > 0 ? sound.duration <= BUFFER_MAX_SEC : blob.size <= BUFFER_MAX_BYTES;
      if (short) {
        try {
          const ctx = this.ensureCtx();
          entry.buffer = await decode(ctx, await blob.arrayBuffer());
        } catch (e) {
          console.warn('Dekodieren fehlgeschlagen, nutze <audio>', e);
          entry.buffer = null;
        }
      }
      entry.status = 'ready';
      this.emit();
      return entry;
    })().catch((e) => {
      entry.status = 'error';
      entry.error = e;
      this.emit();
      throw e;
    });
    return entry.promise;
  }

  // Lädt alle Sounds nacheinander vor (für die Boombox).
  async preloadAll(sounds) {
    for (const s of sounds) {
      try { await this.load(s); } catch { /* Fehler wird pro Datei angezeigt */ }
    }
  }

  // Dateien, die zu keinem Sound mehr gehören, freigeben
  prune(sounds) {
    const used = new Set(sounds.map((s) => s.file));
    for (const [file, entry] of this.files) {
      if (used.has(file) || entry.status === 'loading') continue;
      if ([...this.playbacks.values()].some((p) => p.file === file)) continue;
      if (entry.url) URL.revokeObjectURL(entry.url);
      this.files.delete(file);
    }
  }

  // ---------- Abspielen ----------
  // Auslösen gemäss Modus: toggle (nochmal tippen = stopp), restart, overlap
  trigger(sound, override, playId, preview = false) {
    const s = settingsOf(sound, override);
    const active = [...this.playbacks.values()].filter((p) => p.soundId === sound.id && !p.stopping);
    if (s.mode === 'toggle' && active.length) {
      for (const p of active) this.stop(p.playId, p.settings.fadeOut);
      return null;
    }
    if (s.mode === 'restart') for (const p of active) this.stop(p.playId, 0);
    return this.play(sound, s, playId, preview);
  }

  play(sound, settings, playId = randomId(), preview = false) {
    const s = settingsOf(sound, settings);
    try { this.ensureCtx(); } catch (e) { console.error(e); return null; }
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    const pb = {
      playId, soundId: sound.id, file: sound.file, name: sound.name, preview,
      settings: s, state: 'loading', kind: null, stopping: false, cancelled: false, done: false,
      start: s.start, end: s.end || sound.duration || 0, pos: s.start, lastT: 0, endFading: false,
    };
    this.playbacks.set(playId, pb);
    this.emit();
    this.load(sound).then((entry) => {
      if (pb.cancelled || pb.done) return;
      if (entry.buffer) this._startBuffer(pb, entry);
      else return this._startElement(pb, entry);
    }).catch((e) => {
      console.error('Abspielen fehlgeschlagen', e);
      this._finish(pb);
    });
    return pb;
  }

  _createShifter() {
    const ctx = this.ctx;
    if (this.workletReady) {
      try {
        const node = new AudioWorkletNode(ctx, 'pitch-shifter', {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
        });
        return {
          node,
          setRatio: (r) => node.port.postMessage({ ratio: r }),
          dispose: () => { node.port.postMessage({ dispose: true }); try { node.disconnect(); } catch { /* */ } },
        };
      } catch (e) { console.warn(e); }
    }
    if (window.PitchCore && ctx.createScriptProcessor) {
      const sp = ctx.createScriptProcessor(1024, 2, 2);
      const core = new window.PitchCore(ctx.sampleRate);
      sp.onaudioprocess = (e) => {
        const ib = e.inputBuffer; const ob = e.outputBuffer;
        const ins = [ib.getChannelData(0), ib.numberOfChannels > 1 ? ib.getChannelData(1) : ib.getChannelData(0)];
        core.process(ins, [ob.getChannelData(0), ob.getChannelData(1)], ob.length);
      };
      return {
        node: sp,
        setRatio: (r) => core.setRatio(r),
        dispose: () => { sp.onaudioprocess = null; try { sp.disconnect(); } catch { /* */ } },
      };
    }
    return null;
  }

  _ratioFor(pb) {
    const p = semis(pb.settings.pitch);
    if (pb.kind === 'buffer') return p / pb.settings.speed;          // Tempo verändert sonst die Tonhöhe
    return this.preservesPitchSupported ? p : p / pb.settings.speed; // <audio> hält Tonhöhe selbst
  }

  // Shifter nur einfügen, wenn wirklich nötig (spart Rechenleistung)
  _applyPitch(pb) {
    const ratio = this._ratioFor(pb);
    const needs = Math.abs(ratio - 1) > 1e-4;
    if (pb.kind === 'buffer') {
      if (!pb.shifter && needs) {
        const sh = this._createShifter();
        if (!sh) return;
        pb.shifter = sh;
        try { pb.src.disconnect(); } catch { /* */ }
        pb.src.connect(sh.node);
        sh.node.connect(pb.fade);
      }
      if (pb.shifter) pb.shifter.setRatio(ratio);
    } else if (pb.kind === 'element') {
      const slot = pb.slot;
      if (!slot.shifter && needs) {
        const sh = this._createShifter();
        if (!sh) return;
        slot.shifter = sh;
        try { slot.source.disconnect(); } catch { /* */ }
        slot.source.connect(sh.node);
        sh.node.connect(slot.fade);
      }
      if (slot.shifter) slot.shifter.setRatio(ratio);
    }
  }

  _fadeIn(gainParam, seconds) {
    const now = this.ctx.currentTime;
    gainParam.cancelScheduledValues(now);
    if (seconds > 0) {
      gainParam.setValueAtTime(0, now);
      gainParam.linearRampToValueAtTime(1, now + seconds);
    } else {
      gainParam.setValueAtTime(0, now);
      gainParam.linearRampToValueAtTime(1, now + 0.005);
    }
  }

  _startBuffer(pb, entry) {
    const ctx = this.ctx;
    const s = pb.settings;
    const buf = entry.buffer;
    const dur = buf.duration;
    const start = Math.min(s.start, Math.max(0, dur - 0.01));
    const end = s.end > start + 0.01 ? Math.min(s.end, dur) : dur;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = s.speed;
    if (s.loop) { src.loop = true; src.loopStart = start; src.loopEnd = end; }
    const fade = ctx.createGain();
    const vol = ctx.createGain();
    vol.gain.value = s.volume;
    src.connect(fade);
    fade.connect(vol);
    vol.connect(this.masterGain);
    Object.assign(pb, { kind: 'buffer', src, fade, vol, shifter: null, start, end, pos: start, lastT: ctx.currentTime, state: 'playing' });
    this._applyPitch(pb);
    this._fadeIn(fade.gain, s.fadeIn);
    src.onended = () => this._finish(pb);
    if (s.loop) src.start(0, start);
    else src.start(0, start, end - start);
    this._ensureTick();
    this.emit();
  }

  _acquireSlot() {
    this.ensurePool();
    let slot = this.pool.find((x) => !x.pb && !x.blessing && x.blessed);
    if (!slot) slot = this.pool.find((x) => !x.pb && !x.blessing);
    if (!slot) {
      // alle belegt: ältesten langen Sound beenden
      slot = [...this.pool].sort((a, b) => a.usedAt - b.usedAt)[0];
      if (slot.pb) this._finish(slot.pb, true);
    }
    slot.usedAt = performance.now();
    return slot;
  }

  async _startElement(pb, entry) {
    const s = pb.settings;
    const slot = this._acquireSlot();
    const el = slot.el;
    slot.pb = pb;
    Object.assign(pb, { kind: 'element', slot, fade: slot.fade, vol: slot.vol });
    slot.fade.gain.cancelScheduledValues(this.ctx.currentTime);
    slot.fade.gain.setValueAtTime(0, this.ctx.currentTime);
    slot.vol.gain.setValueAtTime(s.volume, this.ctx.currentTime);
    if (el._url !== entry.url) {
      el.src = entry.url;
      el._url = entry.url;
    }
    el.loop = false;
    for (const k of ['preservesPitch', 'webkitPreservesPitch', 'mozPreservesPitch']) if (k in el) el[k] = true;
    try {
      if (el.readyState < 1) await waitFor(el, 'loadedmetadata', 10000);
    } catch (e) {
      console.error('Metadaten nicht geladen', e);
      this._finish(pb);
      return;
    }
    if (pb.cancelled || pb.done || slot.pb !== pb) return;
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (pb.end || 0);
    const start = dur ? Math.min(s.start, Math.max(0, dur - 0.05)) : s.start;
    const end = s.end > start + 0.01 ? (dur ? Math.min(s.end, dur) : s.end) : dur;
    Object.assign(pb, { start, end, pos: start });
    try { el.currentTime = start; } catch { /* */ }
    el.defaultPlaybackRate = s.speed;
    el.playbackRate = s.speed;
    this._applyPitch(pb);
    try {
      await el.play();
    } catch (e) {
      console.warn('Wiedergabe blockiert', e);
      if (e && e.name === 'NotAllowedError') { this.locked = true; slot.blessed = false; }
      this._finish(pb);
      return;
    }
    if (pb.cancelled || pb.done || slot.pb !== pb) return;
    pb.state = 'playing';
    pb.lastT = this.ctx.currentTime;
    slot.blessed = true;
    if (!pb.stopping) this._fadeIn(slot.fade.gain, s.fadeIn);
    this._ensureTick();
    this.emit();
  }

  _onElementEnded(slot) {
    const pb = slot.pb;
    if (!pb || pb.done) return;
    if (pb.settings.loop && !pb.stopping) {
      try { slot.el.currentTime = pb.start; } catch { /* */ }
      slot.el.play().catch(() => this._finish(pb));
      return;
    }
    this._finish(pb);
  }

  stop(playId, fadeSeconds = 0) {
    const pb = this.playbacks.get(playId);
    if (!pb || pb.done) return;
    if (pb.state === 'loading') { pb.cancelled = true; this._finish(pb); return; }
    const f = Math.max(MIN_FADE, Number(fadeSeconds) || 0);
    const now = this.ctx.currentTime;
    // bereits laufendes, schnelleres Ausblenden nicht verlängern
    if (pb.stopping && pb.stopAt !== undefined && pb.stopAt <= now + f) return;
    pb.stopping = true;
    pb.stopAt = now + f;
    const g = pb.fade.gain;
    const current = g.value;
    g.cancelScheduledValues(now);
    g.setValueAtTime(current, now);
    g.linearRampToValueAtTime(0, now + f);
    clearTimeout(pb.stopTimer);
    if (pb.kind === 'buffer') {
      try { pb.src.stop(now + f + 0.02); } catch { /* */ }
      pb.stopTimer = setTimeout(() => this._finish(pb), (f + 0.5) * 1000); // Sicherheitsnetz
    } else {
      pb.stopTimer = setTimeout(() => this._finish(pb), (f + 0.02) * 1000);
    }
    this.emit();
  }

  stopSound(soundId, fadeSeconds = 0) {
    for (const p of [...this.playbacks.values()]) if (p.soundId === soundId) this.stop(p.playId, fadeSeconds);
  }

  stopAll(fadeSeconds = 0) {
    for (const p of [...this.playbacks.values()]) this.stop(p.playId, fadeSeconds);
  }

  // Live-Änderung: Lautstärke, Tonhöhe, Tempo
  update(playId, settings) {
    const pb = this.playbacks.get(playId);
    if (!pb || pb.done || !settings) return;
    const s = settingsOf(null, { ...pb.settings, ...pick(settings, ['volume', 'pitch', 'speed']) });
    pb.settings = { ...pb.settings, volume: s.volume, pitch: s.pitch, speed: s.speed };
    if (pb.state !== 'playing') return;
    this._advance(pb);
    const now = this.ctx.currentTime;
    pb.vol.gain.setTargetAtTime(s.volume, now, 0.02);
    if (pb.kind === 'buffer') pb.src.playbackRate.setValueAtTime(s.speed, now);
    else { pb.slot.el.defaultPlaybackRate = s.speed; pb.slot.el.playbackRate = s.speed; }
    this._applyPitch(pb);
    this.emit();
  }

  // Wenn ein Sound gespeichert wurde: laufende Wiedergaben (ohne Vorhören) anpassen
  updateSound(sound) {
    for (const p of this.playbacks.values()) {
      if (p.soundId === sound.id && !p.preview) {
        p.name = sound.name;
        this.update(p.playId, sound);
      }
    }
  }

  _finish(pb, immediate = false) {
    if (pb.done) return;
    pb.done = true;
    pb.cancelled = true;
    clearTimeout(pb.stopTimer);
    if (pb.kind === 'buffer') {
      try { pb.src.onended = null; pb.src.stop(); } catch { /* */ }
      try { pb.src.disconnect(); } catch { /* */ }
      if (pb.shifter) pb.shifter.dispose();
      try { pb.vol.disconnect(); } catch { /* */ }
    } else if (pb.kind === 'element') {
      const slot = pb.slot;
      if (slot.pb === pb) {
        slot.pb = null;
        try { slot.el.pause(); } catch { /* */ }
        if (immediate) slot.fade.gain.setValueAtTime(0, this.ctx.currentTime);
        if (slot.shifter) slot.shifter.setRatio(1);
      }
    }
    this.playbacks.delete(pb.playId);
    this.emit();
  }

  // ---------- Positions-Verfolgung ----------
  _advance(pb) {
    const now = this.ctx.currentTime;
    if (pb.kind === 'buffer') {
      pb.pos += (now - pb.lastT) * pb.settings.speed;
      if (pb.settings.loop && pb.end > pb.start && pb.pos >= pb.end) {
        pb.pos = pb.start + ((pb.pos - pb.start) % (pb.end - pb.start));
      }
    } else if (pb.kind === 'element') {
      pb.pos = pb.slot.el.currentTime;
    }
    pb.lastT = now;
  }

  _ensureTick() {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this._tick(), 50);
  }

  _tick() {
    if (!this.playbacks.size) { clearInterval(this.tickTimer); this.tickTimer = null; return; }
    for (const pb of [...this.playbacks.values()]) {
      if (pb.state !== 'playing' || pb.done) continue;
      this._advance(pb);
      const s = pb.settings;
      const remaining = (pb.end - pb.pos) / s.speed;
      // Ende-Trimmung für <audio>
      if (pb.kind === 'element' && pb.end > 0 && pb.pos >= pb.end - 0.02 && !pb.stopping) {
        const naturalEnd = Number.isFinite(pb.slot.el.duration) && pb.end >= pb.slot.el.duration - 0.05;
        if (s.loop) {
          try { pb.slot.el.currentTime = pb.start; } catch { /* */ }
          pb.pos = pb.start;
          continue;
        }
        if (!naturalEnd) { this.stop(pb.playId, 0); continue; }
      }
      // automatisches Ausblenden vor dem Ende
      if (!s.loop && s.fadeOut > 0 && !pb.stopping && !pb.endFading && pb.end > 0 && remaining <= s.fadeOut + 0.03) {
        pb.endFading = true;
        const now = this.ctx.currentTime;
        const g = pb.fade.gain;
        const cur = g.value;
        g.cancelScheduledValues(now);
        g.setValueAtTime(cur, now);
        g.linearRampToValueAtTime(0, now + Math.max(MIN_FADE, remaining));
      }
    }
  }

  // Momentaufnahme für Anzeige/Server
  snapshot() {
    const list = [];
    for (const pb of this.playbacks.values()) {
      if (pb.state === 'playing') this._advance(pb);
      list.push({
        playId: pb.playId, soundId: pb.soundId, name: pb.name, state: pb.state,
        pos: pb.pos, start: pb.start, end: pb.end, rate: pb.settings.speed,
        loop: pb.settings.loop, stopping: pb.stopping, preview: pb.preview,
      });
    }
    return list;
  }
}

function pick(obj, keys) {
  const o = {};
  for (const k of keys) if (obj[k] !== undefined) o[k] = obj[k];
  return o;
}
