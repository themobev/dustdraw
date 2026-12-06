// All sound. Everything is synthesised with the Web Audio API at runtime; there are no audio files.
// Contract: createAudio(game) -> { play(name, {pos?:Vector3, vol?:number, tag?:string}), unlock(), update(dt) }
//   unlock() must be called from a user gesture; play() before that is a silent no-op. Unknown names are ignored.
//   With `pos` the sound is attenuated, panned and dulled by distance from game.camera; without it, full and centred.
// Names: shot ({gun}: a row of guns.js; each gun has its own voice, built from the row's `sound` numbers),
//        impact ({tag}: ground|wood|hay|stone|metal|other), hit (I was hit), hitmark (my shot landed), dash,
//        step, jump, land, fuse (the hammer and hiss of a delayed gun), promote (I moved up the ladder),
//        roundstart, roundwin, roundlose, matchwin, matchlose, click, dryfire, whiz (a bullet passing close),
//        tick (each second of the countdown).
// Optional extras: setVolume(0..1), setMuted(bool), setWind(bool), names() -> string[], unlocked() -> bool,
//   debugRender(name, opts) -> Promise<{ peak, rms, bad, seconds }> (offline render of one sound, for tests).
const TUNE = {
  MASTER: 0.85,          // overall level at setVolume(1), before the limiter
  MAKEUP: 1.4,           // gain after the limiter
  MAX_VOICES: 22,        // total simultaneous sounds; extra ones are dropped (a shot is never dropped)
  // --- distance model for positioned sounds ---
  ROLLOFF: 0.55,         // gain = ref / (ref + ROLLOFF * (dist - ref)) beyond each sound's ref distance
  MIN_GAIN: 0.06,
  PAN: 0.75,             // how far a sound fully to one side is panned (0..1)
  DULL_DIST: 26,         // m over which the high end falls away (lowpass cutoff = 18 kHz * exp(-dist / DULL_DIST))
  DULL_MIN_HZ: 1400,
  // --- ambient wind ---
  WIND: true,
  WIND_GAIN: 0.045,
  // --- per-sound levels (multiplied by opts.vol) ---
  LEVEL: { shot: 1.0, impact: 0.8, hit: 0.9, hitmark: 0.5, dash: 0.5, step: 0.3, roundstart: 0.5, roundwin: 0.55,
    roundlose: 0.55, matchwin: 0.45, matchlose: 0.5, click: 0.5, dryfire: 0.45, whiz: 0.5, tick: 0.5, jump: 0.3, land: 0.42, fuse: 0.5, promote: 0.5 },
};
const SR = 44100;
const SHOT_DEFAULT = { pitch: 1, body: 1, crack: 1, tail: 1.15, boom: 0, level: 1 };   // the first gun's voice
const rnd = (a, b) => a + Math.random() * (b - a);

// ---------------------------------------------------------------- shared buffers (not tied to any one context)
let noiseBuf = null, windBuf = null, driveCurve = null;
const pluckCache = new Map();
function makeBuffers() {
  if (noiseBuf) return;
  noiseBuf = new AudioBuffer({ length: SR * 2, sampleRate: SR, numberOfChannels: 1 });
  const n = noiseBuf.getChannelData(0); for (let i = 0; i < n.length; i++) n[i] = Math.random() * 2 - 1;
  // wind: brown noise, detrended so the loop point does not click
  windBuf = new AudioBuffer({ length: SR * 6, sampleRate: SR, numberOfChannels: 1 });
  const w = windBuf.getChannelData(0); let v = 0, peak = 0;
  for (let i = 0; i < w.length; i++) { v = (v + (Math.random() * 2 - 1) * 0.02) * 0.9995; w[i] = v; }
  const drift = w[w.length - 1] - w[0];
  for (let i = 0; i < w.length; i++) { w[i] -= drift * i / (w.length - 1); peak = Math.max(peak, Math.abs(w[i])); }
  for (let i = 0; i < w.length; i++) w[i] /= peak || 1;
  driveCurve = new Float32Array(1024);
  for (let i = 0; i < 1024; i++) { const x = i / 511.5 - 1; driveCurve[i] = Math.tanh(2.4 * x) / Math.tanh(2.4); }
}
// A plucked string (Karplus-Strong), rendered once per pitch: a dry, twangy guitar/banjo note.
function pluckBuf(freq) {
  const key = Math.round(freq * 10); let b = pluckCache.get(key); if (b) return b;
  const N = Math.max(2, Math.round(SR / freq)), len = Math.floor(SR * 1.6), ring = new Float32Array(N);
  let prev = 0; for (let i = 0; i < N; i++) { const x = Math.random() * 2 - 1; ring[i] = prev = 0.55 * x + 0.45 * prev; }
  b = new AudioBuffer({ length: len, sampleRate: SR, numberOfChannels: 1 });
  const o = b.getChannelData(0); let k = 0;
  for (let i = 0; i < len; i++) { const nx = (k + 1) % N; o[i] = ring[k]; ring[k] = 0.4985 * (ring[k] + ring[nx]); k = nx; }
  pluckCache.set(key, b); return b;
}

