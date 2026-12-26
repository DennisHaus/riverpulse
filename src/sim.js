// River Pulse – physics core.
//
// Water:     depth-averaged shallow-water equations on a staggered grid.
// Sediment:  volume parcels (particles) that are picked up from the bed, travel
//            with the near-bed flow and settle again.
// Banks:     lateral retreat by near-bank shear stress, plus slope failure.
//
// No DOM and no Three.js in here: the same file runs in the web worker and in
// the Node tests. All values are SI units. The sources are listed in README.md.

export const G = 9.81;
export const RHO = 1000;
export const RHO_S = 2650;
export const R_SUB = RHO_S / RHO - 1; // submerged specific density, 1.65
export const POROSITY = 0.35;
const NU = 1.2e-6; // viscosity of water at about 13 °C
const KAPPA = 0.41;
export const WALL = 100; // height of the invisible wall beside the inflow, m
const REST = 0.1; // a parcel settles completely once this share of it is left

export const STRUCT = {
  NONE: 0, REVETMENT: 1, SLEEPING: 2, GROYNE: 3, ROCK: 4, WOOD: 5, SILL: 6, DIKE: 7, BODY: 8
};

export const DEFAULT_PARAMS = {
  d50: 0.03,            // grain size, m
  shieldsCritical: 0.0495,
  roughness: 1,         // multiplies the Strickler grain roughness
  bankCohesion: 0,      // additional critical shear stress of the bank, Pa
  rootStrength: 1.5,      // critical stress × (1 + rootStrength · vegetation)
  bankErodibility: 1,   // multiplies the lateral retreat rate
  reposeWet: 32,        // degrees
  reposeDry: 45,
  sideSlope: 1,         // strength of the side-slope effect on bedload direction
  spiral: 1,            // strength of the secondary (spiral) flow in bends
  supply: 1,            // sediment entering upstream / transport capacity
  acceleration: 20,     // morphological acceleration factor
  vegetationTime: 0,    // time until bare dry ground is overgrown, s (0 = off)
  rootDepth: 0.5,       // m
  maxParcels: 20000,
  tracers: 3500,
  hydrograph: { mode: 'constant', base: 100, peak: 300, duration: 86400, interval: 3 * 86400 }
};

/** Strickler grain roughness as Manning n. */
export function grainRoughness(d50) {
  return Math.pow(d50, 1 / 6) / 21.1;
}

/** Settling velocity, Ferguson & Church (2004). */
export function settlingVelocity(d) {
  return (R_SUB * G * d * d) / (18 * NU + Math.sqrt(0.75 * R_SUB * G * d * d * d));
}

/** Discharge at morphological time t. Floods rise in one third of their duration. */
export function dischargeAt(hydrograph, t) {
  const { mode, base, peak, duration, interval } = hydrograph;
  if (mode !== 'pulses') return base;
  const period = Math.max(interval, duration);
  // A short lead at base flow, so that the first flood is seen to arrive.
  const phase = (((t - 0.1 * period) % period) + period) % period;
  if (t < 0.1 * period || phase > duration) return base;
  const x = phase / duration;
  const rise = 1 / 3;
  const s = x < rise ? x / rise : (1 - x) / (1 - rise);
  return base + (peak - base) * s * s * (3 - 2 * s);
}

/** Bed-load / total-load capacity, volume of solids per metre width, m²/s. */
export function transportCapacity(theta, thetaC, d, cf) {
  if (theta <= thetaC) return 0;
  const unit = Math.sqrt(R_SUB * G * d) * d;
  if (d >= 0.002) return 3.97 * Math.pow(theta - thetaC, 1.5) * unit; // Wong & Parker 2006
  return (0.05 / cf) * Math.pow(theta, 2.5) * unit;                  // Engelund & Hansen 1967
}

