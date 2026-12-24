import { View, COLOURS, css, rampCss } from './view.js';
import { DEFAULT_PARAMS, STRUCT, dischargeAt, grainRoughness } from './sim.js';
import { SCENES, CELLS, STRATEGIES, buildReach, buildTerrain, bankLines, strategyOps, normalDepth } from './scenes.js';
import { readTerrain, loadGrid, resample, guessInlet, toSTL } from './terrain.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };

// ------------------------------------------------------------------- state

const state = {
  scene: 'river', planform: 'sinuous', cells: 'standard', trained: false,
  length: 0, width: 0, channelWidth: 0, channelDepth: 0, slope: 0, erodible: 1.5,
  flowMode: 'pulses', base: 0, peak: 0, duration: 0, interval: 0, supply: 100,
  d50: 0, cohesion: 0, roots: 1.5, erodibility: 1, reposeWet: 32, reposeDry: 45, roughness: 1, vegetation: 0,
  acceleration: 0, effort: 100,
  strategy: 'none', toolWidth: 0, toolHeight: 0,
  ground: 'change', colour: 'velocity', water: 70, exaggeration: 2, parcelSize: 1,
  parcels: true, streaks: true, structures: true, limits: false, section: 45, showSection: true,
  units: 'm', inletWidth: 0
};
let reach = null;            // parameters of the current reach including dx
let scene = null;            // grid handed to the worker
let terrain = null;          // imported model { grid, area, inlet, name }
let ops = [];                // interventions drawn by hand or placed by a strategy
let baseOps = [];            // revetments that belong to the reach
let live = null, shown = null;
let history = [], historyEvery = 1, frameCount = 0;
let running = false, session = 0;
let scale = { velocity: 3, depth: 2, shields: 0.15, change: 1 };
let sectionPoints = null;    // free section line; null = straight across at state.section
let tool = null, draft = [];

const view = new View($('viewer'));
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
worker.onerror = (e) => setStatus('ERROR · ' + e.message);

// ---------------------------------------------------------------- controls

const fields = {};

function number(panel, key, label, o) {
  const log = o.log;
  const id = 'c_' + key;
  const num = el('input', { id, type: 'number', className: 'numeric-input', step: 'any' });
  const range = el('input', { type: 'range', min: 0, max: 1000, step: 1, ariaLabel: label });
  const text = el('label', { htmlFor: id, title: o.title ?? '' });
  const wrap = el('div', { className: 'control' }, el('div', { className: 'label-row' }, text, num), range);
  $(panel).append(wrap);
  const f = fields[key] = { wrap, min: o.min, max: o.max };
  const pos = (v) => 1000 * (log ? Math.log(v / f.min) / Math.log(f.max / f.min) : (v - f.min) / (f.max - f.min));
  const val = (p) => (log ? f.min * Math.pow(f.max / f.min, p / 1000) : f.min + ((f.max - f.min) * p) / 1000);
  f.unit = (u) => { text.textContent = label + (u ? ' ' + u : ''); };
  f.unit(o.unit);
  f.sync = () => { num.value = tidy(state[key] / (f.factor ?? 1)); range.value = pos(state[key]); };
  const set = (v, done) => {
    if (!Number.isFinite(v)) return f.sync();
    state[key] = Math.min(f.max, Math.max(f.min, v));
    f.sync();
    o.on?.(done);
  };
  range.addEventListener('input', () => { const v = val(+range.value); state[key] = o.round ? Math.round(v / o.round) * o.round : +v.toPrecision(3); num.value = tidy(state[key] / (f.factor ?? 1)); o.on?.(false); });
  range.addEventListener('change', () => o.on?.(true));
  num.addEventListener('change', () => set(+num.value * (f.factor ?? 1), true));
  return f;
}

function choice(panel, key, label, options, on, title = '') {
  const select = el('select', { id: 'c_' + key });
  for (const [v, t] of Object.entries(options)) select.append(el('option', { value: v, textContent: t }));
  const wrap = el('div', { className: 'control' }, el('div', { className: 'label-row' }, el('label', { htmlFor: select.id, textContent: label, title }), select));
  $(panel).append(wrap);
  select.addEventListener('change', () => { state[key] = select.value; on?.(true); });
  fields[key] = { wrap, select, sync: () => { select.value = state[key]; } };
}

function check(panel, key, label, on) {
  const box = el('input', { type: 'checkbox', id: 'c_' + key });
  const wrap = el('div', { className: 'control' }, el('div', { className: 'label-row check' }, box, el('label', { htmlFor: box.id, textContent: label })));
  $(panel).append(wrap);
  box.addEventListener('change', () => { state[key] = box.checked; on?.(true); });
  fields[key] = { wrap, sync: () => { box.checked = state[key]; } };
}

const note = (panel, id, text = '') => $(panel).append(el('div', { id, className: 'terrain-info', textContent: text }));
const title = (panel, text) => $(panel).append(el('div', { className: 'group-title', textContent: text }));

function tidy(v) {
  if (v === 0) return '0';
  const a = Math.abs(v);
  return String(+v.toFixed(a >= 100 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : a >= 0.1 ? 3 : 5));
}

