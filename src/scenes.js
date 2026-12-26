// Starting situations: parametric river reaches from stream table to valley,
// design strategies for them, and conversion of imported terrain.

import { grainRoughness } from './sim.js';

/** Presets. Lengths in m, discharge in m³/s, times in s. */
export const SCENES = {
  flume: {
    label: 'STREAM TABLE · 6 m',
    note: 'Laboratory scale. Coarse sand, a few litres per second.',
    length: 6, width: 2.4, channelWidth: 0.35, channelDepth: 0.03, slope: 0.008,
    planform: 'sinuous', d50: 0.8, base: 0.0025, peak: 0.0055, duration: 1800, interval: 3600,
    cohesion: 0, acceleration: 20
  },
  stream: {
    label: 'STREAM · 150 m',
    note: 'A small river, 8 m wide, with fine gravel.',
    length: 150, width: 62, channelWidth: 8, channelDepth: 0.9, slope: 0.006,
    planform: 'sinuous', d50: 30, base: 6, peak: 17, duration: 6 * 3600, interval: 18 * 3600,
    cohesion: 2, acceleration: 40
  },
  river: {
    label: 'RIVER REACH · 700 m',
    note: 'A gravel river, 36 m wide, in a meadow floodplain.',
    length: 700, width: 300, channelWidth: 36, channelDepth: 2.2, slope: 0.0045,
    planform: 'sinuous', d50: 32, base: 60, peak: 210, duration: 48 * 3600, interval: 96 * 3600,
    cohesion: 0, acceleration: 120
  },
  trained: {
    label: 'TRAINED RIVER · 700 m',
    note: 'A straight channel with revetments on both banks. Starting point for the design strategies.',
    length: 700, width: 300, channelWidth: 36, channelDepth: 2.2, slope: 0.0045,
    planform: 'straight', d50: 32, base: 60, peak: 210, duration: 48 * 3600, interval: 96 * 3600,
    cohesion: 0, acceleration: 120, trained: true
  },
  valley: {
    label: 'BRAIDED VALLEY · 3 km',
    note: 'A wide gravel plain in which the river shifts its branches.',
    length: 3000, width: 1100, channelWidth: 420, channelDepth: 1.6, slope: 0.006,
    planform: 'braided', d50: 40, base: 180, peak: 700, duration: 48 * 3600, interval: 120 * 3600,
    cohesion: 6, acceleration: 80
  }
};

export const CELLS = { coarse: 11000, standard: 22000, fine: 46000, veryfine: 180000 };

function hash(i, j, seed) {
  let h = Math.imul(i, 374761393) + Math.imul(j, 668265263) + Math.imul(seed, 974711);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (((h ^ (h >>> 16)) >>> 0) / 4294967296) * 2 - 1;
}

function noise(x, y, seed) {
  const i = Math.floor(x), j = Math.floor(y);
  const s = (t) => t * t * (3 - 2 * t);
  const a = s(x - i), b = s(y - j);
  return (hash(i, j, seed) * (1 - a) + hash(i + 1, j, seed) * a) * (1 - b) +
    (hash(i, j + 1, seed) * (1 - a) + hash(i + 1, j + 1, seed) * a) * b;
}

/** Centreline of the reach. Meander length ≈ 11 channel widths (Leopold & Wolman 1960). */
export function centreline(s) {
  const mid = s.width / 2;
  if (s.planform !== 'sinuous') return () => mid;
  const lambda = Math.min(11 * s.channelWidth, s.length * 0.75);
  const amp = Math.min(1.6 * s.channelWidth, 0.5 * s.width - 1.6 * s.channelWidth);
  return (x) => {
    // Straight inflow, bends that grow over the first half wavelength.
    const start = 0.25 * lambda;
    if (x < start) return mid;
    const r = Math.min(1, (x - start) / (0.6 * lambda));
    return mid + amp * r * Math.sin((2 * Math.PI * (x - start)) / lambda);
  };
}

/** The floodplain rises gently away from the river. d = distance from the centreline. */
function plainRise(s, d) {
  const t = Math.max(0, Math.min(1, (d - s.channelWidth / 2) / (0.5 * s.width)));
  return 0.5 * s.channelDepth * t * (2 - t);
}

export function normalDepth(q, n, slope) {
  return Math.pow((q * n) / Math.sqrt(slope), 0.6);
}

