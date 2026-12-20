import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createApp } from '../server.js';

function wav(seconds = 0.5, sr = 8000) {
  const n = Math.round(seconds * sr);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin(i / 5) * 8000), 44 + i * 2);
  return buf;
}

async function startServer(opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  const inst = createApp({ dataDir, ...opts });
  await new Promise((r) => inst.server.listen(0, r));
  const base = `http://127.0.0.1:${inst.server.address().port}`;
  return { ...inst, base, dataDir };
}

async function upload(base, meta = {}, headers = {}, filename = 'Knall.wav') {
  const fd = new FormData();
  fd.append('meta', JSON.stringify(meta));
  fd.append('file', new Blob([wav()], { type: 'audio/wav' }), filename);
  return fetch(`${base}/api/sounds`, { method: 'POST', body: fd, headers });
}

function openWs(base, query = '') {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws${query}`);
  const queue = [];
  const waiters = [];
  ws.on('message', (d) => {
    const msg = JSON.parse(d.toString());
    const i = waiters.findIndex((w) => w.pred(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else queue.push(msg);
  });
  ws.next = (pred, ms = 2000) => {
    const i = queue.findIndex(pred);
    if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => { const j = waiters.indexOf(w); if (j >= 0) { waiters.splice(j, 1); reject(new Error('timeout')); } }, ms);
    });
  };
  ws.sendJson = (o) => ws.send(JSON.stringify(o));
  return new Promise((resolve, reject) => { ws.on('open', () => resolve(ws)); ws.on('error', reject); });
}

let srv;
before(async () => { srv = await startServer(); });
after(async () => {
  await srv.flush();
  srv.server.closeAllConnections?.();
  await new Promise((r) => srv.server.close(r));
  fs.rmSync(srv.dataDir, { recursive: true, force: true });
});

test('Upload, Liste, Bearbeiten mit Grenzwerten, Datei abrufen', async () => {
  const res = await upload(srv.base, { name: 'Tür knallt', category: 'Akt 1', duration: 0.5, volume: 9, pitch: 3 });
  assert.equal(res.status, 201);
  const s = await res.json();
  assert.equal(s.name, 'Tür knallt');
  assert.equal(s.category, 'Akt 1');
  assert.equal(s.volume, 1.5, 'Lautstärke wird begrenzt');
  assert.equal(s.pitch, 3);
  assert.ok(s.file.endsWith('.wav'));

  const media = await fetch(`${srv.base}/media/${s.file}`);
  assert.equal(media.status, 200);
  assert.equal((await media.arrayBuffer()).byteLength, wav().length);

  const p = await fetch(`${srv.base}/api/sounds/${s.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ speed: 5, pitch: -40, mode: 'quatsch', loop: true, color: 'red', start: 2, end: 1, file: '../../etc/passwd' }),
  });
  const u = await p.json();
  assert.equal(u.speed, 2);
  assert.equal(u.pitch, -12);
  assert.equal(u.mode, 'toggle');
  assert.equal(u.loop, true);
  assert.match(u.color, /^#[0-9a-f]{6}$/);
  assert.equal(u.end, 0, 'Ende vor Start wird ignoriert');
  assert.equal(u.file, s.file, 'Datei kann nicht umgebogen werden');

  const list = await (await fetch(`${srv.base}/api/sounds`)).json();
  assert.ok(list.sounds.some((x) => x.id === s.id));
});

test('Keine Audiodatei wird abgelehnt', async () => {
  const fd = new FormData();
  fd.append('file', new Blob(['hallo'], { type: 'text/plain' }), 'notiz.txt');
  const res = await fetch(`${srv.base}/api/sounds`, { method: 'POST', body: fd });
  assert.equal(res.status, 400);
});

test('Duplizieren teilt die Datei; Löschen entfernt sie erst zuletzt', async () => {
  const s = await (await upload(srv.base, { name: 'Original' })).json();
  const copy = await (await fetch(`${srv.base}/api/sounds/${s.id}/duplicate`, { method: 'POST' })).json();
  assert.equal(copy.file, s.file);
  assert.notEqual(copy.id, s.id);
  const file = path.join(srv.dataDir, 'sounds', s.file);

  await fetch(`${srv.base}/api/sounds/${s.id}`, { method: 'DELETE' });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(file), 'Kopie braucht die Datei noch');

  await fetch(`${srv.base}/api/sounds/${copy.id}`, { method: 'DELETE' });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.existsSync(file), 'Datei wird gelöscht');
});

test('Reihenfolge ändern', async () => {
  const a = await (await upload(srv.base, { name: 'A' })).json();
  const b = await (await upload(srv.base, { name: 'B' })).json();
  let list = (await (await fetch(`${srv.base}/api/sounds`)).json()).sounds.map((s) => s.id);
  const ia = list.indexOf(a.id); const ib = list.indexOf(b.id);
  [list[ia], list[ib]] = [list[ib], list[ia]];
  await fetch(`${srv.base}/api/order`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: list }) });
  const after = (await (await fetch(`${srv.base}/api/sounds`)).json()).sounds.map((s) => s.id);
  assert.deepEqual(after, list);
});