// ---------------------------------------------------------------- building blocks (work on any BaseAudioContext)
// percussive envelope: straight up to `peak` in `attack`, exponential fall to nothing at t + dur
function perc(param, t, peak, attack, dur) {
  param.setValueAtTime(0, t); param.linearRampToValueAtTime(peak, t + attack); param.exponentialRampToValueAtTime(0.0001, t + dur);
}
function tone(ctx, dest, t, type, f0, f1, dur, peak, attack = 0.002, glide = dur) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = type; o.frequency.setValueAtTime(f0, t); if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + glide);
  perc(g.gain, t, peak, attack, dur); o.connect(g).connect(dest); o.start(t); o.stop(t + dur + 0.02);
  return o;
}
function noise(ctx, dest, t, ftype, f0, f1, q, dur, peak, attack = 0.001) {
  const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
  s.buffer = noiseBuf; s.loop = true; f.type = ftype; f.Q.value = q;
  f.frequency.setValueAtTime(f0, t); if (f1 !== f0) f.frequency.exponentialRampToValueAtTime(f1, t + dur);
  perc(g.gain, t, peak, attack, dur); s.connect(f).connect(g).connect(dest); s.start(t, Math.random() * 1.9); s.stop(t + dur + 0.02);
  return g;
}
const note = (semi) => 110 * Math.pow(2, semi / 12); // semitones above A2
function pluck(ctx, dest, t, semi, peak, hold = 1.2) {
  const s = ctx.createBufferSource(), g = ctx.createGain();
  s.buffer = pluckBuf(note(semi)); g.gain.setValueAtTime(peak, t); g.gain.setValueAtTime(peak, t + hold * 0.6); g.gain.linearRampToValueAtTime(0, t + hold);
  s.connect(g).connect(dest); s.start(t); s.stop(t + hold + 0.02);
}
function strum(ctx, dest, t, semis, peak, gap = 0.028, hold = 1.5) { for (let i = 0; i < semis.length; i++) pluck(ctx, dest, t + i * gap, semis[i], peak, hold); }
// a struck bell: inharmonic partials, the high ones dying first
const BELL = [[0.5, 0.35, 1.0], [1, 1, 0.9], [1.19, 0.55, 0.7], [1.56, 0.4, 0.55], [2, 0.5, 0.5], [2.51, 0.3, 0.35], [2.66, 0.25, 0.3], [3.01, 0.2, 0.22], [4.17, 0.12, 0.15]];
function bell(ctx, dest, t, base, peak, dur) {
  for (const [r, a, d] of BELL) tone(ctx, dest, t, 'sine', base * r, base * r, dur * d, peak * a * 0.4, 0.003);
  noise(ctx, dest, t, 'bandpass', base * 3, base * 3, 2, 0.03, peak * 0.3); // the clapper
}

