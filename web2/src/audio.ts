type ModMode = "none" | "fm" | "ring";

export interface LinkageAudioOptions {
  // --- shared ---
  baseHz: number; // pitch for distance = 1
  stagger: number; // seconds between successive notes of one chord
  scaleOctaves: number; // pitch span between nearest and farthest
  maxDistance: number; // distances >= this clamp to the top of the range
  noteDuration: number; // seconds per drone voice
  volume: number; // 0..1 master
  higherWhenFarther: boolean;
  tone: number; // master lowpass (Hz): the "never harsh" safety net
  reverbMix: number; // 0..1 reverb return level

  // --- mode 0: water drops (granular) ---
  grainsPerNote: number; // drops spawned per distance
  maxGrains: number; // hard cap across a whole play() call
  grainSpread: number; // mean seconds between drops (exponential scatter)
  grainWindow: number; // max seconds a cloud may extend
  dropOctave: number; // octave shift applied to drops (+1 = brighter, more droplet-y)

  // --- mode 1: drone synth ---
  modMode: ModMode;
  modIndex: number;
  attack: number;
  release: number;
  sustain: number; // 0..1 of peak
  detuneCents: number; // supersaw spread
  filterQ: number; // lowpass resonance
}

const PENTATONIC = [0, 2, 4, 7, 9];
// scale-step offsets drops scatter around the base note (+5 = one octave up)
const STEP_JITTER = [0, 0, 0, 0, 1, -1, 2, 5, -5];
const FLOOR = 0.0001; // exponential ramps can't touch 0

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];
const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);