test('Fernbedienung → Boombox: Befehle, Status, Lautstärke, Sync', async () => {
  const box = await openWs(srv.base);
  box.sendJson({ type: 'hello', role: 'boombox', name: 'Laptop' });
  await box.next((m) => m.type === 'welcome');

  const remote = await openWs(srv.base);
  remote.sendJson({ type: 'hello', role: 'remote', name: 'Handy' });
  const pres = await remote.next((m) => m.type === 'presence' && m.players.length === 1);
  assert.equal(pres.players[0].name, 'Laptop');

  remote.sendJson({ type: 'cmd', ref: 'r1', cmd: { action: 'trigger', soundId: 'abc', playId: 'p1', settings: { pitch: 99, volume: 0.5 } } });
  const ack = await remote.next((m) => m.type === 'cmdAck');
  assert.equal(ack.players, 1);
  const cmd = await box.next((m) => m.type === 'cmd');
  assert.equal(cmd.cmd.action, 'trigger');
  assert.equal(cmd.cmd.settings.pitch, 12);
  assert.equal(cmd.cmd.settings.volume, 0.5);
  assert.equal(cmd.from, 'Handy');

  remote.sendJson({ type: 'cmd', cmd: { action: 'rm -rf' } });
  remote.sendJson({ type: 'cmd', cmd: { action: 'stopAll', fade: 3 } });
  const stop = await box.next((m) => m.type === 'cmd');
  assert.equal(stop.cmd.action, 'stopAll', 'ungültiger Befehl wurde verworfen');

  box.sendJson({ type: 'state', audioOk: true, loading: 0, playing: [{ playId: 'p1', soundId: 'abc', name: 'X', state: 'playing', pos: 1, start: 0, end: 4, rate: 1 }] });
  const np = await remote.next((m) => m.type === 'nowPlaying' && m.items.length === 1);
  assert.equal(np.items[0].playerName, 'Laptop');

  remote.sendJson({ type: 'master', value: 0.4 });
  const mv = await box.next((m) => m.type === 'master');
  assert.equal(mv.value, 0.4);

  await upload(srv.base, { name: 'Neu' });
  const synced = await remote.next((m) => m.type === 'sounds' && m.sounds.some((s) => s.name === 'Neu'));
  assert.ok(synced);

  box.close();
  const gone = await remote.next((m) => m.type === 'presence' && m.players.length === 0);
  assert.ok(gone);
  const np2 = await remote.next((m) => m.type === 'nowPlaying' && m.items.length === 0);
  assert.ok(np2);

  remote.sendJson({ type: 'cmd', ref: 'r2', cmd: { action: 'stopAll' } });
  const ack2 = await remote.next((m) => m.type === 'cmdAck' && m.ref === 'r2');
  assert.equal(ack2.players, 0, 'Fernbedienung erfährt, dass keine Boombox da ist');
  remote.close();
});

test('PIN-Schutz', async () => {
  const p = await startServer({ pin: '4711' });
  try {
    const cfg = await (await fetch(`${p.base}/api/config`)).json();
    assert.equal(cfg.pinRequired, true);
    assert.equal((await fetch(`${p.base}/api/sounds`)).status, 401);
    assert.equal((await upload(p.base)).status, 401);
    assert.equal((await fetch(`${p.base}/api/auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"pin":"0000"}' })).status, 401);
    assert.equal((await fetch(`${p.base}/api/sounds`, { headers: { 'x-pin': '4711' } })).status, 200);
    const s = await (await upload(p.base, {}, { 'x-pin': '4711' })).json();
    assert.equal((await fetch(`${p.base}/media/${s.file}`)).status, 401);
    assert.equal((await fetch(`${p.base}/media/${s.file}`, { headers: { 'x-pin': '4711' } })).status, 200);
    await assert.rejects(openWs(p.base));
    const ws = await openWs(p.base, '?pin=4711');
    ws.close();
  } finally {
    await p.flush();
    p.server.closeAllConnections?.();
    await new Promise((r) => p.server.close(r));
    fs.rmSync(p.dataDir, { recursive: true, force: true });
  }
});

test('Daten bleiben nach Neustart erhalten', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-persist-'));
  let inst = createApp({ dataDir });
  await new Promise((r) => inst.server.listen(0, r));
  let base = `http://127.0.0.1:${inst.server.address().port}`;
  await upload(base, { name: 'Bleibt' });
  await inst.flush();
  await new Promise((r) => inst.server.close(r));
  inst = createApp({ dataDir });
  await new Promise((r) => inst.server.listen(0, r));
  base = `http://127.0.0.1:${inst.server.address().port}`;
  const list = await (await fetch(`${base}/api/sounds`)).json();
  assert.equal(list.sounds[0].name, 'Bleibt');
  await new Promise((r) => inst.server.close(r));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('Mehrere Szenen pro Sound werden bereinigt', async () => {
  const { normalizeCategories } = await import('../server.js');
  assert.equal(normalizeCategories(' Akt 1 ,akt 1,  Musik ,,  Akt   3 '), 'Akt 1, Musik, Akt 3');
  assert.equal(normalizeCategories(''), '');
  assert.equal(normalizeCategories(42), '');
  const s = await (await upload(srv.base, { name: 'Multi', category: 'Akt 2,Akt 2, Finale' })).json();
  assert.equal(s.category, 'Akt 2, Finale');
});
