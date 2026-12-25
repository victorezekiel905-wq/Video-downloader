// Original, fully synthesized soundtrack for the Swift Cipher pitch video (no samples, no licensed audio).
// 120 BPM, C major, I–V–vi–IV. Bars are 2 s, so every scene change in pitch.html lands on a bar line.
//   0–12  tense intro over A minor (clock ticks, low pulse, riser)
//   12    impact — the logo reveal
//   12–48 main groove
//   48–54 breakdown (devices scene), riser into
//   54–70 second drop with a lead hook (price + trust)
//   70–72 outro on a held C chord
// Usage: node music.mjs [out.wav]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SR = 44100, DUR = 72, N = SR * DUR;
const L = new Float32Array(N), R = new Float32Array(N);
const BEAT = 0.5, BAR = 2;
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
let seed = 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 * 2 - 1; };
const lpA = (fc) => 1 - Math.exp(-2 * Math.PI * fc / SR);

function add(i, v, pan = 0) { // pan -1..1, equal power
  if (i < 0 || i >= N) return;
  const a = (pan + 1) * Math.PI / 4;
  L[i] += v * Math.cos(a); R[i] += v * Math.sin(a);
}

// ---------------------------------------------------------------- instruments
function kick(t, g = 1) {
  const s0 = Math.round(t * SR), len = Math.round(0.42 * SR); let ph = 0;
  for (let k = 0; k < len; k++) {
    const x = k / SR, f = 45 + 110 * Math.exp(-x * 28);
    ph += 2 * Math.PI * f / SR;
    const env = Math.exp(-x * 7.5) * Math.min(1, k / 40);
    const click = k < 180 ? rnd() * 0.25 * (1 - k / 180) : 0;
    add(s0 + k, g * (Math.sin(ph) * env * 0.95 + click));
  }
}
function clap(t, g = 1) {
  const s0 = Math.round(t * SR), len = Math.round(0.28 * SR); let lp = 0, lp2 = 0;
  for (let k = 0; k < len; k++) {
    const x = k / SR;
    const burst = [0, 0.011, 0.022].reduce((m, o) => m + (x >= o ? Math.exp(-(x - o) * (o === 0.022 ? 16 : 140)) : 0), 0);
    const n = rnd(); lp += lpA(5200) * (n - lp); lp2 += lpA(900) * (lp - lp2);
    const v = (lp - lp2) * burst * 0.9 * g;
    add(s0 + k, v, -0.08); add(s0 + k + 300, v * 0.18, 0.5);
  }
}
function hat(t, g = 1, open = false) {
  const s0 = Math.round(t * SR), len = Math.round((open ? 0.22 : 0.06) * SR); let lp = 0;
  for (let k = 0; k < len; k++) {
    const x = k / SR, n = rnd(); lp += lpA(7000) * (n - lp);
    add(s0 + k, (n - lp) * Math.exp(-x * (open ? 14 : 70)) * 0.32 * g, 0.3);
  }
}
function tick(t, g = 1) { // clock tick for the tense intro
  const s0 = Math.round(t * SR), len = Math.round(0.03 * SR);
  for (let k = 0; k < len; k++) add(s0 + k, Math.sin(2 * Math.PI * 2400 * k / SR) * Math.exp(-k / SR * 260) * 0.22 * g, -0.2);
}
function bass(t, m, d, g = 1) {
  const s0 = Math.round(t * SR), len = Math.round(d * SR), f = mtof(m); let ph = 0, lp = 0;
  for (let k = 0; k < len; k++) {
    const x = k / SR; ph += f / SR; ph -= Math.floor(ph);
    const saw = 2 * ph - 1, sub = Math.sin(2 * Math.PI * ph);
    const cut = 260 + 1400 * Math.exp(-x * 16);
    lp += lpA(cut) * (saw * 0.6 + sub * 0.7 - lp);
    const env = Math.min(1, k / 60) * Math.min(1, (len - k) / 300);
    add(s0 + k, lp * env * 0.5 * g);
  }
}
function pad(t, notes, d, g = 1, cutoff = 2200, att = 0.25) {
  const s0 = Math.round(t * SR), len = Math.round(d * SR);
  notes.forEach((m, ni) => {
    [-0.11, 0, 0.12].forEach((det, vi) => {
      const f = mtof(m + det); let ph = rnd() * 0.5 + 0.5, lp = 0;
      const pan = (vi - 1) * 0.55 + (ni - 1) * 0.1;
      for (let k = 0; k < len; k++) {
        ph += f / SR; ph -= Math.floor(ph);
        lp += lpA(cutoff) * ((2 * ph - 1) - lp);
        const x = k / SR, env = Math.min(1, x / att) * Math.min(1, (len - k) / (0.35 * SR));
        add(s0 + k, lp * env * 0.055 * g, pan);
      }
    });
  });
}
function pluck(t, m, g = 1, pan = 0) {
  const s0 = Math.round(t * SR), len = Math.round(0.32 * SR), f = mtof(m); let ph = 0, lp = 0;
  for (let k = 0; k < len; k++) {
    const x = k / SR; ph += f / SR; ph -= Math.floor(ph);
    const sq = ph < 0.5 ? 1 : -1;
    lp += lpA(600 + 4200 * Math.exp(-x * 22)) * (sq - lp);
    const v = lp * Math.exp(-x * 9) * Math.min(1, k / 30) * 0.16 * g;
    add(s0 + k, v, pan);
    add(s0 + k + Math.round(0.375 * SR), v * 0.32, -pan - 0.4); // dotted-8th echo
    add(s0 + k + Math.round(0.75 * SR), v * 0.14, pan + 0.4);
  }
}
function bell(t, m, d = 0.6, g = 1) {
  const s0 = Math.round(t * SR), len = Math.round(d * SR), f = mtof(m);
  for (let k = 0; k < len; k++) {
    const x = k / SR;
    const v = (Math.sin(2 * Math.PI * f * x) + 0.35 * Math.sin(2 * Math.PI * f * 2 * x) * Math.exp(-x * 6) + 0.12 * Math.sin(2 * Math.PI * f * 3.01 * x) * Math.exp(-x * 10))
      * Math.exp(-x * 3.2) * Math.min(1, k / 80) * 0.2 * g;
    add(s0 + k, v, 0.12); add(s0 + k + Math.round(0.25 * SR), v * 0.25, -0.5);
  }
}
function riser(t0, t1, g = 1) {
  const s0 = Math.round(t0 * SR), len = Math.round((t1 - t0) * SR); let lp = 0, ph = 0;
  for (let k = 0; k < len; k++) {
    const q = k / len, n = rnd(); lp += lpA(300 + 9000 * q * q) * (n - lp);
    ph += (180 + 900 * q * q) / SR;
    const v = (lp * 0.5 + Math.sin(2 * Math.PI * ph) * 0.12) * q * q * 0.55 * g;
    add(s0 + k, v, Math.sin(q * 18) * 0.5);
  }
}
function whoosh(t, d = 0.6, g = 1) {
  const s0 = Math.round((t - d * 0.6) * SR), len = Math.round(d * SR); let lp = 0;
  for (let k = 0; k < len; k++) {
    const q = k / len, n = rnd(); lp += lpA(400 + 5000 * Math.sin(Math.PI * q)) * (n - lp);
    add(s0 + k, lp * Math.sin(Math.PI * q) ** 2 * 0.35 * g, (q - 0.5) * 1.4);
  }
}
function impact(t, g = 1) {
  const s0 = Math.round(t * SR), len = Math.round(2.6 * SR); let ph = 0, lp = 0;
  for (let k = 0; k < len; k++) {
    const x = k / SR; ph += (32 + 60 * Math.exp(-x * 6)) / SR;
    const n = rnd(); lp += lpA(3500 * Math.exp(-x * 1.2) + 200) * (n - lp);
    const v = Math.sin(2 * Math.PI * ph) * Math.exp(-x * 2.2) * 0.9 + lp * Math.exp(-x * 2.6) * 0.45;
    add(s0 + k, v * g, rnd() * 0.15);
  }
}
function uiClick(t, g = 1) {
  const s0 = Math.round(t * SR), len = Math.round(0.025 * SR);
  for (let k = 0; k < len; k++) add(s0 + k, (Math.sin(2 * Math.PI * 1800 * k / SR) * 0.5 + rnd() * 0.3) * Math.exp(-k / SR * 300) * 0.35 * g, 0.15);
}
function glitch(t, g = 1) { // short distorted stab for the "won't play" shake
  const s0 = Math.round(t * SR), len = Math.round(0.4 * SR);
  for (let k = 0; k < len; k++) {
    const x = k / SR, v = Math.sign(Math.sin(2 * Math.PI * 55 * x) + 0.3 * Math.sin(2 * Math.PI * 82 * x)) * Math.exp(-x * 8) * 0.25 * g;
    add(s0 + k, Math.floor(k / 400) % 2 ? v : v * 0.4);
  }
}

