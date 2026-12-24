// Import of terrain files and conversion to a regular height grid.
import { STLLoader } from '../vendor/STLLoader.js';
import { PLYLoader } from '../vendor/PLYLoader.js';
import { OBJLoader } from '../vendor/OBJLoader.js';

const MAX_NODES = 1.5e6;
const UNITS = { m: 1, cm: 0.01, mm: 0.001, km: 1000 };

/** grid: { cols, rows, cell, x0, y0, z: Float32Array } with row 0 at the lowest y. */
export async function readTerrain(file, unit = 'm') {
  const ext = file.name.toLowerCase().split('.').pop();
  const k = UNITS[unit] ?? 1;
  if (ext === 'asc') return fromAsc(await file.text());
  if (['xyz', 'txt', 'csv'].includes(ext)) return fromPoints(parseXyz(await file.text()), k);
  if (ext === 'stl') return fromGeometry(new STLLoader().parse(await file.arrayBuffer()), k);
  if (ext === 'ply') return fromGeometry(new PLYLoader().parse(await file.arrayBuffer()), k);
  if (ext === 'obj') {
    const tris = [];
    new OBJLoader().parse(await file.text()).traverse((o) => { if (o.isMesh) tris.push(triangles(o.geometry)); });
    return rasterise(join(tris), k);
  }
  throw new Error('Unknown file type .' + ext);
}

function fromGeometry(g, k) {
  if (!g.index && g.attributes.position.count % 3 !== 0) return fromPoints(g.attributes.position.array, k);
  if (!g.index && !g.attributes.normal) return fromPoints(g.attributes.position.array, k);
  return rasterise(triangles(g), k);
}

function triangles(g) {
  const p = g.attributes.position.array;
  if (!g.index) return p;
  const idx = g.index.array, out = new Float32Array(idx.length * 3);
  for (let i = 0; i < idx.length; i++) for (let a = 0; a < 3; a++) out[3 * i + a] = p[3 * idx[i] + a];
  return out;
}

function join(list) {
  const out = new Float32Array(list.reduce((s, a) => s + a.length, 0));
  let o = 0;
  for (const a of list) { out.set(a, o); o += a.length; }
  return out;
}

function bounds(p) {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let a = 0; a < 3; a++) {
    const v = p[i + a];
    if (v < b[a]) b[a] = v;
    if (v > b[a + 3]) b[a + 3] = v;
  }
  if (!(b[3] > b[0] && b[4] > b[1])) throw new Error('The model has no horizontal extent. It must be Z-up.');
  return b;
}

function frame(b, points) {
  const w = b[3] - b[0], d = b[4] - b[1];
  const nodes = Math.min(MAX_NODES, Math.max(20000, points));
  const cell = Math.sqrt((w * d) / nodes);
  return { cols: Math.max(2, Math.floor(w / cell) + 1), rows: Math.max(2, Math.floor(d / cell) + 1), cell };
}

function rasterise(t, k) {
  const b = bounds(t);
  const { cols, rows, cell } = frame(b, t.length / 6);
  const z = new Float32Array(cols * rows).fill(NaN);
  for (let i = 0; i < t.length; i += 9) {
    const ax = (t[i] - b[0]) / cell, ay = (t[i + 1] - b[1]) / cell, az = t[i + 2];
    const bx = (t[i + 3] - b[0]) / cell, by = (t[i + 4] - b[1]) / cell, bz = t[i + 5];
    const cx = (t[i + 6] - b[0]) / cell, cy = (t[i + 7] - b[1]) / cell, cz = t[i + 8];
    const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(det) < 1e-12) continue;
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 1e-6)), x1 = Math.min(cols - 1, Math.floor(Math.max(ax, bx, cx) + 1e-6));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 1e-6)), y1 = Math.min(rows - 1, Math.floor(Math.max(ay, by, cy) + 1e-6));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const u = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / det;
      const v = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / det;
      if (u < -1e-5 || v < -1e-5 || u + v > 1 + 1e-5) continue;
      const h = u * az + v * bz + (1 - u - v) * cz, n = x + y * cols;
      if (!(z[n] >= h)) z[n] = h; // keep the upper surface of solid models
    }
  }
  return finish({ cols, rows, cell, x0: b[0], y0: b[1], z }, k);
}

