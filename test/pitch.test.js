import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/pitch-shifter.js', import.meta.url), 'utf8');
const sandbox = { window: {}, Math, Float32Array, Number };
vm.runInNewContext(src, sandbox);
const { PitchCore } = sandbox.window;

function run(ratio, freq = 440, sr = 48000, seconds = 1) {
  const core = new PitchCore(sr);
  core.setRatio(ratio);
  const n = sr * seconds;
  const out = new Float32Array(n);
  const block = 128;
  for (let i = 0; i < n; i += block) {
    const inp = new Float32Array(block);
    for (let j = 0; j < block; j++) inp[j] = Math.sin(2 * Math.PI * freq * (i + j) / sr);
    const l = new Float32Array(block); const r = new Float32Array(block);
    core.process([inp], [l, r], block);
    out.set(l, i);
  }
  return out;
}

// Grundfrequenz per Autokorrelation (robust gegen Grain-Überblendungen)
function pitchOf(x, sr) {
  const seg = x.subarray(x.length / 2, x.length / 2 + 4096);
  let best = 0; let bestLag = 0;
  for (let lag = 20; lag < 400; lag++) {
    let s = 0;
    for (let i = 0; i < seg.length - lag; i++) s += seg[i] * seg[i + lag];
    if (s > best) { best = s; bestLag = lag; }
  }
  return sr / bestLag;
}

test('Ratio 1 ist unverändert', () => {
  const out = run(1);
  for (let i = 0; i < 1000; i++) {
    const exp = Math.sin(2 * Math.PI * 440 * (20000 + i) / 48000);
    assert.ok(Math.abs(out[20000 + i] - exp) < 1e-6);
  }
});

for (const [semi, expected] of [[12, 880], [-12, 220], [7, 440 * 2 ** (7 / 12)], [-5, 440 * 2 ** (-5 / 12)]]) {
  test(`Tonhöhe ${semi > 0 ? '+' : ''}${semi} Halbtöne → ~${expected.toFixed(0)} Hz`, () => {
    const out = run(2 ** (semi / 12));
    const f = pitchOf(out, 48000);
    assert.ok(Math.abs(f - expected) / expected < 0.03, `gemessen ${f.toFixed(1)} Hz`);
    let peak = 0;
    for (let i = 24000; i < 48000; i++) peak = Math.max(peak, Math.abs(out[i]));
    assert.ok(peak > 0.6 && peak <= 1.01, `Pegel ${peak}`);
  });
}

test('Grenzwerte und kaputte Eingaben', () => {
  const c = new PitchCore(44100);
  c.setRatio(NaN); assert.equal(c.ratio, 1);
  c.setRatio(100); assert.equal(c.ratio, 4);
  c.setRatio(0); assert.equal(c.ratio, 0.25);
  const l = new Float32Array(128); const r = new Float32Array(128);
  c.process([], [l, r], 128); // kein Eingang -> Stille, kein Absturz
  assert.ok(l.every((v) => v === 0));
});