// ---------------------------------------------------------------- arrangement
const CH = { C: { pad: [60, 64, 67], bass: 36, arp: [72, 76, 79, 84] }, G: { pad: [59, 62, 67], bass: 43, arp: [71, 74, 79, 83] },
  Am: { pad: [57, 60, 64], bass: 45, arp: [69, 72, 76, 81] }, F: { pad: [57, 60, 65], bass: 41, arp: [69, 72, 77, 81] } };
const prog = ['C', 'G', 'Am', 'F'];
const chordAt = (bar) => CH[prog[bar % 4]];

// Intro 0–12: A minor tension
for (let b = 0; b < 6; b++) pad(b * BAR, [45, 52, 57, 60], BAR + 0.05, 1.15, 700, 0.6);
for (let i = 0; i < 24; i++) { const t = i * BEAT; tick(t, i % 4 === 0 ? 1 : 0.6); if (t >= 2) bass(t, 33, 0.22, 0.75); }
for (let i = 0; i < 8; i++) tick(10 + i * 0.25, 0.5 + i * 0.06);
glitch(5.3, 1);
riser(9.0, 12.0, 1.1);
whoosh(6.0, 0.7, 0.8);

// Drop 12 + main groove 12–48
impact(12.0, 1.0);
function groove(b0, b1, opts = {}) {
  for (let b = b0; b < b1; b++) {
    const t0 = b * BAR, c = chordAt(b);
    pad(t0, c.pad, BAR + 0.05, opts.padG ?? 1, opts.cut ?? 2400, 0.08);
    for (let q = 0; q < 4; q++) {
      const t = t0 + q * BEAT;
      if (opts.kick !== false) kick(t, q === 0 ? 1 : 0.92);
      if (opts.kick !== false && (q === 1 || q === 3)) clap(t, 0.85);
      if (opts.hats !== false) { hat(t + BEAT / 2, 1, q === 3 && b % 2 === 1); hat(t + BEAT / 4, 0.35); hat(t + 3 * BEAT / 4, 0.35); }
    }
    if (opts.bass !== false) for (let e = 0; e < 8; e++) bass(t0 + e * BEAT / 2, c.bass + (e % 2 ? 12 : 0), 0.23, e % 2 ? 0.55 : 0.85);
    if (opts.arp !== false) { const pat = [0, 1, 2, 3, 2, 1, 2, 3]; for (let s = 0; s < 16; s++) pluck(t0 + s * BEAT / 4, c.arp[pat[s % 8]], s % 4 === 0 ? 1 : 0.7, s % 2 ? 0.35 : -0.35); }
    if (opts.lead) {
      const hook = { C: [76, 79, 81, 79], G: [79, 74, 76, 74], Am: [72, 76, 79, 76], F: [77, 76, 74, 72] }[prog[b % 4]];
      hook.forEach((m, i) => bell(t0 + i * BEAT, m, 0.55, 0.85));
    }
  }
}
groove(6, 8, { hats: true, arp: false, lead: false, padG: 0.9 });  // 12–16 logo: kick + bass + pad, no arp yet
groove(8, 24, {});                                                  // 16–48 full groove
// Breakdown 48–54
groove(24, 27, { kick: false, hats: false, bass: false, padG: 1.15, cut: 1500 });
riser(51.5, 54.0, 1.0);
// Second drop 54–70 with the hook
impact(54.0, 0.75);
groove(27, 35, { lead: true });
// Outro 70–72
pad(70, [48, 55, 60, 64, 67], 2.0, 1.3, 1800, 0.05); kick(70, 1); bass(70, 36, 1.6, 0.9); bell(70, 84, 1.8, 0.7);

