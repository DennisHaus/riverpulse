// Geometry in and out: bodies placed as interventions, surfaces and solids for
// Rhino and 3D printing, and the file formats for them.
import { STLLoader } from '../vendor/STLLoader.js';
import { PLYLoader } from '../vendor/PLYLoader.js';
import { OBJLoader } from '../vendor/OBJLoader.js';

const RHINO = 'https://cdn.jsdelivr.net/npm/rhino3dm@8.35.0/';

// ------------------------------------------------------------------ bodies

/** Triangle soups with their base at z = 0 and centred in x and y. */
export function primitive(kind, L, W, H) {
  const a = L / 2, b = W / 2, t = [];
  const quad = (p, q, r, s) => t.push(...p, ...q, ...r, ...p, ...r, ...s);
  if (kind === 'cylinder') {
    const n = 32, P = (i, z) => [a * Math.cos((2 * Math.PI * i) / n), b * Math.sin((2 * Math.PI * i) / n), z];
    for (let i = 0; i < n; i++) {
      quad(P(i, 0), P(i + 1, 0), P(i + 1, H), P(i, H));
      t.push(0, 0, H, ...P(i, H), ...P(i + 1, H), 0, 0, 0, ...P(i + 1, 0), ...P(i, 0));
    }
    return Float32Array.from(t);
  }
  const top = kind === 'ramp' ? 0 : H; // a ramp falls to zero along its length
  const v = [[-a, -b, 0], [a, -b, 0], [a, b, 0], [-a, b, 0], [-a, -b, H], [a, -b, top], [a, b, top], [-a, b, H]];
  quad(v[0], v[3], v[2], v[1]); quad(v[4], v[5], v[6], v[7]);
  quad(v[0], v[1], v[5], v[4]); quad(v[2], v[3], v[7], v[6]); quad(v[3], v[0], v[4], v[7]);
  if (top > 0) quad(v[1], v[2], v[6], v[5]);
  return Float32Array.from(t);
}

const soup = (g) => {
  const p = g.attributes.position.array;
  if (!g.index) return p;
  const out = new Float64Array(g.index.array.length * 3);
  g.index.array.forEach((v, i) => { for (let a = 0; a < 3; a++) out[3 * i + a] = p[3 * v + a]; });
  return out;
};

/** Read a geometry file (Z-up) as triangle soup in its own coordinates, in metres. */
export async function readBody(file, unit) {
  const ext = file.name.toLowerCase().split('.').pop();
  let t;
  if (ext === 'stl') t = soup(new STLLoader().parse(await file.arrayBuffer()));
  else if (ext === 'ply') { const g = new PLYLoader().parse(await file.arrayBuffer()); if (!g.index) throw new Error('This PLY file is a point cloud, not a surface'); t = soup(g); }
  else if (ext === 'obj') {
    const parts = [];
    new OBJLoader().parse(await file.text()).traverse((o) => { if (o.isMesh) parts.push(soup(o.geometry)); });
    t = new Float64Array(parts.reduce((s, p) => s + p.length, 0));
    let k = 0; for (const p of parts) { t.set(p, k); k += p.length; }
  } else if (ext === '3dm') t = await rhino('read', { bytes: new Uint8Array(await file.arrayBuffer()) });
  else throw new Error('Use STL, OBJ, PLY or 3DM');
  if (t.length < 9) throw new Error('No surface found in this file');
  return Float64Array.from(t, (v) => v * unit);
}

/** Split a soup into a centred body and its position. */
export function centred(t) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < t.length; k++) { const a = k % 3; if (t[k] < lo[a]) lo[a] = t[k]; if (t[k] > hi[a]) hi[a] = t[k]; }
  const o = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]];
  return { body: Float32Array.from(t, (v, k) => v - o[k % 3]), origin: o, size: hi.map((v, a) => v - lo[a]) };
}

/** Turn, scale and move a centred body. */
export function placed(body, { x, y, z, turn = 0, scale = 1 }) {
  const c = Math.cos(turn) * scale, s = Math.sin(turn) * scale, out = new Float32Array(body.length);
  for (let k = 0; k < body.length; k += 3) {
    out[k] = x + c * body[k] - s * body[k + 1];
    out[k + 1] = y + s * body[k] + c * body[k + 1];
    out[k + 2] = z + scale * body[k + 2];
  }
  return out;
}

