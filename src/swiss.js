// A river reach in Switzerland as a model: terrain, riverbed, bank protection,
// discharge and floods, read live from the open data of swisstopo and FOEN.
// All coordinates are LV95 (EPSG:2056), all heights LN02.

import { grainRoughness } from './sim.js';

const API = 'https://api3.geo.admin.ch/rest/services/api';
const STAC = 'https://data.geo.admin.ch/api/stac/v1/collections/ch.swisstopo.swissalti3d/items';
const FOEN = 'https://data.bafu.admin.ch/api';
const GEOTIFF = 'https://cdn.jsdelivr.net/npm/geotiff@3.0.5/+esm';
const RIVERS = 'ch.swisstopo.swisstlm3d-gewaessernetz';
const PROFILES = 'ch.bafu.wasserbau-querprofilmarken';
const MORPHOLOGY = 'ch.bafu.oekomorphologie-f_abschnitte';
const FLOW = 'ch.bafu.mittlere-abfluesse';
const CATCHMENT = 'ch.bafu.wasser-teileinzugsgebiete_2';

export const MAX_LENGTH = 5000;      // m
export const MAX_CELLS = 1.6e6;
export const MIN_CELL = 0.1;         // m

// ---------------------------------------------------------------- geometry

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const lengthOf = (l) => l.reduce((s, p, i) => (i ? s + dist(p, l[i - 1]) : 0), 0);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };

export function areaOf(p) {
  let a = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j][0] - p[i][0]) * (p[j][1] + p[i][1]);
  return Math.abs(a / 2);
}
export function insidePolygon(x, y, p) {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if ((p[i][1] > y) !== (p[j][1] > y) && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) c = !c;
  }
  return c;
}

/** Smallest rectangle around a polygon: { angle, length, width, origin }. */
export function boundingRectangle(poly) {
  const P = [...poly].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (pts) => { const h = []; for (const p of pts) { while (h.length > 1 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop(); h.push(p); } h.pop(); return h; };
  const hull = [...half(P), ...half([...P].reverse())];
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    let t = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const c = Math.cos(t), s = Math.sin(t);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of hull) { const x = p[0] * c + p[1] * s, y = -p[0] * s + p[1] * c; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    let w = x1 - x0, h = y1 - y0;
    if (!best || w * h < best.area) {
      if (h > w) { t += Math.PI / 2; [w, h] = [h, w]; }
      best = { area: w * h, angle: t, length: w, width: h };
    }
  }
  return best;
}

/** Local frame with the x axis along `angle`; origin at the lower left corner. */
function makeFrame(poly, angle, pad) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const [E, N] = poly[0];
  const L = poly.map(([e, n]) => [(e - E) * c + (n - N) * s, -(e - E) * s + (n - N) * c]);
  const x0 = Math.min(...L.map((p) => p[0])) - pad, y0 = Math.min(...L.map((p) => p[1])) - pad;
  const x1 = Math.max(...L.map((p) => p[0])) + pad, y1 = Math.max(...L.map((p) => p[1])) + pad;
  return {
    angle, width: x1 - x0, height: y1 - y0,
    toLocal: ([e, n]) => [(e - E) * c + (n - N) * s - x0, -(e - E) * s + (n - N) * c - y0],
    toWorld: ([x, y]) => [E + (x + x0) * c - (y + y0) * s, N + (x + x0) * s + (y + y0) * c]
  };
}

/** Join pieces that continue each other. TLM lines are drawn downstream. */
function join(pieces) {
  const S = pieces.map((p) => [...p]);
  for (let again = true; again;) {
    again = false;
    outer: for (let i = 0; i < S.length; i++) for (let j = 0; j < S.length; j++) {
      if (i !== j && dist(S[i][S[i].length - 1], S[j][0]) < 4) { S[i] = S[i].concat(S[j].slice(1)); S.splice(j, 1); again = true; break outer; }
    }
  }
  return S;
}

/** Points along a line at equal distances. */
function resampleLine(line, step) {
  const L = lengthOf(line), n = Math.max(2, Math.round(L / step) + 1), out = [];
  let k = 1, done = 0;
  for (let q = 0; q < n; q++) {
    const s = (L * q) / (n - 1);
    while (k < line.length - 1 && done + dist(line[k - 1], line[k]) < s) { done += dist(line[k - 1], line[k]); k++; }
    const d = dist(line[k - 1], line[k]) || 1, t = Math.min(1, (s - done) / d);
    out.push([line[k - 1][0] + t * (line[k][0] - line[k - 1][0]), line[k - 1][1] + t * (line[k][1] - line[k - 1][1])]);
  }
  return out;
}
const smooth = (a, rounds) => {
  let v = a.slice();
  for (let r = 0; r < rounds; r++) v = v.map((x, i) => (i && i < v.length - 1 ? (v[i - 1] + 2 * x + v[i + 1]) / 4 : x));
  return v;
};
const rolling = (a, k) => a.map((_, i) => median(a.slice(Math.max(0, i - k), i + k + 1).filter(Number.isFinite)));

