// Misst den Tonhöhenverlauf (F0) einer Aufnahme und beurteilt damit den Ton jeder Silbe.
import { readFileSync } from 'node:fs';

const MODELL = JSON.parse(readFileSync(new URL('../data/tonmodell.json', import.meta.url), 'utf8'));
const RATE = 16000;
const HOP = 160; // 10 ms
const WINDOW = 512;
const MIN_LAG = Math.floor(RATE / 500);
const MAX_LAG = Math.ceil(RATE / 60);
const KANDIDATEN = 5;
const PUNKTE = 10;

// Je Fenster die besten Periodenlängen nach normierter Kreuzkorrelation,
// danach der glatteste Weg durch alle Fenster. So entstehen kaum Oktavsprünge.
export function pitchTrack(samples) {
  const frames = Math.max(0, Math.floor((samples.length - WINDOW - MAX_LAG) / HOP) + 1);
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  const energy = new Float32Array(frames);
  const states = [];
  const ncc = new Float32Array(MAX_LAG + 2);
  for (let f = 0; f < frames; f += 1) {
    const start = f * HOP;
    let e0 = 0;
    for (let i = 0; i < WINDOW; i += 1) e0 += samples[start + i] ** 2;
    energy[f] = Math.sqrt(e0 / WINDOW) / (peak || 1);
    const list = [{ f0: 0, cost: 0 }];
    if (energy[f] > 0.01) {
      let e1 = 0;
      for (let i = 0; i < WINDOW; i += 1) e1 += samples[start + MIN_LAG - 1 + i] ** 2;
      for (let lag = MIN_LAG - 1; lag <= MAX_LAG + 1 && start + lag + WINDOW < samples.length; lag += 1) {
        let sum = 0;
        for (let i = 0; i < WINDOW; i += 1) sum += samples[start + i] * samples[start + lag + i];
        ncc[lag] = sum / Math.sqrt(e0 * e1 + 1e-9);
        e1 += samples[start + lag + WINDOW] ** 2 - samples[start + lag] ** 2;
      }
      const peaks = [];
      for (let lag = MIN_LAG; lag <= MAX_LAG; lag += 1) {
        const [a, b, c] = [ncc[lag - 1], ncc[lag], ncc[lag + 1]];
        if (b > 0.3 && b >= a && b > c) {
          const shift = (a - c) / (2 * (a - 2 * b + c) || 1);
          const f0 = RATE / (lag + shift);
          peaks.push({ f0, cost: 0.55 - b - 0.03 * Math.log2(f0 / 60) });
        }
      }
      list.push(...peaks.sort((a, b) => a.cost - b.cost).slice(0, KANDIDATEN));
    }
    states.push(list);
  }
  let before = [];
  states.forEach((list, f) => {
    for (const s of list) {
      s.total = s.cost;
      if (f === 0) continue;
      let best = Infinity;
      for (const p of before) {
        const step = s.f0 && p.f0 ? 0.6 * Math.abs(Math.log2(s.f0 / p.f0)) : s.f0 || p.f0 ? 0.1 : 0;
        if (p.total + step < best) {
          best = p.total + step;
          s.from = p;
        }
      }
      s.total += best;
    }
    before = list;
  });
  const f0 = new Float32Array(frames);
  let s = before.reduce((a, b) => (!a || b.total < a.total ? b : a), null);
  for (let f = frames - 1; f >= 0; f -= 1) {
    f0[f] = s.f0;
    s = s.from;
  }
  return { f0, energy };
}

const semitones = (hz) => 12 * Math.log2(hz / 100);

export function medianPitch({ f0 }) {
  const voiced = [...f0].filter((x) => x > 0).map(semitones).sort((a, b) => a - b);
  return voiced.length ? voiced[Math.floor(voiced.length / 2)] : null;
}

