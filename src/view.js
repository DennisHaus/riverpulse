// Three.js view of the river: ground block, water surface, parcels and streaks.
import * as THREE from 'three';
import { OrbitControls } from '../vendor/OrbitControls.js';
import { STRUCT } from './sim.js';

const SIZE = 100; // the longer side of the model in view units
export const COLOURS = {
  meadow: [0.27, 0.30, 0.25], planted: [0.20, 0.36, 0.20], gravel: [0.60, 0.57, 0.52], soil: [0.36, 0.32, 0.27],
  [STRUCT.REVETMENT]: [0.93, 0.93, 0.93], [STRUCT.DIKE]: [0.93, 0.93, 0.93], [STRUCT.SLEEPING]: [0.72, 0.60, 0.90],
  [STRUCT.GROYNE]: [0.97, 0.94, 0.80], [STRUCT.ROCK]: [0.80, 0.80, 0.82], [STRUCT.WOOD]: [0.62, 0.40, 0.22], [STRUCT.SILL]: [0.85, 0.85, 0.85],
  up: [0.294, 0.557, 0.910], down: [0.882, 0.365, 0.365], bed: [0.97, 0.85, 0.55], bank: [1.0, 0.36, 0.10],
  flood: [0.45, 0.85, 0.92], reworked: [1.0, 0.62, 0.25]
};

const RAMPS = {
  velocity: [[0.10, 0.22, 0.30], [0.16, 0.45, 0.56], [0.45, 0.74, 0.80], [0.93, 0.98, 1.0]],
  depth: [[0.55, 0.78, 0.80], [0.20, 0.52, 0.64], [0.08, 0.28, 0.36], [0.04, 0.10, 0.26]],
  shields: [[0.16, 0.24, 0.32], [0.34, 0.36, 0.52], [0.98, 0.70, 0.30], [0.95, 0.25, 0.20]]
};
export function ramp(name, t, out = []) {
  const r = RAMPS[name];
  const x = Math.min(0.9999, Math.max(0, t)) * (r.length - 1), i = x | 0, f = x - i;
  for (let a = 0; a < 3; a++) out[a] = r[i][a] * (1 - f) + r[i + 1][a] * f;
  return out;
}
export const css = (c) => `rgb(${c.map((v) => Math.round(v * 255)).join(' ')})`;
export const rampCss = (name) => `linear-gradient(90deg, ${RAMPS[name].map(css).join(', ')})`;