function fromPoints(p, k) {
  const b = bounds(p);
  const { cols, rows, cell } = frame(b, p.length / 3);
  const sum = new Float64Array(cols * rows), m = new Uint32Array(cols * rows);
  for (let i = 0; i < p.length; i += 3) {
    const n = Math.min(cols - 1, Math.round((p[i] - b[0]) / cell)) + Math.min(rows - 1, Math.round((p[i + 1] - b[1]) / cell)) * cols;
    sum[n] += p[i + 2]; m[n]++;
  }
  const z = new Float32Array(cols * rows);
  for (let n = 0; n < z.length; n++) z[n] = m[n] ? sum[n] / m[n] : NaN;
  return finish({ cols, rows, cell, x0: b[0], y0: b[1], z }, k);
}

function parseXyz(text) {
  // Large national coordinates need double precision; shift them to the first point.
  const out = [];
  let ox, oy;
  for (const line of text.split('\n')) {
    const v = line.trim().split(/[\s,;]+/).map(Number);
    if (v.length < 3 || !v.slice(0, 3).every(Number.isFinite)) continue;
    if (ox === undefined) { ox = Math.floor(v[0]); oy = Math.floor(v[1]); }
    out.push(v[0] - ox, v[1] - oy, v[2]);
  }
  if (out.length < 12) throw new Error('No points found in this file.');
  return Float64Array.from(out);
}

export function fromAsc(text) {
  const head = {};
  const re = /^\s*(ncols|nrows|xllcorner|yllcorner|xllcenter|yllcenter|cellsize|nodata_value)\s+(\S+)\s*$/gim;
  let m, end = 0;
  while ((m = re.exec(text))) { head[m[1].toLowerCase()] = Number(m[2]); end = re.lastIndex; }
  const { ncols: cols, nrows: rows, cellsize: cell } = head;
  if (!cols || !rows || !cell) throw new Error('This ASC file has no ESRI grid header.');
  const v = text.slice(end).trim().split(/\s+/);
  const z = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const h = Number(v[r * cols + c]);
    z[c + (rows - 1 - r) * cols] = h === head.nodata_value || !Number.isFinite(h) ? NaN : h;
  }
  return finish({ cols, rows, cell, x0: head.xllcorner ?? head.xllcenter ?? 0, y0: head.yllcorner ?? head.yllcenter ?? 0, z }, 1);
}

export async function loadGrid(url) {
  const header = await (await fetch(url + '.json')).json();
  const raw = new Uint16Array(await (await fetch(url + '.bin')).arrayBuffer());
  const z = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) z[i] = header.z0 + raw[i] * header.zStep;
  return { cols: header.columns, rows: header.rows, cell: header.cell, x0: header.x0, y0: header.y0, z };
}

function finish(g, k) {
  fill(g);
  if (k !== 1) {
    g.cell *= k; g.x0 *= k; g.y0 *= k;
    for (let i = 0; i < g.z.length; i++) g.z[i] *= k;
  }
  return g;
}

/** Close gaps from the edges inwards with the mean of the known neighbours. */
function fill({ cols, rows, z }) {
  let edge = [];
  const known = new Uint8Array(z.length);
  for (let i = 0; i < z.length; i++) known[i] = z[i] === z[i] ? 1 : 0;
  const near = (i, f) => {
    const c = i % cols, r = (i / cols) | 0;
    if (c > 0) f(i - 1); if (c < cols - 1) f(i + 1); if (r > 0) f(i - cols); if (r < rows - 1) f(i + cols);
  };
  const seen = new Uint8Array(z.length);
  for (let i = 0; i < z.length; i++) if (known[i]) near(i, (q) => { if (!known[q] && !seen[q]) { seen[q] = 1; edge.push(q); } });
  while (edge.length) {
    const next = [];
    for (const i of edge) { let s = 0, m = 0; near(i, (q) => { if (known[q]) { s += z[q]; m++; } }); z[i] = s / m; }
    for (const i of edge) known[i] = 1;
    for (const i of edge) near(i, (q) => { if (!known[q] && !seen[q]) { seen[q] = 1; next.push(q); } });
    edge = next;
  }
}