function buildControls() {
  const rebuild = (done) => { if (done) { terrain = null; newReach(); } };
  const push = () => sendParams();
  const draw = () => { redraw(); };

  // River and scale
  choice('panelReach', 'scene', 'SITUATION', Object.fromEntries(Object.entries(SCENES).map(([k, s]) => [k, s.label]).concat([['terrain', 'IMPORTED TERRAIN']])), () => {
    if (state.scene === 'terrain') { if (!loadedGrid) { loadExample(); return; } useTerrain(); return; }
    loadPreset(state.scene);
  });
  note('panelReach', 'sceneNote');
  choice('panelReach', 'planform', 'PLANFORM', { straight: 'STRAIGHT', sinuous: 'SINUOUS', braided: 'BRAIDED PLAIN' }, rebuild);
  check('panelReach', 'trained', 'REVETMENTS ON BOTH BANKS', rebuild);
  number('panelReach', 'length', 'REACH LENGTH', { unit: 'm', min: 2, max: 10000, log: true, on: rebuild });
  number('panelReach', 'width', 'VALLEY WIDTH', { unit: 'm', min: 1, max: 5000, log: true, on: rebuild });
  number('panelReach', 'channelWidth', 'CHANNEL WIDTH', { unit: 'm', min: 0.1, max: 1500, log: true, on: rebuild });
  number('panelReach', 'channelDepth', 'BANK HEIGHT', { unit: 'm', min: 0.01, max: 12, log: true, on: rebuild });
  number('panelReach', 'slope', 'VALLEY SLOPE', { unit: '%', min: 0.0002, max: 0.03, log: true, on: rebuild });
  fields.slope.factor = 0.01;
  number('panelReach', 'inletWidth', 'INFLOW WIDTH', { unit: 'm', min: 1, max: 300, log: true, on: (d) => d && useTerrain() });
  choice('panelReach', 'cells', 'RESOLUTION', { coarse: 'COARSE · FAST', standard: 'STANDARD', fine: 'FINE · SLOW' }, () => (terrain ? useTerrain() : newReach()), 'Number of grid cells. A finer grid resolves banks better and runs slower.');
  note('panelReach', 'gridNote');

  // Discharge
  choice('panelFlow', 'flowMode', 'DISCHARGE', { pulses: 'FLOOD PULSES', constant: 'CONSTANT' }, push);
  number('panelFlow', 'base', 'BASE FLOW', { unit: 'm³/s', min: 1e-4, max: 3000, log: true, on: push });
  number('panelFlow', 'peak', 'FLOOD PEAK', { unit: 'm³/s', min: 1e-4, max: 6000, log: true, on: push });
  number('panelFlow', 'duration', 'FLOOD DURATION', { unit: 'h', min: 60, max: 30 * 86400, log: true, on: push });
  number('panelFlow', 'interval', 'TIME BETWEEN FLOODS', { unit: 'h', min: 120, max: 120 * 86400, log: true, on: push });
  $('panelFlow').append(el('canvas', { id: 'hydrograph' }));
  note('panelFlow', 'flowNote');
  number('panelFlow', 'supply', 'SEDIMENT FROM UPSTREAM', { unit: '%', min: 0, max: 200, round: 5, on: push, title: 'Share of the transport capacity that arrives from upstream. 0 % = behind a dam, the bed cuts down.' });
  title('panelFlow', 'TIME');
  number('panelFlow', 'acceleration', 'ACCELERATION ×', { min: 1, max: 400, log: true, on: push, title: 'Bed changes per second of water time are multiplied by this factor.' });
  number('panelFlow', 'effort', 'COMPUTING SPEED', { unit: '%', min: 5, max: 100, round: 5, on: () => worker.postMessage({ type: 'effort', value: state.effort / 100 }) });

  // Sediment
  number('panelSediment', 'd50', 'GRAIN SIZE', { unit: 'mm', min: 0.2, max: 250, log: true, on: push, title: 'Median grain size. Sets the threshold of motion and the roughness of the bed.' });
  number('panelSediment', 'cohesion', 'BANK COHESION', { unit: 'Pa', min: 0, max: 60, round: 0.5, on: push, title: 'Shear stress the banks withstand in addition to their grain weight. Loose gravel 0, sandy loam 2–5, clay above 10.' });
  number('panelSediment', 'roots', 'ROOT STRENGTH', { min: 0, max: 8, round: 0.1, on: push, title: 'Threshold × (1 + value) in rooted ground.' });
  number('panelSediment', 'erodibility', 'BANK ERODIBILITY ×', { min: 0, max: 5, round: 0.1, on: push });
  number('panelSediment', 'reposeWet', 'ANGLE OF REPOSE, WET', { unit: '°', min: 20, max: 45, round: 1, on: push });
  number('panelSediment', 'reposeDry', 'ANGLE OF REPOSE, DRY', { unit: '°', min: 25, max: 80, round: 1, on: push });
  number('panelSediment', 'roughness', 'BED ROUGHNESS ×', { min: 0.6, max: 3, round: 0.05, on: push, title: 'Multiplies the Strickler roughness of the grains.' });
  number('panelSediment', 'erodible', 'LOOSE LAYER BELOW BED', { unit: '× BANK HEIGHT', min: 0.1, max: 5, round: 0.1, on: (d) => d && (terrain ? useTerrain() : newReach()), title: 'Depth to which the river can cut down.' });
  number('panelSediment', 'vegetation', 'BARE GROUND OVERGROWN IN', { unit: 'FLOOD CYCLES · 0 = NEVER', min: 0, max: 20, round: 0.5, on: push });
  note('panelSediment', 'sedimentNote');

  // Design
  choice('panelDesign', 'strategy', 'STRATEGY', Object.fromEntries(Object.entries(STRATEGIES).map(([k, s]) => [k, s.label])), applyStrategy);
  note('panelDesign', 'strategyNote');
  title('panelDesign', 'DRAW');
  const grid = el('div', { className: 'tool-grid' });
  for (const [key, t] of Object.entries(TOOLS)) {
    const b = el('button', { type: 'button', title: t.hint });
    b.append(el('i'), t.label);
    b.firstChild.style.background = t.colour ? css(t.colour) : 'transparent';
    if (!t.colour) b.firstChild.style.border = '1px solid #888';
    b.addEventListener('click', () => setTool(tool === key ? null : key));
    t.button = b;
    grid.append(b);
  }
  $('panelDesign').append(grid);
  number('panelDesign', 'toolWidth', 'WIDTH', { unit: 'm', min: 0.02, max: 400, log: true });
  number('panelDesign', 'toolHeight', 'HEIGHT / DEPTH', { unit: 'm', min: 0.005, max: 10, log: true });
  const undo = el('button', { type: 'button', textContent: 'UNDO LAST', id: 'undoButton' });
  const clear = el('button', { type: 'button', textContent: 'CLEAR ALL', id: 'clearButton' });
  undo.addEventListener('click', () => { ops.pop(); state.strategy = 'none'; reset(); });
  clear.addEventListener('click', () => { ops = []; state.strategy = 'none'; reset(); });
  $('panelDesign').append(el('div', { className: 'button-row' }, undo, clear));

  // Display
  choice('panelDisplay', 'ground', 'GROUND', { terrain: 'MATERIAL', change: 'EROSION / DEPOSITION', origin: 'WHERE BANK MATERIAL GOES' }, draw);
  choice('panelDisplay', 'colour', 'WATER', { velocity: 'VELOCITY', depth: 'DEPTH', shields: 'SHIELDS NUMBER' }, draw);
  number('panelDisplay', 'water', 'WATER OPACITY', { unit: '%', min: 0, max: 100, round: 5, on: draw });
  number('panelDisplay', 'exaggeration', 'VERTICAL SCALE ×', { min: 1, max: 15, round: 0.1, on: () => { view.exaggeration = state.exaggeration; redraw(); } });
  number('panelDisplay', 'parcelSize', 'PARTICLE SIZE ×', { min: 0.3, max: 4, round: 0.1, on: draw });
  check('panelDisplay', 'parcels', 'SEDIMENT PARTICLES', draw);
  check('panelDisplay', 'streaks', 'FLOW STREAKS', draw);
  check('panelDisplay', 'limits', 'LIMITS OF WATER AND CHANNEL', draw);
  check('panelDisplay', 'structures', 'SHOW BURIED REINFORCEMENT', draw);
  check('panelDisplay', 'showSection', 'CROSS-SECTION', () => { layout(); draw(); });
  number('panelDisplay', 'section', 'SECTION POSITION', { unit: '% OF LENGTH', min: 1, max: 99, round: 0.5, on: () => { sectionPoints = null; draw(); } });
  const persp = el('button', { type: 'button', textContent: 'PERSPECTIVE' }), plan = el('button', { type: 'button', textContent: 'PLAN VIEW' });
  persp.addEventListener('click', () => view.fit()); plan.addEventListener('click', () => view.fit(true));
  $('panelDisplay').append(el('div', { className: 'button-row' }, persp, plan));

  // Terrain
  choice('panelTerrain', 'units', 'IMPORT UNITS', { m: 'METRES', cm: 'CENTIMETRES', mm: 'MILLIMETRES', km: 'KILOMETRES' });
  note('panelTerrain', 'terrainNote', 'No terrain imported.');
  const crop = el('button', { type: 'button', textContent: 'CROP TERRAIN', id: 'cropButton' });
  const full = el('button', { type: 'button', textContent: 'FULL TERRAIN' });
  crop.addEventListener('click', () => { if (terrain) setTool('crop'); else setStatus('IMPORT A TERRAIN FIRST'); });
  full.addEventListener('click', () => { if (!terrain) return; terrain.area = null; terrain.inlet = null; ops = []; useTerrain(); });
  const example = el('button', { type: 'button', textContent: 'KANDER, KANDERSTEG' });
  const file = el('button', { type: 'button', textContent: 'CHOOSE FILE' });
  example.addEventListener('click', loadExample);
  file.addEventListener('click', () => $('fileInput').click());
  const stl = el('button', { type: 'button', textContent: 'EXPORT TERRAIN STL', id: 'stlButton' });
  const png = el('button', { type: 'button', textContent: 'SAVE IMAGE', id: 'pngButton' });
  stl.addEventListener('click', exportStl); png.addEventListener('click', exportPng);
  $('panelTerrain').append(el('div', { className: 'button-row' }, crop, full), el('div', { className: 'button-row' }, example, file), el('div', { className: 'button-row' }, stl, png));
}