// ---------------------------------------------------------------- services

async function json(url, options) {
  let last;
  for (let k = 0; k < 3; k++) {
    try {
      const r = await fetch(url, options);
      if (r.ok) return await r.json();
      last = new Error(`${new URL(url).host} answered ${r.status}`);
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { last = new Error(`${new URL(url).host} cannot be reached`); }
    await new Promise((r) => setTimeout(r, 500 * (k + 1)));
  }
  throw last;
}

export async function search(text) {
  const j = await json(`${API}/SearchServer?type=locations&sr=2056&limit=8&searchText=${encodeURIComponent(text)}`);
  return (j.results || []).map((x) => ({ label: x.attrs.label.replace(/<[^>]+>/g, ''), e: x.attrs.y, n: x.attrs.x }));
}

async function identify(layer, box) {
  const b = box.map((v) => v.toFixed(1)).join(','), out = [];
  for (let off = 0; off < 2000; off += 200) {
    const j = await json(`${API}/MapServer/identify?geometryType=esriGeometryEnvelope&geometry=${b}&imageDisplay=800,800,96&mapExtent=${b}&tolerance=0&sr=2056&geometryFormat=geojson&offset=${off}&layers=all:${layer}`);
    out.push(...(j.results || []));
    if ((j.results || []).length < 200) break;
  }
  return out;
}
async function collect(layer, [e0, n0, e1, n1], step = 2500) {
  const jobs = [], found = new Map();
  for (let e = e0; e < e1; e += step) for (let n = n0; n < n1; n += step) jobs.push(identify(layer, [e, n, Math.min(e1, e + step), Math.min(n1, n + step)]));
  for (const list of await Promise.all(jobs)) for (const x of list) found.set(x.id, x);
  return [...found.values()];
}
const boxOf = (p, d = 0) => [Math.min(...p.map((q) => q[0])) - d, Math.min(...p.map((q) => q[1])) - d, Math.max(...p.map((q) => q[0])) + d, Math.max(...p.map((q) => q[1])) + d];
const linesOf = (g) => (!g ? [] : g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : []).map((l) => l.map((c) => [c[0], c[1]]));

async function query(q) {
  const j = await json(FOEN, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q }) });
  if (!j.data) throw new Error('data.bafu.admin.ch: ' + (j.errors?.[0]?.message ?? 'no data'));
  return j.data.water;
}

/** Rivers inside a polygon, longest first: [{ name, line, length }]. */
export async function riversIn(poly) {
  const byName = new Map();
  for (const x of await collect(RIVERS, boxOf(poly))) {
    const name = x.properties.name || (x.properties.gwl_nr ? 'Unnamed ' + x.properties.gwl_nr : null);
    if (!name) continue;
    for (const l of linesOf(x.geometry)) { if (!byName.has(name)) byName.set(name, []); byName.get(name).push(l); }
  }
  const list = [];
  for (const [name, pieces] of byName) {
    let best = null;
    for (const l of join(pieces)) {
      let run = [];
      const close = () => { if (run.length > 1 && (!best || lengthOf(run) > lengthOf(best))) best = run; run = []; };
      for (const p of resampleLine(l, 2)) if (insidePolygon(p[0], p[1], poly)) run.push(p); else close();
      close();
    }
    if (best && lengthOf(best) > 5) list.push({ name, line: best, length: lengthOf(best) });
  }
  // A named river comes before a ditch of similar length.
  const rank = (x) => x.length * (x.name.startsWith('Unnamed') ? 0.3 : 1);
  return list.sort((a, b) => rank(b) - rank(a));
}

// ----------------------------------------------------------------- terrain

function degrees([e, n]) {
  const y = (e - 2600000) / 1e6, x = (n - 1200000) / 1e6;
  return [(2.6779094 + 4.728982 * y + 0.791484 * y * x + 0.1306 * y * x * x - 0.0436 * y ** 3) * 100 / 36,
    (16.9023892 + 3.238272 * x - 0.270978 * y * y - 0.002528 * x * x - 0.0447 * y * y * x - 0.014 * x ** 3) * 100 / 36];
}