// ---------------------------------------------------------------- the sounds: fn(ctx, out, t, opts)
const SOUNDS = {
  // A gunshot. Three layers: a sharp crack, a low driven body thump, and a noisy tail with a slap-back. Each gun
  // shifts and reweights them (guns.js `sound`): a pocket pistol is a high dry snap, the buffalo rifle a slow boom.
  shot: { dur: 2.4, ref: 7, fn(ctx, out, t, o) {
    const S = (o.gun && o.gun.sound) || SHOT_DEFAULT;
    const p = rnd(0.96, 1.04) * S.pitch, bus = ctx.createGain(); bus.gain.value = 0.62 * S.level; bus.connect(out);
    noise(ctx, bus, t, 'highpass', 2400 * p, 1100 * p, 0.7, 0.075, 0.9 * S.crack, 0.0005);       // crack
    noise(ctx, bus, t, 'bandpass', 3900 * p, 1400 * p, 1.1, 0.04, 0.55 * S.crack, 0.0005);
    const drive = ctx.createWaveShaper(); drive.curve = driveCurve; drive.connect(bus);          // body
    const body = ctx.createGain(); body.gain.value = S.body; body.connect(drive);
    tone(ctx, body, t, 'sine', 175 * p, 41, 0.36, 1.0, 0.001, 0.15);
    tone(ctx, body, t, 'triangle', 96 * p, 35, 0.28, 0.55, 0.001, 0.2);
    noise(ctx, body, t, 'lowpass', 950 * p, 140, 0.7, 0.22, 0.7, 0.001);
    if (S.boom > 0) tone(ctx, bus, t, 'sine', 64, 30, 0.55, 0.9 * S.boom, 0.004, 0.3);            // sub-bass push of the big guns
    const tail = ctx.createGain(), dl = ctx.createDelay(0.5), fb = ctx.createGain(), lp = ctx.createBiquadFilter(); // tail
    dl.delayTime.value = 0.12 * rnd(0.9, 1.1); fb.gain.value = 0.3; lp.type = 'lowpass'; lp.frequency.value = 1500 * Math.sqrt(p);
    tail.connect(bus); tail.connect(dl); dl.connect(lp); lp.connect(fb); fb.connect(dl); lp.connect(bus);
    noise(ctx, tail, t + 0.008, 'lowpass', 3400 * p, 320, 0.5, S.tail, 0.34, 0.012);
  } },
  // A delayed gun's trigger: the cock snapping down, then powder fizzing until the shot.
  fuse: { dur: 0.4, ref: 4, max: 2, fn(ctx, out, t) {
    noise(ctx, out, t, 'bandpass', 2900, 2900, 3, 0.016, 0.9, 0.0005);
    noise(ctx, out, t + 0.02, 'highpass', 4200, 7500, 0.8, 0.26, 0.5, 0.05);
    noise(ctx, out, t + 0.02, 'bandpass', 1800, 2600, 1.5, 0.2, 0.25, 0.03);
  } },
  jump: { dur: 0.2, ref: 3, max: 3, gap: 0.08, fn(ctx, out, t) {
    noise(ctx, out, t, 'bandpass', 420, 1100, 0.9, 0.13, 0.8, 0.02);      // cloth and a boot leaving the dirt
    noise(ctx, out, t, 'lowpass', 380, 160, 0.8, 0.06, 0.6, 0.002);
  } },
  land: { dur: 0.25, ref: 3, max: 3, gap: 0.08, fn(ctx, out, t) {
    const p = rnd(0.9, 1.1);
    noise(ctx, out, t, 'lowpass', 560 * p, 150, 0.9, 0.13, 1.0, 0.002);
    tone(ctx, out, t, 'sine', 88 * p, 46, 0.11, 0.8, 0.002);
    noise(ctx, out, t + 0.015, 'bandpass', 2400 * p, 1500, 0.8, 0.05, 0.16, 0.004);
  } },
  promote: { dur: 1.3, ref: 10, fn(ctx, out, t) {
    noise(ctx, out, t, 'bandpass', 2400, 2400, 4, 0.02, 0.6, 0.0005); noise(ctx, out, t + 0.07, 'bandpass', 3200, 3200, 4, 0.02, 0.7, 0.0005); // a gun being cocked
    pluck(ctx, out, t + 0.14, 16, 0.42, 0.9); pluck(ctx, out, t + 0.26, 24, 0.46, 1.0);
  } },
  impact: { dur: 0.5, ref: 4, max: 5, fn(ctx, out, t, o) {
    const tag = o.tag, p = rnd(0.9, 1.1);
    if (tag === 'wood') { noise(ctx, out, t, 'bandpass', 1000 * p, 600, 1.2, 0.07, 0.8); tone(ctx, out, t, 'sine', 430 * p, 170, 0.09, 0.6); tone(ctx, out, t, 'triangle', 210 * p, 120, 0.06, 0.35); }
    else if (tag === 'hay') { noise(ctx, out, t, 'bandpass', 2600 * p, 1200, 0.6, 0.16, 0.45, 0.006); noise(ctx, out, t, 'lowpass', 500, 200, 0.7, 0.08, 0.5); }
    else if (tag === 'stone') { noise(ctx, out, t, 'bandpass', 3200 * p, 2000, 1.5, 0.05, 0.8); tone(ctx, out, t + 0.01, 'sine', 2500 * p, 1100 * p, 0.3, 0.16, 0.004); noise(ctx, out, t, 'lowpass', 600, 250, 0.7, 0.08, 0.4); }
    else if (tag === 'metal') { for (const [f, a, d] of [[1130, 0.35, 0.4], [1710, 0.28, 0.32], [2890, 0.22, 0.22], [4150, 0.14, 0.14]]) tone(ctx, out, t, 'sine', f * p, f * p, d, a, 0.001); noise(ctx, out, t, 'highpass', 3000, 3000, 0.7, 0.025, 0.7); }
    else { noise(ctx, out, t, 'lowpass', 800 * p, 220, 0.8, 0.13, 0.9); tone(ctx, out, t, 'sine', 120 * p, 60, 0.09, 0.4); } // ground and anything else
  } },
  hit: { dur: 0.4, ref: 4, fn(ctx, out, t) {
    tone(ctx, out, t, 'sine', 118, 46, 0.26, 1.0, 0.003, 0.14); noise(ctx, out, t, 'lowpass', 420, 160, 0.8, 0.13, 0.8, 0.002); noise(ctx, out, t, 'bandpass', 1400, 900, 1, 0.03, 0.2);
  } },
  hitmark: { dur: 0.3, ref: 4, fn(ctx, out, t) {
    tone(ctx, out, t, 'triangle', 1240, 1240, 0.07, 0.7, 0.001); tone(ctx, out, t + 0.045, 'triangle', 1860, 1860, 0.11, 0.8, 0.001);
    tone(ctx, out, t + 0.045, 'sine', 3720, 3720, 0.06, 0.2, 0.001); noise(ctx, out, t, 'highpass', 5000, 5000, 0.7, 0.012, 0.3);
  } },
  dash: { dur: 0.45, ref: 3, max: 3, fn(ctx, out, t) {
    const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain(); s.buffer = noiseBuf; s.loop = true;
    f.type = 'bandpass'; f.Q.value = 0.9; f.frequency.setValueAtTime(450, t); f.frequency.exponentialRampToValueAtTime(2300, t + 0.11); f.frequency.exponentialRampToValueAtTime(600, t + 0.36);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.9, t + 0.07); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.38);
    s.connect(f).connect(g).connect(out); s.start(t, Math.random() * 1.5); s.stop(t + 0.4);
    noise(ctx, out, t, 'lowpass', 300, 120, 0.7, 0.1, 0.5); // boots digging in
  } },
  step: { dur: 0.16, ref: 2.5, max: 4, gap: 0.05, fn(ctx, out, t) {
    const p = rnd(0.82, 1.2), v = rnd(0.7, 1);
    noise(ctx, out, t, 'lowpass', 650 * p, 260, 0.9, 0.075 * rnd(0.85, 1.2), v, 0.003);
    tone(ctx, out, t, 'sine', 92 * p, 58, 0.06, 0.5 * v, 0.003);
    noise(ctx, out, t + 0.012, 'bandpass', 2600 * p, 1800, 0.8, 0.03, 0.12 * v, 0.004); // grit
  } },
  roundstart: { dur: 2.3, ref: 10, fn(ctx, out, t) { bell(ctx, out, t, 622, 1, 2.2); } },
  // Stings: plucked-string phrases. Win = rising major, lose = falling minor.
  roundwin: { dur: 1.9, ref: 10, fn(ctx, out, t) {
    pluck(ctx, out, t, 12, 0.5); pluck(ctx, out, t + 0.12, 19, 0.5); pluck(ctx, out, t + 0.24, 16, 0.5); pluck(ctx, out, t + 0.42, 21, 0.5);
    strum(ctx, out, t + 0.6, [0, 12, 16, 24], 0.34, 0.03, 1.2);
  } },
  roundlose: { dur: 1.9, ref: 10, fn(ctx, out, t) {
    pluck(ctx, out, t, 19, 0.5); pluck(ctx, out, t + 0.17, 15, 0.5); pluck(ctx, out, t + 0.34, 12, 0.5); pluck(ctx, out, t + 0.6, 10, 0.5);
    strum(ctx, out, t + 0.86, [-5, 7, 10], 0.38, 0.05, 1.0);
  } },
  matchwin: { dur: 3.4, ref: 10, fn(ctx, out, t) {
    const seq = [[0, 12], [0.14, 16], [0.28, 19], [0.5, 21], [0.64, 19], [0.78, 24], [1.06, 28], [1.2, 26], [1.34, 24]];
    for (const [dt, n] of seq) pluck(ctx, out, t + dt, n, 0.46);
    for (const dt of [0, 0.5, 1.06]) pluck(ctx, out, t + dt, 0, 0.42); // bass walking under it
    strum(ctx, out, t + 1.62, [0, 7, 12, 16, 19, 24], 0.3, 0.035, 1.6);
    bell(ctx, out, t + 1.62, 880, 0.5, 1.7);
  } },
  matchlose: { dur: 3.6, ref: 10, fn(ctx, out, t) {
    const seq = [[0, 24], [0.3, 22], [0.6, 19], [0.9, 17], [1.3, 15], [1.6, 12]];
    for (const [dt, n] of seq) pluck(ctx, out, t + dt, n, 0.46, 1.4);
    pluck(ctx, out, t, 0, 0.4, 1.5); pluck(ctx, out, t + 1.3, -4, 0.4, 1.5);
    strum(ctx, out, t + 2.0, [0, 7, 12, 15], 0.36, 0.07, 1.5);
    tone(ctx, out, t + 2.0, 'sine', 55, 55, 1.5, 0.3, 0.05);
  } },
  // countdown: a dry wood-block knock
  tick: { dur: 0.16, ref: 4, gap: 0.2, fn(ctx, out, t) { tone(ctx, out, t, 'sine', 760, 700, 0.09, 0.8, 0.001); tone(ctx, out, t, 'triangle', 1520, 1400, 0.04, 0.3, 0.001); noise(ctx, out, t, 'bandpass', 1900, 1900, 2, 0.012, 0.4, 0.0005); } },
  click: { dur: 0.08, ref: 4, gap: 0.03, fn(ctx, out, t) { tone(ctx, out, t, 'triangle', 1500, 900, 0.035, 0.7, 0.001); noise(ctx, out, t, 'highpass', 4000, 4000, 0.7, 0.01, 0.35); } },
  dryfire: { dur: 0.12, ref: 3, gap: 0.08, fn(ctx, out, t) {
    noise(ctx, out, t, 'bandpass', 2600, 2600, 3, 0.014, 0.9, 0.0005); noise(ctx, out, t + 0.028, 'bandpass', 3400, 3400, 4, 0.02, 0.7, 0.0005);
    tone(ctx, out, t + 0.028, 'sine', 820, 760, 0.03, 0.25, 0.001);
  } },
  whiz: { dur: 0.3, ref: 3, max: 2, fn(ctx, out, t) {
    noise(ctx, out, t, 'bandpass', 3600 * rnd(0.85, 1.15), 800, 5, 0.2, 0.9, 0.02);
    tone(ctx, out, t, 'sine', 2300, 900, 0.16, 0.12, 0.02);
  } },
};