/** Resample an area [x0, y0, x1, y1] (metres from the lower left corner). */
export function resample(g, area, cells) {
  const W = (g.cols - 1) * g.cell, H = (g.rows - 1) * g.cell;
  const [ax, ay, bx, by] = area ?? [0, 0, W, H];
  const w = bx - ax, h = by - ay;
  const dx = Math.max(Math.sqrt((w * h) / cells), 0.5 * g.cell);
  const nx = Math.max(8, Math.floor(w / dx)), ny = Math.max(8, Math.floor(h / dx));
  const z = new Float32Array(nx * ny);
  // Average several samples when a cell covers several nodes of the source.
  const s = Math.max(1, Math.min(6, Math.round(dx / g.cell)));
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    let sum = 0;
    for (let q = 0; q < s; q++) for (let p = 0; p < s; p++) {
      const x = Math.min(g.cols - 1.001, Math.max(0, (ax + (i + (p + 0.5) / s) * dx) / g.cell));
      const y = Math.min(g.rows - 1.001, Math.max(0, (ay + (j + (q + 0.5) / s) * dx) / g.cell));
      const c = x | 0, r = y | 0, u = x - c, v = y - r, n = c + r * g.cols;
      sum += (g.z[n] * (1 - u) + g.z[n + 1] * u) * (1 - v) + (g.z[n + g.cols] * (1 - u) + g.z[n + g.cols + 1] * u) * v;
    }
    z[i + j * nx] = sum / (s * s);
  }
  return { nx, ny, dx, z, x0: g.x0 + ax, y0: g.y0 + ay };
}

/** First guess for the inflow: the lowest edge point opposite the outlet. */
export function guessInlet({ nx, ny, dx, z }) {
  const edges = [[], [], [], []];
  for (let i = 1; i < nx - 1; i++) { edges[0].push([i, 0]); edges[1].push([i, ny - 1]); }
  for (let j = 1; j < ny - 1; j++) { edges[2].push([0, j]); edges[3].push([nx - 1, j]); }
  const low = edges.map((e) => e.reduce((a, b) => (z[b[0] + b[1] * nx] < z[a[0] + a[1] * nx] ? b : a)));
  const out = [0, 1, 2, 3].reduce((a, b) => (z[low[b][0] + low[b][1] * nx] < z[low[a][0] + low[a][1] * nx] ? b : a));
  const [i, j] = low[[1, 0, 3, 2][out]];
  return [Math.min(nx - 3, Math.max(2, i)) * dx + 0.5 * dx, Math.min(ny - 3, Math.max(2, j)) * dx + 0.5 * dx];
}

/** Closed solid with a flat base. XYZ files keep their extent but are shifted to the origin. */
export function toSTL({ nx, ny, dx, zb, x0 = 0, y0 = 0, base }) {
  let lo = Infinity;
  for (const v of zb) if (v < lo) lo = v;
  const zBase = lo - base;
  const count = 4 * (nx - 1) * (ny - 1) + 4 * (nx - 1) + 4 * (ny - 1);
  const view = new DataView(new ArrayBuffer(84 + 50 * count));
  view.setUint32(80, count, true);
  let o = 84;
  const tri = (a, b, c) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const l = Math.hypot(...n) || 1;
    n = n.map((q) => q / l);
    for (const q of [n, a, b, c]) for (const w of q) { view.setFloat32(o, w, true); o += 4; }
    o += 2;
  };
  const P = (i, j, low) => [x0 + (i + 0.5) * dx, y0 + (j + 0.5) * dx, low ? zBase : zb[i + j * nx]];
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    tri(P(i, j), P(i + 1, j), P(i + 1, j + 1)); tri(P(i, j), P(i + 1, j + 1), P(i, j + 1));
    tri(P(i, j, 1), P(i + 1, j + 1, 1), P(i + 1, j, 1)); tri(P(i, j, 1), P(i, j + 1, 1), P(i + 1, j + 1, 1));
  }
  const wall = (a, b) => { tri(P(...a, 1), P(...b, 1), P(...b)); tri(P(...a, 1), P(...b), P(...a)); };
  for (let i = 0; i < nx - 1; i++) { wall([i, 0], [i + 1, 0]); wall([i + 1, ny - 1], [i, ny - 1]); }
  for (let j = 0; j < ny - 1; j++) { wall([nx - 1, j], [nx - 1, j + 1]); wall([0, j + 1], [0, j]); }
  return new Blob([view.buffer], { type: 'model/stl' });
}