export function buildReach(s, cells = CELLS.standard, seed = 7) {
  let dx = Math.sqrt((s.length * s.width) / cells);
  const nx = Math.round(s.length / dx);
  dx = s.length / nx;
  const ny = Math.round(s.width / dx);
  const n = nx * ny;
  const zb = new Float32Array(n), floor = new Float32Array(n), veg = new Float32Array(n), h = new Float32Array(n);
  const plain = new Uint8Array(n);
  const yc = centreline({ ...s, width: ny * dx });
  const hw = s.channelWidth / 2;
  const braided = s.planform === 'braided';
  const depth0 = Math.min(0.95 * s.channelDepth,
    normalDepth(s.base / s.channelWidth, grainRoughness(s.d50 / 1000), s.slope));
  const zTop = s.slope * s.length + 2.5 * s.channelDepth;
  const inlet = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const c = i + j * nx;
      const x = (i + 0.5) * dx, y = (j + 0.5) * dx;
      const valley = zTop - s.slope * x;
      // Distance measured at right angles to the centreline.
      const g = (yc(x + dx) - yc(x - dx)) / (2 * dx);
      const off = (y - yc(x)) / Math.sqrt(1 + g * g);
      const d = Math.abs(off);
      const inside = d < hw;
      let z = valley + 0.05 * s.channelDepth * noise(x / (2.5 * s.channelWidth), y / (2.5 * s.channelWidth), seed);
      if (inside) {
        z = valley - s.channelDepth;
        // Outer side of a bend slightly deeper, plus small irregularities.
        z += 0.05 * s.channelDepth * hash(i, j, seed + 1);
        if (braided) {
          z += 0.55 * s.channelDepth * noise(x / (0.55 * s.channelWidth), y / (0.13 * s.channelWidth), seed + 2);
          z += 0.3 * s.channelDepth * noise(x / (0.2 * s.channelWidth), y / (0.06 * s.channelWidth), seed + 3);
        }
        // Trained straight rivers usually carry low alternate bars.
        if (s.planform === 'straight') {
          z += 0.16 * s.channelDepth * Math.sin((2 * Math.PI * x) / (7 * s.channelWidth)) * Math.sin((Math.PI * off) / s.channelWidth);
        }
        h[c] = Math.max(0, valley - s.channelDepth + depth0 - z);
        if (i === 0) inlet.push(c);
      } else {
        veg[c] = 1;
        plain[c] = 1;
        // The plain rises gently away from the river.
        z += plainRise(s, d);
      }
      zb[c] = z;
      floor[c] = valley - s.channelDepth - s.erodibleDepth;
      // The bed at the outlet can shift sideways but not cut down.
      if (i > nx - 3) floor[c] = valley - 1.05 * s.channelDepth;
    }
  }
  return {
    type: 'reach', nx, ny, dx, zb, floor, veg, h, plain, slope: s.slope,
    channelDepth: s.channelDepth, channelWidth: s.channelWidth, inletCells: inlet, seed
  };
}

const line = (yc, off, x0, x1, step) => {
  const pts = [];
  for (let x = x0; x < x1; x += step) {
    const g = (yc(x + step / 4) - yc(x - step / 4)) / (step / 2);
    const k = Math.sqrt(1 + g * g);
    pts.push([x - (off * g) / k, yc(x) + off / k]);
  }
  const g = (yc(x1) - yc(x1 - step / 4)) / (step / 4), k = Math.sqrt(1 + g * g);
  pts.push([x1 - (off * g) / k, yc(x1) + off / k]);
  return pts;
};

/** Revetments along both banks of a trained reach. */
export function bankLines(s, sides = [-1, 1], x0 = 0, x1 = s.length) {
  const yc = centreline(s);
  const w = Math.max(1.6 * s.dx, 0.06 * s.channelWidth);
  return sides.map((k) => ({
    type: 'revetment', width: w, height: 0,
    points: line(yc, k * (s.channelWidth / 2 + 0.5 * w), x0, x1, s.channelWidth / 2)
  }));
}

/**
 * Design strategies, named after process spaces D (Riverbeds and Currents) and
 * E (Dynamic River Landscapes) of River.Space.Design (Prominski et al.).
 * How they are translated into the model is this tool's own interpretation.
 */
export const STRATEGIES = {
  none: { label: 'AS IT IS', note: 'No intervention.' },
  E1: { label: 'E1 · ALLOW CHANNEL MIGRATION', note: 'All bank protection is removed along the middle of the reach. The river decides.' },
  E2: { label: 'E2 · INITIATE CHANNEL DYNAMICS', note: 'One bank is opened, and groynes on the other bank push the current towards it.' },
  E3: { label: 'E3 · CREATE NEW CHANNELS', note: 'A second channel is dug through the floodplain; protection is removed at its mouths.' },
  E4: { label: 'E4 · RESTRICT CHANNEL DYNAMICS', note: 'Banks are opened, but buried (“sleeping”) reinforcement marks how far the river may go.' },
  D1: { label: 'D1 · DEFLECT THE CURRENT', note: 'Alternating groynes in a channel whose banks stay protected.' },
  D3: { label: 'D3 · VARY THE RIVERBED', note: 'Large single rocks and dead wood in the bed; scour and bars form around them.' },
  D4: { label: 'D4 · VARY THE BANK REINFORCEMENT', note: 'Protected and open stretches of bank alternate from side to side.' }
};