const TOOLS = {
  revetment: { label: 'REVETMENT', colour: COLOURS[STRUCT.REVETMENT], hint: 'Bank protection along the line; the ground below cannot be eroded.' },
  sleeping: { label: 'SLEEPING REINF.', colour: COLOURS[STRUCT.SLEEPING], hint: 'Buried reinforcement. It works once the river has reached it.' },
  remove: { label: 'REMOVE PROTECTION', hint: 'Removes structures and reinforcement along the line.' },
  groyne: { label: 'GROYNE', colour: COLOURS[STRUCT.GROYNE], hint: 'Draw from the bank into the river.' },
  rock: { label: 'SINGLE ROCK', colour: COLOURS[STRUCT.ROCK], hint: 'One click places one rock.' },
  wood: { label: 'DEAD WOOD', colour: COLOURS[STRUCT.WOOD], hint: 'Anchored wood that slows the flow but lets it through.' },
  sill: { label: 'BED SILL', colour: COLOURS[STRUCT.SILL], hint: 'Fixes the riverbed at its present height.' },
  dike: { label: 'DIKE', colour: COLOURS[STRUCT.DIKE], hint: 'Raises the ground along the line; not erodible.' },
  dig: { label: 'NEW CHANNEL', hint: 'Digs a channel along the line.' },
  fill: { label: 'GRAVEL DEPOSIT', colour: COLOURS.gravel, hint: 'Loose gravel for the river to carry away.' },
  plant: { label: 'WILLOWS', colour: COLOURS.planted, hint: 'Roots strengthen the ground, stems slow the flow.' },
  section: { label: 'CROSS-SECTION', colour: [1, 0.9, 0.36], hint: 'Two clicks set a free section line.' }
};

// ------------------------------------------------------------------ scenes

function loadPreset(key) {
  const s = SCENES[key];
  terrain = null;
  Object.assign(state, {
    scene: key, planform: s.planform, trained: !!s.trained, length: s.length, width: s.width,
    channelWidth: s.channelWidth, channelDepth: s.channelDepth, slope: s.slope,
    base: s.base, peak: s.peak, duration: s.duration, interval: s.interval,
    d50: s.d50, cohesion: s.cohesion, acceleration: s.acceleration, strategy: 'none',
    exaggeration: key === 'valley' ? 6 : key === 'flume' ? 2.5 : 2.5,
    toolWidth: +(0.12 * s.channelWidth).toPrecision(2), toolHeight: +(0.6 * s.channelDepth).toPrecision(2)
  });
  ops = [];
  newReach();
}