// ---------------------------------------------------------------- surfaces

/**
 * Mesh over the cell centres of a grid.
 * valid(c): cell takes part. stride: use every n-th cell. base: height of a flat
 * underside; with it the result is a closed solid. map(x, y, z) → coordinates.
 */
export function surface({ nx, ny, dx, height, valid, stride = 1, base, map }) {
  const I = [], J = [];
  for (let i = 0; i < nx - 1; i += stride) I.push(i); I.push(nx - 1);
  for (let j = 0; j < ny - 1; j += stride) J.push(j); J.push(ny - 1);
  const w = I.length, d = J.length;
  const ok = new Uint8Array(w * d), id = new Int32Array(w * d).fill(-1);
  for (let q = 0; q < w * d; q++) ok[q] = valid(I[q % w] + J[(q / w) | 0] * nx) ? 1 : 0;
  const quad = (i, j) => i >= 0 && j >= 0 && i < w - 1 && j < d - 1 && ok[i + j * w] && ok[i + 1 + j * w] && ok[i + (j + 1) * w] && ok[i + 1 + (j + 1) * w];
  const vert = [], tri = [];
  let count = 0;
  const solid = base !== undefined, low = solid ? new Int32Array(w * d).fill(-1) : null;
  const add = (q) => {
    if (id[q] >= 0) return id[q];
    const i = I[q % w], j = J[(q / w) | 0], x = (i + 0.5) * dx, y = (j + 0.5) * dx;
    vert.push(...map(x, y, height(i + j * nx)));
    id[q] = count++;
    if (solid) { vert.push(...map(x, y, base)); low[q] = count++; }
    return id[q];
  };
  for (let j = 0; j < d - 1; j++) for (let i = 0; i < w - 1; i++) {
    if (!quad(i, j)) continue;
    const q = [i + j * w, i + 1 + j * w, i + 1 + (j + 1) * w, i + (j + 1) * w];
    const [a, b, c, e] = q.map(add);
    tri.push(a, b, c, a, c, e);
    if (!solid) continue;
    const [A, B, C, E] = q.map((k) => low[k]);
    tri.push(A, C, B, A, E, C);
    if (!quad(i, j - 1)) tri.push(A, B, b, A, b, a);
    if (!quad(i + 1, j)) tri.push(B, C, c, B, c, b);
    if (!quad(i, j + 1)) tri.push(C, E, e, C, e, c);
    if (!quad(i - 1, j)) tri.push(E, A, a, E, a, e);
  }
  return { vert: Float64Array.from(vert), tri: Uint32Array.from(tri) };
}

/** Triangle soup → mesh in mapped coordinates. */
export function soupMesh(t, map) {
  const vert = new Float64Array(t.length), tri = new Uint32Array(t.length / 3);
  for (let k = 0; k < t.length; k += 3) vert.set(map(t[k], t[k + 1], t[k + 2]), k);
  for (let k = 0; k < tri.length; k++) tri[k] = k;
  return { vert, tri };
}

// ----------------------------------------------------------------- formats

export function toSTL(meshes) {
  const count = meshes.reduce((s, m) => s + m.tri.length / 3, 0);
  const view = new DataView(new ArrayBuffer(84 + 50 * count));
  view.setUint32(80, count, true);
  let o = 84;
  for (const { vert, tri } of meshes) {
    for (let k = 0; k < tri.length; k += 3) {
      const a = 3 * tri[k], b = 3 * tri[k + 1], c = 3 * tri[k + 2];
      const ux = vert[b] - vert[a], uy = vert[b + 1] - vert[a + 1], uz = vert[b + 2] - vert[a + 2];
      const vx = vert[c] - vert[a], vy = vert[c + 1] - vert[a + 1], vz = vert[c + 2] - vert[a + 2];
      const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx], l = Math.hypot(...n) || 1;
      for (const v of n) { view.setFloat32(o, v / l, true); o += 4; }
      for (const q of [a, b, c]) for (let e = 0; e < 3; e++) { view.setFloat32(o, vert[q + e], true); o += 4; }
      o += 2;
    }
  }
  return new Blob([view.buffer], { type: 'model/stl' });
}