/** swissALTI3D for a box, as one height grid. Newest flight of every square kilometre. */
async function heights(box, fine, status) {
  const a = degrees([box[0], box[1]]), b = degrees([box[2], box[3]]);
  const files = new Map();
  let url = `${STAC}?limit=100&bbox=${[...a, ...b].map((v) => v.toFixed(5)).join(',')}`;
  const wanted = fine ? /_0\.5_2056_5728\.tif$/ : /_2_2056_5728\.tif$/;
  for (let k = 0; k < 8 && url; k++) {
    const j = await json(url);
    for (const f of j.features) {
      const m = /_(\d{4})_(\d{4})-(\d{4})$/.exec(f.id);
      const href = m && Object.values(f.assets).map((v) => v.href).find((h) => wanted.test(h));
      const key = m && m[2] + '-' + m[3];
      if (href && (!files.has(key) || files.get(key).year < +m[1])) files.set(key, { year: +m[1], url: href, e: m[2] * 1000, n: m[3] * 1000 });
    }
    url = j.links.find((l) => l.rel === 'next')?.href;
  }
  const todo = [...files.values()].filter((t) => t.e < box[2] && t.e + 1000 > box[0] && t.n < box[3] && t.n + 1000 > box[1]);
  if (!todo.length) throw new Error('swisstopo has no terrain here');
  const R = fine ? 0.5 : 2;
  const e0 = Math.floor(box[0] / R) * R - 2 * R, n0 = Math.floor(box[1] / R) * R - 2 * R;
  const cols = Math.ceil((box[2] - e0) / R) + 3, rows = Math.ceil((box[3] - n0) / R) + 3;
  const z = new Float32Array(cols * rows).fill(NaN);
  const { fromUrl } = await import(GEOTIFF);
  let i = 0, done = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (i < todo.length) {
      const t = todo[i++];
      const image = await (await fromUrl(t.url, { blockSize: 1048576, cacheSize: 60 })).getImage();
      const N = image.getWidth();
      const p0 = Math.max(0, Math.floor((e0 - t.e) / R)), p1 = Math.min(N, Math.ceil((e0 + cols * R - t.e) / R));
      const q0 = Math.max(0, Math.floor((t.n + 1000 - n0 - rows * R) / R)), q1 = Math.min(N, Math.ceil((t.n + 1000 - n0) / R));
      if (p1 <= p0 || q1 <= q0) continue;
      const [d] = await image.readRasters({ window: [p0, q0, p1, q1], samples: [0] });
      for (let q = q0; q < q1; q++) {
        const r = Math.round((t.n + 1000 - (q + 1) * R - n0) / R);
        if (r < 0 || r >= rows) continue;
        for (let p = p0; p < p1; p++) {
          const c = Math.round((t.e - e0) / R) + p, v = d[(q - q0) * (p1 - p0) + p - p0];
          if (c >= 0 && c < cols && v > 0 && v < 5000) z[c + r * cols] = v;
        }
      }
      status(`TERRAIN ${++done} / ${todo.length}`);
    }
  }));
  const at = (e, n) => {
    const x = Math.min(cols - 1.001, Math.max(0, (e - e0) / R - 0.5)), y = Math.min(rows - 1.001, Math.max(0, (n - n0) / R - 0.5));
    const c = x | 0, r = y | 0, u = x - c, v = y - r, k = c + r * cols;
    return (z[k] * (1 - u) + z[k + 1] * u) * (1 - v) + (z[k + cols] * (1 - u) + z[k + cols + 1] * u) * v;
  };
  const years = todo.map((t) => t.year);
  return { at, R, years: [Math.min(...years), Math.max(...years)] };
}

// ------------------------------------------------------------------- floods

/** Gumbel distribution fitted with L-moments to annual peaks. T in years. */
export function returnLevel(peaks, T) {
  const x = [...peaks].sort((a, b) => a - b), n = x.length;
  const b0 = x.reduce((s, v) => s + v, 0) / n;
  const b1 = x.reduce((s, v, i) => s + (i / (n - 1)) * v, 0) / n;
  const scale = (2 * b1 - b0) / Math.LN2;
  return b0 - 0.5772 * scale - scale * Math.log(-Math.log(1 - 1 / T));
}

const catchmentAt = async (p, names) => {
  const list = await identify(CATCHMENT, [p[0] - 30, p[1] - 30, p[0] + 30, p[1] + 30]);
  const own = list.filter((x) => names.includes(x.properties.gewaessername));
  return Math.max(0, ...own.map((x) => x.properties.gesamtflaeche || 0));
};