/** Build the reach from the current settings. Drawn interventions are kept. */
function newReach() {
  state.channelWidth = Math.min(state.channelWidth, 0.6 * state.width);
  if (state.scene === 'terrain') state.scene = 'river';
  reach = { ...state, erodibleDepth: state.erodible * state.channelDepth };
  scene = buildReach(reach, CELLS[state.cells]);
  reach.dx = scene.dx;
  reach.width = scene.ny * scene.dx;
  baseOps = state.trained ? bankLines(reach) : [];
  if (state.strategy !== 'none') ops = strategyOps(state.strategy, reach);
  sectionPoints = null;
  start(true);
}

let loadedGrid = null;

async function loadExample() {
  try {
    setStatus('LOADING KANDERSTEG');
    loadedGrid = await loadGrid('./example/kandersteg-grid');
    terrain = { grid: loadedGrid, name: 'Kander, Kandersteg (5 m grid)', area: [700, 3290, 1400, 4440], inlet: [336, 22] };
    Object.assign(state, { base: 10, peak: 60, d50: 25, channelDepth: 2, inletWidth: 18, cohesion: 0, acceleration: 100, duration: 24 * 3600, interval: 72 * 3600 });
    ops = [];
    useTerrain();
  } catch (e) { setStatus('ERROR · ' + e.message); syncAll(); }
}

async function loadFile(file) {
  if (!file) return;
  try {
    setStatus('READING ' + file.name.toUpperCase());
    await new Promise((r) => setTimeout(r, 30));
    loadedGrid = await readTerrain(file, state.units);
    terrain = { grid: loadedGrid, name: file.name, area: null, inlet: null };
    const w = Math.min(loadedGrid.cols, loadedGrid.rows) * loadedGrid.cell;
    // A river that fits the size of the model: width ≈ 3.5 √Q, depth ≈ 0.3 Q^0.4.
    const B = Math.max(0.05 * w, 0.05);
    const Q = Math.pow(B / 3.5, 2);
    Object.assign(state, {
      peak: +Q.toPrecision(2), base: +(0.3 * Q).toPrecision(2), inletWidth: +Math.max(1, B).toPrecision(2),
      channelDepth: +Math.max(0.01, 0.3 * Math.pow(Q, 0.4)).toPrecision(2),
      d50: +Math.min(60, Math.max(0.5, 30 * Math.pow(B / 30, 0.7))).toPrecision(2)
    });
    ops = [];
    useTerrain();
  } catch (e) { setStatus('ERROR · ' + e.message); }
}

function useTerrain() {
  if (!terrain) terrain = { grid: loadedGrid, name: 'Imported terrain', area: null, inlet: null };
  const g = resample(terrain.grid, terrain.area, CELLS[state.cells]);
  if (!terrain.inlet) terrain.inlet = guessInlet(g);
  state.scene = 'terrain'; state.strategy = 'none'; state.trained = false;
  scene = buildTerrain(g, { erodibleDepth: state.erodible * state.channelDepth, channelDepth: state.channelDepth, inlet: terrain.inlet, inletWidth: state.inletWidth });
  scene.x0 = g.x0; scene.y0 = g.y0;
  reach = null; baseOps = [];
  state.length = g.nx * g.dx; state.width = g.ny * g.dx;
  state.exaggeration = 1.5;
  state.toolWidth = +Math.max(2 * g.dx, 0.3 * state.inletWidth).toPrecision(2);
  state.toolHeight = +(0.7 * state.channelDepth).toPrecision(2);
  sectionPoints = null;
  $('terrainNote').textContent = `${terrain.name} · ${fmt(state.length)} × ${fmt(state.width)} m · cells of ${fmt(g.dx)} m`;
  start(true);
}

function params() {
  const cycle = Math.max(state.interval, state.duration);
  return {
    d50: state.d50 / 1000, roughness: state.roughness, bankCohesion: state.cohesion, rootStrength: state.roots,
    bankErodibility: state.erodibility, reposeWet: state.reposeWet, reposeDry: Math.max(state.reposeDry, state.reposeWet),
    supply: state.supply / 100, acceleration: state.acceleration, rootDepth: 0.3 * state.channelDepth,
    vegetationTime: state.vegetation * cycle,
    hydrograph: { mode: state.flowMode, base: state.base, peak: Math.max(state.peak, state.base), duration: state.duration, interval: state.interval }
  };
}

function sendParams() {
  worker.postMessage({ type: 'params', params: params() });
  setScales(); notes(); drawHydrograph(); redraw();
}

/** Hand the scene to the worker and prepare the view. */
function start(newGrid) {
  setTool(null);
  setRunning(false);
  history = []; historyEvery = 1; frameCount = 0; live = null; shown = null;
  worker.postMessage({ type: 'init', session: ++session, scene, params: params(), ops: [...baseOps, ...ops] });
  worker.postMessage({ type: 'effort', value: state.effort / 100 });
  if (newGrid) {
    view.exaggeration = state.exaggeration;
    view.build({ ...scene, maxParcels: DEFAULT_PARAMS.maxParcels, tracers: DEFAULT_PARAMS.tracers });
    view.plain = scene.plain ?? null;
    view.columns = scene.type === 'reach';
    view.fit();
  }
  if (scene.type === 'terrain') view.setMarker(terrain.inlet, true); else view.setMarker([0, 0], false);
  setScales();
  syncAll();
}

function reset() { start(false); }

function applyStrategy() {
  if (!reach) { state.strategy = 'none'; setStatus('STRATEGIES NEED A PARAMETRIC REACH'); syncAll(); return; }
  ops = strategyOps(state.strategy, reach);
  reset();
}

