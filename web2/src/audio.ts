type ModMode = "none" | "fm" | "ring";

export type LinkageMode = 0 | 1 | 2 | 3 | 4;

export interface LinkageAudioOptions {
  baseHz: number; // pitch for distance = 1
  stagger: number; // seconds between successive notes of one chord
  scaleOctaves: number; // pitch span between nearest and farthest
  maxDistance: number; // distances >= this clamp to the top of the range
  noteDuration: number; // seconds the drone timbre takes to evolve (swell -> settle); it then HOLDS until released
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
  release: number; // seconds before the end of the settle phase where the envelope reaches sustain
  fadeOut: number; // seconds a held note takes to fade away once it is released (next hover / autoplay step)
  sustain: number; // 0..1 of peak
  detuneCents: number; // supersaw spread
  filterQ: number; // lowpass resonance

  // --- shared by the "phrase" modes 2-4 ---
  phraseSeconds: number; // a whole phrase is time-scaled to fit within this

  // --- mode 2: whale song ---
  callOctave: number; // octave shift of the calls (-1 = deep, oceanic)
  callGlide: number; // 0..1 how far each call glides toward the next one's pitch
  callVibrato: number; // peak vibrato depth in cents
  clickLevel: number; // 0..1 echolocation clicks at the start of each call (0 = off)

  // --- mode 3: chitter ---
  chitterOctave: number; // octave shift of the chirps (+2 = bird / insect register)
  pulseRate: number; // base chirps per second inside a trill
  maxPulses: number; // hard cap on chirps per play() call
  chirpDuration: number; // seconds per chirp (shortens inside fast trills)
  chitterIndex: number; // FM depth

  // --- mode 4: voices ---
  voiceOctave: number; // octave shift of the voice
  formantShift: number; // >1 = smaller creature / brighter, <1 = bigger creature / darker
  voiceVibrato: number; // vibrato depth in cents
  consonantLevel: number; // 0..1 noise "consonant" at each syllable onset
}

/** One pitch-bucket of the data: all distances that land on the same scale step. */
interface Group {
  step: number; // index on the pentatonic ladder
  hz: number; // pitch of that step
  count: number; // how many distances fell here
  norm: number; // mean pitch-position 0..1 (respects higherWhenFarther)
  prox: number; // mean proximity 0..1 (1 = nearest, independent of pitch direction)
}

const PENTATONIC = [0, 2, 4, 7, 9];
// scale-step offsets drops scatter around the base note (+5 = one octave up)
const STEP_JITTER = [0, 0, 0, 0, 1, -1, 2, 5, -5];
const FLOOR = 0.0001; // exponential ramps can't touch 0

// Formant centres (F1, F2, F3 in Hz), ordered so the vowel gets brighter with `norm`:
// u -> o -> a -> e -> i. Distance literally "opens and brightens" the mouth.
const VOWELS: number[][] = [
  [300, 870, 2240], // u
  [450, 800, 2830], // o
  [800, 1150, 2800], // a
  [500, 1700, 2600], // e
  [270, 2290, 3010], // i
];

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];
const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);