/** Mean, present and flood discharge, from the nearest station on the same river. */
export async function discharge(river, line) {
  const names = river.split(' | ').map((s) => s.trim());
  const mid = line[line.length >> 1], out = { source: '' };
  const area = await catchmentAt(line[line.length - 1], names).catch(() => 0) || await catchmentAt(mid, names).catch(() => 0);
  out.area = area;
  let station = null;
  try {
    const list = (await query(`{ water { observations { stations(where: { riverName: { _in: ${JSON.stringify(names)} }, status: { _eq: "Aufgebaut" } }, limit: 200) { no name riverName localX localY } } } }`)).observations.stations;
    const near = list.map((s) => ({ ...s, d: Math.min(...line.filter((_, i) => i % 20 === 0).map((p) => dist(p, [s.localX, s.localY]))) })).sort((a, b) => a.d - b.d);
    // The nearest station that measures discharge.
    for (const s of near.slice(0, 4)) {
      const d = (await query(`{ water { observations {
        peak: data_1month_max(where: { station: { no: { _eq: "${s.no}" } }, parameterName: { _eq: "Q" } }, limit: 3000) { timestamp value }
        mean: data_1month_mean(where: { station: { no: { _eq: "${s.no}" } }, parameterName: { _eq: "Q" } }, limit: 3000) { timestamp value }
        live: data_live(where: { stationNo: { _eq: "${s.no}" }, parameterName: { _eq: "Q" } }, limit: 5000) { timestamp value } } } }`)).observations;
      if (d.peak.length + d.mean.length === 0) continue;
      station = { ...s, ...d };
      break;
    }
  } catch (e) { out.note = e.message; }
  if (station) {
    // The yearly series has gaps, so years are put together from the months.
    // Stamps are UTC: 31 January 23:00 is the start of February.
    const years = (rows, pick) => {
      const m = new Map(), now = new Date().getUTCFullYear();
      for (const r of rows) {
        const y = new Date(Date.parse(r.timestamp) + 7200e3).getUTCFullYear();
        if (y < now && r.value > 0) { if (!m.has(y)) m.set(y, []); m.get(y).push(r.value); }
      }
      return [...m].filter(([, v]) => v.length >= 11).map(([year, v]) => ({ year, value: pick(v) })).sort((p, q) => p.year - q.year);
    };
    const average = (v) => v.reduce((p, q) => p + q, 0) / v.length;
    const peaks = years(station.peak, (v) => Math.max(...v));
    const means = years(station.mean, average).map((r) => r.value);
    const there = area ? await catchmentAt([station.localX, station.localY], names).catch(() => 0) : 0;
    const ratio = area && there ? area / there : 1;
    const kMean = ratio, kFlood = Math.pow(ratio, 0.75);
    out.station = `${station.riverName} – ${station.name}`; out.stationNo = station.no; out.stationDistance = station.d; out.ratio = ratio;
    out.mean = means.length ? average(means) * kMean : 0;
    const live = station.live.sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
    if (live) { out.now = live.value * kMean; out.nowTime = live.timestamp; }
    if (peaks.length >= 10) {
      const v = peaks.map((r) => r.value);
      out.years = [peaks[0].year, peaks[peaks.length - 1].year]; out.count = v.length;
      out.flood = Object.fromEntries([2, 10, 30, 100].map((T) => [T, returnLevel(v, T) * kFlood]));
      const top = peaks.reduce((a, b) => (b.value > a.value ? b : a));
      out.flood.max = top.value * kFlood; out.maxYear = top.year;
    }
  }
  if (!out.mean) {
    const q = await identify(FLOW, [mid[0] - 60, mid[1] - 60, mid[0] + 60, mid[1] + 60]).catch(() => []);
    out.mean = Math.max(0, ...q.map((x) => x.properties.mqn_jahr || 0));
    out.meanSource = out.mean ? 'FOEN model of mean discharge' : '';
  }
  if (!out.mean && area) { out.mean = 0.03 * area; out.meanSource = 'estimate from the catchment, 30 l/s per km²'; }
  if (!out.mean) { out.mean = 1; out.meanSource = 'no data, 1 m³/s assumed'; }
  if (!out.flood) {
    // Rough rule: HQ100 ≈ 5 · A^(2/3) (Kürsteiner type), smaller floods in proportion.
    const A = area || out.mean / 0.03, h = 5 * Math.pow(A, 2 / 3);
    out.flood = { 2: 0.45 * h, 10: 0.7 * h, 30: 0.85 * h, 100: h };
    out.estimated = true;
  }
  return out;
}

// ----------------------------------------------------------------- riverbed

const HARD = /Blockwurf|Mauer|Beton|Ufer.*verbau|Blocksatz|Pflaster|Damm.*verbau/i;

/** Latest surveyed cross-sections (FOEN Flussvermessung) crossing the reach. */
export async function crossSections(poly, line) {
  const marks = await collect(PROFILES, boxOf(poly));
  const L = line.filter((_, i) => i % 5 === 0);
  const byRiver = new Map();
  for (const m of marks) {
    const g = linesOf(m.geometry)[0];
    if (!g) continue;
    const c = [(g[0][0] + g[g.length - 1][0]) / 2, (g[0][1] + g[g.length - 1][1]) / 2];
    if (Math.min(...L.map((p) => dist(p, c))) > Math.max(60, lengthOf(g))) continue;
    if (!byRiver.has(m.properties.gwlnr)) byRiver.set(m.properties.gwlnr, new Set());
    byRiver.get(m.properties.gwlnr).add(m.properties.gewiss_adr);
  }
  const out = [];
  for (const [gwl, set] of byRiver) {
    const all = [...set], jobs = [];
    for (let i = 0; i < all.length; i += 8) {
      jobs.push(query(`{ water { river_profile { cross_sections(where: { gwlNo: { _eq: "${gwl}" }, gewissAddress: { _in: [${all.slice(i, i + 8).join(',')}] } }, limit: 10000) { gewissAddress pointRole groundNatural crossDistance easting northing height surveyDate } } } }`));
    }
    const rows = (await Promise.all(jobs)).flatMap((d) => d.river_profile.cross_sections);
    const groups = new Map();
    for (const r of rows) {
      if (!Number.isFinite(r.height) || !Number.isFinite(r.easting) || r.groundNatural === 'altes_Profil') continue;
      const g = groups.get(r.gewissAddress);
      if (!g || r.surveyDate > g.date) groups.set(r.gewissAddress, { date: r.surveyDate, rows: [r] });
      else if (r.surveyDate === g.date) g.rows.push(r);
    }
    for (const [address, g] of groups) {
      if (g.rows.length < 6) continue;
      g.rows.sort((a, b) => a.crossDistance - b.crossDistance);
      out.push({ address, year: +g.date.slice(0, 4), points: g.rows.map((r) => ({ e: r.easting, n: r.northing, z: r.height, hard: HARD.test(r.groundNatural || ''), role: r.pointRole })) });
    }
  }
  return out;
}