function setScales() {
  const n = grainRoughness(state.d50 / 1000) * state.roughness;
  const s = scene?.type === 'reach' ? state.slope : 0.01;
  const B = scene?.type === 'reach' ? state.channelWidth * (state.planform === 'braided' ? 0.6 : 1) : state.inletWidth;
  const q = (state.flowMode === 'constant' ? state.base : Math.max(state.peak, state.base)) / B;
  const h = normalDepth(q, n, s);
  scale = {
    velocity: nice(1.35 * q / h), depth: nice(1.7 * h), shields: 4 * DEFAULT_PARAMS.shieldsCritical, change: nice(0.6 * state.channelDepth)
  };
}
function nice(v) {
  const e = Math.pow(10, Math.floor(Math.log10(v)));
  return +([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((m) => m * e >= v * 0.999) * e).toPrecision(2);
}

// ------------------------------------------------------------------ frames

worker.onmessage = ({ data }) => {
  if (data.type !== 'frame') return;
  if (data.session !== session) { worker.postMessage({ type: 'drawn' }); return; }
  live = data;
  if (!shown || shown.live) { shown = live; shown.live = true; }
  if (frameCount % historyEvery === 0) {
    const { parcels, tracers, ...rest } = data;
    void parcels; void tracers;
    history.push({ ...rest, live: false });
    if (history.length > 120) { history = history.filter((_, i) => i % 2 === 0); historyEvery *= 2; }
    const t = $('timeline');
    const atEnd = shown.live;
    t.max = history.length - 1; t.disabled = history.length < 2;
    if (atEnd) t.value = t.max;
  }
  frameCount++;
  pendingDraw = true;
};

let pendingDraw = false;
function redraw() { pendingDraw = true; }

function animate() {
  requestAnimationFrame(animate);
  if (pendingDraw && shown) {
    pendingDraw = false;
    view.update(shown, {
      ground: state.ground, colour: state.colour, water: state.water / 100, parcels: state.parcels, streaks: state.streaks,
      limits: state.limits, structures: state.structures, parcelSize: state.parcelSize
    }, scale);
    readouts();
    drawSection();
    view.sectionLine.visible = state.showSection;
    if (state.showSection) view.drape(view.sectionLine, sectionLine());
    if (scene.type === 'terrain' && !running) view.setMarker(terrain.inlet, true);
    worker.postMessage({ type: 'drawn' });
  }
  view.render();
}

// ---------------------------------------------------------------- readouts

const fmt = (v) => {
  const a = Math.abs(v);
  if (a >= 1000) return Math.round(+v.toPrecision(4)).toLocaleString('en-US').replaceAll(',', ' ');
  return String(+v.toPrecision(3));
};
const volume = (v) => (Math.abs(v) < 1e-4 * scene.dx ** 2 * scene.channelDepth ? '0' : Math.abs(v) < 0.1 ? fmt(v * 1000) + ' l' : fmt(v) + ' m³');
const small = (v) => (v < 0.1 ? fmt(v * 1000) + ' l' : fmt(v) + ' m³');
const flow = (v) => (v < 0.1 ? fmt(v * 1000) + ' l/s' : fmt(v) + ' m³/s');
const length = (v) => (Math.abs(v) < 0.1 ? fmt(v * 100) + ' cm' : fmt(v) + ' m');
const duration = (s) => (s < 7200 ? (s / 60).toFixed(s < 600 ? 1 : 0) + ' min' : s < 5 * 86400 ? (s / 3600).toFixed(1) + ' h' : (s / 86400).toFixed(1) + ' days');

function list(id, rows) {
  const dl = $(id);
  if (dl.children.length !== 2 * rows.length) dl.replaceChildren(...rows.flatMap(([t]) => [el('dt', { textContent: t }), el('dd')]));
  rows.forEach(([, v], i) => { dl.children[2 * i + 1].textContent = v; });
}

function readouts() {
  const s = shown.stats;
  $('clockTime').textContent = duration(s.time);
  $('clockFlow').textContent = s.warm || !running ? `Q ${flow(s.Q ?? 0)}` : 'WATER IS FILLING THE CHANNEL';
  list('balance', [
    ['FROM UPSTREAM', volume(s.sedIn)], ['+ ERODED', volume(s.eroded)], ['− DEPOSITED', volume(s.deposited)],
    ['− LEFT DOWNSTREAM', volume(s.sedOut)], ['= IN PARTICLES', volume(s.moving)]
  ]);
  list('space', [
    ['ERODED FROM BANKS', volume(s.bank)], ['BANK AREA LOST', fmt(s.bankArea) + ' m²'],
    ['WATER SURFACE NOW', fmt(s.wetArea) + ' m²'], ['REACHED BY WATER SO FAR', fmt(s.floodArea) + ' m²'],
    ['MEAN DEPTH', length(s.depthMean)], ['MEAN / MAX VELOCITY', `${s.velocityMean.toFixed(2)} / ${s.velocityMax.toFixed(2)} m/s`],
    ['BED IN MOTION', Math.round(100 * s.mobile) + ' %']
  ]);
  $('particleCountStatus').textContent = shown.live ? `${s.parcels} particles · ${small(s.parcelVolume)} each` : '';
  $('timelineTime').textContent = shown.live ? 'LIVE' : duration(s.time);
  legends();
  drawHydrograph();
}

let legendKey = '';
function legends() {
  const key = [state.ground, state.colour, state.water > 0, state.limits, state.parcels, scale.velocity, scale.depth, scale.change].join();
  if (key === legendKey) return;
  legendKey = key;
  const box = (name, bar, a, b, c) => {
    const l = el('div', { className: 'overlay-box legend' }, el('div', { textContent: name }));
    const s = el('div', { className: 'legend-bar' }); s.style.background = bar;
    l.append(s, el('div', { className: 'color-legend-scale' }, el('span', { textContent: a }), el('span', { textContent: b }), el('span', { textContent: c })));
    return l;
  };
  const out = [];
  if (state.water > 0) {
    if (state.colour === 'velocity') out.push(box('VELOCITY m/s', rampCss('velocity'), 0, fmt(scale.velocity / 2), fmt(scale.velocity)));
    if (state.colour === 'depth') out.push(box('WATER DEPTH m', rampCss('depth'), 0, fmt(scale.depth / 2), fmt(scale.depth)));
    if (state.colour === 'shields') out.push(box('SHIELDS NUMBER · MOVES ABOVE 0.05', rampCss('shields'), 0, 0.1, 0.2));
  }
  if (state.ground === 'change') {
    out.push(box('ELEVATION CHANGE m', `linear-gradient(90deg, ${css(COLOURS.down)}, #555, ${css(COLOURS.up)})`, '−' + fmt(scale.change) + ' EROSION', '', 'DEPOSITION +' + fmt(scale.change)));
  }
  const keys = [];
  if (state.parcels || state.ground === 'origin') keys.push([COLOURS.bed, 'SEDIMENT FROM THE RIVERBED'], [COLOURS.bank, 'SEDIMENT FROM THE BANKS']);
  if (state.limits) keys.push([COLOURS.flood, 'FURTHEST REACH OF THE WATER'], [COLOURS.reworked, 'GROUND REWORKED BY THE RIVER']);
  if (keys.length) {
    const l = el('div', { className: 'overlay-box legend' });
    keys.forEach(([c, t]) => { const i = el('i'); i.style.background = css(c); l.append(el('div', { className: 'legend-key' }, i, t)); });
    out.push(l);
  }
  $('legends').replaceChildren(...out);
}

function notes() {
  $('sceneNote').textContent = state.scene === 'terrain' ? 'Shift + click moves the inflow.' : SCENES[state.scene].note;
  $('gridNote').textContent = `${scene.nx} × ${scene.ny} cells of ${length(scene.dx)}` +
    (scene.type === 'reach' ? ` · ${Math.round(state.channelWidth / scene.dx)} cells across the channel` : '');
  const n = grainRoughness(state.d50 / 1000) * state.roughness;
  const crit = DEFAULT_PARAMS.shieldsCritical * 1.65 * 9810 * state.d50 / 1000;
  $('sedimentNote').textContent = `kSt ${(1 / n).toFixed(0)} m^⅓/s · grains move above ${fmt(crit)} Pa`;
  if (scene.type === 'reach') {
    const full = state.channelWidth * Math.pow(state.channelDepth, 5 / 3) * Math.sqrt(state.slope) / n;
    $('flowNote').textContent = `The straight channel holds about ${flow(full)} up to the top of its banks.`;
  } else $('flowNote').textContent = '';
  $('strategyNote').textContent = scene.type === 'reach'
    ? STRATEGIES[state.strategy].note + (state.strategy !== 'none' && !state.trained ? ' Most telling with revetments on both banks (RIVER AND SCALE).' : '')
    : 'Strategies are placed on parametric reaches. Use the drawing tools here.';
  for (const k of ['planform', 'trained', 'length', 'width', 'channelWidth', 'slope']) fields[k].wrap.classList.toggle('hidden', scene.type !== 'reach');
  fields.inletWidth.wrap.classList.toggle('hidden', scene.type === 'reach');
  fields.section.unit(scene.type === 'reach' ? '% OF LENGTH' : '% OF WIDTH');
  for (const k of ['peak', 'duration', 'interval']) fields[k].wrap.classList.toggle('hidden', state.flowMode === 'constant');
  $('undoButton').disabled = $('clearButton').disabled = !ops.length;
}

function syncAll() {
  const small = state.peak < 0.1;
  for (const k of ['base', 'peak']) { fields[k].factor = small ? 0.001 : 1; fields[k].unit(small ? 'l/s' : 'm³/s'); }
  const mins = state.interval < 7200;
  for (const k of ['duration', 'interval']) { fields[k].factor = mins ? 60 : 3600; fields[k].unit(mins ? 'min' : 'h'); }
  for (const f of Object.values(fields)) f.sync();
  notes(); layout(); drawHydrograph(); redraw();
}

function canvasContext(canvas) {
  const w = canvas.clientWidth, h = canvas.clientHeight, r = Math.min(devicePixelRatio, 2);
  if (canvas.width !== Math.round(w * r) || canvas.height !== Math.round(h * r)) { canvas.width = Math.round(w * r); canvas.height = Math.round(h * r); }
  const g = canvas.getContext('2d');
  g.setTransform(r, 0, 0, r, 0, 0);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}

function drawHydrograph() {
  const canvas = $('hydrograph');
  if (!canvas.clientWidth) return;
  const { g, w, h } = canvasContext(canvas);
  const H = params().hydrograph;
  const now = shown?.stats.time ?? 0;
  const span = H.mode === 'pulses' ? 2.5 * Math.max(H.interval, H.duration) : Math.max(now * 1.2, 3600);
  const t0 = Math.max(0, now - 0.4 * span), top = 1.15 * (H.mode === 'pulses' ? H.peak : H.base);
  g.beginPath();
  for (let x = 0; x <= w; x++) { const y = h - (dischargeAt(H, t0 + (x / w) * span) / top) * (h - 6); if (x) g.lineTo(x, y); else g.moveTo(x, y); }
  g.strokeStyle = '#73d9eb'; g.lineWidth = 1.4; g.stroke();
  g.lineTo(w, h); g.lineTo(0, h); g.fillStyle = 'rgba(115,217,235,.14)'; g.fill();
  const x = ((now - t0) / span) * w;
  g.strokeStyle = '#fff'; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
}

function sectionLine() {
  if (sectionPoints) return sectionPoints;
  const L = scene.nx * scene.dx, W = scene.ny * scene.dx, t = state.section / 100;
  // Seen in the direction of flow: left bank on the left.
  return scene.type === 'reach' ? [[t * L, W - 0.5 * scene.dx], [t * L, 0.5 * scene.dx]] : [[0.5 * scene.dx, t * W], [L - 0.5 * scene.dx, t * W]];
}

function drawSection() {
  if (!state.showSection || !shown) return;
  const { g, w, h } = canvasContext($('sectionCanvas'));
  const [[ax, ay], [bx, by]] = sectionLine();
  const L = Math.hypot(bx - ax, by - ay);
  const n = Math.max(2, Math.round((2 * L) / scene.dx));
  const pts = [];
  let lo = Infinity, hi = -Infinity;
  for (let q = 0; q <= n; q++) {
    const x = ax + ((bx - ax) * q) / n, y = ay + ((by - ay) * q) / n;
    const i = Math.min(scene.nx - 1, Math.max(0, Math.floor(x / scene.dx))), j = Math.min(scene.ny - 1, Math.max(0, Math.floor(y / scene.dx)));
    const c = i + j * scene.nx;
    const z = view.heightAt(x, y, shown.zb), z0 = view.heightAt(x, y, shown.z0);
    const water = shown.h[c] > shown.hd ? shown.zb[c] + shown.h[c] : NaN;
    pts.push([q / n, z, z0, water, shown.struct[c]]);
    lo = Math.min(lo, z, z0); hi = Math.max(hi, z, z0, water || -Infinity);
  }
  // Show the river, not the mountains beside it.
  const cap = 4.5 * state.channelDepth;
  let wetTop = -Infinity;
  for (const p of pts) if (p[3] === p[3]) wetTop = Math.max(wetTop, p[3]);
  if (wetTop > -Infinity) { hi = Math.min(hi, wetTop + 0.6 * cap); lo = Math.max(lo, wetTop - cap); }
  hi = Math.max(hi, lo + 1.2 * state.channelDepth);
  const L0 = 46, R0 = w - 10, T0 = 24, B0 = h - 16;
  const X = (t) => L0 + t * (R0 - L0), Y = (z) => B0 - ((z - lo) / (hi - lo)) * (B0 - T0 - 4) - 4;
  g.save();
  g.beginPath(); g.rect(L0, T0 - 2, R0 - L0, B0 - T0 + 2); g.clip();
  // Water
  g.fillStyle = 'rgba(96,178,200,.5)';
  for (let q = 0; q < n; q++) {
    const a = pts[q], b = pts[q + 1];
    const zw = a[3] === a[3] ? a[3] : b[3];
    if (zw === zw) g.fillRect(X(a[0]), Y(zw), X(b[0]) - X(a[0]) + 0.6, Math.max(0, B0 - Y(zw)));
  }
  // Ground
  const path = (k) => { g.beginPath(); pts.forEach((p, q) => (q ? g.lineTo(X(p[0]), Y(p[k])) : g.moveTo(X(p[0]), Y(p[k])))); };
  path(1); g.lineTo(R0, B0); g.lineTo(L0, B0); g.closePath(); g.fillStyle = '#1f1c19'; g.fill();
  // What has been eroded and deposited
  for (let q = 0; q < n; q++) {
    const a = pts[q], b = pts[q + 1], d = a[1] + b[1] - a[2] - b[2];
    if (Math.abs(d) < 0.01 * state.channelDepth) continue;
    g.beginPath(); g.moveTo(X(a[0]), Y(a[1])); g.lineTo(X(b[0]), Y(b[1])); g.lineTo(X(b[0]), Y(b[2])); g.lineTo(X(a[0]), Y(a[2])); g.closePath();
    g.fillStyle = d > 0 ? 'rgba(75,142,232,.75)' : 'rgba(225,93,93,.42)'; g.fill();
  }
  path(2); g.setLineDash([4, 3]); g.strokeStyle = '#9a9a9a'; g.lineWidth = 1; g.stroke(); g.setLineDash([]);
  path(1); g.strokeStyle = '#f2f2f2'; g.lineWidth = 1.5; g.stroke();
  for (const p of pts) if (p[4]) { g.fillStyle = css(COLOURS[p[4]]); g.fillRect(X(p[0]) - 1.5, Y(p[1]) - 2, 3.5, 5); }
  g.restore();
  g.font = '600 9px Inter, system-ui, sans-serif'; g.fillStyle = '#b8b8b8'; g.textBaseline = 'middle';
  const step = nice((hi - lo) / 4), z0 = Math.ceil((hi - lo) / step);
  g.textAlign = 'right';
  for (let q = 0; q < z0; q++) { const y = Y(lo + q * step); if (y > T0) { g.fillText(fmt(q * step), L0 - 6, y); g.fillStyle = 'rgba(255,255,255,.08)'; g.fillRect(L0, y, R0 - L0, 1); g.fillStyle = '#b8b8b8'; } }
  g.textAlign = 'center';
  for (let q = 0; q <= 4; q++) g.fillText(fmt((L * q) / 4) + (q === 4 ? ' m' : ''), Math.min(R0 - 14, Math.max(L0 + 6, X(q / 4))), h - 7);
  g.textAlign = 'left'; g.fillStyle = '#e6e6e6';
  const ratio = ((B0 - T0) / (hi - lo)) / ((R0 - L0) / L);
  const where = sectionPoints ? 'FREE LINE' : scene.type === 'reach' ? `AT ${length((state.section / 100) * scene.nx * scene.dx)} · LOOKING DOWNSTREAM` : `AT ${state.section} % OF WIDTH`;
  g.fillText(w > 560 ? `CROSS-SECTION ${where} · HEIGHTS × ${fmt(ratio)} · DASHED: START` : `SECTION · × ${fmt(ratio)}`, 10, 12);
}

function layout() {
  $('sectionPanel').classList.toggle('hidden', !state.showSection);
  $('legends').classList.toggle('low', !state.showSection);
}

// ------------------------------------------------------------------- tools

const HINT = 'DRAG TO ORBIT · RIGHT-DRAG TO PAN · SCROLL TO ZOOM';
function setTool(key) {
  tool = key; draft = [];
  for (const [k, t] of Object.entries(TOOLS)) t.button?.classList.toggle('active', k === key);
  $('cropButton')?.classList.toggle('active', key === 'crop');
  view.canvas.style.cursor = key ? 'crosshair' : 'grab';
  if (view.draft) view.draft.visible = false;
  view.dirty = true;
  $('hint').textContent = !key ? HINT + (scene?.type === 'terrain' ? ' · SHIFT + CLICK MOVES THE INFLOW' : '')
    : key === 'crop' ? 'CLICK TWO OPPOSITE CORNERS · ESC TO CANCEL'
    : key === 'section' ? 'CLICK BOTH ENDS OF THE SECTION · ESC TO CANCEL'
    : key === 'rock' ? 'CLICK TO PLACE ROCKS · ESC TO STOP'
    : 'CLICK TO ADD POINTS · DOUBLE-CLICK TO FINISH · ESC TO CANCEL';
}

function commit(op) {
  if (shown && !shown.live) goLive();
  ops.push(op);
  worker.postMessage({ type: 'op', op });
  notes();
}

let press = null;
view.canvas.addEventListener('pointerdown', (e) => { press = [e.clientX, e.clientY]; });
view.canvas.addEventListener('pointerup', (e) => {
  if (e.button !== 0 || !press || Math.hypot(e.clientX - press[0], e.clientY - press[1]) > 5) return;
  if (!tool && !(e.shiftKey && scene.type === 'terrain')) return;
  const p = view.pick(e);
  if (!p) return;
  if (!tool) { terrain.inlet = p; useTerrain(); return; }
  if (tool === 'rock') { commit({ type: 'rock', points: [p], width: state.toolWidth, height: state.toolHeight }); return; }
  // The second click of a double-click adds no point.
  const last = draft[draft.length - 1];
  if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.5 * scene.dx) draft.push(p);
  if ((tool === 'section' || tool === 'crop') && draft.length === 2) {
    const [a, b] = draft, kind = tool;
    setTool(null);
    if (kind === 'section') { sectionPoints = [a, b]; state.showSection = true; syncAll(); }
    else {
      const o = terrain.area ?? [0, 0];
      const area = [o[0] + Math.min(a[0], b[0]), o[1] + Math.min(a[1], b[1]), o[0] + Math.max(a[0], b[0]), o[1] + Math.max(a[1], b[1])];
      if (area[2] - area[0] < 8 * terrain.grid.cell || area[3] - area[1] < 8 * terrain.grid.cell) { setStatus('THIS AREA IS TOO SMALL'); return; }
      terrain.area = area; terrain.inlet = null; ops = []; useTerrain();
    }
  }
  drawDraft();
});
view.canvas.addEventListener('pointermove', (e) => { if (tool && draft.length && !e.buttons) drawDraft(view.pick(e)); });
view.canvas.addEventListener('dblclick', () => {
  if (!tool || !draft.length || ['section', 'crop', 'rock'].includes(tool)) return;
  commit({ type: tool, points: draft, width: state.toolWidth, height: state.toolHeight });
  draft = []; drawDraft();
});
addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && tool) setTool(null);
  if (e.key === ' ' && !/INPUT|SELECT|BUTTON|SUMMARY/.test(document.activeElement?.tagName) && !$('descriptionDialog').open) { e.preventDefault(); setRunning(!running); }
});