/** Small deterministic PRNG: same data -> same micro-variation, every time. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class LinkageAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private dropBus: GainNode | null = null;
  private droneBus: GainNode | null = null;
  private callBus: GainNode | null = null;
  private chitterBus: GainNode | null = null;
  private voiceBus: GainNode | null = null;
  private reverbIn: GainNode | null = null;
  private delayIn: GainNode | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private enabled = true;
  private mode: LinkageMode = 0;
  private readonly opts: LinkageAudioOptions;

  /** Release callbacks for every sustained (held) voice currently sounding. */
  private held: Array<() => void> = [];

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
      fadeOut: 1.2,
      sustain: 0.5,
      detuneCents: 9,
      filterQ: 2.5,

      phraseSeconds: 4,

      callOctave: -1,
      callGlide: 0.7,
      callVibrato: 22,
      clickLevel: 0.35,

      chitterOctave: 2,
      pulseRate: 16,
      maxPulses: 64,
      chirpDuration: 0.09,
      chitterIndex: 1.6,

      voiceOctave: 0,
      formantShift: 1.15,
      voiceVibrato: 14,
      consonantLevel: 0.35,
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
    if (!enabled) this.releaseAll();
  }

  setMode(mode: LinkageMode) {
    this.releaseAll();
    this.mode = mode;
  }

  setVolume(v: number): void {
    this.opts.volume = v;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
  }

  /** Start fading out every sustained voice (the "release" phase). Safe to call any time. */
  releaseAll(): void {
    const releases = this.held;
    this.held = [];
    releases.forEach((fn) => fn());
  }

  play(distances: number[]) {
    this.releaseAll(); // the previous note starts fading the moment a new one is triggered
    switch (this.mode) {
      case 0:
        return this.playMode0(distances);
      case 1:
        return this.playMode1(distances);
      case 2:
        return this.playMode2(distances);
      case 3:
        return this.playMode3(distances);
      case 4:
        return this.playMode4(distances);
    }
  }

  // ------------------------------------------------------------ audio graph
  //
  //  dropBus    ─┬─────────────────────────┐
  //              ├─> reverbIn ─> convolver ─┤
  //              └─> delayIn ─> ping-pong ──┤
  //  droneBus   ─┬─────────────────────────┤
  //              └─> reverbIn              │
  //  callBus    ─ dry + big reverb + a little delay (underwater)
  //  chitterBus ─ dry + short reverb + lots of ping-pong (a swarm in a cave)
  //  voiceBus   ─ dry + medium reverb + a little delay
  //                                         ▼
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
    this.callBus = this.makeBus(0.65, 0.8, 0.15);
    this.chitterBus = this.makeBus(0.8, 0.3, 0.5);
    this.voiceBus = this.makeBus(0.85, 0.5, 0.2);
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

  /**
   * A sustained drone voice. It swells and settles over `noteDuration`, then HOLDS
   * indefinitely. It is only faded out by releaseAll() (called by the next play(),
   * by the panel when autoplay stops, etc.).
   */
  private voice(
    freq: number,
    neighbor: number | null,
    brightness: number,
    start: number,
    peak: number,
    panPos: number,
  ): void {
    const ctx = this.ctx!;
    const { noteDuration, modMode, modIndex, attack, release, sustain, detuneCents, filterQ, fadeOut } = this.opts;
    // noteDuration is only how long the timbre takes to evolve; after that it holds
    const settleEnd = start + noteDuration;

    const a = Math.min(attack, noteDuration * 0.5);
    const settleAt = start + Math.max(noteDuration - release, a + 0.01);
    const voicePeak = Math.max(peak * 0.7, FLOOR);
    const sustainLevel = Math.max(voicePeak * sustain, FLOOR);

    const oscs: OscillatorNode[] = [];
    const nodes: AudioNode[] = [];
    const track = <T extends AudioNode>(n: T): T => {
      nodes.push(n);
      return n;
    };

    // amplitude envelope: slow swell -> settle -> HOLD (no scheduled release)
    const env = track(ctx.createGain());
    env.gain.setValueAtTime(FLOOR, start);
    env.gain.exponentialRampToValueAtTime(voicePeak, start + a);
    env.gain.exponentialRampToValueAtTime(sustainLevel, settleAt);

    // release stage: unity until the note is released
    const relGain = track(ctx.createGain());
    relGain.gain.value = 1;

    // stereo position with slow drift
    const panner = track(ctx.createStereoPanner());
    panner.pan.value = panPos;
    const panLfo = ctx.createOscillator();
    panLfo.frequency.value = rand(0.03, 0.1);
    const panDepth = track(ctx.createGain());
    panDepth.gain.value = 0.25;
    panLfo.connect(panDepth).connect(panner.pan);
    oscs.push(panLfo);

    env.connect(relGain).connect(panner).connect(this.droneBus!);

    // ---- body: detuned saws + triangle + sub, into a moving resonant lowpass
    const body = track(ctx.createGain());
    body.gain.value = 0.5;

    const filter = track(ctx.createBiquadFilter());
    filter.type = "lowpass";
    filter.Q.value = filterQ;
    const open = clamp(freq * (2 + 5 * brightness), 250, 5000);
    filter.frequency.setValueAtTime(open * 0.25, start);
    filter.frequency.exponentialRampToValueAtTime(open, start + a * 1.2); // opens as it swells
    filter.frequency.exponentialRampToValueAtTime(open * 0.45, settleEnd); // then slowly closes and holds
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
        // timbre starts clangy and mellows as the note settles
        const depth = track(ctx.createGain());
        const deviation = modFreq * modIndex;
        depth.gain.setValueAtTime(deviation, start);
        depth.gain.exponentialRampToValueAtTime(deviation * 0.05, settleEnd);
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

    // start everything; no stop() until released
    for (const o of oscs) o.start(start);

    this.held.push(() => {
      const t = ctx.currentTime;
      const g = relGain.gain;
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      g.setTargetAtTime(0, t, fadeOut / 6); // ~99.7% faded after `fadeOut` seconds
      const stopAt = Math.max(t, start) + fadeOut + 0.1;
      oscs.forEach((o) => o.stop(stopAt));
    });

    oscs[0].onended = () => {
      oscs.forEach((o) => o.disconnect());
      nodes.forEach((n) => n.disconnect());
    };
  }

  // ======================================================================
  //  PHRASE MODES (2-4): the data is "read" as a sentence, nearest -> farthest.
  //
  //  Shared mapping, so all three creatures speak the same data language:
  //    distance            -> pitch (same pentatonic ladder as modes 0/1)
  //    how many links share a pitch -> how long / how insistent that syllable is
  //    jump to the next pitch      -> size of the glide, and the pause before it
  //    neighbouring pitches        -> timbre relationship (FM ratio / vowel morph)
  //    last syllable               -> always falls, like the end of a sentence
  //
  //  The only randomness is a few cents of detune, seeded from the data itself,
  //  so the same input always produces the same utterance.
  // ======================================================================

  // --------------------------------------------------- mode 2: whale song
  playMode2(distances: number[]): void {
    if (!this.enabled || !this.ctx || !this.master || !this.dropBus || distances.length === 0) return;

    const now = this.ctx.currentTime + 0.02;
    const count = distances.length;
    let cursor = now;
    const level = 0.58 / Math.sqrt(count);

    distances.forEach((distance, i) => {
      const next = distances[i + 1] ?? distance;
      const delta = next - distance;
      const step = this.distanceToStep(distance);
      const freq = this.distanceToHz(distance);
      const brightness = this.norm(distance);
      const pan = count > 1 ? -0.85 + (1.7 * i) / (count - 1) : 0;
      const pulseCount = 1 + (Math.abs(step) % 3);
      const packetDuration = clamp(0.075 + brightness * 0.045, 0.075, 0.12);

      for (let pulse = 0; pulse < pulseCount; pulse++) {
        const pulseStart = cursor + pulse * (packetDuration * 0.72);
        this.signalPulse(
          freq * (pulse === 0 ? 1 : 1 + pulse * 0.015),
          delta >= 0 ? 1 : -1,
          packetDuration,
          level / Math.sqrt(pulseCount),
          pan,
          pulseStart,
          brightness,
        );
      }

      const dataGap = clamp(Math.abs(delta) * 0.018, 0, 0.22);
      cursor += clamp(this.opts.stagger * 1.5 + dataGap, 0.09, 0.42);
    });
  }

  private signalPulse(
    freq: number,
    direction: number,
    duration: number,
    peak: number,
    panPosition: number,
    start: number,
    brightness: number,
  ): void {
    const ctx = this.ctx!;
    const end = start + duration;
    const carrier = ctx.createOscillator();
    carrier.type = "sine";
    carrier.frequency.setValueAtTime(freq * (direction > 0 ? 1.18 : 0.84), start);
    carrier.frequency.exponentialRampToValueAtTime(freq, start + duration * 0.72);

    const overtone = ctx.createOscillator();
    overtone.type = "sine";
    overtone.frequency.setValueAtTime(freq * 2.76, start);
    overtone.frequency.exponentialRampToValueAtTime(freq * 2.5, end);

    const overtoneGain = ctx.createGain();
    overtoneGain.gain.value = 0.16 + brightness * 0.08;

    const envelope = ctx.createGain();
    envelope.gain.setValueAtTime(FLOOR, start);
    envelope.gain.linearRampToValueAtTime(peak, start + 0.004);
    envelope.gain.exponentialRampToValueAtTime(FLOOR, end);

    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(panPosition, start);

    carrier.connect(envelope);
    overtone.connect(overtoneGain).connect(envelope);
    envelope.connect(panner).connect(this.dropBus!);

    carrier.start(start);
    overtone.start(start);
    carrier.stop(end + 0.02);
    overtone.stop(end + 0.02);
    carrier.onended = () => {
      carrier.disconnect();
      overtone.disconnect();
      overtoneGain.disconnect();
      envelope.disconnect();
      panner.disconnect();
    };
  }

  // ------------------------------------------------------- mode 3: chitter

  playMode3(distances: number[]): void {
    if (!this.ready(distances)) return;

    const { chitterOctave, pulseRate, maxPulses, chirpDuration, chitterIndex } = this.opts;
    const groups = this.analyze(distances);
    const n = groups.length;
    const octMul = Math.pow(2, chitterOctave);
    const now = this.ctx!.currentTime + 0.02;

    // each link on a pitch is one chirp; a pitch with several links becomes a trill
    const total = groups.reduce((s, g) => s + g.count, 0);
    const cap = total > maxPulses ? maxPulses / total : 1;
    const pulses = groups.map((g) => Math.max(1, Math.floor(g.count * cap)));
    // farther = faster trill
    const intervals = groups.map((g) => 1 / (pulseRate * (0.75 + 0.75 * g.norm)));
    const chirpDurs = groups.map((_, i) =>
      pulses[i] > 1 ? Math.min(chirpDuration, intervals[i] * 0.85) : chirpDuration,
    );
    const sylDurs = groups.map((_, i) => (pulses[i] - 1) * intervals[i] + chirpDurs[i]);
    const gaps = groups.map((g, i) => (i < n - 1 ? 0.05 + 0.2 * Math.abs(groups[i + 1].norm - g.norm) : 0));
    const { starts, k } = this.layoutPhrase(sylDurs, gaps, 0);

    groups.forEach((g, i) => {
      const next = groups[i + 1];
      const prev = groups[i - 1];
      const neighbor = next ?? prev ?? null;
      const f = g.hz * octMul;
      const nextF = next ? next.hz * octMul : f;

      // chirp direction follows the data: rising toward a farther neighbour, falling toward a nearer one,
      // and the last syllable always falls. Bigger jumps in the data -> wider sweeps.
      const dir = next ? Math.sign(next.norm - g.norm) || 1 : -1;
      const semis = next ? 3 + 9 * Math.abs(next.norm - g.norm) : 5;
      const half = Math.pow(2, semis / 24);

      // FM ratio snaps to a harmonic of the neighbouring pitch, same idea as mode 1
      const ratio = clamp(this.harmonicMod(f, neighbor ? neighbor.hz * octMul : null) / f, 0.5, 3);
      const index = chitterIndex * (0.5 + g.norm); // farther = brighter / more metallic
      const basePan = n > 1 ? -0.6 + (1.2 * i) / (n - 1) : 0;

      for (let p = 0; p < pulses[i]; p++) {
        // trills lean toward the next pitch as they go
        const fc = f * Math.pow(nextF / f, (0.4 * p) / pulses[i]);
        const t = now + starts[i] + p * intervals[i] * k;
        const level = 0.45 * (1 - (0.4 * p) / pulses[i]);
        const pan = clamp(basePan + (p % 2 ? 0.12 : -0.12), -0.9, 0.9);
        const f0 = dir > 0 ? fc / half : fc * half;
        const f1 = dir > 0 ? fc * half : fc / half;
        this.chirp(f0, f1, t, chirpDurs[i] * k, level, pan, ratio, index);
      }
    });
  }

  /** One FM chirp: carrier sweeps f0 -> f1 while the modulation depth collapses (clang -> sine). */
  private chirp(
    f0: number,
    f1: number,
    start: number,
    dur: number,
    peak: number,
    pan: number,
    ratio: number,
    index: number,
  ): void {
    const ctx = this.ctx!;
    const end = start + dur;
    const sweepEnd = start + dur * 0.85;

    const carrier = ctx.createOscillator();
    carrier.type = "sine";
    carrier.frequency.setValueAtTime(f0, start);
    carrier.frequency.exponentialRampToValueAtTime(f1, sweepEnd);

    const mod = ctx.createOscillator();
    mod.type = "sine";
    mod.frequency.setValueAtTime(f0 * ratio, start);
    mod.frequency.exponentialRampToValueAtTime(f1 * ratio, sweepEnd);

    const depth = ctx.createGain();
    const deviation = ((f0 + f1) / 2) * ratio * index;
    depth.gain.setValueAtTime(deviation, start);
    depth.gain.exponentialRampToValueAtTime(deviation * 0.05, end);
    mod.connect(depth).connect(carrier.frequency);

    const env = ctx.createGain();
    env.gain.setValueAtTime(FLOOR, start);
    env.gain.linearRampToValueAtTime(peak, start + Math.min(0.004, dur * 0.2));
    env.gain.exponentialRampToValueAtTime(FLOOR, end);

    const panner = ctx.createStereoPanner();
    panner.pan.value = pan;

    carrier.connect(env).connect(panner).connect(this.chitterBus!);
    carrier.start(start);
    mod.start(start);
    carrier.stop(end + 0.02);
    mod.stop(end + 0.02);
    carrier.onended = () => [carrier, mod, depth, env, panner].forEach((n) => n.disconnect());
  }

  // -------------------------------------------------------- mode 4: voices

  playMode4(distances: number[]): void {
    if (!this.ready(distances)) return;

    const { voiceOctave } = this.opts;
    const groups = this.analyze(distances);
    const n = groups.length;
    const rng = this.seeded(distances);
    const octMul = Math.pow(2, voiceOctave);
    const maxCount = Math.max(...groups.map((g) => g.count));
    const now = this.ctx!.currentTime + 0.02;

    // more links on a pitch -> a longer syllable
    const durs = groups.map((g) => 0.35 + 0.18 * Math.min(g.count - 1, 3));
    const gaps = groups.map((g, i) => (i < n - 1 ? 0.03 + 0.1 * Math.abs(groups[i + 1].norm - g.norm) : 0));
    const { starts, durs: d } = this.layoutPhrase(durs, gaps, 0.15);

    groups.forEach((g, i) => {
      const next = groups[i + 1];
      const f = g.hz * octMul;
      // speech-like intonation: glide halfway toward the next pitch, final syllable falls
      const fEnd = next ? f * Math.sqrt((next.hz * octMul) / f) : f * 0.9;
      // the mouth morphs from this vowel toward the next (a diphthong); the last one closes slightly
      const posB = next ? next.norm : clamp(g.norm - 0.2, 0, 1);
      const pan = n > 1 ? -0.6 + (1.2 * i) / (n - 1) : 0;
      const level = 0.5 * (0.7 + 0.3 * (g.count / maxCount));

      this.voiceSyllable({
        f,
        fEnd,
        posA: g.norm,
        posB,
        start: now + starts[i],
        dur: d[i],
        level,
        pan,
        hissHz: 1500 + 5000 * g.norm, // farther = sharper consonant (f/h ... s/ts)
        rng,
      });
    });
  }

  private vowel(pos: number): number[] {
    const { formantShift } = this.opts;
    const x = clamp(pos, 0, 1) * (VOWELS.length - 1);
    const i = Math.min(Math.floor(x), VOWELS.length - 2);
    const t = x - i;
    return VOWELS[i].map((f, k) => (f + (VOWELS[i + 1][k] - f) * t) * formantShift);
  }

  private voiceSyllable(a: {
    f: number;
    fEnd: number;
    posA: number;
    posB: number;
    start: number;
    dur: number;
    level: number;
    pan: number;
    hissHz: number;
    rng: () => number;
  }): void {
    const ctx = this.ctx!;
    const { voiceVibrato, consonantLevel } = this.opts;
    const { f, fEnd, start, dur, level, pan, rng } = a;
    const end = start + dur;
    const stopAt = end + 0.05;

    const oscs: OscillatorNode[] = [];
    const nodes: AudioNode[] = [];
    const sources: AudioScheduledSourceNode[] = [];
    const track = <T extends AudioNode>(n: T): T => {
      nodes.push(n);
      return n;
    };

    const att = Math.min(0.05, dur * 0.2);
    const env = track(ctx.createGain());
    env.gain.setValueAtTime(FLOOR, start);
    env.gain.exponentialRampToValueAtTime(level, start + att);
    env.gain.exponentialRampToValueAtTime(level * 0.8, start + dur * 0.75);
    env.gain.exponentialRampToValueAtTime(FLOOR, end);

    const panner = track(ctx.createStereoPanner());
    panner.pan.value = pan;
    env.connect(panner).connect(this.voiceBus!);

    // vocal tract: three parallel bandpass resonators whose centres slide vowel A -> vowel B
    const tract = track(ctx.createGain());
    tract.connect(env);
    const src = track(ctx.createGain());
    src.gain.value = 0.5;

    const fa = this.vowel(a.posA);
    const fb = this.vowel(a.posB);
    const Q = [7, 9, 11];
    const G = [1, 0.7, 0.4];
    for (let k = 0; k < 3; k++) {
      const bp = track(ctx.createBiquadFilter());
      bp.type = "bandpass";
      bp.Q.value = Q[k];
      bp.frequency.setValueAtTime(fa[k], start);
      bp.frequency.exponentialRampToValueAtTime(fb[k], start + dur * 0.7);
      const gk = track(ctx.createGain());
      gk.gain.value = G[k];
      src.connect(bp).connect(gk).connect(tract);
    }

    // glottal source: a detuned saw pair with delayed vibrato
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 5.5;
    const vib = track(ctx.createGain());
    vib.gain.setValueAtTime(0, start);
    vib.gain.linearRampToValueAtTime(voiceVibrato, start + dur * 0.6);
    lfo.connect(vib);
    oscs.push(lfo);

    for (const cents of [-6, 6]) {
      const o = ctx.createOscillator();
      o.type = "sawtooth";
      this.contour(o.frequency, 1, start, dur, f, fEnd, 0.97);
      o.detune.value = cents + (rng() - 0.5) * 4;
      vib.connect(o.detune);
      o.connect(src);
      oscs.push(o);
    }

    // a little breath through the same tract keeps it alive and slightly alien
    const breath = ctx.createBufferSource();
    breath.buffer = this.noise();
    breath.loop = true;
    const breathGain = track(ctx.createGain());
    breathGain.gain.value = 0.05;
    breath.connect(breathGain).connect(src);
    sources.push(breath);

    // consonant: a short band-passed noise burst on the syllable onset
    if (consonantLevel > 0) {
      const hiss = ctx.createBufferSource();
      hiss.buffer = this.noise();
      const hbp = track(ctx.createBiquadFilter());
      hbp.type = "bandpass";
      hbp.frequency.value = a.hissHz;
      hbp.Q.value = 2.5;
      const hg = track(ctx.createGain());
      const peak = Math.max(level * consonantLevel * 2, FLOOR);
      hg.gain.setValueAtTime(FLOOR, start);
      hg.gain.linearRampToValueAtTime(peak, start + 0.006);
      hg.gain.exponentialRampToValueAtTime(FLOOR, start + 0.006 + Math.min(0.06, dur * 0.3));
      hiss.connect(hbp).connect(hg).connect(panner);
      hiss.start(start, (start * 0.37) % 0.8, 0.1);
      sources.push(hiss);
    }

    for (const o of oscs) {
      o.start(start);
      o.stop(stopAt);
    }
    breath.start(start);
    breath.stop(stopAt);
    oscs[0].onended = () => {
      oscs.forEach((o) => o.disconnect());
      sources.forEach((s) => s.disconnect());
      nodes.forEach((n) => n.disconnect());
    };
  }

  // ------------------------------------------------- phrase-mode utilities

  private ready(distances: number[]): boolean {
    return this.enabled && !!this.ctx && !!this.master && distances.length > 0;
  }

  /** Bucket distances by scale step; read them nearest -> farthest. */
  private analyze(distances: number[]): Group[] {
    const { maxDistance } = this.opts;
    const buckets = new Map<number, { count: number; norm: number; prox: number }>();
    for (const d of distances) {
      const step = this.distanceToStep(d);
      const e = buckets.get(step) ?? { count: 0, norm: 0, prox: 0 };
      e.count++;
      e.norm += this.norm(d);
      e.prox += 1 - clamp((d - 1) / (maxDistance - 1), 0, 1);
      buckets.set(step, e);
    }
    return [...buckets.entries()]
      .map(([step, e]) => ({
        step,
        hz: this.stepToHz(step),
        count: e.count,
        norm: e.norm / e.count,
        prox: e.prox / e.count,
      }))
      .sort((a, b) => b.prox - a.prox);
  }

  /** Lay syllables on a timeline, then compress the whole phrase if it exceeds phraseSeconds. */
  private layoutPhrase(durs: number[], gaps: number[], overlap: number) {
    const starts: number[] = [];
    let t = 0;
    durs.forEach((d, i) => {
      starts.push(t);
      t += d * (1 - overlap) + gaps[i];
    });
    const total = Math.max(...starts.map((s, i) => s + durs[i]));
    const k = Math.min(1, this.opts.phraseSeconds / total);
    return { starts: starts.map((s) => s * k), durs: durs.map((d) => d * k), k };
  }

  /** Shared pitch contour: scoop up into the note, hold, then glide to fEnd. `m` scales for partials. */
  private contour(p: AudioParam, m: number, start: number, dur: number, f: number, fEnd: number, scoop: number) {
    p.setValueAtTime(f * scoop * m, start);
    p.exponentialRampToValueAtTime(f * m, start + dur * 0.18);
    p.exponentialRampToValueAtTime(f * m, start + dur * 0.6);
    p.exponentialRampToValueAtTime(fEnd * m, start + dur);
  }

  /** Same data -> same seed -> same micro-variation (order-independent). */
  private seeded(distances: number[]): () => number {
    let h = 2166136261;
    for (const d of [...distances].sort((a, b) => a - b)) {
      h = Math.imul(h ^ Math.round(d * 1000), 16777619);
    }
    return mulberry32(h >>> 0);
  }

  private noise(): AudioBuffer {
    if (!this.noiseBuf) {
      const ctx = this.ctx!;
      const len = ctx.sampleRate;
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      this.noiseBuf = buf;
    }
    return this.noiseBuf;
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