/** Position of points relative to a line: distance along it and to its left. */
export function projector(line) {
  const S = [0];
  for (let i = 1; i < line.length; i++) S.push(S[i - 1] + dist(line[i], line[i - 1]));
  // Coarse buckets make the search fast enough for a million cells.
  const size = Math.max(20, 4 * (S[S.length - 1] / line.length)), grid = new Map();
  const key = (i, j) => i * 100003 + j;
  line.forEach((p, i) => { const k = key(Math.floor(p[0] / size), Math.floor(p[1] / size)); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); });
  return (x, y, reach = Infinity) => {
    const a = Math.floor(x / size), b = Math.floor(y / size), R = Math.min(400, Math.ceil(reach / size));
    let best = Infinity, at = -1;
    for (let r = 0; r <= R; r++) {
      for (let i = a - r; i <= a + r; i++) for (let j = b - r; j <= b + r; j++) {
        if (Math.max(Math.abs(i - a), Math.abs(j - b)) !== r) continue;
        const list = grid.get(key(i, j));
        if (list) for (const q of list) { const d = (line[q][0] - x) ** 2 + (line[q][1] - y) ** 2; if (d < best) { best = d; at = q; } }
      }
      if (at >= 0 && r * size > Math.sqrt(best)) break;
    }
    if (at < 0) return null;
    let out = null;
    for (const i of [at - 1, at]) {
      if (i < 0 || i >= line.length - 1) continue;
      const [ax, ay] = line[i], dx = line[i + 1][0] - ax, dy = line[i + 1][1] - ay, l = Math.hypot(dx, dy) || 1;
      const raw = ((x - ax) * dx + (y - ay) * dy) / (l * l), t = Math.max(0, Math.min(1, raw));
      const d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
      if (!out || d < out.d) out = { d, s: S[i] + t * l, n: (dx * (y - ay) - dy * (x - ax)) / l, i: i + t, beyond: (i === 0 && raw < 0) || (i === line.length - 2 && raw > 1) };
    }
    return out;
  };
}

/** Share of the mean depth across the channel, t from 0 (right bank) to 1 (left). */
const shape = (t) => 1.25 * (1 - Math.pow(2 * t - 1, 4));

// -------------------------------------------------------------------- build

/**
 * o: { polygon, river: { name, line }, cell, erodibleDepth (× bank height) }
 * Returns the scene and everything the interface needs to explain it.
 */