// Small, fast, seedable random generator, so that every run is repeatable.
function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class RiverSim {
  /**
   * scene: { nx, ny, dx, zb, floor, veg, h, slope, type: 'reach' | 'terrain',
   *          inletCells, channelDepth, outside }
   * outside: 1 marks cells beyond a free outline (polygon). Water and sediment
   * that reach them leave the model.
   */
  constructor(scene, params = {}) {
    this.p = { ...DEFAULT_PARAMS, ...params };
    const { nx, ny, dx } = scene;
    const n = nx * ny;
    this.nx = nx; this.ny = ny; this.dx = dx; this.n = n;
    this.type = scene.type;
    this.slope = scene.slope;
    this.channelDepth = scene.channelDepth;

    this.zb = Float64Array.from(scene.zb);
    this.z0 = Float64Array.from(scene.zb);         // reference for the change map
    this.floor = Float32Array.from(scene.floor);   // material below is not erodible
    this.floorNatural = Float32Array.from(scene.floor);
    this.veg = scene.veg ? Float32Array.from(scene.veg) : new Float32Array(n);
    this.h = scene.h ? Float32Array.from(scene.h) : new Float32Array(n);
    this.struct = new Uint8Array(n);
    this.raise = new Float32Array(n);              // height added by structures
    this.drag = new Float32Array(n);               // dead wood, 1/m
    // Ground outside the initial channel counts as bank material.
    this.plain = scene.plain ? Uint8Array.from(scene.plain) : new Uint8Array(n);
    this.bank = Float32Array.from(this.plain);     // share of bank material at the surface

    this.U = new Float32Array((nx + 1) * ny);
    this.V = new Float32Array(nx * (ny + 1));
    this.U2 = new Float32Array((nx + 1) * ny);
    this.V2 = new Float32Array(nx * (ny + 1));
    this.QX = new Float32Array((nx + 1) * ny);
    this.QY = new Float32Array(nx * (ny + 1));
    this.lim = new Float32Array(n).fill(1);

    this.uc = new Float32Array(n);
    this.vc = new Float32Array(n);
    this.theta = new Float32Array(n);
    this.curv = new Float32Array(n);
    this.pu = new Float32Array(n);                 // parcel velocity
    this.pv = new Float32Array(n);
    this.kd = new Float32Array(n);                 // settling rate, 1/s
    this.creep = new Float32Array(n);              // side-slope creep, m²/s
    this.pending = new Float32Array(n);            // picked up, not yet a parcel, m³
    this.active = new Uint8Array(n);
    this.fixed = new Uint8Array(n);                // inflow zone, bed held in place
    this.everWet = new Uint8Array(n);

    this.filled = !!scene.h;
    this.inlet = Int32Array.from(scene.inletCells);
    this.inletWeight = new Float32Array(this.inlet.length);
    if (this.type === 'reach') {
      for (let j = 0; j < ny; j++) for (let i = 0; i < 2; i++) this.fixed[i + j * nx] = 1;
    } else {
      for (const c of this.inlet) this.fixed[c] = 1;
      // Water that enters near the edge must not leave there again.
      this.closed = new Uint8Array(n);
      const r = Math.max(4, 3 * Math.sqrt(this.inlet.length));
      let ci = 0, cj = 0;
      for (const c of this.inlet) { ci += (c % nx) / this.inlet.length; cj += Math.floor(c / nx) / this.inlet.length; }
      for (let c = 0; c < n; c++) if (Math.hypot((c % nx) - ci, Math.floor(c / nx) - cj) < r) this.closed[c] = 1;
    }
    this.out = scene.outside ? Uint8Array.from(scene.outside) : null;
    this.wall = null;
    if (this.out) this.outline();

    // Wet extent of every row. All loops run between these limits, which keeps
    // large grids with a narrow river fast.
    this.A = new Int32Array(ny); this.B = new Int32Array(ny);
    this.A2 = new Int32Array(ny); this.B2 = new Int32Array(ny);
    this.fullSlopes = 0;  // check all slopes, not only the wet ones, this many times
    this.outVolume = 0;
    this.outRate = 0;

    const cap = this.p.maxParcels;
    this.cap = cap;
    this.count = 0;
    this.px = new Float32Array(cap);
    this.py = new Float32Array(cap);
    this.pvol = new Float32Array(cap);
    this.pini = new Float32Array(cap);
    this.pbank = new Float32Array(cap);
    this.weights = new Float32Array(4);
    this.parcelVolume = 0.02 * Math.max(dx, 25 * this.p.d50) ** 2 * Math.max(this.p.d50, 0.004 * this.channelDepth);
    this.parcelMin = this.parcelVolume * 1e-4;

    this.tcap = this.p.tracers;
    this.tx = new Float32Array(this.tcap);
    this.ty = new Float32Array(this.tcap);
    this.tage = new Float32Array(this.tcap).fill(-1);

    this.rand = mulberry(scene.seed ?? 7);
    this.time = 0;        // morphological time, s
    this.hydroTime = 0;   // time of the water, s
    this.stepCount = 0;
    this.maxWave = 0;
    this.Q = 0;
    this.sedIn = 0;
    this.sedOut = 0;
    this.warm = false;    // water has filled the channel, sediment may move
    this.warmSteps = 0;
    this.morphDt = 0;
    this.updateDerived();
    this.kd.fill(1e3);
    this.spans(true);
    this.computeWave();
  }

  /** Prepare the cells along a free outline. */
  outline() {
    const { nx, ny, out, zb, z0, floor, floorNatural } = this;
    this.wall = new Uint8Array(this.n);
    const rim = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const c = i + j * nx;
      let near = 0;
      for (const [u, v] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const a = i + u, b = j + v;
        if (a < 0 || b < 0 || a >= nx || b >= ny) continue;
        if (out[a + b * nx] !== out[c]) near++;
      }
      if (!out[c]) { if (near) floor[c] = floorNatural[c] = zb[c]; continue; }
      if (this.closed[c]) {
        // No way out beside the inflow.
        this.wall[c] = 1;
        zb[c] += WALL; z0[c] += WALL;
      } else if (near) rim.push(c);
      floor[c] = floorNatural[c] = zb[c];
    }
    this.rim = Int32Array.from(rim);
  }

  /** Measure the wet extent of the rows again and clear what has fallen dry. */
  spans(first = false) {
    const { nx, ny, h, A, B } = this;
    for (let j = 0; j < ny; j++) {
      const o = j * nx;
      const from = first ? 0 : A[j], to = first ? nx - 1 : B[j];
      let a = from, b = to;
      while (a <= to && h[o + a] <= 0) a++;
      while (b >= a && h[o + b] <= 0) b--;
      if (a > b) { a = nx; b = -1; } else { a = Math.max(0, a - 2); b = Math.min(nx - 1, b + 2); }
      if (!first) {
        const clear = (i) => {
          const c = o + i;
          for (const f of [this.U, this.U2, this.QX]) { f[c + j] = 0; f[c + j + 1] = 0; }
          for (const f of [this.V, this.V2, this.QY]) { f[c] = 0; f[c + nx] = 0; }
          this.uc[c] = this.vc[c] = this.theta[c] = this.pu[c] = this.pv[c] = this.creep[c] = this.curv[c] = 0;
        };
        for (let i = from; i <= Math.min(to, a - 1); i++) clear(i);
        for (let i = Math.max(from, b + 1); i <= to; i++) clear(i);
      }
      A[j] = a; B[j] = b;
    }
    for (const c of this.inlet) {
      const j = (c / nx) | 0, i = c - j * nx;
      if (i < A[j]) A[j] = i;
      if (i > B[j]) B[j] = i;
    }
  }

  setParams(params) {
    Object.assign(this.p, params);
    this.updateDerived();
  }

  updateDerived() {
    const p = this.p;
    this.n0 = grainRoughness(p.d50);
    this.nTotal = this.n0 * p.roughness;
    this.ws = settlingVelocity(p.d50);
    this.vs = Math.sqrt(R_SUB * G * p.d50);
    this.hd = Math.max(1e-4, 0.004 * this.channelDepth); // dry below this depth
    this.tanWet = Math.tan((p.reposeWet * Math.PI) / 180);
    this.tanDry = Math.tan((p.reposeDry * Math.PI) / 180);
  }

  computeWave() {
    let m = 0;
    for (let c = 0; c < this.n; c++) if (this.h[c] > m) m = this.h[c];
    this.maxWave = Math.sqrt(G * Math.max(m, 0.2 * this.channelDepth)) * 2;
  }

  // ------------------------------------------------------------------ water

  step() {
    const dt = Math.min((0.5 * this.dx) / Math.max(this.maxWave, 1e-3), 2);
    this.dt = dt;
    this.Q = dischargeAt(this.p.hydrograph, this.time);
    if (this.stepCount % 64 === 63) this.spans();
    this.momentum(dt);
    this.continuity(dt);
    this.hydroTime += dt;
    this.stepCount++;
    if (this.warm) {
      this.time += dt * this.p.acceleration;
      this.morphDt += dt;
    }
    this.advectTracers(dt);
    if (!this.warm) { this.warmUp(); return dt; }
    if (this.stepCount % 2 === 0) {
      this.sediment(this.morphDt);
      this.morphDt = 0;
    }
    return dt;
  }

  /** Let the water find its way before the bed starts to move. */
  warmUp() {
    const steps = ++this.warmSteps;
    const reach = this.type === 'reach';
    if (steps < 300) return;
    if (!reach && steps < (this.filled ? 500 : 8000)) {
      if (steps % 50) return;
      if (this.outflow() < 0.8 * this.Q) return;
    }
    this.warm = true;
    if (!reach) {
      // The water has shown where the river is: bare bed there, plain elsewhere.
      for (let c = 0; c < this.n; c++) {
        const river = this.h[c] > 0.12 * this.channelDepth;
        this.bank[c] = this.plain[c] = river ? 0 : 1;
        if (river) this.veg[c] = 0;
      }
    }
  }

  outflow() {
    if (this.out) return this.outRate;
    const { nx, ny, dx, QX, QY } = this;
    let q = 0;
    for (let j = 0; j < ny; j++) {
      q += QX[nx + j * (nx + 1)];
      if (this.type !== 'reach') q -= QX[j * (nx + 1)];
    }
    for (let i = 0; i < nx; i++) q += QY[i + ny * nx] - QY[i];
    return q * dx;
  }

  momentum(dt) {
    const { nx, ny, dx, zb, h, U, V, U2, V2, QX, QY, hd, veg, drag, A, B } = this;
    const n1 = nx + 1;
    const gn2 = G * this.nTotal * this.nTotal;
    const inv = 1 / dx;
    // Lateral mixing by turbulence, ν = 0.4 u* h (Fischer et al. 1979).
    const mix = 0.4 * Math.sqrt(gn2) * inv * inv;
    let wave = 0;

    for (let j = 0; j < ny; j++) {
      const last = Math.min(nx - 1, B[j] + 1);
      for (let i = Math.max(1, A[j]); i <= last; i++) {
        const R = i + j * nx, L = R - 1, f = i + j * n1;
        const hL = h[L], hR = h[R];
        if (hL <= hd && hR <= hd) { U2[f] = 0; continue; }
        const zL = zb[L] + hL, zR = zb[R] + hR;
        const zm = zb[L] > zb[R] ? zb[L] : zb[R];
        let u = U[f];
        let hf = (u > 0 ? zL : u < 0 ? zR : zL > zR ? zL : zR) - zm;
        if (hf <= hd) {
          hf = (zL > zR ? zL : zR) - zm;
          if (hf <= hd) { U2[f] = 0; continue; }
          u = 0;
        }
        const grad = ((zR > zm ? zR : zm) - (zL > zm ? zL : zm)) * inv;
        // Momentum-conserving upwind advection (Stelling & Duinmeijer 2003).
        const qL = 0.5 * (QX[f - 1] + QX[f]);
        const qR = 0.5 * (QX[f] + QX[f + 1]);
        const qB = 0.5 * (QY[L] + QY[R]);
        const qT = 0.5 * (QY[L + nx] + QY[R + nx]);
        let adv = 0;
        if (qR < 0) adv += qR * (U[f + 1] - u);
        if (qL > 0) adv += qL * (u - U[f - 1]);
        if (qT < 0 && j < ny - 1) adv += qT * (U[f + n1] - u);
        if (qB > 0 && j > 0) adv += qB * (u - U[f - n1]);
        let hbar = 0.5 * (hL + hR);
        if (hbar < hf) hbar = hf;
        adv *= inv / hbar;
        const v = 0.25 * (V[L] + V[R] + V[L + nx] + V[R + nx]);
        const sp = Math.sqrt(u * u + v * v);
        const vg = 1 + 0.5 * (veg[L] + veg[R]);
        const cb = Math.cbrt(hf);
        const fr = (gn2 * vg * vg * sp) / (hf * cb) + 0.25 * (drag[L] + drag[R]) * sp;
        let vis = 0;
        if (j > 0 && U[f - n1] !== 0) vis += U[f - n1] - u;
        if (j < ny - 1 && U[f + n1] !== 0) vis += U[f + n1] - u;
        vis *= Math.min((mix * sp * hf) / Math.sqrt(cb), 0.2 / dt);
        let un = (u - dt * (adv + G * grad - vis)) / (1 + dt * fr);
        const lim = 2.5 * Math.sqrt(G * hf);
        if (un > lim) un = lim; else if (un < -lim) un = -lim;
        U2[f] = un;
        const w = Math.abs(un) + Math.abs(v) + Math.sqrt(G * hf);
        if (w > wave) wave = w;
      }
    }

    for (let j = 1; j < ny; j++) {
      const last = Math.max(B[j - 1], B[j]);
      for (let i = Math.min(A[j - 1], A[j]); i <= last; i++) {
        const T = i + j * nx, B = T - nx, f = T;
        const hB = h[B], hT = h[T];
        if (hB <= hd && hT <= hd) { V2[f] = 0; continue; }
        const zB = zb[B] + hB, zT = zb[T] + hT;
        const zm = zb[B] > zb[T] ? zb[B] : zb[T];
        let v = V[f];
        let hf = (v > 0 ? zB : v < 0 ? zT : zB > zT ? zB : zT) - zm;
        if (hf <= hd) {
          hf = (zB > zT ? zB : zT) - zm;
          if (hf <= hd) { V2[f] = 0; continue; }
          v = 0;
        }
        const grad = ((zT > zm ? zT : zm) - (zB > zm ? zB : zm)) * inv;
        const fb = i + (j - 1) * n1, ft = fb + n1;
        const qB = 0.5 * (QY[f - nx] + QY[f]);
        const qT = 0.5 * (QY[f] + QY[f + nx]);
        const qL = 0.5 * (QX[fb] + QX[ft]);
        const qR = 0.5 * (QX[fb + 1] + QX[ft + 1]);
        let adv = 0;
        if (qT < 0) adv += qT * (V[f + nx] - v);
        if (qB > 0) adv += qB * (v - V[f - nx]);
        if (qR < 0 && i < nx - 1) adv += qR * (V[f + 1] - v);
        if (qL > 0 && i > 0) adv += qL * (v - V[f - 1]);
        let hbar = 0.5 * (hB + hT);
        if (hbar < hf) hbar = hf;
        adv *= inv / hbar;
        const u = 0.25 * (U[fb] + U[fb + 1] + U[ft] + U[ft + 1]);
        const sp = Math.sqrt(u * u + v * v);
        const vg = 1 + 0.5 * (veg[B] + veg[T]);
        const cb = Math.cbrt(hf);
        const fr = (gn2 * vg * vg * sp) / (hf * cb) + 0.25 * (drag[B] + drag[T]) * sp;
        let vis = 0;
        if (i > 0 && V[f - 1] !== 0) vis += V[f - 1] - v;
        if (i < nx - 1 && V[f + 1] !== 0) vis += V[f + 1] - v;
        vis *= Math.min((mix * sp * hf) / Math.sqrt(cb), 0.2 / dt);
        let vn = (v - dt * (adv + G * grad - vis)) / (1 + dt * fr);
        const lim = 2.5 * Math.sqrt(G * hf);
        if (vn > lim) vn = lim; else if (vn < -lim) vn = -lim;
        V2[f] = vn;
        const w = Math.abs(vn) + Math.abs(u) + Math.sqrt(G * hf);
        if (w > wave) wave = w;
      }
    }

    this.maxWave = Math.max(wave, 0.5 * Math.sqrt(G * this.channelDepth));
    this.U = U2; this.U2 = U;
    this.V = V2; this.V2 = V;
  }

  continuity(dt) {
    const { nx, ny, dx, zb, h, U, V, QX, QY, hd, lim, inlet, inletWeight, A, B, A2, B2, out } = this;
    const n1 = nx + 1;
    const k = dt / dx;
    const reach = this.type === 'reach';

    for (let j = 0; j < ny; j++) {
      const last = Math.min(nx - 1, B[j] + 1);
      for (let i = Math.max(1, A[j]); i <= last; i++) {
        const f = i + j * n1, u = U[f];
        if (u === 0) { QX[f] = 0; continue; }
        const R = i + j * nx, L = R - 1;
        const hf = (u > 0 ? zb[L] + h[L] : zb[R] + h[R]) - (zb[L] > zb[R] ? zb[L] : zb[R]);
        QX[f] = hf > 0 ? u * hf : 0;
      }
      // Outflow with the friction slope of the valley.
      const e = nx - 1 + j * nx;
      this.edgeOutflow(QX, U, nx + j * n1, e, e - 1, 1);
      if (reach) { QX[j * n1] = 0; U[j * n1] = 0; }
      else this.edgeOutflow(QX, U, j * n1, j * nx, j * nx + 1, -1);
    }
    for (let j = 1; j < ny; j++) {
      const last = Math.max(B[j - 1], B[j]);
      for (let i = Math.min(A[j - 1], A[j]); i <= last; i++) {
        const f = i + j * nx, v = V[f];
        if (v === 0) { QY[f] = 0; continue; }
        const B = f - nx;
        const hf = (v > 0 ? zb[B] + h[B] : zb[f] + h[f]) - (zb[B] > zb[f] ? zb[B] : zb[f]);
        QY[f] = hf > 0 ? v * hf : 0;
      }
    }
    if (!reach) {
      for (let i = 0; i < nx; i++) {
        this.edgeOutflow(QY, V, i, i, i + nx, -1);
        const e = i + (ny - 1) * nx;
        this.edgeOutflow(QY, V, i + ny * nx, e, e - nx, 1);
      }
    }

    // Inflow, spread by conveyance h^(5/3).
    let sum = 0;
    for (let q = 0; q < inlet.length; q++) {
      const d = Math.max(h[inlet[q]], hd);
      inletWeight[q] = Math.pow(d, 5 / 3);
      sum += inletWeight[q];
    }
    if (reach) {
      for (let q = 0; q < inlet.length; q++) {
        const c = inlet[q], f = ((c / nx) | 0) * n1;
        QX[f] = (this.Q / dx) * (inletWeight[q] / sum);
        U[f] = QX[f] / Math.max(h[c], hd);
      }
    }

    // No cell may lose more water than it holds.
    for (let j = 0; j < ny; j++) {
      const end = B[j] + j * nx;
      for (let c = A[j] + j * nx; c <= end; c++) {
        if (h[c] <= 0) { lim[c] = 0; continue; }
        const w = QX[c + j], e = QX[c + j + 1], b = QY[c], t = QY[c + nx];
        const out = ((e > 0 ? e : 0) - (w < 0 ? w : 0) + (t > 0 ? t : 0) - (b < 0 ? b : 0)) * k;
        lim[c] = out > h[c] ? h[c] / out : 1;
      }
    }
    for (let j = 0; j < ny; j++) {
      const last = Math.min(nx, B[j] + 1);
      for (let i = A[j]; i <= last; i++) {
        const f = i + j * n1, q = QX[f];
        if (q > 0) { if (i > 0) QX[f] = q * lim[i - 1 + j * nx]; }
        else if (q < 0 && i < nx) QX[f] = q * lim[i + j * nx];
      }
    }
    for (let j = 0; j <= ny; j++) {
      const last = Math.max(j > 0 ? B[j - 1] : -1, j < ny ? B[j] : -1);
      for (let i = Math.min(j > 0 ? A[j - 1] : nx, j < ny ? A[j] : nx); i <= last; i++) {
        const f = i + j * nx, q = QY[f];
        if (q > 0) { if (j > 0) QY[f] = q * lim[f - nx]; }
        else if (q < 0 && j < ny) QY[f] = q * lim[f];
      }
    }
    let left = 0;
    for (let j = 0; j < ny; j++) {
      const o = j * nx;
      let a = A[j] - 1, b = B[j] + 1;
      if (j > 0) { if (A[j - 1] < a) a = A[j - 1]; if (B[j - 1] > b) b = B[j - 1]; }
      if (j < ny - 1) { if (A[j + 1] < a) a = A[j + 1]; if (B[j + 1] > b) b = B[j + 1]; }
      if (a < 0) a = 0;
      if (b > nx - 1) b = nx - 1;
      let na = nx, nb = -1;
      for (let i = a; i <= b; i++) {
        const c = o + i;
        const d = h[c] + k * (QX[c + j] - QX[c + j + 1] + QY[c] - QY[c + nx]);
        if (out !== null && out[c]) { left += d - h[c]; h[c] = 0; continue; }
        if (d > 0) { h[c] = d; if (i < na) na = i; nb = i; } else h[c] = 0;
      }
      A2[j] = na; B2[j] = nb;
    }
    for (let j = 0; j < ny; j++) { if (A2[j] < A[j]) A[j] = A2[j]; if (B2[j] > B[j]) B[j] = B2[j]; }
    if (out !== null) {
      this.outVolume += left * dx * dx;
      this.outRate += 0.02 * ((left * dx * dx) / dt - this.outRate);
      this.rimLevel();
    }
    if (!reach) {
      const add = (this.Q * dt) / (dx * dx * sum);
      for (let q = 0; q < inlet.length; q++) h[inlet[q]] += add * inletWeight[q];
    }
  }

  /** Water level just outside the outline: the level inside less the river's fall. */
  rimLevel() {
    const { nx, ny, dx, rim, out, h, hd, zb, A, B } = this;
    const fall = this.slope * dx;
    for (let q = 0; q < rim.length; q++) {
      const c = rim[q], j = (c / nx) | 0, i = c - j * nx;
      let s = 0, m = 0;
      if (i > 0 && !out[c - 1] && h[c - 1] > hd) { s += zb[c - 1] + h[c - 1]; m++; }
      if (i < nx - 1 && !out[c + 1] && h[c + 1] > hd) { s += zb[c + 1] + h[c + 1]; m++; }
      if (j > 0 && !out[c - nx] && h[c - nx] > hd) { s += zb[c - nx] + h[c - nx]; m++; }
      if (j < ny - 1 && !out[c + nx] && h[c + nx] > hd) { s += zb[c + nx] + h[c + nx]; m++; }
      if (!m) continue;
      const d = s / m - fall - zb[c];
      if (d <= 0) continue;
      h[c] = d;
      if (i < A[j]) A[j] = i;
      if (i > B[j]) B[j] = i;
    }
  }

  edgeOutflow(Q, W, f, c, inner, sign) {
    const d = this.h[c];
    if (d <= this.hd || (this.closed && this.closed[c])) { Q[f] = 0; W[f] = 0; return; }
    const s = this.type === 'reach'
      ? this.slope
      : Math.min(0.1, Math.max(0.002, (this.zb[inner] - this.zb[c]) / this.dx));
    const u = Math.min((Math.cbrt(d * d) * Math.sqrt(s)) / this.nTotal, 1.5 * Math.sqrt(G * d));
    W[f] = sign * u;
    Q[f] = sign * u * d;
  }

  // --------------------------------------------------------------- sediment

  sediment(dt) {
    const { nx, ny, dx, zb, h, floor, U, V, hd, p, veg, uc, vc, theta, curv, active, A, B } = this;
    const { d50 } = p;
    const n1 = nx + 1;
    const M = p.acceleration;
    const n2 = this.n0 * this.n0;
    const area = dx * dx;
    const thetaUnit = 1 / ((RHO_S - RHO) * G * d50);
    const cohesion = p.bankCohesion * thetaUnit;
    const tanPhi = this.tanWet;
    const minStep = Math.max(100 * d50, 2 * dx); // travel distance per pick-up (Einstein 1950)
    const thC0 = p.shieldsCritical;
    const bulk = 1 / (1 - POROSITY);
    const { pu, pv, kd, pending, fixed } = this;
    const slip = 0.11 * this.vs;

    // Velocities at the cell centres.
    for (let j = 0; j < ny; j++) {
      const end = B[j] + j * nx;
      for (let c = A[j] + j * nx; c <= end; c++) {
        if (h[c] > hd) {
          const a = U[c + j], b = U[c + j + 1], s = V[c], t = V[c + nx];
          uc[c] = 0.5 * (a + b);
          vc[c] = 0.5 * (s + t);
          active[c] = 1;
          this.everWet[c] = 1;
        } else { uc[c] = 0; vc[c] = 0; }
      }
    }

    for (let j = 0; j < ny; j++) {
      for (let i = A[j], c = A[j] + j * nx; i <= B[j]; i++, c++) {
        const d = h[c];
        if (d <= hd) { theta[c] = 0; pu[c] = 0; pv[c] = 0; kd[c] = 1e3; this.creep[c] = 0; continue; }
        const u = uc[c], v = vc[c];
        const sp = Math.sqrt(u * u + v * v) + 1e-9;
        const cf = (G * n2) / Math.cbrt(d);
        const th = RHO * cf * sp * sp * thetaUnit;
        theta[c] = th;
        const ex = u / sp, ey = v / sp;

        // Bed slope, taken from wet neighbours only.
        const z = zb[c];
        const w = i > 0 && h[c - 1] > hd ? c - 1 : c, e = i < nx - 1 && h[c + 1] > hd ? c + 1 : c;
        const s = j > 0 && h[c - nx] > hd ? c - nx : c, t = j < ny - 1 && h[c + nx] > hd ? c + nx : c;
        let gx = (zb[e] - zb[w]) / (dx * ((e !== c) + (w !== c) || 1));
        let gy = (zb[t] - zb[s]) / (dx * ((t !== c) + (s !== c) || 1));
        const gm = Math.sqrt(gx * gx + gy * gy);
        if (gm > 0.6) { gx *= 0.6 / gm; gy *= 0.6 / gm; }

        // Threshold of motion on a sloping bed (Soulsby 1997).
        let fac = 1;
        if (gm > 1e-4) {
          const tanB = Math.min(gm, 0.95 * tanPhi);
          const cosB = 1 / Math.sqrt(1 + tanB * tanB), sinB = tanB * cosB;
          const cosP = Math.max(-1, Math.min(1, (ex * gx + ey * gy) / Math.min(gm, 0.6)));
          const under = cosB * cosB * tanPhi * tanPhi - (1 - cosP * cosP) * sinB * sinB;
          fac = (cosP * sinB + Math.sqrt(under > 0 ? under : 0)) / tanPhi;
          fac = fac < 0.1 ? 0.1 : fac;
        }
        const thC = thC0 * fac * (1 + p.rootStrength * veg[c]);

        // Streamline curvature drives the spiral flow; relaxed over time.
        const iw = i > 0 ? c - 1 : c, ie = i < nx - 1 ? c + 1 : c;
        const js = j > 0 ? c - nx : c, jt = j < ny - 1 ? c + nx : c;
        let k = 0;
        if (h[iw] > hd && h[ie] > hd && h[js] > hd && h[jt] > hd) {
          const i2 = 0.5 / dx;
          const uy = (uc[jt] - uc[js]) * i2, vx = (vc[ie] - vc[iw]) * i2;
          const ux = (uc[ie] - uc[iw]) * i2, vy = (vc[jt] - vc[js]) * i2;
          k = (u * u * vx - v * v * uy + u * v * (vy - ux)) / (sp * sp * sp);
          const km = 0.5 / dx; if (k > km) k = km; else if (k < -km) k = -km;
        }
        curv[c] += 0.1 * (k - curv[c]);

        const ustar = Math.sqrt(cf) * sp;
        const rouse = ustar / this.ws;
        const f = 9 * Math.pow(d50 / d, 0.3) * Math.sqrt(th) + 0.05; // Talmon et al. 1995
        const sl = p.sideSlope / f;
        const A = (p.spiral * 2 / (KAPPA * KAPPA)) * (1 - Math.min(0.9, Math.sqrt(cf) / KAPPA));
        let tw = A * d * curv[c];
        if (tw > 0.6) tw = 0.6; else if (tw < -0.6) tw = -0.6;
        let mx = ex - tw * ey - sl * gx;
        let my = ey + tw * ex - sl * gy;
        const mm = Math.sqrt(mx * mx + my * my) + 1e-9;
        mx /= mm; my /= mm;

        // Grain velocity (Lajeunesse et al. 2010); suspended grains move with the water.
        let vp, hop = minStep;
        if (th > thC) {
          vp = Math.min(sp, 4.4 * this.vs * (Math.sqrt(th) - Math.sqrt(thC)) + slip);
          if (rouse > 1) {
            vp = Math.max(vp, sp * Math.min(1, rouse - 1));
            hop = Math.max(hop, Math.min((d * sp) / this.ws, 40 * dx));
          }
          kd[c] = vp / hop;
        } else {
          vp = Math.min(sp, slip);
          kd[c] = vp / hop + this.ws / Math.max(d, 0.1 * this.channelDepth);
        }
        // With acceleration M the bed changes M times faster than the water moves.
        // Parcels then travel up to M times faster too, but never faster than the
        // water. The step length, and with it the pattern, stays the same.
        const boost = Math.max(1, Math.min(M, sp / vp));
        vp *= boost; kd[c] *= boost;
        pu[c] = mx * vp; pv[c] = my * vp;

        const qb = transportCapacity(th, thC, d50, cf);
        this.creep[c] = qb * sl * bulk;
        if (qb <= 0) continue;
        if (fixed[c]) {
          // The inflow zone delivers sediment at the chosen share of the capacity.
          const share = this.type === 'reach' ? (i === 1 ? qb * dx : 0) : (qb / hop) * area;
          const vol = share * bulk * dt * M * p.supply;
          this.sedIn += vol;
          pending[c] += vol;
        } else {
          let dz = (qb / hop) * bulk * dt * M;
          const room = z - floor[c];
          if (dz > 0.08 * d) dz = 0.08 * d;
          if (dz > room) dz = room;
          if (dz <= 0) continue;
          this.lower(c, dz);
          pending[c] += dz * area;
        }
        if (pending[c] >= this.parcelVolume) this.spawn(c, i, j);
      }
    }

    this.banks(dt * M, thC0, cohesion, bulk);
    this.moveParcels(dt);
    this.sideCreep(dt * M);
    this.slopes();
    if (p.vegetationTime > 0) this.growVegetation(dt * M);

    // Keep the number of parcels in a useful range. A change only shows after the
    // lifetime of a parcel, so the volume is adjusted at that pace.
    const life = Math.max(8, minStep / (0.3 * this.maxWave * dt));
    if (this.count > 0.75 * this.cap) this.parcelVolume *= 1 + 0.8 / life;
    else if (this.count < 0.45 * this.cap && this.parcelVolume > this.parcelMin) this.parcelVolume *= 1 - 0.4 / life;
  }

  /** Lower the bed; the water level stays where it is. */
  lower(c, dz) {
    const { zb, h, veg, bank, floor, hd } = this;
    zb[c] -= dz;
    if (h[c] > hd) h[c] += dz;
    if (veg[c] > 0) veg[c] = Math.max(0, veg[c] - dz / this.p.rootDepth);
    const layer = 0.1 * this.channelDepth;
    const below = this.plain[c] && zb[c] > this.z0[c] - this.channelDepth ? 1 : 0;
    bank[c] += (below - bank[c]) * Math.min(1, dz / layer);
    if (zb[c] < floor[c]) zb[c] = floor[c];
  }

  /** Raise the bed by dz with material of which `share` comes from banks. */
  lift(c, dz, share) {
    const { zb, h, veg, bank } = this;
    zb[c] += dz;
    if (h[c] > dz) h[c] -= dz; else h[c] = 0;
    if (veg[c] > 0) veg[c] = Math.max(0, veg[c] - (0.5 * dz) / this.p.rootDepth);
    const layer = 0.1 * this.channelDepth;
    bank[c] += (share - bank[c]) * Math.min(1, dz / layer);
  }

  spawn(c, i, j) {
    if (this.count >= this.cap) return;
    const k = this.count++;
    this.px[k] = (i + this.rand()) * this.dx;
    this.py[k] = (j + this.rand()) * this.dx;
    this.pvol[k] = this.pini[k] = this.pending[c];
    this.pbank[k] = this.bank[c];
    this.pending[c] = 0;
  }

  /**
   * Lateral erosion. A wet cell attacks a higher neighbour with 75 % of its bed
   * shear stress. The retreat rate is the pick-up rate of the same grains, so
   * bed and bank follow one law; cohesion and roots raise the threshold.
   * The failed material lands at the toe and has to be carried off by the flow.
   */
  banks(dtm, thC0, cohesion, bulk) {
    const { nx, ny, dx, zb, h, floor, theta, hd, p, veg, fixed, A, B, out } = this;
    const rate0 = p.bankErodibility * 3.97 * this.vs * p.d50 * bulk / (100 * p.d50);
    const off = [-1, 1, -nx, nx];
    for (let j = 0; j < ny; j++) {
      for (let i = A[j]; i <= B[j]; i++) {
        const c = i + j * nx;
        const d = h[c];
        const th = 0.75 * theta[c];
        if (d <= 2 * hd || th <= 0.85 * thC0 || (out !== null && out[c])) continue;
        for (let q = 0; q < 4; q++) {
          if ((q === 0 && i === 0) || (q === 1 && i === nx - 1) || (q === 2 && j === 0) || (q === 3 && j === ny - 1)) continue;
          const b = c + off[q];
          if (fixed[b] || (out !== null && out[b])) continue;
          const step = zb[b] - zb[c];
          if (step < 0.35 * d || h[b] > 0.5 * d) continue;
          // Roots only hold the part of the bank they reach.
          const rooted = Math.min(1, (p.rootDepth * Math.max(1, veg[b])) / step);
          const crit = 0.85 * thC0 * (1 + p.rootStrength * veg[b] * rooted) + cohesion;
          if (th <= crit) continue;
          const x = th - crit;
          let dz = (rate0 * x * Math.sqrt(x) * dtm * Math.max(step, 0.5 * d)) / dx;
          dz = Math.min(dz, 0.25 * step, zb[b] - floor[b]);
          if (dz <= 0) continue;
          this.lower(b, dz);
          this.lift(c, dz, 1);
          this.active[b] = 1;
        }
      }
    }
  }

  moveParcels(dt) {
    const { nx, ny, dx, px, py, pvol, pini, pbank, pu, pv, kd, h, zb, hd, fixed, out } = this;
    const area = dx * dx, inv = 1 / dx;
    const X = nx * dx, Y = ny * dx;
    let k = 0;
    while (k < this.count) {
      const x = px[k], y = py[k];
      let i = (x * inv) | 0, j = (y * inv) | 0;
      const c = i + j * nx;
      // Bilinear parcel velocity from the four nearest wet cells.
      const fx = x * inv - 0.5, fy = y * inv - 0.5;
      let i0 = Math.floor(fx), j0 = Math.floor(fy);
      const ax = fx - i0, ay = fy - j0;
      let su = 0, sv = 0, sk = 0, sw = 0;
      for (let q = 0; q < 4; q++) {
        const ii = i0 + (q & 1), jj = j0 + (q >> 1);
        if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
        const cc = ii + jj * nx;
        if (h[cc] <= hd) continue;
        const w = (q & 1 ? ax : 1 - ax) * (q >> 1 ? ay : 1 - ay);
        su += w * pu[cc]; sv += w * pv[cc]; sk += w * kd[cc]; sw += w;
      }
      let drop, nxp = x, nyp = y;
      if (h[c] <= hd || sw < 1e-6) drop = pvol[k];
      else {
        su /= sw; sv /= sw;
        nxp = x + su * dt; nyp = y + sv * dt;
        // Slight lateral scatter of the hops.
        const r = 0.25 * (this.rand() - 0.5);
        nxp -= r * sv * dt; nyp += r * su * dt;
        // (1 − REST) keeps the mean travel distance equal to the step length.
        drop = pvol[k] * (1 - Math.exp(-(1 - REST) * (sk / sw) * dt));
        if (pvol[k] - drop < REST * pini[k]) drop = pvol[k];
      }
      if (drop > 0) {
        if (fixed[c]) this.sedIn -= drop;
        else {
          // Settle halfway along the step.
          const mx = 0.5 * (x + nxp) * inv - 0.5, my = 0.5 * (y + nyp) * inv - 0.5;
          i0 = Math.floor(mx); j0 = Math.floor(my);
          const bx = mx - i0, by = my - j0;
          let share = 0;
          const wgt = this.weights;
          for (let q = 0; q < 4; q++) {
            wgt[q] = 0;
            const ii = i0 + (q & 1), jj = j0 + (q >> 1);
            if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
            const cc = ii + jj * nx;
            if (h[cc] <= hd || fixed[cc] || (out !== null && out[cc])) continue;
            wgt[q] = (q & 1 ? bx : 1 - bx) * (q >> 1 ? by : 1 - by);
            share += wgt[q];
          }
          if (share < 1e-4) this.lift(c, drop / area, pbank[k]);
          else for (let q = 0; q < 4; q++) {
            if (wgt[q] > 0) this.lift(i0 + (q & 1) + (j0 + (q >> 1)) * nx, (drop * wgt[q]) / share / area, pbank[k]);
          }
        }
        pvol[k] -= drop;
      }
      let dead = pvol[k] <= 0;
      if (!dead) {
        if (nxp < 0 || nyp < 0 || nxp >= X || nyp >= Y) {
          if (this.type === 'reach' && (nyp < 0 || nyp >= Y || nxp < 0)) {
            nyp = Math.min(Math.max(nyp, 0.01 * dx), Y - 0.01 * dx);
            nxp = Math.max(nxp, 0.01 * dx);
          }
          if (nxp >= X || nyp >= Y || nxp < 0 || nyp < 0) { this.sedOut += pvol[k]; dead = true; }
        }
        if (!dead) {
          i = (nxp * inv) | 0; j = (nyp * inv) | 0;
          const t = i + j * nx;
          if (out !== null && out[t]) { this.sedOut += pvol[k]; dead = true; }
          // Parcels do not climb out of the water.
          else if (t === c || (h[t] > hd && zb[t] < zb[c] + h[c])) { px[k] = nxp; py[k] = nyp; }
        }
      }
      if (dead) {
        const l = --this.count;
        px[k] = px[l]; py[k] = py[l]; pvol[k] = pvol[l]; pini[k] = pini[l]; pbank[k] = pbank[l];
      } else k++;
    }
  }

  /**
   * Bedload also rolls down between neighbouring cells. The parcels feel the
   * slope over two cells; this exchange acts from cell to cell and prevents
   * grooves of one cell width (compare Baar et al. 2019).
   */
  sideCreep(dtm) {
    const { nx, ny, dx, zb, h, hd, floor, creep, bank, fixed, A, B, out } = this;
    const k = dtm / (dx * dx);
    for (let pass = 0; pass < 2; pass++) {
      const o = pass ? nx : 1;
      for (let j = 0; j < ny - pass; j++) {
        const last = Math.min(nx - 2 + pass, pass ? Math.max(B[j], B[j + 1]) : B[j]);
        for (let i = pass ? Math.min(A[j], A[j + 1]) : A[j]; i <= last; i++) {
          const a = i + j * nx, b = a + o;
          if (out !== null && (out[a] | out[b])) continue;
          if (fixed[a] || fixed[b]) continue;
          const diff = zb[a] - zb[b];
          const hi = diff > 0 ? a : b, lo = diff > 0 ? b : a;
          const q = creep[hi];
          if (q === 0 || h[lo] <= hd) continue;
          const dz = Math.min(Math.min(q * k, 0.1) * Math.abs(diff), zb[hi] - floor[hi]);
          if (dz <= 0) continue;
          const share = bank[hi];
          this.lower(hi, dz);
          this.lift(lo, dz, share);
        }
      }
    }
  }

  /** Slopes steeper than the angle of repose fail; wet and dry angles differ. */
  slopes() {
    const { nx, ny, dx, zb, h, hd, floor, veg, active, fixed, bank, A, B, out } = this;
    const area = dx * dx;
    const full = this.fullSlopes > 0;
    if (full) this.fullSlopes--;
    for (let pass = 0; pass < 2; pass++) {
      const o = pass ? nx : 1;
      for (let j = 0; j < ny - pass; j++) {
        const j2 = j < ny - 1 ? j + 1 : j;
        const first = full ? 0 : Math.max(0, Math.min(A[j], A[j2]) - 2);
        const last = Math.min(nx - 2 + pass, full ? nx : Math.max(B[j], B[j2]) + 2);
        for (let i = first; i <= last; i++) {
          const a = i + j * nx, b = a + o;
          if (out !== null && (out[a] | out[b])) continue;
          if (!(active[a] | active[b])) continue;
          const diff = zb[a] - zb[b];
          const hi = diff > 0 ? a : b, lo = diff > 0 ? b : a;
          const D = Math.abs(diff);
          const dry = h[hi] <= hd;
          const crit = (dry ? this.tanDry * (1 + 0.5 * veg[hi]) : this.tanWet) * dx;
          if (D <= crit || fixed[hi]) continue;
          const dz = Math.min(0.25 * (D - crit), zb[hi] - floor[hi]);
          if (dz <= 0) continue;
          const share = dry ? 1 : bank[hi];
          this.lower(hi, dz);
          if (fixed[lo]) this.sedIn -= dz * area; else this.lift(lo, dz, share);
          active[hi] = active[lo] = 1;
        }
      }
    }
  }

  growVegetation(dtm) {
    const { n, h, veg, struct, hd } = this;
    const g = dtm / this.p.vegetationTime;
    for (let c = 0; c < n; c++) {
      if (h[c] <= hd && veg[c] < 1 && struct[c] === 0) veg[c] = Math.min(1, veg[c] + g);
    }
  }

  // ---------------------------------------------------------------- tracers

  advectTracers(dt) {
    const { nx, ny, dx, U, V, h, hd, tx, ty, tage, tcap, A, B } = this;
    const inv = 1 / dx, n1 = nx + 1;
    const life = 0.5 * nx * dx; // a tracer is renewed after this travel distance
    for (let k = 0; k < tcap; k++) {
      if (tage[k] < 0) {
        for (let tries = 0; tries < 4; tries++) {
          const j = (this.rand() * ny) | 0;
          if (B[j] < A[j]) continue;
          const i = A[j] + ((this.rand() * (B[j] - A[j] + 1)) | 0);
          if (h[i + j * nx] > 2 * hd) {
            tx[k] = (i + this.rand()) * dx; ty[k] = (j + this.rand()) * dx;
            tage[k] = this.rand() * 0.5 * life + 1e-6;
            break;
          }
        }
        continue;
      }
      const X = tx[k] * inv, Y = ty[k] * inv;
      const i = X | 0, j = Y | 0;
      const a = X - i, b = Y - j;
      const f = i + j * n1, c = i + j * nx;
      const u = U[f] * (1 - a) + U[f + 1] * a, v = V[c] * (1 - b) + V[c + nx] * b;
      const x = tx[k] + u * dt, y = ty[k] + v * dt;
      tage[k] += Math.abs(u * dt) + Math.abs(v * dt) + 1e-4 * dx;
      if (x < 0 || y < 0 || x >= nx * dx || y >= ny * dx || tage[k] > life) { tage[k] = -1; continue; }
      if (h[((x * inv) | 0) + ((y * inv) | 0) * nx] <= hd) { tage[k] = -1; continue; }
      tx[k] = x; ty[k] = y;
    }
  }

  // ---------------------------------------------------------- interventions

  /**
   * op: { type, points: [[x, y], …] in metres, width, height }
   * Structures and earthworks also shift the reference surface, so the change
   * map only shows what the river did.
   */
  apply(op) {
    this.fullSlopes = 200;
    if (op.type === 'mesh') { this.applyMesh(op); this.spans(true); return; }
    const { nx, ny, dx, zb, z0, floor, floorNatural, struct, raise, drag, veg, h, bank } = this;
    const pts = op.points;
    const half = Math.max(op.width / 2, op.type === 'rock' || op.type === 'plant' || op.type === 'fill' ? 0.6 * dx : 0.75 * dx);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [x, y] of pts) {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    const i0 = Math.max(0, Math.floor((x0 - half) / dx)), i1 = Math.min(nx - 1, Math.ceil((x1 + half) / dx));
    const j0 = Math.max(0, Math.floor((y0 - half) / dx)), j1 = Math.min(ny - 1, Math.ceil((y1 + half) / dx));
    const shift = (c, dz) => {
      zb[c] += dz; z0[c] += dz;
      if (dz > 0) h[c] = Math.max(0, h[c] - dz); else if (h[c] > this.hd) h[c] -= dz;
    };
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const c = i + j * nx;
        const d = distanceToLine((i + 0.5) * dx, (j + 0.5) * dx, pts);
        if (d > half) continue;
        const r = d / half;
        switch (op.type) {
          case 'revetment':
          case 'sleeping':
          case 'sill':
            floor[c] = zb[c];
            struct[c] = op.type === 'revetment' ? STRUCT.REVETMENT : op.type === 'sleeping' ? STRUCT.SLEEPING : STRUCT.SILL;
            break;
          case 'groyne':
          case 'dike':
          case 'rock': {
            const top = op.type === 'rock' ? op.height * Math.sqrt(Math.max(0.15, 1 - r * r)) : op.height;
            const dz = Math.max(0, top - raise[c]);
            shift(c, dz); raise[c] += dz;
            floor[c] = zb[c]; veg[c] = 0;
            struct[c] = op.type === 'rock' ? STRUCT.ROCK : op.type === 'dike' ? STRUCT.DIKE : STRUCT.GROYNE;
            break;
          }
          case 'wood':
            drag[c] = 1.5 / Math.max(op.height, 0.02);
            struct[c] = STRUCT.WOOD;
            break;
          case 'dig': {
            const deep = op.heights ? alongLine(op.heights) : op.height;
            const dz = -deep * (1 - r * r * r * r);
            if (struct[c]) this.clearStructure(c);
            shift(c, dz); veg[c] = 0;
            floor[c] = Math.min(floor[c], zb[c] - 0.5 * deep);
            floorNatural[c] = floor[c];
            break;
          }
          case 'fill':
            shift(c, op.height * (1 - r * r)); veg[c] = 0; bank[c] = 1;
            break;
          case 'plant':
            veg[c] = 2;
            break;
          case 'remove':
            this.clearStructure(c);
            break;
        }
        this.active[c] = 1;
      }
    }
    this.spans(true);
  }

  /**
   * Geometry placed on the ground. op.triangles holds x, y, z of the corners in
   * model coordinates. mode: solid (cannot be eroded), loose (can), cut (dug out
   * down to the underside of the geometry).
   */
  applyMesh(op) {
    const { nx, ny, dx, zb, z0, floor, floorNatural, struct, raise, veg, h, bank, out } = this;
    const { i0, j0, w, d, top, low } = rasterise(op.triangles, nx, ny, dx);
    let cells = 0;
    for (let q = 0; q < w * d; q++) {
      if (top[q] === -Infinity) continue;
      const c = i0 + (q % w) + (j0 + ((q / w) | 0)) * nx;
      if (out !== null && out[c]) continue;
      const cut = op.mode === 'cut';
      const dz = cut ? Math.min(0, low[q] - zb[c]) : Math.max(0, top[q] - zb[c]);
      if (dz === 0) continue;
      cells++;
      if (cut && struct[c]) this.clearStructure(c);
      zb[c] += dz; z0[c] += dz; veg[c] = 0;
      if (dz > 0) h[c] = Math.max(0, h[c] - dz); else if (h[c] > this.hd) h[c] -= dz;
      if (op.mode === 'solid') { raise[c] += dz; floor[c] = zb[c]; struct[c] = STRUCT.BODY; }
      else if (op.mode === 'loose') bank[c] = 1;
      else { floor[c] = Math.min(floor[c], zb[c] - 0.3 * this.channelDepth); floorNatural[c] = floor[c]; }
      this.active[c] = 1;
    }
    return cells;
  }

  clearStructure(c) {
    const { zb, z0, h, raise, floor, floorNatural, struct, drag } = this;
    if (raise[c] > 0) {
      zb[c] -= raise[c]; z0[c] -= raise[c];
      if (h[c] > this.hd) h[c] += raise[c];
      raise[c] = 0;
    }
    struct[c] = 0; drag[c] = 0;
    floor[c] = Math.min(floorNatural[c], zb[c]);
  }

  // ------------------------------------------------------------- statistics

  stats() {
    const { n, dx, zb, z0, h, hd, uc, vc, theta, everWet, plain, pending, count, pvol, out } = this;
    const area = dx * dx;
    let bank = 0, lost = 0, eroded = 0, deposited = 0, net = 0, wet = 0, flood = 0, moved = 0, vmax = 0, vsum = 0, hsum = 0, hmax = 0, water = 0, mob = 0;
    const lim = 0.05 * this.channelDepth;
    for (let c = 0; c < n; c++) {
      if (out !== null && out[c]) continue;
      const dz = zb[c] - z0[c];
      net += dz;
      if (dz > 0) deposited += dz; else { eroded -= dz; if (plain[c]) { bank -= dz; if (dz < -0.4 * this.channelDepth) lost++; } }
      if (dz > lim || dz < -lim) moved++;
      if (everWet[c]) flood++;
      water += h[c];
      if (h[c] > hd) {
        wet++;
        const s = Math.hypot(uc[c], vc[c]);
        if (s > vmax) vmax = s;
        vsum += s; hsum += h[c];
        if (h[c] > hmax) hmax = h[c];
        if (theta[c] > this.p.shieldsCritical) mob++;
      }
    }
    let moving = 0;
    for (let k = 0; k < count; k++) moving += pvol[k];
    for (let c = 0; c < n; c++) moving += pending[c];
    return {
      time: this.time, hydroTime: this.hydroTime, dt: this.dt, Q: this.Q,
      eroded: eroded * area, deposited: deposited * area,
      bank: bank * area, bankArea: lost * area, outflow: this.outflow(), warm: this.warm, moving, sedIn: this.sedIn, sedOut: this.sedOut,
      balance: net * area + moving - this.sedIn + this.sedOut,
      wetArea: wet * area, floodArea: flood * area, changedArea: moved * area,
      velocityMax: vmax, velocityMean: wet ? vsum / wet : 0,
      depthMean: wet ? hsum / wet : 0, depthMax: hmax, water: water * area,
      mobile: wet ? mob / wet : 0,
      parcels: count, parcelVolume: this.parcelVolume
    };
  }
}