export function createAudio(game) {
  let ac = null, master = null, windGain = null, windFilter = null, windSrc = null;
  let volume = 1, muted = false, windOn = TUNE.WIND, windT = Math.random() * 100, windTick = 0;
  const voices = [];                           // { name, end, a, b } live sounds, for the voice cap and for tidying up
  const lastAt = Object.create(null);          // name -> context time it last started
  const ear = { x: 0, y: 0, z: 0, rx: 1, ry: 0, rz: 0 }; // camera position and its right-hand direction

  function buildMaster(ctx) { // gain -> limiter-ish compressor -> makeup gain -> speakers
    const g = ctx.createGain(), c = ctx.createDynamicsCompressor();
    c.threshold.value = -9; c.knee.value = 6; c.ratio.value = 14; c.attack.value = 0.002; c.release.value = 0.16;
    const mk = ctx.createGain(); mk.gain.value = TUNE.MAKEUP;
    g.connect(c).connect(mk).connect(ctx.destination);
    return g;
  }
  // The per-sound output stage. Returns { input, last }: build the sound into `input`.
  function route(ctx, dest, def, name, opts) {
    const g = ctx.createGain(); let level = (TUNE.LEVEL[name] ?? 0.5) * (Number.isFinite(opts.vol) ? Math.max(0, Math.min(2, opts.vol)) : 1), last = g;
    const pos = opts.pos;
    if (pos && Number.isFinite(pos.x + pos.y + pos.z)) {
      const dx = pos.x - ear.x, dy = pos.y - ear.y, dz = pos.z - ear.z, dist = Math.hypot(dx, dy, dz), ref = def.ref || 4;
      if (dist > ref) level *= Math.max(TUNE.MIN_GAIN, ref / (ref + TUNE.ROLLOFF * (dist - ref)));
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 0.5;
      lp.frequency.value = Math.max(TUNE.DULL_MIN_HZ, 18000 * Math.exp(-dist / TUNE.DULL_DIST));
      g.connect(lp); last = lp;
      if (ctx.createStereoPanner) {
        const side = dist > 1e-3 ? (dx * ear.rx + dy * ear.ry + dz * ear.rz) / dist : 0;
        const pan = ctx.createStereoPanner(); pan.pan.value = Math.max(-1, Math.min(1, side * TUNE.PAN * Math.min(1, dist / 2)));
        lp.connect(pan); last = pan;
      }
    }
    g.gain.value = level; last.connect(dest);
    return { input: g, last };
  }
  function prune(now) {
    for (let i = voices.length - 1; i >= 0; i--) {
      const v = voices[i]; if (v.end > now) continue;
      try { v.a.disconnect(); if (v.b !== v.a) v.b.disconnect(); } catch (e) { /* already gone */ }
      voices[i] = voices[voices.length - 1]; voices.pop();
    }
  }
  function applyMaster() { if (master) master.gain.setTargetAtTime(muted ? 0 : volume * TUNE.MASTER, ac.currentTime, 0.02); }
  function startWind() {
    if (!ac || windSrc || !windOn) return;
    windSrc = ac.createBufferSource(); windSrc.buffer = windBuf; windSrc.loop = true;
    windFilter = ac.createBiquadFilter(); windFilter.type = 'bandpass'; windFilter.frequency.value = 420; windFilter.Q.value = 0.5;
    windGain = ac.createGain(); windGain.gain.value = 0;
    windSrc.connect(windFilter).connect(windGain).connect(master); windSrc.start();
  }
  function stopWind() {
    if (!windSrc) return;
    const s = windSrc, g = windGain; windSrc = windGain = windFilter = null;
    g.gain.setTargetAtTime(0, ac.currentTime, 0.2);
    try { s.stop(ac.currentTime + 1.2); } catch (e) { /* never started */ }
    setTimeout(() => { try { g.disconnect(); } catch (e) { /* fine */ } }, 1500);
  }

  return {
    unlock() {
      try {
        if (!ac) {
          const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
          makeBuffers(); ac = new AC(); master = buildMaster(ac); master.gain.value = muted ? 0 : volume * TUNE.MASTER;
          startWind();
        }
        if (ac.state !== 'running' && ac.resume) { const p = ac.resume(); if (p && p.catch) p.catch(() => {}); }
      } catch (e) { ac = null; master = null; }
    },
    play(name, opts) {
      if (!ac || muted) return;
      const def = Object.prototype.hasOwnProperty.call(SOUNDS, name) ? SOUNDS[name] : null; if (!def) return;
      try {
        const now = ac.currentTime; prune(now);
        if (def.gap && now - (lastAt[name] ?? -9) < def.gap) return;
        if (voices.length >= TUNE.MAX_VOICES && name !== 'shot') return;
        if (def.max) { let n = 0; for (let i = 0; i < voices.length; i++) if (voices[i].name === name) n++; if (n >= def.max) return; }
        lastAt[name] = now;
        const o = opts || {}, r = route(ac, master, def, name, o);
        def.fn(ac, r.input, now + 0.004, o);
        voices.push({ name, end: now + def.dur + 0.15, a: r.input, b: r.last });
      } catch (e) { /* sound must never break the game */ }
    },
    update(dt) {
      const cam = game.camera;
      if (cam) { // the listener: where the camera is and which way its right ear points
        const q = cam.quaternion, p = cam.position; ear.x = p.x; ear.y = p.y; ear.z = p.z;
        ear.rx = 1 - 2 * (q.y * q.y + q.z * q.z); ear.ry = 2 * (q.x * q.y + q.z * q.w); ear.rz = 2 * (q.x * q.z - q.y * q.w);
      }
      if (!ac) return;
      if (windGain && (windTick -= dt) <= 0) { // slow gusts
        windTick = 0.3; windT += 0.3;
        const gust = 0.55 + 0.45 * Math.sin(windT * 0.31) * Math.sin(windT * 0.073 + 1.3);
        windGain.gain.setTargetAtTime(TUNE.WIND_GAIN * gust, ac.currentTime, 0.6);
        windFilter.frequency.setTargetAtTime(330 + 260 * gust, ac.currentTime, 0.8);
      }
      if (voices.length > 8) prune(ac.currentTime);
    },
    // ---- optional extras ----
    setVolume(v) { volume = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1; applyMaster(); },
    setMuted(m) { muted = !!m; applyMaster(); },
    setWind(on) { windOn = !!on; if (windOn) startWind(); else stopWind(); },
    names() { return Object.keys(SOUNDS); },
    unlocked() { return !!ac && ac.state === 'running'; },
    // Renders one sound through the same chain into an offline context and reports its level. For tests.
    async debugRender(name, opts) {
      const def = SOUNDS[name]; if (!def) return null;
      makeBuffers();
      const ctx = new OfflineAudioContext(2, Math.ceil(SR * (def.dur + 0.3)), SR), m = buildMaster(ctx); m.gain.value = TUNE.MASTER;
      const o = opts || {}, r = route(ctx, m, def, name, o); def.fn(ctx, r.input, 0.01, o);
      const buf = await ctx.startRendering(); let peak = 0, sum = 0, bad = 0, n = 0; const ch = [];
      for (let c = 0; c < 2; c++) {
        const d = buf.getChannelData(c); let s = 0;
        for (let i = 0; i < d.length; i++) { const x = d[i]; if (!Number.isFinite(x)) { bad++; continue; } const a = Math.abs(x); if (a > peak) peak = a; s += x * x; }
        sum += s; n += d.length; ch.push(Math.sqrt(s / d.length));
      }
      // rms over the first 50 ms tells how hard the sound starts; hi = share of energy above ~3 kHz (crude, by differencing)
      const d0 = buf.getChannelData(0); let hi = 0, lo = 0; for (let i = 1; i < d0.length; i++) { const df = d0[i] - d0[i - 1]; hi += df * df; lo += d0[i] * d0[i]; }
      return { peak, rms: Math.sqrt(sum / n), bad, seconds: buf.duration, left: ch[0], right: ch[1], brightness: lo ? hi / lo : 0 };
    },
  };
}