export async function buildSwiss(o, status = () => {}) {
  const { polygon, river } = o;
  const rect = boundingRectangle(polygon);
  if (rect.length > MAX_LENGTH * 1.02) throw new Error('The area is longer than 5 km');
  const line = river.line;
  let angle = rect.angle;
  const a = line[0], b = line[line.length - 1];
  if ((b[0] - a[0]) * Math.cos(angle) + (b[1] - a[1]) * Math.sin(angle) < 0) angle += Math.PI;

  // Grid
  let dx = Math.max(MIN_CELL, o.cell);
  const smallest = Math.sqrt((rect.length * rect.width) / (MAX_CELLS * 0.96));
  const limited = dx < smallest;
  if (limited) dx = Math.ceil(smallest * 100) / 100;
  const frame = makeFrame(polygon, angle, 3 * dx);
  const nx = Math.ceil(frame.width / dx), ny = Math.ceil(frame.height / dx), n = nx * ny;

  status('TERRAIN');
  const corners = [[0, 0], [nx * dx, 0], [nx * dx, ny * dx], [0, ny * dx]].map(frame.toWorld);
  const [ground, flow, sections, morphology] = await Promise.all([
    heights(boxOf(corners, 5), dx < 2, status),
    discharge(river.name, line),
    crossSections(polygon, line).catch((e) => { console.warn(e); return []; }),
    collect(MORPHOLOGY, boxOf(polygon)).catch(() => [])
  ]);
  status('RIVERBED');

  // Centreline in the grid, running downhill.
  let centre = resampleLine(line, Math.max(2, 1.5 * dx));
  const zAt = (p) => ground.at(p[0], p[1]);
  const ends = Math.min(20, centre.length >> 2);
  if (median(centre.slice(0, ends).map(zAt)) < median(centre.slice(-ends).map(zAt)) - 0.2) centre.reverse();
  const cs = [smooth(centre.map((p) => p[0]), 6), smooth(centre.map((p) => p[1]), 6)];
  centre = cs[0].map((e, i) => [e, cs[1][i]]);
  const count = centre.length, spacing = lengthOf(centre) / (count - 1);
  const place = projector(centre);

  // Bed widths and protected banks from the FOEN eco-morphology survey (about 1997–2006).
  const segments = morphology.flatMap((x) => {
    const g = linesOf(x.geometry)[0];
    if (!g || g.length < 2) return [];
    const q = g.map((p) => place(p[0], p[1], 60)).filter((v) => v && v.d < 40 && !v.beyond);
    if (q.length < 0.6 * g.length || q.length < 2) return [];
    const flip = q[q.length - 1].s < q[0].s;
    const strong = (t) => /überwiegend|vollständig|gross/i.test(t || '');
    const left = strong(x.properties.lbukver_de), right = strong(x.properties.rbukver_de);
    return [{ s0: Math.min(...q.map((v) => v.s)), s1: Math.max(...q.map((v) => v.s)), width: x.properties.gsbreite || 0, left: flip ? right : left, right: flip ? left : right }];
  });
  const known = median(segments.map((s) => s.width).filter((w) => w > 0));
  const expected = known > 0 ? known : Math.max(1.5, 5 * Math.sqrt(flow.mean));

  // Water surface and its edges, read from the terrain model along the normals.
  const normal = (i) => { const p = centre[Math.max(0, i - 2)], q = centre[Math.min(count - 1, i + 2)], l = dist(p, q) || 1; return [-(q[1] - p[1]) / l, (q[0] - p[0]) / l]; };
  const reachOut = Math.max(4 * dx, 1.1 * expected), sample = Math.max(0.25, Math.min(dx, 1, expected / 12));
  let level = [], left = [], right = [];
  for (let i = 0; i < count; i++) {
    const [ex, ny_] = normal(i), [e, m] = centre[i];
    const near = [];
    for (let t = -0.2 * expected; t <= 0.2 * expected; t += sample) near.push(ground.at(e + t * ex, m + t * ny_));
    const zw = median(near);
    level.push(zw);
    const edge = (sign) => {
      let above = 0;
      for (let t = 0; t <= reachOut; t += sample) {
        if (ground.at(e + sign * t * ex, m + sign * t * ny_) > zw + 0.3) { if (++above * sample >= Math.min(1, 0.1 * expected)) return Math.max(0.15 * expected, t - above * sample); } else above = 0;
      }
      return NaN;
    };
    left.push(edge(1)); right.push(edge(-1));
  }
  const k = Math.max(2, Math.round((0.8 * expected) / spacing));
  const filled = (v) => { const m = rolling(v, k); return smooth(m.map((x) => (Number.isFinite(x) ? x : 0.5 * expected)), k); };
  left = filled(left); right = filled(right); level = smooth(rolling(level, k), k);

  const length = lengthOf(centre);
  const slope = Math.max(2e-4, (median(level.slice(0, ends)) - median(level.slice(-ends))) / (length * (1 - ends / count)));
  const width = median(left.map((l, i) => l + right[i]));

  // Grain size: a gravel bed that moves in a normal flood, Shields number 0.08 at HQ2.
  const depthFor = (q, d) => Math.pow((q * grainRoughness(d)) / (width * Math.sqrt(slope)), 0.6);
  let d50 = 0.03;
  for (let r = 0; r < 6; r++) d50 = Math.min(0.15, Math.max(0.0005, (depthFor(flow.flood[2], d50) * slope) / (1.65 * 0.08)));
  const channelDepth = Math.max(0.2, depthFor(flow.flood[2], d50));
  const meanDepth = Math.max(0.05, depthFor(flow.mean, d50));

  // Surveyed sections: water edges, water level and depth across the channel.
  const surveyed = [];
  for (const s of sections) {
    const pts = s.points.map((p) => ({ ...p, ...place(p.e, p.n, 250) })).filter((p) => p.d !== undefined && !p.beyond);
    if (pts.length < 6) continue;
    const at = median(pts.filter((p) => p.d < 0.4 * width).map((p) => p.s));
    if (!Number.isFinite(at)) continue;
    const i = Math.min(count - 1, Math.round(at / spacing));
    pts.sort((p, q) => p.n - q.n);
    // The water level of the flight; the section must lie below it in the channel.
    const deepest = pts.reduce((p, q) => (q.z < p.z ? q : p));
    if (Math.abs(deepest.n) > 1.5 * width) continue; // surveyed in another channel
    const low = pts.reduce((p, q) => (q.z < p.z && Math.abs(q.n) < width ? q : p), { z: Infinity });
    let zw = level[i];
    if (!(low.z < zw - 0.03)) zw = low.z + meanDepth;
    const m = pts.indexOf(low);
    let r = m, l = m;
    while (r > 0 && pts[r - 1].z < zw) r--;
    while (l < pts.length - 1 && pts[l + 1].z < zw) l++;
    const cross = (p, q) => (q ? p.n + ((zw - p.z) / (q.z - p.z || 1e-6)) * (q.n - p.n) : p.n);
    const nr = cross(pts[r], pts[r - 1]), nl = cross(pts[l], pts[l + 1]);
    if (!(nl - nr > 0.2 * width) || nl - nr > 3 * width) continue;
    const T = 40, depth = new Float32Array(T + 1);
    for (let q = 0; q <= T; q++) {
      const x = nr + ((nl - nr) * q) / T;
      let j = r;
      while (j < pts.length - 1 && pts[j + 1].n < x) j++;
      const p = pts[Math.max(0, j)], u = pts[Math.min(pts.length - 1, j + 1)], f = u.n > p.n ? Math.min(1, Math.max(0, (x - p.n) / (u.n - p.n))) : 0;
      depth[q] = Math.max(0, zw - (p.z + f * (u.z - p.z)));
    }
    // Walls and paths further than 10 m from the water are not bank protection.
    const hard = (side) => { const h = pts.filter((p) => p.hard && (side > 0 ? p.n > low.n && p.n < nl + 10 : p.n < low.n && p.n > nr - 10)); return h.length ? [Math.min(...h.map((p) => p.n)), Math.max(...h.map((p) => p.n))] : null; };
    surveyed.push({ s: at, i, nr, nl, depth, year: s.year, left: hard(1), right: hard(-1) });
  }
  surveyed.sort((p, q) => p.s - q.s);
  const unique = surveyed.filter((s, i) => !i || s.s - surveyed[i - 1].s > 3);

  // Depth at (station, t). A section counts up to 400 m beyond the last one.
  const T = 40;
  const depthAt = (s, t) => {
    const f = Math.min(T - 1e-6, Math.max(0, t * T)), j = f | 0, v = f - j;
    const own = (c) => c.depth[j] * (1 - v) + c.depth[j + 1] * v;
    const guess = meanDepth * shape(t);
    if (!unique.length) return guess;
    let q = 0;
    while (q < unique.length && unique[q].s < s) q++;
    const p = unique[q - 1], u = unique[q];
    if (p && u) {
      const w = (s - p.s) / (u.s - p.s), gap = Math.max(0, Math.min(1, (Math.min(s - p.s, u.s - s) - 400) / 200));
      return (own(p) * (1 - w) + own(u) * w) * (1 - gap) + guess * gap;
    }
    const c = p || u, w = Math.min(1, Math.abs(s - c.s) / 400);
    return own(c) * (1 - w) + guess * w;
  };

  // Fill the grid.
  status('GRID');
  const zb = new Float64Array(n), h = new Float32Array(n), veg = new Float32Array(n), plain = new Uint8Array(n), outside = new Uint8Array(n);
  const poly = polygon.map(frame.toLocal), centreLocal = centre.map(frame.toLocal), placeLocal = projector(centreLocal);
  const samples = Math.max(1, Math.min(4, Math.round(dx / ground.R)));
  let lo = Infinity;
  const crossings = [];
  for (let j = 0; j < ny; j++) {
    const y = (j + 0.5) * dx;
    crossings.length = 0;
    for (let i = 0, q = poly.length - 1; i < poly.length; q = i++) {
      if ((poly[i][1] > y) !== (poly[q][1] > y)) crossings.push(poly[i][0] + ((y - poly[i][1]) * (poly[q][0] - poly[i][0])) / (poly[q][1] - poly[i][1]));
    }
    crossings.sort((p, q) => p - q);
    for (let i = 0; i < nx; i++) {
      const c = i + j * nx, x = (i + 0.5) * dx;
      let inside = false;
      for (const v of crossings) if (v < x) inside = !inside; else break;
      outside[c] = inside ? 0 : 1;
      let sum = 0;
      for (let v = 0; v < samples; v++) for (let u = 0; u < samples; u++) {
        const [e, m] = frame.toWorld([x + ((u + 0.5) / samples - 0.5) * dx, y + ((v + 0.5) / samples - 0.5) * dx]);
        sum += ground.at(e, m);
      }
      zb[c] = sum / (samples * samples);
      veg[c] = 1; plain[c] = 1;
      if (zb[c] < lo) lo = zb[c];
    }
    if (j % 200 === 0) await new Promise((r) => setTimeout(r));
  }
  const maxSide = Math.max(...left, ...right) + dx;
  let riverCells = 0, carved = 0;
  const inlet = [], startAt = Math.max(4 * dx, 0.02 * width);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = i + j * nx;
    const p = placeLocal((i + 0.5) * dx, (j + 0.5) * dx, maxSide);
    if (!p || p.d > maxSide || p.beyond) continue;
    const q = Math.min(count - 2, p.i | 0), f = p.i - q;
    const L = left[q] * (1 - f) + left[q + 1] * f, R = right[q] * (1 - f) + right[q + 1] * f, W = level[q] * (1 - f) + level[q + 1] * f;
    if (p.n > L || p.n < -R) continue;
    // Islands and dry bars in the terrain model stay as they are.
    if (zb[c] > W + 0.4) continue;
    const d = depthAt(p.s, (p.n + R) / (L + R));
    if (d <= 0) continue;
    zb[c] -= d; h[c] = outside[c] ? 0 : d; veg[c] = 0; plain[c] = 0;
    carved += d * dx * dx; riverCells++;
    if (!outside[c] && p.s > startAt && p.s < startAt + Math.max(2.5 * dx, 0.06 * width)) inlet.push(c);
    if (zb[c] < lo) lo = zb[c];
  }
  if (!inlet.length) throw new Error('The river could not be found in the terrain here');
  for (let c = 0; c < n; c++) zb[c] = Number.isFinite(zb[c]) ? zb[c] - lo : 0;

  const depthOfLoose = (o.erodibleDepth ?? 1.5) * channelDepth, steep = Math.tan((28 * Math.PI) / 180);
  const floor = new Float32Array(n), w = Math.max(1, Math.round(2 / dx));
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = i + j * nx;
    const i0 = Math.max(0, i - w), i1 = Math.min(nx - 1, i + w), j0 = Math.max(0, j - w), j1 = Math.min(ny - 1, j + w);
    const s = Math.hypot((zb[i1 + j * nx] - zb[i0 + j * nx]) / ((i1 - i0) * dx), (zb[i + j1 * nx] - zb[i + j0 * nx]) / ((j1 - j0) * dx));
    // Steep ground far from the river is rock. River banks are steep and loose.
    const p = s > 0.5 * steep ? placeLocal((i + 0.5) * dx, (j + 0.5) * dx, 1.5 * width) : null;
    const loose = p && p.d < 1.2 * width ? 1 : Math.max(0, Math.min(1, 2 * (1 - s / steep)));
    floor[c] = zb[c] - depthOfLoose * loose;
  }

  // Bank protection: riprap in the survey, otherwise the eco-morphology map.
  const guards = [];
  for (const side of [1, -1]) {
    const name = side > 0 ? 'left' : 'right';
    let run = null;
    const flush = () => { if (run && run.points.length > 1) guards.push(run); run = null; };
    const step = Math.max(1, Math.round((0.4 * width) / spacing));
    for (let i = 0; i < count; i += step) {
      const s = i * spacing;
      let q = 0;
      while (q < unique.length && unique[q].s < s) q++;
      const p = unique[q - 1], u = unique[q], near = [p, u].filter((x) => x && Math.abs(x.s - s) < 250);
      let band = null;
      if (near.length) {
        const nearest = near.reduce((x, y) => (Math.abs(y.s - s) < Math.abs(x.s - s) ? y : x));
        const edge = side > 0 ? left[i] : -right[i], own = side > 0 ? nearest.nl : nearest.nr;
        if (nearest[name]) band = nearest[name].map((v) => v - own + edge);
      } else if (segments.some((g) => g[name] && s >= g.s0 && s <= g.s1)) {
        const edge = side > 0 ? left[i] : -right[i];
        band = side > 0 ? [edge - 0.5, edge + 2.5] : [edge - 2.5, edge + 0.5];
      }
      if (!band) { flush(); continue; }
      const m = 0.5 * (band[0] + band[1]), [ex, ey] = normal(i);
      run ??= { type: 'revetment', points: [], width: 0, height: 0 };
      run.points.push(frame.toLocal([centre[i][0] + m * ex, centre[i][1] + m * ey]));
      run.width = Math.max(run.width, Math.min(8, band[1] - band[0] + 1), 1.6 * dx);
    }
    flush();
  }

  return {
    scene: {
      type: 'terrain', nx, ny, dx, zb, floor, veg, h, plain, outside, slope,
      channelDepth, channelWidth: width, inletCells: inlet, seed: 7
    },
    guards, frame, limited,
    zRef: lo,
    centre: centreLocal,
    info: {
      river: river.name, length, width, slope, d50, channelDepth, meanDepth, flow,
      sections: unique.length, sectionYears: unique.length ? [Math.min(...unique.map((s) => s.year)), Math.max(...unique.map((s) => s.year))] : null,
      flight: ground.years, source: ground.R, riverCells, carved,
      protectedBanks: guards.reduce((s, g) => s + lengthOf(g.points), 0),
      bedWidthSurvey: known > 0 ? known : 0
    }
  };
}