/** Highest and lowest surface of a triangle soup per grid cell. */
export function rasterise(tri, nx, ny, dx) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let k = 0; k < tri.length; k += 3) {
    if (tri[k] < x0) x0 = tri[k]; if (tri[k] > x1) x1 = tri[k];
    if (tri[k + 1] < y0) y0 = tri[k + 1]; if (tri[k + 1] > y1) y1 = tri[k + 1];
  }
  const i0 = Math.max(0, Math.floor(x0 / dx)), i1 = Math.min(nx - 1, Math.floor(x1 / dx));
  const j0 = Math.max(0, Math.floor(y0 / dx)), j1 = Math.min(ny - 1, Math.floor(y1 / dx));
  const w = Math.max(0, i1 - i0 + 1), d = Math.max(0, j1 - j0 + 1);
  const top = new Float64Array(w * d).fill(-Infinity), low = new Float64Array(w * d).fill(Infinity);
  // Three samples per cell and direction, so that thin walls are not lost.
  const S = 3, s = dx / S, W = w * S, H = d * S;
  for (let k = 0; k < tri.length; k += 9) {
    const ax = tri[k] / s - i0 * S - 0.5, ay = tri[k + 1] / s - j0 * S - 0.5, az = tri[k + 2];
    const bx = tri[k + 3] / s - i0 * S - 0.5, by = tri[k + 4] / s - j0 * S - 0.5, bz = tri[k + 5];
    const cx = tri[k + 6] / s - i0 * S - 0.5, cy = tri[k + 7] / s - j0 * S - 0.5, cz = tri[k + 8];
    const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(det) < 1e-9) continue;
    const u0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 1e-6)), u1 = Math.min(W - 1, Math.floor(Math.max(ax, bx, cx) + 1e-6));
    const v0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 1e-6)), v1 = Math.min(H - 1, Math.floor(Math.max(ay, by, cy) + 1e-6));
    for (let y = v0; y <= v1; y++) for (let x = u0; x <= u1; x++) {
      const p = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / det;
      const q = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / det;
      if (p < -1e-6 || q < -1e-6 || p + q > 1 + 1e-6) continue;
      const z = p * az + q * bz + (1 - p - q) * cz;
      const c = ((x / S) | 0) + ((y / S) | 0) * w;
      if (z > top[c]) top[c] = z;
      if (z < low[c]) low[c] = z;
    }
  }
  return { i0, j0, w, d, top, low };
}

let segment = 0, position = 0;

/** Value interpolated at the point found by the last distanceToLine call. */
function alongLine(values) {
  return values[segment] * (1 - position) + values[segment + 1] * position;
}

export function distanceToLine(x, y, pts) {
  if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]);
  let best = Infinity;
  for (let k = 1; k < pts.length; k++) {
    const [ax, ay] = pts[k - 1], [bx, by] = pts[k];
    const dx = bx - ax, dy = by - ay;
    const l = dx * dx + dy * dy;
    let t = l ? ((x - ax) * dx + (y - ay) * dy) / l : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
    if (d < best) { best = d; segment = k - 1; position = t; }
  }
  return best;
}