function drawDraft(cursor) {
  if (!tool || !draft.length) { view.draft.visible = false; view.dirty = true; return; }
  let pts = cursor ? [...draft, cursor] : draft;
  if (tool === 'crop' && cursor) { const [a] = draft; pts = [a, [cursor[0], a[1]], cursor, [a[0], cursor[1]], a]; }
  if (pts.length < 2) return;
  view.draft.visible = true;
  view.drape(view.draft, pts);
}

// ---------------------------------------------------------------- run, i/o

function setRunning(on) {
  running = on;
  if (on) goLive();
  worker.postMessage({ type: 'run', on });
  $('playButton').textContent = on ? 'PAUSE' : 'PLAY';
  $('playButton').classList.toggle('active', on);
  setStatus(on ? 'RUNNING' : 'PAUSED');
}
function goLive() {
  if (live) { shown = live; shown.live = true; $('timeline').value = $('timeline').max; redraw(); }
}
function setStatus(t) { $('status').textContent = t; }

function save(blob, name) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function exportStl() {
  save(toSTL({ nx: scene.nx, ny: scene.ny, dx: scene.dx, zb: shown.zb, x0: scene.x0, y0: scene.y0, base: Math.max(2 * state.channelDepth, 4 * scene.dx) }), `river-pulse-${state.scene}-${duration(shown.stats.time).replace(/[ .]/g, '-')}.stl`);
}
function exportPng() {
  view.dirty = true; view.render();
  view.canvas.toBlob((b) => save(b, `river-pulse-${state.scene}.png`));
}