export class LinkageAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private dropBus: GainNode | null = null;
  private droneBus: GainNode | null = null;
  private reverbIn: GainNode | null = null;
  private delayIn: GainNode | null = null;
  private enabled = true;
  private mode: 0 | 1 = 0;
  private readonly opts: LinkageAudioOptions;

  constructor(opts: Partial<LinkageAudioOptions> = {}) {
    this.opts = {
      baseHz: 220,
      stagger: 0.1,
      scaleOctaves: 2,
      maxDistance: 12,
      noteDuration: 8,
      volume: 0.4,
      higherWhenFarther: true,
      tone: 8000,
      reverbMix: 0.5,

      grainsPerNote: 8,
      maxGrains: 96,
      grainSpread: 0.45,
      grainWindow: 3,
      dropOctave: 1,

      modMode: "fm",
      modIndex: 1.2,
      attack: 0.2,
      release: 3,
      sustain: 0.5,
      detuneCents: 9,
      filterQ: 2.5,
      ...opts,
    };
  }

  // ------------------------------------------------------------------ public

  unlock(): void {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.buildGraph();
    }
    if (this.ctx.state === "suspended") void this.ctx.resume();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  setMode(mode: 0 | 1) {
    this.mode = mode;
  }

  setVolume(v: number): void {
    this.opts.volume = v;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
  }

  play(distances: number[]) {
    if (this.mode === 0) this.playMode0(distances);
    else this.playMode1(distances);
  }

  // ------------------------------------------------------------ audio graph
  //
  //  dropBus  ─┬─────────────────────────┐
  //            ├─> reverbIn ─> convolver ─┤
  //            └─> delayIn ─> ping-pong ──┤
  //  droneBus ─┬─────────────────────────┤
  //            └─> reverbIn              ▼
  //                               master ─> lowpass ─> compressor ─> out

  private buildGraph(): void {
    const ctx = this.ctx!;
    const { volume, tone, reverbMix } = this.opts;

    // output chain: gain -> soft lowpass -> gentle compressor
    const master = ctx.createGain();
    master.gain.value = volume;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = tone;
    lp.Q.value = 0.4;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20;
    comp.knee.value = 24;
    comp.ratio.value = 3;
    comp.attack.value = 0.01;
    comp.release.value = 0.3;
    master.connect(lp).connect(comp).connect(ctx.destination);
    this.master = master;

    // reverb (synthesized impulse: dark, diffuse tail)
    const convolver = ctx.createConvolver();
    convolver.buffer = this.makeImpulse(3.5, 2.4);
    const reverbIn = ctx.createGain();
    const reverbOut = ctx.createGain();
    reverbOut.gain.value = reverbMix;
    reverbIn.connect(convolver).connect(reverbOut).connect(master);
    this.reverbIn = reverbIn;

    // ping-pong delay with darkening feedback, so repeats melt away
    const delayIn = ctx.createGain();
    const dl = ctx.createDelay(1);
    const dr = ctx.createDelay(1);
    dl.delayTime.value = 0.01;
    dr.delayTime.value = 0.07;
    const damp = ctx.createBiquadFilter();
    damp.type = "lowpass";
    damp.frequency.value = 2200;
    const fb = ctx.createGain();
    fb.gain.value = 0.38;
    delayIn.connect(dl);
    dl.connect(dr);
    dr.connect(damp).connect(fb).connect(dl);
    const panL = ctx.createStereoPanner();
    panL.pan.value = -0.7;
    const panR = ctx.createStereoPanner();
    panR.pan.value = 0.7;
    const delayOut = ctx.createGain();
    delayOut.gain.value = 0.6;
    dl.connect(panL).connect(delayOut);
    dr.connect(panR).connect(delayOut);
    delayOut.connect(master);
    delayOut.connect(reverbIn);
    this.delayIn = delayIn;

    // per-mode buses: (dry, reverb send, delay send)
    this.dropBus = this.makeBus(0.8, 0.55, 0.35);
    this.droneBus = this.makeBus(0.9, 0.5, 0.0);
  }

  private makeBus(dry: number, verb: number, delay: number): GainNode {
    const ctx = this.ctx!;
    const bus = ctx.createGain();
    const dryG = ctx.createGain();
    dryG.gain.value = dry;
    bus.connect(dryG).connect(this.master!);

    const v = ctx.createGain();
    v.gain.value = verb;
    bus.connect(v).connect(this.reverbIn!);

    if (delay > 0) {
      const d = ctx.createGain();
      d.gain.value = delay;
      bus.connect(d).connect(this.delayIn!);
    }
    return bus;
  }

  /** Stereo noise burst with an exponential decay that also gets darker over time. */
  private makeImpulse(seconds: number, decay: number): AudioBuffer {
    const ctx = this.ctx!;
    const rate = ctx.sampleRate;
    const len = Math.floor(rate * seconds);
    const buf = ctx.createBuffer(2, len, rate);
    const fadeIn = Math.floor(rate * 0.015);

    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const x = i / len;
        const a = 0.6 - 0.55 * Math.sqrt(x); // one-pole coefficient: bright early, dark late
        lp += (Math.random() * 2 - 1 - lp) * a;
        const env = Math.pow(1 - x, decay);
        const onset = i < fadeIn ? i / fadeIn : 1;
        data[i] = lp * env * onset * 1.5;
      }
    }
    return buf;
  }

  // -------------------------------------------------------- mode 0: droplets

  playMode0(distances: number[]): void {
    if (!this.enabled || !this.ctx || !this.master || distances.length === 0) return;

    const { grainsPerNote, maxGrains, grainSpread, grainWindow, stagger, dropOctave } = this.opts;
    const n = distances.length;
    const sorted = [...distances].sort((a, b) => a - b);
    const perNote = Math.max(1, Math.min(grainsPerNote, Math.floor(maxGrains / n)));
    const noteGain = 1 / Math.sqrt(n);
    const now = this.ctx.currentTime + 0.02;
    const octMul = Math.pow(2, dropOctave);

    sorted.forEach((d, i) => {
      const baseStep = this.distanceToStep(d);
      const t0 = now + i * stagger;

      for (let g = 0; g < perNote; g++) {
        // first drop lands exactly on the note; the rest rain down with exponential scatter
        const offset = g === 0 ? 0 : Math.min(-Math.log(1 - Math.random()) * grainSpread, grainWindow);
        const fade = Math.pow(1 - offset / (grainWindow + 0.001), 1.5);
        const step = g === 0 ? baseStep : baseStep + pick(STEP_JITTER);
        const level = noteGain * (g === 0 ? 1 : rand(0.25, 0.8)) * fade;
        this.drop(this.stepToHz(step) * octMul, t0 + offset, level);
      }
    });
  }

  /** One water-drop: a sine that chirps up into pitch, with a faint glassy partial. */
  private drop(freq: number, start: number, peak: number): void {
    const ctx = this.ctx!;
    const dur = rand(0.14, 0.4);
    const end = start + dur;

    // bubble chirp: begins flat, rises and settles on the scale note
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq * rand(0.68, 0.88), start);
    osc.frequency.exponentialRampToValueAtTime(freq, start + dur * 0.55);
    osc.detune.value = rand(-8, 8);

    const partial = ctx.createOscillator();
    partial.type = "sine";
    partial.frequency.setValueAtTime(freq * 2.01 * rand(0.7, 0.88), start);
    partial.frequency.exponentialRampToValueAtTime(freq * 2.01, start + dur * 0.4);
    const partialGain = ctx.createGain();
    partialGain.gain.value = 0.15;

    const env = ctx.createGain();
    env.gain.setValueAtTime(FLOOR, start);
    env.gain.linearRampToValueAtTime(peak * 0.55, start + 0.006);
    env.gain.exponentialRampToValueAtTime(FLOOR, end);

    const pan = ctx.createStereoPanner();
    pan.pan.value = rand(-0.85, 0.85);

    osc.connect(env);
    partial.connect(partialGain).connect(env);
    env.connect(pan).connect(this.dropBus!);

    osc.start(start);
    partial.start(start);
    osc.stop(end + 0.02);
    partial.stop(end + 0.02);
    osc.onended = () => {
      [osc, partial, partialGain, env, pan].forEach((n) => n.disconnect());
    };
  }

  // ------------------------------------------------------------ mode 1: drone

  playMode1(distances: number[]): void {
    if (!this.enabled || !this.ctx || !this.master || distances.length === 0) return;

    // one voice per distinct pitch; remember how "far" each is to drive brightness
    const byFreq = new Map<number, number>();
    for (const d of distances) byFreq.set(this.distanceToHz(d), this.norm(d));
    const freqs = [...byFreq.keys()].sort((a, b) => a - b);

    const perNoteGain = 1 / Math.sqrt(freqs.length);
    const now = this.ctx.currentTime + 0.02;

    freqs.forEach((freq, i) => {
      // modulator is tuned to a harmonic of the neighbouring note, so voices interact musically
      const neighbor = freqs.length > 1 ? freqs[(i + 1) % freqs.length] : null;
      const pan = freqs.length > 1 ? -0.6 + (1.2 * i) / (freqs.length - 1) : 0;
      this.voice(freq, neighbor, byFreq.get(freq)!, now + i * this.opts.stagger, perNoteGain, pan);
    });
  }

  private harmonicMod(carrier: number, other: number | null): number {
    if (other === null) return carrier; // lone note: classic 1:1 ratio
    const r = other / carrier;
    // snap to nearest integer ratio (or 1/integer), capped so FM never gets spiky
    const snapped = r >= 1 ? Math.max(1, Math.round(r)) : 1 / Math.max(1, Math.round(1 / r));
    return carrier * clamp(snapped, 0.25, 4);
  }

  private voice(
    freq: number,
    neighbor: number | null,
    brightness: number,
    start: number,
    peak: number,
    panPos: number,
  ): void {
    const ctx = this.ctx!;
    const { noteDuration, modMode, modIndex, attack, release, sustain, detuneCents, filterQ } = this.opts;
    const end = start + noteDuration;
    const stopAt = end + 0.05;

    const a = Math.min(attack, noteDuration * 0.5);
    const r = Math.min(release, noteDuration - a);
    const releaseStart = end - r;
    const voicePeak = Math.max(peak * 0.7, FLOOR);
    const sustainLevel = Math.max(voicePeak * sustain, FLOOR);

    const oscs: OscillatorNode[] = [];
    const nodes: AudioNode[] = [];
    const track = <T extends AudioNode>(n: T): T => {
      nodes.push(n);
      return n;
    };

    // amplitude envelope: slow swell -> settle -> long release
    const env = track(ctx.createGain());
    env.gain.setValueAtTime(FLOOR, start);
    env.gain.exponentialRampToValueAtTime(voicePeak, start + a);
    env.gain.exponentialRampToValueAtTime(sustainLevel, Math.max(releaseStart, start + a + 0.01));
    env.gain.exponentialRampToValueAtTime(FLOOR, end);

    // stereo position with slow drift
    const panner = track(ctx.createStereoPanner());
    panner.pan.value = panPos;
    const panLfo = ctx.createOscillator();
    panLfo.frequency.value = rand(0.03, 0.1);
    const panDepth = track(ctx.createGain());
    panDepth.gain.value = 0.25;
    panLfo.connect(panDepth).connect(panner.pan);
    oscs.push(panLfo);

    env.connect(panner).connect(this.droneBus!);

    // ---- body: detuned saws + triangle + sub, into a moving resonant lowpass
    const body = track(ctx.createGain());
    body.gain.value = 0.5;

    const filter = track(ctx.createBiquadFilter());
    filter.type = "lowpass";
    filter.Q.value = filterQ;
    const open = clamp(freq * (2 + 5 * brightness), 250, 5000);
    filter.frequency.setValueAtTime(open * 0.25, start);
    filter.frequency.exponentialRampToValueAtTime(open, start + a * 1.2); // opens as it swells
    filter.frequency.exponentialRampToValueAtTime(open * 0.45, end); // then slowly closes
    body.connect(filter).connect(env);

    // slow cutoff wobble
    const cutoffLfo = ctx.createOscillator();
    cutoffLfo.frequency.value = rand(0.05, 0.18);
    const cutoffDepth = track(ctx.createGain());
    cutoffDepth.gain.value = open * 0.3;
    cutoffLfo.connect(cutoffDepth).connect(filter.frequency);
    oscs.push(cutoffLfo);

    // very slow pitch drift shared by the body oscillators
    const driftLfo = ctx.createOscillator();
    driftLfo.frequency.value = rand(0.08, 0.25);
    const driftDepth = track(ctx.createGain());
    driftDepth.gain.value = 7; // cents
    driftLfo.connect(driftDepth);
    oscs.push(driftLfo);

    const addOsc = (type: OscillatorType, f: number, cents: number, level: number) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = f;
      o.detune.value = cents + rand(-2, 2);
      driftDepth.connect(o.detune);
      const g = track(ctx.createGain());
      g.gain.value = level;
      o.connect(g).connect(body);
      oscs.push(o);
    };
    addOsc("sawtooth", freq, -detuneCents, 0.3);
    addOsc("sawtooth", freq, detuneCents, 0.3);
    addOsc("triangle", freq, 0, 0.5);
    addOsc("sine", freq / 2, 0, 0.35);

    // ---- modulated shimmer layer (octave up), blooms in over the note
    if (modMode !== "none") {
      const carrierFreq = freq * 2;
      const modFreq = this.harmonicMod(carrierFreq, neighbor !== null ? neighbor * 2 : null);

      const carrier = ctx.createOscillator();
      carrier.type = "sine";
      carrier.frequency.value = carrierFreq;
      oscs.push(carrier);

      const mod = ctx.createOscillator();
      mod.type = "sine";
      mod.frequency.value = modFreq;
      mod.detune.value = (Math.random() - 0.5) * 12; // ±6 cents -> slow beating
      oscs.push(mod);

      const layer = track(ctx.createGain());
      layer.gain.setValueAtTime(FLOOR, start);
      layer.gain.exponentialRampToValueAtTime(0.4, start + noteDuration * 0.6);

      const layerLp = track(ctx.createBiquadFilter());
      layerLp.type = "lowpass";
      layerLp.frequency.value = Math.min(freq * 6, 4000);
      layer.connect(layerLp).connect(env);

      if (modMode === "fm") {
        // timbre starts clangy and mellows as the note decays
        const depth = track(ctx.createGain());
        const deviation = modFreq * modIndex;
        depth.gain.setValueAtTime(deviation, start);
        depth.gain.exponentialRampToValueAtTime(deviation * 0.05, end);
        mod.connect(depth).connect(carrier.frequency);
        carrier.connect(layer);
      } else {
        // ring mod, blended with dry so it shimmers instead of vanishing
        const ring = track(ctx.createGain());
        ring.gain.value = 0;
        const modAmp = track(ctx.createGain());
        modAmp.gain.value = clamp(modIndex / 3, 0, 1);
        mod.connect(modAmp).connect(ring.gain);
        const wet = track(ctx.createGain());
        wet.gain.value = 0.6;
        const dry = track(ctx.createGain());
        dry.gain.value = 0.4;
        carrier.connect(ring).connect(wet).connect(layer);
        carrier.connect(dry).connect(layer);
      }
    }

    for (const o of oscs) {
      o.start(start);
      o.stop(stopAt);
    }
    oscs[0].onended = () => {
      oscs.forEach((o) => o.disconnect());
      nodes.forEach((n) => n.disconnect());
    };
  }

  // ---------------------------------------------------------- pitch mapping

  private norm(distance: number): number {
    const { maxDistance, higherWhenFarther } = this.opts;
    const t = clamp((distance - 1) / (maxDistance - 1), 0, 1);
    return higherWhenFarther ? t : 1 - t;
  }

  /** distance -> index on the pentatonic ladder (0 = baseHz). */
  private distanceToStep(distance: number): number {
    const steps = this.opts.scaleOctaves * PENTATONIC.length;
    return Math.round(this.norm(distance) * steps);
  }

  private stepToHz(step: number): number {
    const n = PENTATONIC.length;
    const octave = Math.floor(step / n);
    const degree = ((step % n) + n) % n;
    const semitones = 12 * octave + PENTATONIC[degree];
    return this.opts.baseHz * Math.pow(2, semitones / 12);
  }

  private distanceToHz(distance: number): number {
    return this.stepToHz(this.distanceToStep(distance));
  }
}
