// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { RiverSim, grainRoughness, transportCapacity, POROSITY } from '../src/sim.js';
import { SCENES, buildReach, bankLines, strategyOps, normalDepth } from '../src/scenes.js';
import { primitive, placed, surface } from '../src/models.js';
import { returnLevel } from '../src/swiss.js';

function make(key, over = {}, params = {}, cells = 9000) {
  const s = { ...SCENES[key], ...over };
  s.erodibleDepth = 1.5 * s.channelDepth;
  const scene = buildReach(s, cells);
  s.dx = scene.dx; s.width = scene.ny * scene.dx;
  const sim = new RiverSim(scene, {
    d50: s.d50 / 1000, bankCohesion: s.cohesion, acceleration: s.acceleration,
    rootDepth: 0.3 * s.channelDepth,
    hydrograph: { mode: 'constant', base: s.peak }, ...params
  });
  if (s.trained) for (const o of bankLines(s)) sim.apply(o);
  return { s, sim };
}
const run = (sim, hours) => { while (sim.time < hours * 3600) sim.step(); };

test('uniform flow reaches the Manning–Strickler depth', () => {
  const { s, sim } = make('trained', { peak: 150 });
  // Plane bed, no sediment: steady flow in a rectangular channel.
  for (let c = 0; c < sim.n; c++) if (!sim.plain[c]) sim.zb[c] = s.slope * s.length + 1.5 * s.channelDepth - s.slope * ((c % sim.nx) + 0.5) * sim.dx;
  sim.sediment = () => {};
  for (let k = 0; k < 6000; k++) sim.step();
  const i = Math.round(0.6 * sim.nx);
  let sum = 0, m = 0;
  for (let j = 0; j < sim.ny; j++) { const c = i + j * sim.nx; if (!sim.plain[c]) { sum += sim.h[c]; m++; } }
  const h = sum / m, expected = normalDepth(150 / (m * sim.dx), grainRoughness(s.d50 / 1000), s.slope);
  console.log(`  depth ${h.toFixed(3)} m, Manning ${expected.toFixed(3)} m`);
  assert.ok(Math.abs(h / expected - 1) < 0.03);
  assert.ok(Math.abs(sim.outflow() / 150 - 1) < 0.02);
});

test('parcels carry the transport capacity (Wong & Parker)', () => {
  const { s, sim } = make('trained', { peak: 150 }, { acceleration: 20 });
  run(sim, 30);
  const out0 = sim.sedOut, t0 = sim.time;
  let cap = 0, k = 0;
  const i = sim.nx - 4;
  while (sim.time < 60 * 3600) {
    sim.step();
    if (sim.stepCount % 20) continue;
    let q = 0;
    for (let j = 0; j < sim.ny; j++) {
      const c = i + j * sim.nx;
      q += transportCapacity(sim.theta[c], 0.0495, s.d50 / 1000, 1) * sim.dx / (1 - POROSITY);
    }
    cap += q; k++;
  }
  const flux = (sim.sedOut - out0) / (sim.time - t0);
  console.log(`  parcel flux ${flux.toExponential(3)} m³/s, capacity ${(cap / k).toExponential(3)} m³/s`);
  assert.ok(Math.abs(flux / (cap / k) - 1) < 0.08);
});

test('sediment volume is conserved', () => {
  for (const [key, hours] of [['stream', 3], ['river', 24], ['flume', 0.2], ['valley', 24]]) {
    const { sim } = make(key);
    run(sim, hours);
    const a = sim.stats();
    const rel = Math.abs(a.balance) / a.eroded;
    console.log(`  ${key}: eroded ${a.eroded.toPrecision(3)} m³, error ${rel.toExponential(1)}`);
    assert.ok(a.eroded > 0 && rel < 1e-5);
  }
});

test('bends erode the outer bank and build up the inner side', () => {
  const { sim } = make('stream');
  run(sim, 5);
  // The bend around x ≈ 0.55–0.7 L turns with its outer bank at low y.
  let outer = 0, inner = 0;
  for (let i = Math.round(0.55 * sim.nx); i < 0.68 * sim.nx; i++) {
    let mid = 0, m = 0;
    for (let j = 0; j < sim.ny; j++) if (!sim.plain[i + j * sim.nx]) { mid += j; m++; }
    mid /= m;
    for (let j = 0; j < sim.ny; j++) {
      const c = i + j * sim.nx;
      const dz = sim.zb[c] - sim.z0[c];
      if (j < mid) outer += dz; else inner += dz;
    }
  }
  console.log(`  outer ${(outer * sim.dx ** 2).toFixed(1)} m³, inner ${(inner * sim.dx ** 2).toFixed(1)} m³`);
  assert.ok(outer < 0 && inner > 0);
});

test('revetments hold, open banks retreat, cohesion slows them down', () => {
  const at = (cohesion, open) => {
    const { s, sim } = make('trained', { cohesion });
    if (open) for (const o of strategyOps('E1', s)) sim.apply(o);
    run(sim, 40);
    return sim.stats().bank;
  };
  const held = at(0, false), loose = at(0, true), firm = at(15, true);
  console.log(`  protected ${held.toFixed(1)}, open ${loose.toFixed(0)}, open and cohesive ${firm.toFixed(0)} m³`);
  assert.ok(held < 0.01 * loose && firm < 0.6 * loose);
});

test('less sediment from upstream makes the bed cut down', () => {
  const bed = (supply) => {
    const { sim } = make('trained', {}, { supply });
    run(sim, 48);
    let d = 0;
    for (let c = 0; c < sim.n; c++) if (!sim.plain[c]) d += sim.zb[c] - sim.z0[c];
    return d * sim.dx ** 2;
  };
  const full = bed(1), none = bed(0);
  console.log(`  net bed change: full supply ${full.toFixed(0)} m³, no supply ${none.toFixed(0)} m³`);
  assert.ok(none < full - 500);
});