// SFX on the picture
[6, 16, 30, 40, 48, 62, 66].forEach((t) => whoosh(t, 0.6, 0.7));
[17.7, 19.6, 21.5, 24.6].forEach((t) => uiClick(t));
for (let i = 0; i < 10; i++) uiClick(19.8 + i * 0.1, 0.35); // typing
bell(27.9, 84, 0.9, 0.9); bell(28.0, 88, 0.9, 0.7);            // download complete
for (let i = 0; i < 7; i++) bell(55.35 + i * 0.22, 79 + [0, 2, 4, 5, 7, 9, 12][i], 0.4, 0.45); // 7 free dots light up
whoosh(57.9, 0.6, 0.7); bell(58.9, 91, 1.2, 0.6);                // price card in, price lands

// ---------------------------------------------------------------- master: glue, fade, limit, write
const fadeIn = 0.15 * SR, fadeOut0 = 70.6 * SR;
let peak = 0;
for (let i = 0; i < N; i++) {
  let g = Math.min(1, i / fadeIn);
  if (i > fadeOut0) g *= Math.max(0, 1 - (i - fadeOut0) / (N - fadeOut0)) ** 1.5;
  L[i] = Math.tanh(L[i] * 1.1) * g; R[i] = Math.tanh(R[i] * 1.1) * g;
  peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
}
const norm = 0.89 / peak; // about -1 dBFS
const buf = Buffer.alloc(44 + N * 4);
buf.write('RIFF', 0); buf.writeUInt32LE(36 + N * 4, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(SR, 24);
buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(N * 4, 40);
for (let i = 0; i < N; i++) {
  buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, L[i] * norm)) * 32767), 44 + i * 4);
  buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, R[i] * norm)) * 32767), 46 + i * 4);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] || path.join(here, 'music.wav');
fs.writeFileSync(out, buf);
console.log(`wrote ${out} (${DUR}s, peak before normalise ${peak.toFixed(3)})`);