$('playButton').addEventListener('click', () => setRunning(!running));
$('resetButton').addEventListener('click', reset);
$('timeline').addEventListener('input', (e) => {
  if (running) setRunning(false);
  const f = history[+e.target.value];
  if (!f) return;
  if (+e.target.value === history.length - 1) goLive(); else { shown = f; redraw(); }
});
$('openDescription').addEventListener('click', () => $('descriptionDialog').showModal());
$('closeDescription').addEventListener('click', () => $('descriptionDialog').close());
$('descriptionDialog').addEventListener('click', (e) => { if (e.target === $('descriptionDialog')) $('descriptionDialog').close(); });
$('fileInput').addEventListener('change', (e) => { loadFile(e.target.files[0]); e.target.value = ''; });
$('dropZone').addEventListener('click', () => $('fileInput').click());
$('dropZone').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('fileInput').click(); } });
for (const t of ['dragover', 'dragleave', 'drop']) addEventListener(t, (e) => {
  e.preventDefault();
  $('dropZone').classList.toggle('dragover', t === 'dragover');
  if (t === 'drop') loadFile(e.dataTransfer.files[0]);
});
for (const d of document.querySelectorAll('details')) d.addEventListener('toggle', drawHydrograph);
addEventListener('resize', redraw);

buildControls();
const wanted = new URLSearchParams(location.search).get('scene');
if (wanted === 'terrain') { loadPreset('river'); loadExample(); } else loadPreset(SCENES[wanted] ? wanted : 'river');
animate();