test('steep dry banks fail to the angle of repose', () => {
  const { sim } = make('flume');
  sim.h.fill(0); sim.active.fill(1); sim.fullSlopes = 1e6; sim.veg.fill(0);
  for (let k = 0; k < 4000; k++) sim.slopes();
  let max = 0;
  for (let j = 0; j < sim.ny; j++) for (let i = 3; i < sim.nx - 1; i++) {
    const c = i + j * sim.nx;
    if (sim.zb[c] > sim.floor[c] + 1e-6 && sim.zb[c + 1] > sim.floor[c + 1] + 1e-6) max = Math.max(max, Math.abs(sim.zb[c] - sim.zb[c + 1]) / sim.dx);
  }
  const deg = (Math.atan(max) * 180) / Math.PI;
  console.log(`  steepest slope ${deg.toFixed(1)}°, set 45°`);
  assert.ok(deg < 46.5);
});

// A straight channel in a free outline that is narrower at one end.
function outlined() {
  const nx = 200, ny = 60, dx = 2, n = nx * ny, D = 2;
  const zb = new Float64Array(n), h = new Float32Array(n), outside = new Uint8Array(n), floor = new Float32Array(n), veg = new Float32Array(n), inletCells = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = i + j * nx, d = Math.abs(j - 29.5) * dx, river = d < 14;
    zb[c] = 10 - i * dx * 0.004 + (river ? 0 : D);
    h[c] = river ? 1.2 : 0; veg[c] = river ? 0 : 1; floor[c] = zb[c] - 4;
    if (i < 3 || i > nx - 5 || d > 50 - 0.06 * i * dx) { outside[c] = 1; h[c] = 0; }
    if (river && (i === 5 || i === 6)) inletCells.push(c);
  }
  return new RiverSim({ type: 'terrain', nx, ny, dx, zb, h, floor, veg, outside, slope: 0.004, channelDepth: D, inletCells },
    { d50: 0.03, bankCohesion: 0, acceleration: 50, rootDepth: 0.6, hydrograph: { mode: 'constant', base: 90 } });
}

test('a free outline lets water and sediment out at the downstream end', () => {
  const sim = outlined();
  run(sim, 30);
  const a = sim.stats();
  console.log(`  outflow ${a.outflow.toFixed(1)} of 90 m³/s, left downstream ${a.sedOut.toFixed(0)} m³, error ${(Math.abs(a.balance) / a.eroded).toExponential(1)}`);
  assert.ok(Math.abs(a.outflow / 90 - 1) < 0.05);
  assert.ok(a.sedOut > 10 && Math.abs(a.balance) / a.eroded < 1e-4);
  // Uniform flow holds up to the outlet: no draw-down and no backwater.
  const depth = (i) => { let s = 0, m = 0; for (let j = 0; j < sim.ny; j++) { const c = i + j * sim.nx; if (sim.h[c] > 0.3) { s += sim.h[c]; m++; } } return s / m; };
  console.log(`  depth in the middle ${depth(100).toFixed(2)} m, at the outlet ${depth(192).toFixed(2)} m`);
  assert.ok(depth(192) > 0.6 * depth(100) && depth(192) < 1.6 * depth(100));
});

test('placed geometry: solid stays, loose is carried away, excavation is dug', () => {
  const box = (z0, z1) => placed(primitive('block', 24, 8, z1 - z0), { x: 200, y: 60, z: z0 });
  const after = (mode, z0, z1) => {
    const sim = outlined();
    const c = 100 + 30 * sim.nx, start = sim.zb[c];
    sim.apply({ type: 'mesh', mode, triangles: box(start + z0, start + z1) });
    const set = sim.zb[c];
    run(sim, 20);
    return [set - start, sim.zb[c] - start];
  };
  const solid = after('solid', 0, 0.8), loose = after('loose', 0, 0.8), cut = after('cut', -1, 2);
  console.log(`  solid ${solid.map((v) => v.toFixed(2))}, loose ${loose.map((v) => v.toFixed(2))}, cut ${cut.map((v) => v.toFixed(2))} m (placed, after the flood)`);
  assert.ok(Math.abs(solid[0] - 0.8) < 1e-3 && solid[1] >= 0.8 - 1e-3);
  assert.ok(Math.abs(loose[0] - 0.8) < 1e-3 && loose[1] < 0.5);
  assert.ok(Math.abs(cut[0] + 1) < 1e-3);
});

test('a printed model is a closed solid', () => {
  const nx = 40, ny = 30, hole = (c) => !(c % nx > 25 && c > 20 * nx);
  const m = surface({ nx, ny, dx: 1, height: (c) => Math.sin(c / 7), valid: hole, stride: 2, base: -3, map: (x, y, z) => [x, y, z] });
  const edges = new Map();
  for (let k = 0; k < m.tri.length; k += 3) for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
    const p = m.tri[k + a], q = m.tri[k + b];
    edges.set(p + '-' + q, (edges.get(p + '-' + q) ?? 0) + 1);
  }
  for (const [k, n] of edges) assert.equal(edges.get(k.split('-').reverse().join('-')), n);
});

test('flood statistics: Gumbel quantiles are recovered', () => {
  const peaks = Array.from({ length: 400 }, (_, i) => 100 - 25 * Math.log(-Math.log((i + 0.5) / 400)));
  const q = returnLevel(peaks, 100), expected = 100 - 25 * Math.log(-Math.log(0.99));
  console.log(`  HQ100 ${q.toFixed(1)}, exact ${expected.toFixed(1)}`);
  assert.ok(Math.abs(q / expected - 1) < 0.02);
});