export class View {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // colours above are display values
    THREE.ColorManagement.enabled = false;
    container.prepend(this.renderer.domElement);
    this.canvas = this.renderer.domElement;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(36, 1, 0.1, 2000);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x777777, 1.7));
    const sun = new THREE.DirectionalLight(0xffffff, 2.3);
    sun.position.set(-60, 55, -45);
    this.scene.add(sun);
    this.group = new THREE.Group();
    this.scene.add(this.group);
    this.exaggeration = 2;
    this.dirty = true;
    this.controls.addEventListener('change', () => { this.dirty = true; });
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
  }

  resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  render() {
    this.controls.update();
    if (!this.dirty) return;
    this.dirty = false;
    this.renderer.render(this.scene, this.camera);
  }

  /** Set up the geometry for a new grid. */
  build({ nx, ny, dx, zb, channelDepth, maxParcels, tracers }) {
    for (const o of [...this.group.children]) { this.group.remove(o); o.geometry?.dispose(); o.material?.dispose(); }
    Object.assign(this, { nx, ny, dx, channelDepth });
    const n = nx * ny;
    this.k = SIZE / Math.max(nx * dx, ny * dx);
    let lo = Infinity, hi = -Infinity;
    for (const z of zb) { if (z < lo) lo = z; if (z > hi) hi = z; }
    this.zRef = lo;
    this.relief = hi - lo;
    this.base = Math.max(2.5 * channelDepth, 0.03 * this.relief);

    const index = new Uint32Array(6 * (nx - 1) * (ny - 1));
    let o = 0;
    for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
      const a = i + j * nx, b = a + 1, c = a + nx, d = c + 1;
      index.set([a, b, d, a, d, c], o); o += 6;
    }
    const position = () => {
      const p = new Float32Array(3 * n);
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const c = 3 * (i + j * nx);
        p[c] = this.X((i + 0.5) * dx); p[c + 2] = this.Z((j + 0.5) * dx);
      }
      return p;
    };
    const attr = (g, name, array, size) => {
      const a = new THREE.BufferAttribute(array, size); a.setUsage(THREE.DynamicDrawUsage); g.setAttribute(name, a);
    };
    const ground = new THREE.BufferGeometry();
    attr(ground, 'position', position(), 3); attr(ground, 'normal', new Float32Array(3 * n), 3); attr(ground, 'color', new Float32Array(3 * n), 3);
    ground.setIndex(new THREE.BufferAttribute(index, 1));
    this.ground = new THREE.Mesh(ground, new THREE.MeshLambertMaterial({ vertexColors: true }));

    const water = new THREE.BufferGeometry();
    attr(water, 'position', position(), 3); attr(water, 'normal', new Float32Array(3 * n), 3); attr(water, 'color', new Float32Array(4 * n), 4);
    water.setIndex(new THREE.BufferAttribute(index.slice(), 1));
    this.water = new THREE.Mesh(water, new THREE.MeshPhongMaterial({
      vertexColors: true, transparent: true, depthWrite: false, shininess: 90, specular: 0x555555
    }));
    this.water.renderOrder = 1;

    // Vertical cut faces around the block.
    const ring = [];
    for (let i = 0; i < nx; i++) ring.push(i);
    for (let j = 1; j < ny; j++) ring.push(nx - 1 + j * nx);
    for (let i = nx - 2; i >= 0; i--) ring.push(i + (ny - 1) * nx);
    for (let j = ny - 2; j >= 0; j--) ring.push(j * nx);
    this.ring = ring;
    const skirt = new THREE.BufferGeometry();
    const sp = new Float32Array(6 * ring.length), si = [];
    ring.forEach((c, q) => {
      const x = this.X(((c % nx) + 0.5) * dx), z = this.Z((Math.floor(c / nx) + 0.5) * dx);
      sp[6 * q] = sp[6 * q + 3] = x; sp[6 * q + 2] = sp[6 * q + 5] = z;
      if (q) si.push(2 * q - 2, 2 * q - 1, 2 * q, 2 * q, 2 * q - 1, 2 * q + 1);
    });
    attr(skirt, 'position', sp, 3); skirt.setIndex(si);
    this.skirt = new THREE.Mesh(skirt, new THREE.MeshBasicMaterial({ color: 0x1c1a18, side: THREE.DoubleSide }));

    const points = new THREE.BufferGeometry();
    attr(points, 'position', new Float32Array(3 * maxParcels), 3); attr(points, 'color', new Float32Array(3 * maxParcels), 3);
    points.setDrawRange(0, 0);
    this.parcels = new THREE.Points(points, new THREE.PointsMaterial({ size: 0.36, vertexColors: true, sizeAttenuation: true }));
    this.parcels.renderOrder = 2;

    const streaks = new THREE.BufferGeometry();
    attr(streaks, 'position', new Float32Array(6 * tracers), 3);
    streaks.setDrawRange(0, 0);
    this.streaks = new THREE.LineSegments(streaks, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.26, depthWrite: false }));
    this.streaks.renderOrder = 3;

    this.sectionLine = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true, opacity: 0.8 }));
    this.sectionLine.renderOrder = 5;
    this.draft = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffe45c, depthTest: false }));
    this.draft.renderOrder = 6;
    this.marker = new THREE.Mesh(new THREE.ConeGeometry(0.7, 2.4, 12), new THREE.MeshBasicMaterial({ color: 0x73d9eb }));
    this.marker.rotation.x = Math.PI;
    this.group.add(this.ground, this.skirt, this.water, this.parcels, this.streaks, this.sectionLine, this.draft, this.marker);
    for (const m of [this.water, this.parcels, this.streaks, this.ground]) m.frustumCulled = false;
    this.zb = zb;
    this.dirty = true;
  }

  X(x) { return (x - 0.5 * this.nx * this.dx) * this.k; }
  Z(y) { return -(y - 0.5 * this.ny * this.dx) * this.k; }
  Y(z) { return (z - this.zRef) * this.k * this.exaggeration; }

  fit(top = false) {
    const w = this.nx * this.dx * this.k, d = this.ny * this.dx * this.k;
    const aspect = this.camera.aspect;
    const t = Math.tan((this.camera.fov * Math.PI) / 360);
    const y = this.Y(this.zRef + 0.4 * Math.min(this.relief, 0.3 * SIZE / this.k));
    this.controls.target.set(0, y, top ? 0 : 0.17 * d);
    if (top) {
      const r = Math.max(w / aspect, d) / (2 * t) * 1.12;
      this.camera.position.set(0, y + r, 0.01);
    } else {
      const r = Math.max((w * 0.98) / (2 * t * aspect), (d * 1.0) / (2 * t)) + 0.42 * d;
      const az = -0.24, el = 0.72;
      this.camera.position.set(r * Math.cos(el) * Math.sin(az), y + r * Math.sin(el), r * Math.cos(el) * Math.cos(az));
    }
    this.controls.update();
    this.dirty = true;
  }

  heightAt(x, y, a = this.zb) {
    const { nx, ny, dx } = this;
    const u = Math.min(nx - 1.001, Math.max(0, x / dx - 0.5)), v = Math.min(ny - 1.001, Math.max(0, y / dx - 0.5));
    const i = u | 0, j = v | 0, p = u - i, q = v - j, c = i + j * nx;
    return (a[c] * (1 - p) + a[c + 1] * p) * (1 - q) + (a[c + nx] * (1 - p) + a[c + nx + 1] * p) * q;
  }

  /** Terrain point below the pointer, by marching along the view ray. */
  pick(event) {
    const r = this.canvas.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(((event.clientX - r.left) / r.width) * 2 - 1, 1 - ((event.clientY - r.top) / r.height) * 2), this.camera);
    const { origin, direction } = ray.ray;
    const top = this.Y(this.zRef + this.relief) + 1;
    let t = direction.y < 0 ? Math.max(0, (top - origin.y) / direction.y) : 0;
    const L = this.nx * this.dx, W = this.ny * this.dx;
    const dt = Math.max(0.05, 0.5 * this.dx * this.k);
    const at = (s) => {
      const x = (origin.x + s * direction.x) / this.k + 0.5 * L, y = -(origin.z + s * direction.z) / this.k + 0.5 * W;
      return [x, y, origin.y + s * direction.y, x >= 0 && y >= 0 && x <= L && y <= W];
    };
    for (let q = 0; q < 6000; q++, t += dt) {
      const [x, y, h, inside] = at(t);
      if (h < -20) return null;
      if (inside && h <= this.Y(this.heightAt(x, y))) {
        let a = t - dt, b = t;
        for (let s = 0; s < 12; s++) { const m = 0.5 * (a + b), p = at(m); if (p[2] <= this.Y(this.heightAt(p[0], p[1]))) b = m; else a = m; }
        const p = at(b);
        return [p[0], p[1]];
      }
    }
    return null;
  }

  drape(line, points, step = this.dx) {
    const v = [];
    for (let q = 0; q < points.length; q++) {
      const [ax, ay] = points[Math.max(0, q - 1)], [bx, by] = points[q];
      const m = q ? Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step)) : 1;
      for (let s = q ? 1 : 1; s <= m; s++) {
        const x = ax + ((bx - ax) * s) / m, y = ay + ((by - ay) * s) / m;
        v.push(new THREE.Vector3(this.X(x), this.Y(this.heightAt(x, y)) + 0.15, this.Z(y)));
      }
    }
    line.geometry.dispose();
    line.geometry = new THREE.BufferGeometry().setFromPoints(v);
    this.dirty = true;
  }

  setMarker(point, visible) {
    this.marker.visible = visible;
    if (visible) this.marker.position.set(this.X(point[0]), this.Y(this.heightAt(...point)) + 1.6, this.Z(point[1]));
    this.dirty = true;
  }

  normals(attribute, y) {
    const { nx, ny, dx, k } = this;
    const a = attribute.array, d = dx * k;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const c = i + j * nx;
      const w = i > 0 ? c - 1 : c, e = i < nx - 1 ? c + 1 : c, s = j > 0 ? c - nx : c, t = j < ny - 1 ? c + nx : c;
      const gx = (y[3 * e + 1] - y[3 * w + 1]) / (d * (e - w || 1)), gy = (y[3 * t + 1] - y[3 * s + 1]) / (d * ((t - s) / nx || 1));
      const l = 1 / Math.sqrt(1 + gx * gx + gy * gy);
      a[3 * c] = -gx * l; a[3 * c + 1] = l; a[3 * c + 2] = gy * l;
    }
    attribute.needsUpdate = true;
  }

  /** Draw a frame. show = display settings, scale = legend maxima. */
  update(f, show, scale) {
    const { nx, ny, dx } = this;
    const n = nx * ny;
    this.zb = f.zb;
    const hd = f.hd;
    const D = this.channelDepth;

    // Ground
    const gp = this.ground.geometry.attributes.position, gc = this.ground.geometry.attributes.color;
    const p = gp.array, col = gc.array;
    const change = show.ground === 'change', origin = show.ground === 'origin';
    for (let c = 0; c < n; c++) {
      p[3 * c + 1] = this.Y(f.zb[c]);
      const s = f.struct[c];
      const dz = f.zb[c] - f.z0[c];
      let r, g, b;
      if (s && !(s === STRUCT.SLEEPING && !show.structures)) [r, g, b] = COLOURS[s];
      else {
        const v = Math.min(1, f.veg[c]), w = Math.max(0, Math.min(1, f.veg[c] - 1));
        const grain = 0.94 + 0.12 * (((c * 2654435761) >>> 0) / 4294967296);
        r = (COLOURS.gravel[0] * (1 - v) + (COLOURS.meadow[0] * (1 - w) + COLOURS.planted[0] * w) * v) * grain;
        g = (COLOURS.gravel[1] * (1 - v) + (COLOURS.meadow[1] * (1 - w) + COLOURS.planted[1] * w) * v) * grain;
        b = (COLOURS.gravel[2] * (1 - v) + (COLOURS.meadow[2] * (1 - w) + COLOURS.planted[2] * w) * v) * grain;
        if (change) {
          const q = Math.min(1, Math.abs(dz) / scale.change);
          const m = q < 0.03 ? 0 : 0.92 * Math.sqrt(q), t = dz > 0 ? COLOURS.up : COLOURS.down;
          const grey = 0.85 * (r + g + b) / 3;
          r = grey * (1 - m) + t[0] * m; g = grey * (1 - m) + t[1] * m; b = grey * (1 - m) + t[2] * m;
        } else if (origin && f.veg[c] < 0.7 && (dz > 0.02 * D || !this.plain?.[c])) {
          const m = f.bank[c] * 0.95;
          r = r * (1 - m) + COLOURS.bank[0] * m; g = g * (1 - m) + COLOURS.bank[1] * m; b = b * (1 - m) + COLOURS.bank[2] * m;
        }
      }
      col[3 * c] = r; col[3 * c + 1] = g; col[3 * c + 2] = b;
    }
    if (show.limits) this.drawLimits(f, col);
    gp.needsUpdate = gc.needsUpdate = true;
    this.normals(this.ground.geometry.attributes.normal, p);

    const sk = this.skirt.geometry.attributes.position, bottom = -this.base * this.k * this.exaggeration;
    this.ring.forEach((c, q) => { sk.array[6 * q + 1] = p[3 * c + 1]; sk.array[6 * q + 4] = bottom; });
    sk.needsUpdate = true;

    // Water. Dry cells next to the river take over its level, so that the
    // surface meets the bank without gaps; everything else is transparent.
    this.water.visible = show.water > 0;
    if (this.water.visible) {
      const wp = this.water.geometry.attributes.position, wc = this.water.geometry.attributes.color;
      const y = wp.array, a = wc.array, rgb = [];
      const quiet = show.ground !== 'terrain' ? 0.62 : 1;
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const c = i + j * nx;
        let h = f.h[c], z = f.zb[c] + h, src = c;
        if (h <= hd) {
          let s = 0, m = 0;
          for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) {
            const ii = i + u, jj = j + v;
            if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
            const q = ii + jj * nx;
            if (f.h[q] > hd) { s += f.zb[q] + f.h[q]; m++; src = q; }
          }
          if (!m) { y[3 * c + 1] = this.Y(f.zb[c]) - 0.02; a[4 * c + 3] = 0; continue; }
          z = Math.min(s / m, f.zb[c] - 0.01 * D); h = f.h[src];
        }
        y[3 * c + 1] = this.Y(z) + 0.01;
        const t = show.colour === 'depth' ? f.h[src] / scale.depth : show.colour === 'shields' ? f.theta[src] / scale.shields : f.speed[src] / scale.velocity;
        ramp(show.colour, t, rgb);
        a[4 * c] = rgb[0]; a[4 * c + 1] = rgb[1]; a[4 * c + 2] = rgb[2];
        a[4 * c + 3] = show.water * quiet * (0.3 + 0.6 * (1 - Math.exp(-h / (0.35 * D))));
      }
      wp.needsUpdate = wc.needsUpdate = true;
      this.normals(this.water.geometry.attributes.normal, y);
    }

    // Parcels
    const count = show.parcels && f.parcels ? Math.min(f.parcels.length / 3, this.parcels.geometry.attributes.position.count) : 0;
    const pp = this.parcels.geometry.attributes.position, pc = this.parcels.geometry.attributes.color;
    for (let q = 0; q < count; q++) {
      const x = f.parcels[3 * q], y = f.parcels[3 * q + 1], s = Math.sqrt(f.parcels[3 * q + 2]);
      pp.array[3 * q] = this.X(x); pp.array[3 * q + 1] = this.Y(this.heightAt(x, y)) + 0.13; pp.array[3 * q + 2] = this.Z(y);
      for (let e = 0; e < 3; e++) pc.array[3 * q + e] = COLOURS.bed[e] * (1 - s) + COLOURS.bank[e] * s;
    }
    this.parcels.geometry.setDrawRange(0, count);
    this.parcels.material.size = show.parcelSize * 0.36;
    pp.needsUpdate = pc.needsUpdate = true;

    // Streaks
    const m = show.streaks && f.tracers && show.water > 0 ? f.tracers.length / 4 : 0;
    const st = this.streaks.geometry.attributes.position;
    const len = (0.02 * SIZE) / this.k / Math.max(scale.velocity, 1e-6);
    for (let q = 0; q < m; q++) {
      const x = f.tracers[4 * q], y = f.tracers[4 * q + 1];
      const c = Math.min(n - 1, ((x / dx) | 0) + ((y / dx) | 0) * nx);
      const z = this.Y(f.zb[c] + f.h[c]) + 0.05;
      st.array[6 * q] = this.X(x); st.array[6 * q + 1] = z; st.array[6 * q + 2] = this.Z(y);
      st.array[6 * q + 3] = this.X(x - len * f.tracers[4 * q + 2]); st.array[6 * q + 4] = z; st.array[6 * q + 5] = this.Z(y - len * f.tracers[4 * q + 3]);
    }
    this.streaks.geometry.setDrawRange(0, 2 * m);
    st.needsUpdate = true;
    this.dirty = true;
  }

  drawLimits(f, col) {
    const { nx, ny } = this;
    const lim = 0.08 * this.channelDepth;
    const moved = (c) => Math.abs(f.zb[c] - f.z0[c]) > lim && f.everWet[c];
    const paint = (test, t) => {
      for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
        const c = i + j * nx;
        if (test(c)) continue;
        if (test(c - 1) || test(c + 1) || test(c - nx) || test(c + nx)) { col[3 * c] = t[0]; col[3 * c + 1] = t[1]; col[3 * c + 2] = t[2]; }
      }
    };
    paint((c) => f.everWet[c] === 1, COLOURS.flood);
    // The outline of the reworked ground, without the holes inside it.
    const out = new Uint8Array(nx * ny);
    if (!this.columns) {
      paint(moved, COLOURS.reworked);
      return;
    }
    for (let i = 0; i < nx; i++) {
      let a = -1, b = -1;
      for (let j = 0; j < ny; j++) if (moved(i + j * nx) || !this.plain[i + j * nx]) { if (a < 0) a = j; b = j; }
      for (let j = Math.max(a, 0); j <= b; j++) out[i + j * nx] = 1;
    }
    paint((c) => out[c] === 1, COLOURS.reworked);
  }
}
