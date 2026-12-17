/**
 * AudioCut Studio – gemeinsame Effekt-Engine
 * Wird vom Editor (Live + WAV-Export) und vom Player benutzt, damit alles gleich klingt.
 * Außerdem: Speichern/Laden der Editor-Einstellungen (localStorage), damit der Player
 * sie auf alle Titel anwenden kann.
 */
(() => {
  'use strict';

  const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const MAX_FADE_SEC = 30;
  const REVERB_SEC = 2.1;
  const DELAY_TIME = 0.28;
  const DELAY_FEEDBACK = 0.35;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  const WORKLET_CODE = `
    // Verschiebt die Tonhöhe, indem eine Verzögerungsleitung schneller/langsamer
    // gelesen wird. Läuft der Lesekopf aus dem Fenster, springt er an die
    // ähnlichste Stelle (Kreuzkorrelation) und blendet dorthin über.
    class PitchProcessor extends AudioWorkletProcessor {
      static get parameterDescriptors() {
        return [{ name: 'pitchFactor', defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: 'k-rate' }];
      }
      constructor() {
        super();
        this.size = 32768;
        this.mask = this.size - 1;
        this.rings = [new Float32Array(this.size), new Float32Array(this.size)];
        this.mono = new Float32Array(this.size);
        this.wp = 0;
        this.N = Math.round(0.011 * sampleRate);
        this.minJump = Math.round(0.020 * sampleRate);
        this.maxJump = Math.round(0.042 * sampleRate);
        this.maxFade = Math.round(0.010 * sampleRate);
        this.step = Math.max(1, Math.round(sampleRate / 12000));
        this.d = this.N + 16;
        this.d2 = 0;
        this.fadeLen = 0;
        this.fadePos = 0;
      }
      score(a, b, step) {
        const m = this.mono, mask = this.mask, n = this.N;
        let num = 0, e = 1e-9;
        for (let k = 0; k < n; k += step) {
          const y = m[(b + k) & mask];
          num += m[(a + k) & mask] * y;
          e += y * y;
        }
        return num / Math.sqrt(e);
      }
      findJump(dir) {
        const here = Math.round(this.wp - this.d) + this.size;
        const step = this.step;
        let best = this.minJump, bestScore = -Infinity;
        for (let j = this.minJump; j <= this.maxJump; j += step) {
          const s = this.score(here, here - dir * j, step);
          if (s > bestScore) { bestScore = s; best = j; }
        }
        const lo = Math.max(this.minJump, best - step), hi = Math.min(this.maxJump, best + step);
        bestScore = -Infinity;
        for (let j = lo; j <= hi; j++) {
          const s = this.score(here, here - dir * j, step);
          if (s > bestScore) { bestScore = s; best = j; }
        }
        return dir * best;
      }
      read(ring, d) {
        const pos = this.wp - d + this.size;
        const i = Math.floor(pos), t = pos - i, mask = this.mask;
        const a = ring[(i - 1) & mask], b = ring[i & mask], c = ring[(i + 1) & mask], e = ring[(i + 2) & mask];
        const c1 = 0.5 * (c - a);
        const c2 = a - 2.5 * b + 2 * c - 0.5 * e;
        const c3 = 0.5 * (e - a) + 1.5 * (b - c);
        return ((c3 * t + c2) * t + c1) * t + b;
      }
      process(inputs, outputs, parameters) {
        const inL = inputs[0][0], inR = inputs[0][1] || inL;
        const outL = outputs[0][0], outR = outputs[0][1] || null;
        const rL = this.rings[0], rR = this.rings[1];
        let f = parameters.pitchFactor[0];
        if (Math.abs(f - 1) < 0.0005) f = 1;

        for (let i = 0; i < outL.length; i++) {
          // Ohne Eingang Stille schreiben, damit kein alter Rest liegen bleibt
          const l = inL ? inL[i] : 0, r = inR ? inR[i] : 0;
          rL[this.wp] = l; rR[this.wp] = r; this.mono[this.wp] = l + r;

          if (this.fadeLen === 0 && f !== 1) {
            if (f > 1) {
              const x = Math.min(this.maxFade, Math.floor(0.9 * this.minJump / (f - 1)));
              if (this.d <= Math.max(this.N, (f - 1) * x) + 8) {
                this.d2 = this.d + this.findJump(1); this.fadeLen = x; this.fadePos = 0;
              }
            } else if (this.d >= this.N + this.maxJump + 8) {
              this.d2 = this.d + this.findJump(-1); this.fadeLen = this.maxFade; this.fadePos = 0;
            }
          }

          let l0 = this.read(rL, this.d), r0 = this.read(rR, this.d);
          if (this.fadeLen > 0) {
            const w = 0.5 - 0.5 * Math.cos(Math.PI * (this.fadePos + 1) / (this.fadeLen + 1));
            l0 += w * (this.read(rL, this.d2) - l0);
            r0 += w * (this.read(rR, this.d2) - r0);
            this.d2 = Math.max(3, this.d2 + 1 - f);
            if (++this.fadePos >= this.fadeLen) { this.d = this.d2 - 1 + f; this.fadeLen = 0; }
          }
          outL[i] = l0;
          if (outR) outR[i] = r0;
          this.d = Math.max(3, this.d + 1 - f);
          this.wp = (this.wp + 1) & this.mask;
        }
        return true;
      }
    }
    registerProcessor('audiocut-pitch', PitchProcessor);

    // Echter Spitzen-Limiter: schaut 5 ms voraus, der Pegel kann die Grenze nie überschreiten.
    class LimiterProcessor extends AudioWorkletProcessor {
      static get parameterDescriptors() {
        return [{ name: 'enabled', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' }];
      }
      constructor() {
        super();
        const W = this.W = Math.round(0.005 * sampleRate);
        this.ceiling = Math.pow(10, -0.5 / 20);
        this.release = 1 - Math.exp(-1 / (0.08 * sampleRate));
        this.delay = [new Float32Array(W), new Float32Array(W)];
        this.qVal = new Float64Array(W + 1);
        this.qIdx = new Float64Array(W + 1);
        this.head = 0; this.count = 0;
        this.envBuf = new Float64Array(W).fill(1);
        this.sum = W; this.env = 1; this.p = 0; this.n = 0;
      }
      process(inputs, outputs, parameters) {
        const inL = inputs[0][0], inR = inputs[0][1] || inL;
        const outL = outputs[0][0], outR = outputs[0][1] || null;
        const on = parameters.enabled[0] >= 0.5;
        const W = this.W, cap = W + 1, dL = this.delay[0], dR = this.delay[1];
        for (let i = 0; i < outL.length; i++) {
          const l = inL ? inL[i] : 0, r = inR ? inR[i] : 0;
          const peak = Math.max(Math.abs(l), Math.abs(r));
          const target = on && peak > this.ceiling ? this.ceiling / peak : 1;

          // Gleitendes Minimum über W Samples
          while (this.count && this.qVal[(this.head + this.count - 1) % cap] >= target) this.count--;
          const tail = (this.head + this.count) % cap;
          this.qVal[tail] = target; this.qIdx[tail] = this.n; this.count++;
          while (this.qIdx[this.head] <= this.n - W) { this.head = (this.head + 1) % cap; this.count--; }
          const held = this.qVal[this.head];

          this.env = held < this.env ? held : this.env + (held - this.env) * this.release;
          this.sum += this.env - this.envBuf[this.p];
          this.envBuf[this.p] = this.env;

          dL[this.p] = l; dR[this.p] = r;
          this.p++; this.n++;
          if (this.p === W) {
            this.p = 0;
            let s = 0; for (let k = 0; k < W; k++) s += this.envBuf[k];
            this.sum = s;
          }
          const g = this.sum / W;
          outL[i] = dL[this.p] * g;
          if (outR) outR[i] = dR[this.p] * g;
        }
        return true;
      }
    }
    registerProcessor('audiocut-limiter', LimiterProcessor);
  `;

  async function loadWorklets(ctx) {
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') return false;
    const url = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
    try {
      await ctx.audioWorklet.addModule(url);
      return true;
    } catch (e) {
      console.warn('AudioWorklet nicht verfügbar, vereinfachte Engine aktiv:', e);
      return false;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Feste Verzögerung der Worklets in Samples (wird beim Export abgeschnitten)
  function workletLatency(sampleRate) {
    return Math.round(0.011 * sampleRate) + 16 + Math.round(0.005 * sampleRate) - 1;
  }


  // Im getrennten Modus gleicht der Pitch-Shifter die Tonhöhenänderung des Tempos aus
  function pitchFactor(s) {
    if (s.pitchCoupled) return 1;
    return clamp(Math.pow(2, s.pitchSemitones / 12) / s.speedRate, 0.25, 4);
  }

  function createReverbImpulse(ctx, duration = REVERB_SEC, decay = 2.6) {
    const length = Math.floor(ctx.sampleRate * duration);
    const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
      }
    }
    return impulse;
  }

  function buildGraph(ctx, useWorklets, { withReverb = true, withDelay = true } = {}) {
    const n = {};
    // Explizit stereo: Mono landet auf beiden Kanälen, 5.1 wird sauber heruntergemischt
    const workletOptions = {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
      channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers'
    };

    n.input = ctx.createGain();
    n.input.channelCount = 2;
    n.input.channelCountMode = 'explicit';
    n.output = ctx.createGain();

    n.bypassGain = ctx.createGain();
    n.bypassGain.gain.value = 0;
    n.effectGain = ctx.createGain();
    n.fadeGain = ctx.createGain();

    n.pitch = useWorklets ? new AudioWorkletNode(ctx, 'audiocut-pitch', workletOptions) : ctx.createGain();

    n.macroBass = ctx.createBiquadFilter();
    n.macroBass.type = 'lowshelf';
    n.macroBass.frequency.value = 140;
    n.macroTreble = ctx.createBiquadFilter();
    n.macroTreble.type = 'highshelf';
    n.macroTreble.frequency.value = 4500;

    n.eqFilters = EQ_FREQUENCIES.map((freq, idx) => {
      const f = ctx.createBiquadFilter();
      f.type = idx === 0 ? 'lowshelf' : idx === EQ_FREQUENCIES.length - 1 ? 'highshelf' : 'peaking';
      if (f.type === 'peaking') f.Q.value = 1.4;
      f.frequency.value = Math.min(freq, ctx.sampleRate / 2 - 1);
      return f;
    });

    n.panner = ctx.createStereoPanner();
    n.boostGain = ctx.createGain();

    if (useWorklets) {
      n.limiter = new AudioWorkletNode(ctx, 'audiocut-limiter', workletOptions);
    } else {
      n.limiter = ctx.createDynamicsCompressor();
      n.limiter.knee.value = 0;
      n.limiter.attack.value = 0.002;
      n.limiter.release.value = 0.08;
    }

    // Original-Pfad (A/B-Vergleich)
    n.input.connect(n.bypassGain).connect(n.output);

    // Effekt-Pfad
    let last = n.input.connect(n.fadeGain).connect(n.pitch).connect(n.macroBass).connect(n.macroTreble);
    n.eqFilters.forEach(f => { last = last.connect(f); });
    last.connect(n.panner).connect(n.boostGain);

    if (withReverb) {
      n.convolver = ctx.createConvolver();
      n.convolver.buffer = createReverbImpulse(ctx);
      n.reverbGain = ctx.createGain();
      n.reverbGain.gain.value = 0;
      n.panner.connect(n.convolver).connect(n.reverbGain).connect(n.boostGain);
    }
    if (withDelay) {
      n.delay = ctx.createDelay(2);
      n.delay.delayTime.value = DELAY_TIME;
      n.delayFeedback = ctx.createGain();
      n.delayFeedback.gain.value = DELAY_FEEDBACK;
      n.delayGain = ctx.createGain();
      n.delayGain.gain.value = 0;
      n.panner.connect(n.delay);
      n.delay.connect(n.delayFeedback).connect(n.delay);
      n.delay.connect(n.delayGain).connect(n.boostGain);
    }

    n.boostGain.connect(n.limiter).connect(n.effectGain).connect(n.output);
    return n;
  }

  // smooth=true blendet klickfrei (live), smooth=false setzt sofort (Export)
  function applyGraphParams(n, ctx, s, { bypassed, smooth }) {
    const set = (param, value) => {
      if (smooth) param.setTargetAtTime(value, ctx.currentTime, 0.015);
      else param.value = value;
    };
    set(n.bypassGain.gain, bypassed ? 1 : 0);
    set(n.effectGain.gain, bypassed ? 0 : 1);
    set(n.boostGain.gain, s.volumePercent / 100);
    set(n.macroBass.gain, s.macroBass);
    set(n.macroTreble.gain, s.macroTreble);
    n.eqFilters.forEach((f, idx) => set(f.gain, s.eqGains[idx]));
    set(n.panner.pan, s.pan);
    if (n.reverbGain) set(n.reverbGain.gain, s.reverbWet * 1.35);
    if (n.delayGain) set(n.delayGain.gain, s.delayWet);

    if (n.pitch.parameters) {
      n.pitch.parameters.get('pitchFactor').value = bypassed ? 1 : pitchFactor(s);
    }
    if (n.limiter.parameters) {
      n.limiter.parameters.get('enabled').value = s.limiterEnabled ? 1 : 0;
    } else {
      n.limiter.ratio.value = s.limiterEnabled ? 20 : 1;
      n.limiter.threshold.value = s.limiterEnabled ? -1.5 : 0;
    }
  }

  // Lautstärkeverlauf der Fades. Die eingestellten Sekunden gelten für das Ergebnis,
  // deshalb werden sie mit der Rate in Quelldatei-Sekunden umgerechnet.
  function scheduleFades(param, s, when, position, rate, duration, active) {
    param.cancelScheduledValues(when);
    let fadeIn = active ? s.fadeInSec * rate : 0;
    let fadeOut = active ? s.fadeOutSec * rate : 0;
    const total = fadeIn + fadeOut;
    if (total > duration) {
      fadeIn *= duration / total;
      fadeOut *= duration / total;
    }
    const gainAt = p => {
      let g = 1;
      if (fadeIn > 0) g = Math.min(g, p / fadeIn);
      if (fadeOut > 0) g = Math.min(g, (duration - p) / fadeOut);
      return clamp(g, 0, 1);
    };
    param.setValueAtTime(gainAt(position), when);
    const points = [];
    if (fadeIn > 0) points.push(fadeIn);
    if (fadeOut > 0) points.push(duration - fadeOut, duration);
    points.forEach(p => {
      if (p > position) param.linearRampToValueAtTime(gainAt(p), when + (p - position) / rate);
    });
  }


  // -----------------------------------------------------------------------
  // Einstellungen teilen (Editor → Player)
  // -----------------------------------------------------------------------
  const SETTINGS_KEY = 'audiocut-settings';

  function defaultSettings() {
    return {
      volumePercent: 100, limiterEnabled: true,
      pitchSemitones: 0, speedRate: 1, pitchCoupled: true,
      macroBass: 0, macroTreble: 0, eqGains: new Array(10).fill(0), eqPreset: 'flat',
      pan: 0, reverbWet: 0, delayWet: 0, fadeInSec: 0, fadeOutSec: 0
    };
  }

  // Gespeicherte Werte prüfen und auf gültige Bereiche begrenzen
  function sanitize(raw) {
    const d = defaultSettings();
    if (!raw || typeof raw !== 'object') return d;
    const num = (v, lo, hi, dflt) => (typeof v === 'number' && isFinite(v) ? clamp(v, lo, hi) : dflt);
    const out = {
      volumePercent: num(raw.volumePercent, 0, 500, d.volumePercent),
      limiterEnabled: typeof raw.limiterEnabled === 'boolean' ? raw.limiterEnabled : d.limiterEnabled,
      pitchSemitones: num(raw.pitchSemitones, -12, 12, d.pitchSemitones),
      speedRate: num(raw.speedRate, 0.5, 2, d.speedRate),
      pitchCoupled: typeof raw.pitchCoupled === 'boolean' ? raw.pitchCoupled : d.pitchCoupled,
      macroBass: num(raw.macroBass, -15, 15, 0),
      macroTreble: num(raw.macroTreble, -15, 15, 0),
      eqGains: Array.isArray(raw.eqGains) && raw.eqGains.length === 10
        ? raw.eqGains.map(v => num(v, -15, 15, 0)) : d.eqGains,
      eqPreset: typeof raw.eqPreset === 'string' ? raw.eqPreset : d.eqPreset,
      pan: num(raw.pan, -1, 1, 0),
      reverbWet: num(raw.reverbWet, 0, 1, 0),
      delayWet: num(raw.delayWet, 0, 1, 0),
      fadeInSec: num(raw.fadeInSec, 0, MAX_FADE_SEC, 0),
      fadeOutSec: num(raw.fadeOutSec, 0, MAX_FADE_SEC, 0)
    };
    if (out.pitchCoupled) out.speedRate = Math.pow(2, out.pitchSemitones / 12);
    return out;
  }

  function loadSettings() {
    try { return sanitize(JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null')); }
    catch (e) { return defaultSettings(); }
  }

  function saveSettings(s) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(sanitize(s))); } catch (e) { /* Speicher gesperrt */ }
  }

  // Wird in ANDEREN Tabs ausgelöst, wenn sich die Einstellungen ändern
  function onSettingsChange(fn) {
    window.addEventListener('storage', e => { if (e.key === SETTINGS_KEY) fn(loadSettings()); });
  }

  // Weicht irgendetwas vom neutralen Klang ab?
  function isNeutral(s) {
    return s.volumePercent === 100 && s.pitchSemitones === 0 && s.speedRate === 1 &&
      s.macroBass === 0 && s.macroTreble === 0 && s.eqGains.every(g => g === 0) &&
      s.pan === 0 && s.reverbWet === 0 && s.delayWet === 0 && s.fadeInSec === 0 && s.fadeOutSec === 0;
  }

  window.AudioCutFX = {
    EQ_FREQUENCIES, MAX_FADE_SEC, REVERB_SEC, DELAY_TIME, DELAY_FEEDBACK,
    loadWorklets, workletLatency, buildGraph, applyGraphParams, scheduleFades, pitchFactor,
    defaultSettings, loadSettings, saveSettings, onSettingsChange, isNeutral
  };
})();