export function strategyOps(key, s) {
  const yc = centreline(s);
  const B = s.channelWidth, D = s.channelDepth, L = s.length, dx = s.dx;
  const at = (x, off) => [x, yc(x) + off];
  const ops = [];
  const open = (sides, x0, x1) => {
    for (const o of bankLines(s, sides, x0, x1)) ops.push({ ...o, type: 'remove', width: Math.max(4 * dx, 0.35 * B) });
  };
  const groyne = (x, side, reach) => ops.push({
    type: 'groyne', width: Math.max(1.6 * dx, 0.08 * B), height: 0.6 * D,
    points: [at(x, side * 0.56 * B), at(x + 0.12 * B, side * (0.5 - reach) * B)]
  });
  const x0 = 0.15 * L, x1 = 0.92 * L;
  if (key === 'E1') open([-1, 1], x0, x1);
  if (key === 'E2') {
    open([1], x0, x1);
    for (let x = x0 + 0.5 * B; x < 0.75 * L; x += 3.2 * B) groyne(x, -1, 0.42);
  }
  if (key === 'E3') {
    const off = Math.min(2.6 * B, 0.5 * s.width - 1.2 * B);
    const a = 0.2 * L, b = 0.8 * L;
    open([1], a - 0.8 * B, a + 1.2 * B);
    open([1], b - 1.2 * B, b + 0.8 * B);
    const pts = [], heights = [];
    for (let k = 0; k <= 20; k++) {
      const x = a + ((b - a) * k) / 20;
      const y = 0.55 * B + (off - 0.55 * B) * Math.pow(Math.sin((Math.PI * k) / 20), 0.7);
      pts.push(at(x, y));
      heights.push(0.95 * D + plainRise(s, y));
    }
    ops.push({ type: 'dig', points: pts, width: Math.max(0.6 * B, 5 * dx), height: 0.95 * D, heights });
  }
  if (key === 'E4') {
    open([-1, 1], x0, x1);
    const w = Math.max(1.6 * dx, 0.08 * B);
    const lim = Math.min(0.85 * B, 0.5 * s.width - B);
    for (const k of [-1, 1]) {
      const pts = [];
      for (let q = 0; q <= 16; q++) {
        const t = q / 16;
        const ease = Math.min(1, 6 * Math.min(t, 1 - t));
        pts.push(at(x0 - 0.4 * B + (x1 - x0 + 0.8 * B) * t, k * (0.55 * B + (lim - 0.55 * B) * ease)));
      }
      ops.push({ type: 'sleeping', points: pts, width: w, height: 0 });
    }
  }
  if (key === 'D1') {
    let side = 1;
    for (let x = x0; x < x1; x += 2.4 * B) { groyne(x, side, 0.4); side = -side; }
  }
  if (key === 'D3') {
    let k = 0;
    for (let x = x0; x < x1; x += 1.3 * B, k++) {
      const off = (k % 2 ? 0.22 : -0.2) * B * (0.7 + 0.3 * hash(k, 3, 5));
      if (k % 3 === 2) ops.push({ type: 'wood', width: Math.max(1.6 * dx, 0.08 * B), height: 0.5 * D, points: [at(x, off - 0.12 * B), at(x + 0.3 * B, off + 0.12 * B)] });
      else ops.push({ type: 'rock', width: Math.max(2 * dx, 0.1 * B), height: 0.55 * D, points: [at(x, off)] });
    }
  }
  if (key === 'D4') {
    let side = 1;
    for (let x = x0; x + 2 * B < x1; x += 3.6 * B) { open([side], x, x + 3 * B); side = -side; }
  }
  return ops;
}

/** Heights sampled from an imported model → simulation grid with one inflow. */
export function buildTerrain(grid, o) {
  const { nx, ny, dx, z } = grid;
  const n = nx * ny;
  const zb = Float32Array.from(z), floor = new Float32Array(n), veg = new Float32Array(n);
  const steep = Math.tan((28 * Math.PI) / 180);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const c = i + j * nx;
      const gx = (zb[c + (i < nx - 1)] - zb[c - (i > 0)]) / (dx * ((i < nx - 1) + (i > 0)));
      const gy = (zb[c + (j < ny - 1) * nx] - zb[c - (j > 0) * nx]) / (dx * ((j < ny - 1) + (j > 0)));
      const s = Math.hypot(gx, gy);
      // Steep slopes count as rock, flat ground as alluvium.
      floor[c] = zb[c] - o.erodibleDepth * Math.max(0, Math.min(1, 2 * (1 - s / steep)));
      veg[c] = 1;
    }
  }
  const inlet = [];
  const r = Math.max(1.1 * dx, o.inletWidth / 2);
  const [ix, iy] = o.inlet;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (Math.hypot((i + 0.5) * dx - ix, (j + 0.5) * dx - iy) <= r) inlet.push(i + j * nx);
  }
  if (!inlet.length) inlet.push(Math.min(nx - 1, Math.floor(ix / dx)) + Math.min(ny - 1, Math.floor(iy / dx)) * nx);
  return {
    type: 'terrain', nx, ny, dx, zb, floor, veg, h: null, slope: 0.005,
    channelDepth: o.channelDepth, channelWidth: o.inletWidth, inletCells: inlet, seed: 7
  };
}