export function toOBJ(meshes, comment = '') {
  const parts = [`# River Pulse\n# ${comment}\n# metres, Z up\n`];
  let base = 1;
  for (const { name, vert, tri } of meshes) {
    let s = `o ${name}\ng ${name}\n`;
    for (let k = 0; k < vert.length; k += 3) { s += `v ${vert[k].toFixed(4)} ${vert[k + 1].toFixed(4)} ${vert[k + 2].toFixed(4)}\n`; if (s.length > 1e6) { parts.push(s); s = ''; } }
    for (let k = 0; k < tri.length; k += 3) { s += `f ${tri[k] + base} ${tri[k + 1] + base} ${tri[k + 2] + base}\n`; if (s.length > 1e6) { parts.push(s); s = ''; } }
    parts.push(s);
    base += vert.length / 3;
  }
  return new Blob(parts, { type: 'text/plain' });
}

/** Rhino file with one layer per mesh. */
export async function to3DM(meshes, notes) {
  return new Blob([await rhino('write', { meshes, notes })], { type: 'application/octet-stream' });
}

// McNeel's rhino3dm runs in its own worker and is loaded on first use.
function rhinoJob(rh, { job, meshes, notes, bytes }) {
  if (job === 'write') {
    const doc = new rh.File3dm();
    doc.settings().modelUnitSystem = rh.UnitSystem.Meters;
    for (const k in notes) { try { doc.strings().set(k, String(notes[k])); } catch (e) { /* older builds */ } }
    for (const m of meshes) {
      if (!m.tri.length) continue;
      const layer = new rh.Layer();
      layer.name = m.name;
      layer.color = { r: m.color[0], g: m.color[1], b: m.color[2], a: 255 };
      const index = doc.layers().add(layer), mesh = new rh.Mesh(), V = mesh.vertices(), F = mesh.faces();
      try { V.useDoublePrecisionVertices = true; } catch (e) { /* older builds */ }
      for (let k = 0; k < m.vert.length; k += 3) V.add(m.vert[k], m.vert[k + 1], m.vert[k + 2]);
      for (let k = 0; k < m.tri.length; k += 3) F.addTriFace(m.tri[k], m.tri[k + 1], m.tri[k + 2]);
      mesh.normals().computeNormals();
      mesh.compact();
      const at = new rh.ObjectAttributes();
      at.name = m.name; at.layerIndex = index;
      doc.objects().add(mesh, at);
    }
    return doc.toByteArray();
  }
  const doc = rh.File3dm.fromByteArray(bytes), out = [], list = doc.objects();
  const take = (mesh) => {
    if (!mesh) return;
    const V = mesh.vertices(), F = mesh.faces();
    for (let i = 0; i < F.count; i++) {
      const f = F.get(i);
      out.push(...V.get(f[0]), ...V.get(f[1]), ...V.get(f[2]));
      if (f[3] !== f[2]) out.push(...V.get(f[0]), ...V.get(f[2]), ...V.get(f[3]));
    }
  };
  for (let i = 0; i < list.count; i++) {
    const g = list.get(i).geometry();
    if (g instanceof rh.Mesh) take(g);
    else if (g instanceof rh.Extrusion) take(g.getMesh(rh.MeshType.Any));
    else if (g instanceof rh.Brep) { const faces = g.faces(); for (let k = 0; k < faces.count; k++) take(faces.get(k).getMesh(rh.MeshType.Any)); }
  }
  return Float64Array.from(out);
}

function rhino(job, data) {
  return new Promise((resolve, reject) => {
    const src = `importScripts(${JSON.stringify(RHINO + 'rhino3dm.min.js')});
      const run = ${rhinoJob.toString()};
      onmessage = (e) => rhino3dm({ locateFile: (f) => ${JSON.stringify(RHINO)} + f })
        .then((rh) => postMessage({ result: run(rh, e.data) }))
        .catch((err) => postMessage({ error: String(err && err.message || err) }));`;
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = ({ data: d }) => { worker.terminate(); if (d.error) reject(new Error('Rhino: ' + d.error)); else resolve(d.result); };
    worker.onerror = (e) => { worker.terminate(); reject(new Error('The Rhino library could not be loaded. ' + (e.message || ''))); };
    worker.postMessage({ job, ...data });
  });
}
