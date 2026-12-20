// Tonhöhen-Verschiebung ohne Tempoänderung (Delay-Line-Pitch-Shifter mit zwei
// überblendeten Leseköpfen). Diese Datei wird zweimal verwendet:
//  1) als AudioWorklet-Modul (registerProcessor ist dann vorhanden)
//  2) als normales <script> für den ScriptProcessor-Fallback (z.B. ohne HTTPS)
class PitchCore {
  constructor(sampleRate) {
    this.W = Math.max(256, Math.round(sampleRate * 0.05)); // Fensterlänge ~50 ms
    let size = 1;
    while (size < this.W * 2 + 8) size <<= 1;
    this.mask = size - 1;
    this.bufL = new Float32Array(size);
    this.bufR = new Float32Array(size);
    this.w = 0;
    this.phase = 0;
    this.ratio = 1;
    this.mix = 0; // 0 = unbearbeitet, 1 = verschoben (weich überblendet)
    this.smooth = 1 / (0.03 * sampleRate);
  }

  setRatio(r) {
    const n = Number(r);
    this.ratio = Number.isFinite(n) ? Math.min(4, Math.max(0.25, n)) : 1;
  }

  // inputs: Array von 0..2 Float32Arrays, outputs: Array von 1..2 Float32Arrays
  process(inputs, outputs, n) {
    const inL = inputs[0];
    const inR = inputs[1] || inputs[0];
    const outL = outputs[0];
    const outR = outputs[1] || null;
    const { bufL, bufR, mask, W } = this;
    const target = Math.abs(this.ratio - 1) < 1e-4 ? 0 : 1;
    const inc = (1 - this.ratio) / W;
    let { w, phase, mix } = this;
    const smooth = this.smooth;
    for (let i = 0; i < n; i++) {
      const xl = inL ? inL[i] : 0;
      const xr = inR ? inR[i] : xl;
      bufL[w] = xl;
      bufR[w] = xr;
      mix += (target - mix) * smooth;
      let ol = xl;
      let or = xr;
      if (mix > 1e-4) {
        phase += inc;
        if (phase >= 1) phase -= 1;
        else if (phase < 0) phase += 1;
        let p2 = phase + 0.5;
        if (p2 >= 1) p2 -= 1;
        const s = Math.sin(Math.PI * phase);
        const g1 = s * s;
        const g2 = 1 - g1;
        const r1 = w - phase * W - 1;
        const r2 = w - p2 * W - 1;
        const i1 = Math.floor(r1); const f1 = r1 - i1;
        const i2 = Math.floor(r2); const f2 = r2 - i2;
        const a1 = i1 & mask; const b1 = (i1 + 1) & mask;
        const a2 = i2 & mask; const b2 = (i2 + 1) & mask;
        const wl = (bufL[a1] + (bufL[b1] - bufL[a1]) * f1) * g1 + (bufL[a2] + (bufL[b2] - bufL[a2]) * f2) * g2;
        const wr = (bufR[a1] + (bufR[b1] - bufR[a1]) * f1) * g1 + (bufR[a2] + (bufR[b2] - bufR[a2]) * f2) * g2;
        ol = xl + (wl - xl) * mix;
        or = xr + (wr - xr) * mix;
      } else if (target === 0) {
        mix = 0;
      }
      outL[i] = ol;
      if (outR) outR[i] = or;
      w = (w + 1) & mask;
    }
    this.w = w;
    this.phase = phase;
    this.mix = mix;
  }
}

if (typeof registerProcessor === 'function') {
  class PitchShifterProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new PitchCore(sampleRate);
      this.alive = true;
      this.port.onmessage = (e) => {
        const d = e.data || {};
        if ('ratio' in d) this.core.setRatio(d.ratio);
        if (d.dispose) this.alive = false;
      };
    }

    process(inputs, outputs) {
      const input = inputs[0] || [];
      const output = outputs[0];
      if (output && output.length) this.core.process(input, output, output[0].length);
      return this.alive;
    }
  }
  registerProcessor('pitch-shifter', PitchShifterProcessor);
} else if (typeof window !== 'undefined') {
  window.PitchCore = PitchCore;
}