// starts: Beginn jeder Silbe in Sekunden. Ergibt je Silbe ihren stimmhaften Abschnitt.
function segments({ f0, energy }, starts) {
  return starts.map((t, i) => {
    const from = Math.max(0, Math.round(t * 100));
    const to = Math.min(f0.length, Math.round((starts[i + 1] ?? Infinity) * 100));
    let loud = 0;
    for (let k = from; k < to; k += 1) loud = Math.max(loud, energy[k]);
    // längster stimmhafter Lauf, kurze Lücken (Knarrstimme im 3. Ton) zählen dazu
    let best = [from, from];
    let run = null;
    for (let k = from; k <= to; k += 1) {
      if (k < to && f0[k] > 0 && energy[k] > loud * 0.12) run = run ? [run[0], k + 1] : [k, k + 1];
      else if (run && (k === to || k - run[1] > 12)) {
        if (run[1] - run[0] > best[1] - best[0]) best = run;
        run = null;
      }
    }
    return best;
  });
}

// Beschreibt jede Silbe relativ zur Stimmlage der Person, dazu ihre Nachbarn.
function toneFeatures(track, starts, register) {
  const curves = segments(track, starts).map(([a, b]) => {
    const known = [];
    for (let k = a; k < b; k += 1) if (track.f0[k] > 0) known.push([k, semitones(track.f0[k]) - register]);
    if (known.length < 4) return null;
    const at = (x) => {
      const n = known.findIndex(([k]) => k >= x);
      if (n <= 0) return known[n < 0 ? known.length - 1 : 0][1];
      const [[k0, y0], [k1, y1]] = [known[n - 1], known[n]];
      return y0 + ((y1 - y0) * (x - k0)) / (k1 - k0);
    };
    const points = Array.from({ length: PUNKTE }, (_, i) => at(a + ((b - 1 - a) * (i + 0.5)) / PUNKTE));
    let loud = 0;
    for (let k = a; k < b; k += 1) loud = Math.max(loud, track.energy[k]);
    return { points, length: (b - a) / 100, voiced: known.length / (b - a), loud };
  });
  return curves.map((c, i) => {
    if (!c) return null;
    const mean = c.points.reduce((x, y) => x + y, 0) / PUNKTE;
    const p = curves[i - 1];
    const n = curves[i + 1];
    const features = [
      ...c.points.map((y) => (y - mean) / 4), mean / 6, (c.points.at(-1) - c.points[0]) / 6,
      c.length * 4, c.voiced, c.loud,
      p ? 1 : 0, p ? (p.points.at(-1) - c.points[0]) / 6 : 0, p ? (p.points.reduce((x, y) => x + y, 0) / PUNKTE - mean) / 6 : 0,
      n ? 1 : 0, n ? (n.points[0] - c.points.at(-1)) / 6 : 0, n ? (n.points.reduce((x, y) => x + y, 0) / PUNKTE - mean) / 6 : 0,
    ];
    return { features, points: c.points };
  });
}

// Kleines neuronales Netz mit einer Zwischenschicht, Ergebnis: Wahrscheinlichkeit der Töne 1 bis 4
function classify(input) {
  let values = input;
  MODELL.gewichte.forEach((layer, l) => {
    values = layer.map((weights, i) => weights.reduce((sum, w, k) => sum + w * values[k], MODELL.versatz[l][i]));
    if (l < MODELL.gewichte.length - 1) values = values.map((v) => Math.max(0, v));
  });
  const top = Math.max(...values);
  const p = values.slice(0, 4).map((v) => Math.exp(v - top));
  const sum = p.reduce((a, b) => a + b, 0);
  return p.map((v) => v / sum);
}

// heard: je Silbe der Ton, den das Tonmodell gehört hat (1 bis 5), sonst null
export function judgeTones(track, starts, register, heard) {
  return toneFeatures(track, starts, register).map((s, i) => s && {
    chances: classify([...s.features, ...[1, 2, 3, 4, 5].map((t) => (heard[i] === t ? 1 : 0))]),
    curve: s.points.map((y) => Math.round(y * 10) / 10),
  });
}

// Im Test mit fremden Computerstimmen beanstandet diese Grenze 4 % der richtigen und 55 % der
// falschen Töne. Weitere 29 % der falschen gelten als unsicher, 16 % als gut.
const GRENZE = 0.1;

export function rate({ chances, curve }, expected) {
  const heard = chances.indexOf(Math.max(...chances)) + 1;
  const verdict = heard === expected ? 'gut' : chances[expected - 1] < GRENZE ? 'falsch' : 'unsicher';
  return { heard, verdict, curve };
}
