import { View, COLOURS, css, rampCss } from './view.js';
import { DEFAULT_PARAMS, STRUCT, dischargeAt, grainRoughness } from './sim.js';
import { SCENES, CELLS, STRATEGIES, buildReach, buildTerrain, bankLines, strategyOps, normalDepth } from './scenes.js';
import { readTerrain, loadGrid, resample, guessInlet } from './terrain.js';
import { buildSwiss, MAX_CELLS } from './swiss.js';
import { RiverMap } from './map.js';
import { primitive, readBody, centred, placed, surface, soupMesh, toSTL, toOBJ, to3DM } from './models.js';
import { zip, png, webm } from './capture.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };

// ------------------------------------------------------------------- state

const state = {
  scene: 'river', planform: 'sinuous', cells: 'standard', cell: 1, trained: false,
  length: 0, width: 0, channelWidth: 0, channelDepth: 0, slope: 0, erodible: 1.5,
  flowMode: 'pulses', base: 0, peak: 0, duration: 0, interval: 0, supply: 100,
  d50: 0, cohesion: 0, roots: 1.5, erodibility: 1, reposeWet: 32, reposeDry: 45, roughness: 1, vegetation: 0,
  acceleration: 0, effort: 100,
  strategy: 'none', toolWidth: 0, toolHeight: 0,
  ground: 'change', colour: 'velocity', water: 70, exaggeration: 2, parcelSize: 1,
  parcels: true, streaks: true, structures: true, limits: false, section: 45, showSection: true,
  units: 'm', inletWidth: 0,
  flood: '10', baseKind: 'mean',
  bodyKind: 'block', bodyLength: 0, bodyWidth: 0, bodyHeight: 0, bodyTurn: 0, bodyScale: 1, bodyLift: 0, bodyMode: 'solid', bodyUnits: 'm',
  terrain: true, camera: 'perspective', northUp: true, mesh: 'auto',
  exportWhat: 'after', exportDetail: 'auto', coords: 'local', printSize: 200, printBase: 5, printScale: 1,
  filmWhat: 'both', filmWidth: '1920', filmStep: 0, ink: 'light'
};
let reach = null;            // parameters of the current reach including dx
let scene = null;            // grid handed to the worker
let terrain = null;          // imported model { grid, area, inlet, name }
let swiss = null;            // Swiss river { request, result }
let stride = 1;              // the 3D view shows every n-th cell
let bodyFile = null;         // geometry read from a file { body, origin, size, name }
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

function buttons(panel, ...list) {
  const row = el('div', { className: 'button-row' });
  for (const [text, on, id] of list) { const b = el('button', { type: 'button', textContent: text }); if (id) b.id = id; b.addEventListener('click', on); row.append(b); }
  $(panel).append(row);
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
  const text = el('label', { htmlFor: box.id, textContent: label });
  const wrap = el('div', { className: 'control' }, el('div', { className: 'label-row check' }, box, text));
  $(panel).append(wrap);
  box.addEventListener('change', () => { state[key] = box.checked; on?.(true); });
  fields[key] = { wrap, text, sync: () => { box.checked = state[key]; } };
}

const note = (panel, id, text = '') => $(panel).append(el('div', { id, className: 'terrain-info', textContent: text }));
const title = (panel, text) => $(panel).append(el('div', { className: 'group-title', textContent: text }));

function tidy(v) {
  if (v === 0) return '0';
  const a = Math.abs(v);
  return String(+v.toFixed(a >= 100 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : a >= 0.1 ? 3 : 5));
}

function buildControls() {
  const rebuild = (done) => { if (done) { terrain = null; swiss = null; newReach(); } };
  const again = (done) => { if (!done) return; if (swiss) loadSwiss(swiss.request); else if (terrain) useTerrain(); else newReach(); };
  const push = () => sendParams();
  const draw = () => { redraw(); };

  // River and scale
  buttons('panelReach', ['CHOOSE A SWISS RIVER ON THE MAP', () => map.open(), 'swissButton']);
  choice('panelReach', 'scene', 'SITUATION', Object.fromEntries(Object.entries(SCENES).map(([k, s]) => [k, s.label]).concat([['terrain', 'IMPORTED TERRAIN'], ['swiss', 'SWISS RIVER']])), () => {
    if (state.scene === 'swiss') { if (lastSwiss) loadSwiss(lastSwiss); else { state.scene = swiss ? 'swiss' : terrain ? 'terrain' : lastPreset; syncAll(); map.open(); } return; }
    if (state.scene === 'terrain') { if (!loadedGrid) { loadExample(); return; } useTerrain(); return; }
    loadPreset(state.scene);
  });
  note('panelReach', 'sceneNote');
  choice('panelReach', 'planform', 'PLANFORM', { straight: 'STRAIGHT', sinuous: 'SINUOUS', braided: 'BRAIDED PLAIN' }, rebuild);
  check('panelReach', 'trained', 'REVETMENTS ON BOTH BANKS', () => { if (swiss) { baseOps = state.trained ? swiss.result.guards : []; reset(); } else rebuild(true); });
  number('panelReach', 'length', 'REACH LENGTH', { unit: 'm', min: 2, max: 10000, log: true, on: rebuild });
  number('panelReach', 'width', 'VALLEY WIDTH', { unit: 'm', min: 1, max: 5000, log: true, on: rebuild });
  number('panelReach', 'channelWidth', 'CHANNEL WIDTH', { unit: 'm', min: 0.1, max: 1500, log: true, on: rebuild });
  number('panelReach', 'channelDepth', 'BANK HEIGHT', { unit: 'm', min: 0.01, max: 12, log: true, on: again });
  number('panelReach', 'slope', 'VALLEY SLOPE', { unit: '%', min: 0.0002, max: 0.03, log: true, on: rebuild });
  fields.slope.factor = 0.01;
  number('panelReach', 'inletWidth', 'INFLOW WIDTH', { unit: 'm', min: 1, max: 300, log: true, on: (d) => d && useTerrain() });
  choice('panelReach', 'cells', 'RESOLUTION', { coarse: 'COARSE · FAST', standard: 'STANDARD', fine: 'FINE', veryfine: 'VERY FINE · SLOW', custom: 'OWN CELL SIZE' }, () => { if (state.cells === 'custom') state.cell = +scene.dx.toPrecision(2); again(true); }, 'Number of grid cells. A finer grid resolves banks better and runs slower.');
  number('panelReach', 'cell', 'CELL SIZE', { unit: 'm', min: 0.005, max: 50, log: true, on: (done) => { if (!swiss) state.cells = 'custom'; again(done); }, title: 'Down to 0.1 m for real terrain, finer for the stream table. Half the cell size takes about eight times as long.' });
  note('panelReach', 'gridNote');
  note('panelReach', 'swissNote');

  // Discharge
  choice('panelFlow', 'flowMode', 'DISCHARGE', { pulses: 'FLOOD PULSES', constant: 'CONSTANT' }, push);
  choice('panelFlow', 'baseKind', 'BASE FLOW FROM', { mean: 'LONG-TERM MEAN', now: 'MEASURED NOW' }, applyFlow);
  choice('panelFlow', 'flood', 'FLOOD PEAK FROM', { 2: 'HQ2 · EVERY 2 YEARS', 10: 'HQ10', 30: 'HQ30', 100: 'HQ100', max: 'LARGEST MEASURED' }, applyFlow);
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
  number('panelSediment', 'erodible', 'LOOSE LAYER BELOW BED', { unit: '× BANK HEIGHT', min: 0.1, max: 5, round: 0.1, on: again, title: 'Depth to which the river can cut down.' });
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
  title('panelDesign', 'PLACE GEOMETRY');
  const size = () => { updateGhost(); };
  choice('panelDesign', 'bodyKind', 'SHAPE', { block: 'BLOCK / WALL', cylinder: 'CYLINDER / PIER', ramp: 'RAMP', file: 'FROM FILE' }, () => { if (state.bodyKind === 'file' && !bodyFile) $('bodyInput').click(); notes(); size(); });
  choice('panelDesign', 'bodyMode', 'BEHAVES AS', { solid: 'SOLID · NOT ERODIBLE', loose: 'LOOSE · ERODIBLE', cut: 'EXCAVATION' }, size, 'Excavation removes the ground down to the underside of the geometry.');
  number('panelDesign', 'bodyLength', 'LENGTH', { unit: 'm', min: 0.02, max: 2000, log: true, on: size });
  number('panelDesign', 'bodyWidth', 'WIDTH', { unit: 'm', min: 0.02, max: 1000, log: true, on: size });
  number('panelDesign', 'bodyHeight', 'HEIGHT', { unit: 'm', min: 0.005, max: 100, log: true, on: size });
  number('panelDesign', 'bodyScale', 'SCALE ×', { min: 0.001, max: 1000, log: true, on: size });
  number('panelDesign', 'bodyTurn', 'ROTATION', { unit: '°', min: -180, max: 180, round: 1, on: size });
  number('panelDesign', 'bodyLift', 'ABOVE GROUND', { unit: 'm', min: -20, max: 20, round: 0.05, on: size, title: 'Negative values sink the geometry into the ground.' });
  choice('panelDesign', 'bodyUnits', 'FILE UNITS', { m: 'METRES', cm: 'CENTIMETRES', mm: 'MILLIMETRES' });
  buttons('panelDesign', ['LOAD GEOMETRY', () => $('bodyInput').click()], ['PLACE BY CLICK', () => setTool(tool === 'body' ? null : 'body'), 'bodyButton']);
  buttons('panelDesign', ['PLACE AT ITS OWN COORDINATES', placeByCoordinates, 'bodyCoords']);
  note('panelDesign', 'bodyNote');
  title('panelDesign', 'ALL INTERVENTIONS');
  const undo = el('button', { type: 'button', textContent: 'UNDO LAST', id: 'undoButton' });
  const clear = el('button', { type: 'button', textContent: 'CLEAR ALL', id: 'clearButton' });
  undo.addEventListener('click', () => { ops.pop(); state.strategy = 'none'; reset(); });
  clear.addEventListener('click', () => { ops = []; state.strategy = 'none'; reset(); });
  $('panelDesign').append(el('div', { className: 'button-row' }, undo, clear));

  // Display
  choice('panelDisplay', 'camera', 'CAMERA', { perspective: 'PERSPECTIVE', top: 'TOP VIEW · ORTHOGRAPHIC' }, () => { view.fit(state.camera, state.northUp); layout(); });
  check('panelDisplay', 'northUp', 'NORTH UP IN TOP VIEW', () => { view.fit(state.camera, state.northUp); layout(); });
  check('panelDisplay', 'terrain', 'TERRAIN MODEL · OFF SHOWS THE FLOWS ONLY', draw);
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
  choice('panelDisplay', 'mesh', '3D MESH', { auto: 'AUTOMATIC', full: 'EVERY CELL' }, () => { buildView(); redraw(); }, 'Very large grids are thinned out in the 3D view. Calculation, section and export use every cell.');
  buttons('panelDisplay', ['FIT VIEW', () => view.fit(state.camera, state.northUp)]);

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
  $('panelTerrain').append(el('div', { className: 'button-row' }, crop, full), el('div', { className: 'button-row' }, example, file));

  // Export of the model
  const what = { after: 'TERRAIN AFTER', all: 'EVERYTHING IN LAYERS', before: 'TERRAIN BEFORE', change: 'CHANGED GROUND ONLY' };
  title('panelExport', 'FOR RHINO');
  choice('panelExport', 'exportWhat', 'CONTENT', what);
  choice('panelExport', 'exportDetail', 'MESH', { auto: 'UP TO 400 000 POINTS', full: 'EVERY CELL', light: 'LIGHT · 60 000 POINTS' });
  choice('panelExport', 'coords', 'COORDINATES', { local: 'LOCAL, FROM 0 / 0', shifted: 'LV95 MINUS A ROUND NUMBER', lv95: 'LV95 IN FULL' }, notes);
  buttons('panelExport', ['RHINO 3DM', () => exportModel('3dm'), 'rhinoButton'], ['OBJ', () => exportModel('obj'), 'objButton']);
  note('panelExport', 'coordNote');
  title('panelExport', 'FOR 3D PRINTING');
  number('panelExport', 'printSize', 'LONGEST SIDE', { unit: 'mm', min: 20, max: 1000, log: true, round: 1, on: notes });
  number('panelExport', 'printBase', 'BASE BELOW LOWEST POINT', { unit: 'mm', min: 1, max: 50, round: 0.5 });
  number('panelExport', 'printScale', 'VERTICAL SCALE ×', { min: 1, max: 15, round: 0.1 });
  buttons('panelExport', ['CLOSED STL', () => exportModel('stl'), 'stlButton']);
  note('panelExport', 'printNote');

  // Film
  choice('panelFilm', 'filmWhat', 'RECORD', { both: '3D VIEW AND SECTION', view: '3D VIEW', section: 'SECTION' });
  choice('panelFilm', 'filmWidth', 'WIDTH', { screen: 'AS ON SCREEN', 1920: '1920 PIXELS', 2560: '2560 PIXELS', 3840: '3840 PIXELS' });
  choice('panelFilm', 'ink', 'SECTION LETTERING', { light: 'FOR DARK BACKGROUNDS', dark: 'FOR LIGHT BACKGROUNDS' }, draw);
  number('panelFilm', 'filmStep', 'RIVER TIME PER IMAGE', { unit: 'min', min: 0.01, max: 1440, log: true, on: () => { if (film?.images) worker.postMessage({ type: 'every', value: state.filmStep * 60 }); }, title: 'Only for the PNG sequence: every image is the same step of river time.' });
  buttons('panelFilm', ['RECORD WEBM', () => record('webm'), 'webmButton'], ['RECORD PNG SEQUENCE', () => record('png'), 'sequenceButton']);
  buttons('panelFilm', ['SAVE ONE IMAGE', saveImages, 'pngButton']);
  note('panelFilm', 'filmNote', 'All files have a transparent background. WebM is for web pages and plays in Chrome and Edge. For After Effects, Premiere, DaVinci Resolve or Final Cut use the PNG sequence and import it at 25 images per second.');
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

let lastPreset = 'river', lastSwiss = null;

function loadPreset(key) {
  const s = SCENES[key];
  terrain = null; swiss = null; lastPreset = key;
  if (state.cells === 'custom') state.cells = 'standard';
  Object.assign(state, {
    scene: key, planform: s.planform, trained: !!s.trained, length: s.length, width: s.width,
    channelWidth: s.channelWidth, channelDepth: s.channelDepth, slope: s.slope,
    base: s.base, peak: s.peak, duration: s.duration, interval: s.interval,
    d50: s.d50, cohesion: s.cohesion, acceleration: s.acceleration, strategy: 'none',
    exaggeration: key === 'valley' ? 6 : key === 'flume' ? 2.5 : 2.5,
    filmStep: +(s.duration / 60 / 150).toPrecision(2),
    bodyLength: +(0.4 * s.channelWidth).toPrecision(2), bodyWidth: +(0.1 * s.channelWidth).toPrecision(2), bodyHeight: +(0.9 * s.channelDepth).toPrecision(2), bodyLift: 0,
    toolWidth: +(0.12 * s.channelWidth).toPrecision(2), toolHeight: +(0.6 * s.channelDepth).toPrecision(2)
  });
  ops = [];
  newReach();
}

/** Build the reach from the current settings. Drawn interventions are kept. */
function newReach() {
  state.channelWidth = Math.min(state.channelWidth, 0.6 * state.width);
  if (state.scene === 'terrain' || state.scene === 'swiss') state.scene = lastPreset;
  reach = { ...state, erodibleDepth: state.erodible * state.channelDepth };
  scene = buildReach(reach, cellCount(state.length, state.width));
  state.cell = +scene.dx.toPrecision(3);
  reach.dx = scene.dx;
  reach.width = scene.ny * scene.dx;
  baseOps = state.trained ? bankLines(reach) : [];
  if (state.strategy !== 'none') ops = strategyOps(state.strategy, reach);
  sectionPoints = null;
  start(true);
}

/** Number of cells for an area, from the chosen resolution. */
function cellCount(l, w) {
  if (state.cells !== 'custom') return CELLS[state.cells];
  return Math.min(MAX_CELLS, Math.max(2000, (l * w) / state.cell ** 2));
}

let loadedGrid = null;

/** request: { polygon, river, cell } in LV95 */
async function loadSwiss(request) {
  setRunning(false);
  request = { ...request, cell: swiss && swiss.request === request ? state.cell : request.cell, erodibleDepth: state.erodible };
  try {
    setStatus('LOADING ' + request.river.name.split(' | ')[0].toUpperCase());
    const result = await buildSwiss(request, (t) => setStatus('LOADING · ' + t));
    swiss = { request, result }; lastSwiss = request; terrain = null; reach = null;
    const { info } = result;
    scene = result.scene;
    const area = info.flow.area || info.flow.mean / 0.03;
    const hours = Math.min(72, Math.max(4, 4 * Math.pow(area, 0.33)));
    Object.assign(state, {
      scene: 'swiss', strategy: 'none', trained: result.guards.length > 0, cells: 'custom', cell: scene.dx,
      length: scene.nx * scene.dx, width: scene.ny * scene.dx, channelDepth: +info.channelDepth.toPrecision(3), slope: info.slope,
      d50: +(info.d50 * 1000).toPrecision(2), cohesion: 0, duration: hours * 3600, interval: 3 * hours * 3600, flowMode: 'pulses',
      acceleration: 100, exaggeration: 1.5, section: 50, inletWidth: info.width,
      filmStep: +((hours * 60) / 150).toPrecision(2),
      bodyLength: +(0.4 * info.width).toPrecision(2), bodyWidth: +Math.max(2 * scene.dx, 0.08 * info.width).toPrecision(2), bodyHeight: +(0.9 * info.channelDepth).toPrecision(2), bodyLift: 0,
      toolWidth: +Math.max(2 * scene.dx, 0.12 * info.width).toPrecision(2), toolHeight: +(0.6 * info.channelDepth).toPrecision(2)
    });
    setFlow();
    ops = []; baseOps = result.guards; sectionPoints = null;
    start(true);
  } catch (e) { console.error(e); setStatus('ERROR · ' + e.message); syncAll(); }
}

function setFlow() {
  const f = swiss.result.info.flow;
  if (state.baseKind === 'now' && !f.now) state.baseKind = 'mean';
  if (state.flood === 'max' && !f.flood.max) state.flood = '100';
  state.base = +(state.baseKind === 'now' ? f.now : f.mean).toPrecision(3);
  state.peak = +Math.max(f.flood[state.flood], state.base).toPrecision(3);
}
function applyFlow() { if (swiss) { setFlow(); syncAll(); sendParams(); } }

async function loadExample() {
  try {
    setStatus('LOADING KANDERSTEG');
    loadedGrid = await loadGrid('./example/kandersteg-grid');
    swiss = null;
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
    swiss = null;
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
  swiss = null;
  const T = terrain.grid, A = terrain.area ?? [0, 0, (T.cols - 1) * T.cell, (T.rows - 1) * T.cell];
  const g = resample(T, terrain.area, cellCount(A[2] - A[0], A[3] - A[1]));
  state.cell = +g.dx.toPrecision(3);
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
    vegetationTime: state.vegetation * cycle, maxParcels: parcelLimit(), tracers: Math.min(9000, Math.max(3500, Math.round(scene.nx * scene.ny / 60))),
    hydrograph: { mode: state.flowMode, base: state.base, peak: Math.max(state.peak, state.base), duration: state.duration, interval: state.interval }
  };
}

const parcelLimit = () => Math.min(90000, Math.max(20000, Math.round((scene.nx * scene.ny) / 8)));

function sendParams() {
  worker.postMessage({ type: 'params', params: params() });
  setScales(); notes(); drawHydrograph(); redraw();
}

// Very large grids are thinned out for the 3D view.
function thin(a, Type = a.constructor) {
  if (stride === 1) return a;
  const { nx, ny } = scene, w = Math.floor(nx / stride), h = Math.floor(ny / stride), m = stride >> 1, out = new Type(w * h);
  for (let j = 0; j < h; j++) for (let i = 0, o = (j * stride + m) * nx + m; i < w; i++, o += stride) out[i + j * w] = a[o];
  return out;
}
function mini(f) {
  if (stride === 1) return f;
  if (f.mini?.stride === stride) return f.mini;
  const out = { ...f, stride, mini: null };
  for (const k of ['zb', 'z0', 'h', 'speed', 'theta', 'bank', 'veg', 'struct', 'everWet']) out[k] = thin(f[k]);
  f.mini = out;
  return out;
}
function buildView() {
  const n = scene.nx * scene.ny;
  stride = state.mesh === 'full' ? 1 : Math.max(1, Math.ceil(Math.sqrt(n / 450000)));
  view.exaggeration = state.exaggeration;
  view.build({
    ...scene, nx: Math.floor(scene.nx / stride), ny: Math.floor(scene.ny / stride), dx: scene.dx * stride,
    zb: thin(scene.zb), plain: scene.plain && thin(scene.plain), outside: scene.outside && thin(scene.outside),
    columns: scene.type === 'reach', angle: swiss ? swiss.result.frame.angle : 0,
    maxParcels: parcelLimit(), tracers: 9000
  });
}

/** Hand the scene to the worker and prepare the view. */
function start(newGrid) {
  setTool(null);
  setRunning(false);
  history = []; historyEvery = 1; frameCount = 0; live = null; shown = null;
  worker.postMessage({ type: 'init', session: ++session, scene, params: params(), ops: [...baseOps, ...ops] });
  worker.postMessage({ type: 'effort', value: state.effort / 100 });
  if (newGrid) {
    buildView();
    view.fit(state.camera, state.northUp);
  }
  showBodies();
  if (terrain) view.setMarker(terrain.inlet, true); else view.setMarker([0, 0], false);
  setScales();
  syncAll();
}

function reset() { start(false); }

function applyStrategy() {
  if (!reach) { state.strategy = 'none'; setStatus('STRATEGIES NEED A PARAMETRIC REACH, USE THE DRAWING TOOLS'); syncAll(); return; }
  ops = strategyOps(state.strategy, reach);
  reset();
}

function setScales() {
  const n = grainRoughness(state.d50 / 1000) * state.roughness;
  const s = scene?.type === 'reach' || swiss ? state.slope : 0.01;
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
    if (history.length > historyLimit()) { history = history.filter((_, i) => i % 2 === 0); historyEvery *= 2; }
    const t = $('timeline');
    const atEnd = shown.live;
    t.max = history.length - 1; t.disabled = history.length < 2;
    if (atEnd) t.value = t.max;
  }
  frameCount++;
  pendingDraw = true;
};

// Large grids keep fewer states, so that the browser does not run out of memory.
const historyLimit = () => Math.min(120, Math.max(8, Math.floor(6e8 / (scene.nx * scene.ny * 27))));

let pendingDraw = false;
function redraw() { pendingDraw = true; }

function animate() {
  requestAnimationFrame(animate);
  if (pendingDraw && shown) {
    pendingDraw = false;
    view.update(mini(shown), {
      terrain: state.terrain,
      ground: state.ground, colour: state.colour, water: state.water / 100, parcels: state.parcels, streaks: state.streaks,
      limits: state.limits, structures: state.structures, parcelSize: state.parcelSize
    }, scale);
    readouts();
    drawSection();
    view.sectionLine.visible = state.showSection && state.terrain;
    if (state.showSection) view.drape(view.sectionLine, sectionLine());
    if (terrain && !running) view.setMarker(terrain.inlet, true);
    if (film) view.sectionLine.visible = view.marker.visible = false;
    view.render();
    if (film?.images) grab(); else worker.postMessage({ type: 'drawn' });
  }
  view.render();
  scaleBar();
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
  swissNote();
  $('sceneNote').textContent = swiss ? '' : state.scene === 'terrain' ? 'Shift + click moves the inflow.' : SCENES[state.scene].note;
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
    : 'The ready-made strategies are placed on parametric reaches. Use the drawing tools and geometry here.';
  const show = (key, on) => fields[key].wrap.classList.toggle('hidden', !on);
  for (const k of ['planform', 'length', 'width', 'channelWidth', 'slope']) show(k, scene.type === 'reach');
  show('trained', scene.type === 'reach' || (swiss && swiss.result.guards.length > 0));
  fields.trained.text.textContent = swiss ? 'EXISTING BANK PROTECTION' : 'REVETMENTS ON BOTH BANKS';
  show('inletWidth', !!terrain); show('channelDepth', !swiss); show('cells', !swiss); show('strategy', !!reach);
  show('baseKind', swiss && !!swiss.result.info.flow.now); show('flood', !!swiss && state.flowMode === 'pulses');
  const file = state.bodyKind === 'file';
  for (const k of ['bodyLength', 'bodyWidth', 'bodyHeight']) show(k, !file);
  show('bodyScale', file); show('bodyUnits', file); show('northUp', !!swiss && state.camera === 'top'); show('coords', !!swiss);
  $('bodyCoords').classList.toggle('hidden', !file || !bodyFile);
  $('bodyNote').textContent = file ? (bodyFile ? `${bodyFile.name} · ${bodyFile.size.map((v) => fmt(v * state.bodyScale)).join(' × ')} m · Z is up` : 'STL, OBJ, PLY or 3DM with Z up.') : 'The geometry stands on the ground at the clicked point. Its upper surface becomes terrain.';
  $('coordNote').textContent = swiss && state.coords !== 'local' ? `E and N in the Swiss grid${state.coords === 'shifted' ? `, minus ${shiftOf().join(' / ')}` : ''}. Heights in metres above sea level.` : 'Metres, Z up.';
  const mm = state.printSize / Math.max(scene.nx * scene.dx, scene.ny * scene.dx);
  $('printNote').textContent = `Scale about 1 : ${fmt(1000 / mm)} · ${fmt(mm * scene.nx * scene.dx)} × ${fmt(mm * scene.ny * scene.dx)} mm`;
  fields.section.unit(scene.type === 'reach' || swiss ? '% OF LENGTH' : '% OF WIDTH');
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
  const w = canvas.clientWidth, h = canvas.clientHeight, r = film?.width && canvas.id === 'sectionCanvas' ? film.width / w : Math.min(devicePixelRatio, 2);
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
  if (swiss) return riverSection(state.section / 100);
  const L = scene.nx * scene.dx, W = scene.ny * scene.dx, t = state.section / 100;
  // Seen in the direction of flow: left bank on the left.
  return scene.type === 'reach' ? [[t * L, W - 0.5 * scene.dx], [t * L, 0.5 * scene.dx]] : [[0.5 * scene.dx, t * W], [L - 0.5 * scene.dx, t * W]];
}

/** Line at right angles to a Swiss river, from the left to the right edge of the model. */
function riverSection(t) {
  const c = swiss.result.centre, i = Math.min(c.length - 3, Math.max(2, Math.round(t * (c.length - 1))));
  const [x, y] = c[i], dx = c[i + 2][0] - c[i - 2][0], dy = c[i + 2][1] - c[i - 2][1], l = Math.hypot(dx, dy) || 1;
  const far = Math.max(3 * swiss.result.info.width, 40);
  const end = (k) => {
    let d = 0;
    while (d < far) {
      const u = x - (k * (d + scene.dx) * dy) / l, v = y + (k * (d + scene.dx) * dx) / l;
      const q = Math.floor(u / scene.dx) + Math.floor(v / scene.dx) * scene.nx;
      if (u < 0 || v < 0 || u >= scene.nx * scene.dx || v >= scene.ny * scene.dx || scene.outside[q]) break;
      d += scene.dx;
    }
    return [x - (k * d * dy) / l, y + (k * d * dx) / l];
  };
  return [end(1), end(-1)];
}

/** Height between the cell centres of the full grid. */
function heightIn(a, x, y) {
  const { nx, ny, dx } = scene;
  const u = Math.min(nx - 1.001, Math.max(0, x / dx - 0.5)), v = Math.min(ny - 1.001, Math.max(0, y / dx - 0.5));
  const i = u | 0, j = v | 0, p = u - i, q = v - j, c = i + j * nx;
  return (a[c] * (1 - p) + a[c + 1] * p) * (1 - q) + (a[c + nx] * (1 - p) + a[c + nx + 1] * p) * q;
}

function drawSection() {
  if (!state.showSection || !shown) return;
  const { g, w, h } = canvasContext($('sectionCanvas'));
  const [[ax, ay], [bx, by]] = sectionLine();
  const L = Math.hypot(bx - ax, by - ay);
  const n = Math.min(3000, Math.max(2, Math.round((2 * L) / scene.dx)));
  const pts = [];
  let lo = Infinity, hi = -Infinity;
  for (let q = 0; q <= n; q++) {
    const x = ax + ((bx - ax) * q) / n, y = ay + ((by - ay) * q) / n;
    const i = Math.min(scene.nx - 1, Math.max(0, Math.floor(x / scene.dx))), j = Math.min(scene.ny - 1, Math.max(0, Math.floor(y / scene.dx)));
    const c = i + j * scene.nx;
    const z = heightIn(shown.zb, x, y), z0 = heightIn(shown.z0, x, y);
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
  const dark = film && state.ink === 'dark', ink = dark ? '#333' : '#b8b8b8';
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
  path(1); g.lineTo(R0, B0); g.lineTo(L0, B0); g.closePath(); g.fillStyle = dark ? '#d9d4cc' : '#1f1c19'; g.fill();
  // What has been eroded and deposited
  for (let q = 0; q < n; q++) {
    const a = pts[q], b = pts[q + 1], d = a[1] + b[1] - a[2] - b[2];
    if (Math.abs(d) < 0.01 * state.channelDepth) continue;
    g.beginPath(); g.moveTo(X(a[0]), Y(a[1])); g.lineTo(X(b[0]), Y(b[1])); g.lineTo(X(b[0]), Y(b[2])); g.lineTo(X(a[0]), Y(a[2])); g.closePath();
    g.fillStyle = d > 0 ? 'rgba(75,142,232,.75)' : 'rgba(225,93,93,.42)'; g.fill();
  }
  path(2); g.setLineDash([4, 3]); g.strokeStyle = dark ? '#666' : '#9a9a9a'; g.lineWidth = 1; g.stroke(); g.setLineDash([]);
  path(1); g.strokeStyle = dark ? '#111' : '#f2f2f2'; g.lineWidth = 1.5; g.stroke();
  for (const p of pts) if (p[4]) { g.fillStyle = css(COLOURS[p[4]]); g.fillRect(X(p[0]) - 1.5, Y(p[1]) - 2, 3.5, 5); }
  g.restore();
  g.font = '600 9px Inter, system-ui, sans-serif'; g.fillStyle = ink; g.textBaseline = 'middle';
  const step = nice((hi - lo) / 4), z0 = Math.ceil((hi - lo) / step);
  g.textAlign = 'right';
  for (let q = 0; q < z0; q++) { const y = Y(lo + q * step); if (y > T0) { g.fillText(fmt(q * step), L0 - 6, y); g.fillStyle = dark ? 'rgba(0,0,0,.12)' : 'rgba(255,255,255,.08)'; g.fillRect(L0, y, R0 - L0, 1); g.fillStyle = ink; } }
  g.textAlign = 'center';
  for (let q = 0; q <= 4; q++) g.fillText(fmt((L * q) / 4) + (q === 4 ? ' m' : ''), Math.min(R0 - 14, Math.max(L0 + 6, X(q / 4))), h - 7);
  g.textAlign = 'left'; g.fillStyle = dark ? '#111' : '#e6e6e6';
  const ratio = ((B0 - T0) / (hi - lo)) / ((R0 - L0) / L);
  const where = sectionPoints ? 'FREE LINE' : swiss ? `AT ${length((state.section / 100) * swiss.result.info.length)} · LOOKING DOWNSTREAM` : scene.type === 'reach' ? `AT ${length((state.section / 100) * scene.nx * scene.dx)} · LOOKING DOWNSTREAM` : `AT ${state.section} % OF WIDTH`;
  g.fillText(w > 560 ? `CROSS-SECTION ${where} · HEIGHTS × ${fmt(ratio)} · DASHED: START` : `SECTION · × ${fmt(ratio)}`, 10, 12);
}

function layout() {
  $('sectionPanel').classList.toggle('hidden', !state.showSection);
  $('legends').classList.toggle('low', !state.showSection);
  $('scaleBar').classList.toggle('hidden', state.camera !== 'top');
  if (!tool) $('hint').textContent = hintText();
}

// ------------------------------------------------------------------- tools

const hintText = () => (state.camera === 'top' ? 'DRAG TO PAN · SCROLL TO ZOOM' : 'DRAG TO ORBIT · RIGHT-DRAG TO PAN · SCROLL TO ZOOM') + (terrain ? ' · SHIFT + CLICK MOVES THE INFLOW' : '');
function setTool(key) {
  tool = key; draft = [];
  for (const [k, t] of Object.entries(TOOLS)) t.button?.classList.toggle('active', k === key);
  $('cropButton')?.classList.toggle('active', key === 'crop');
  view.canvas.style.cursor = key ? 'crosshair' : 'grab';
  if (view.draft) view.draft.visible = false;
  view.dirty = true;
  $('bodyButton')?.classList.toggle('active', key === 'body');
  if (key !== 'body' && view.ghost) view.setGhost(null);
  $('hint').textContent = !key ? hintText()
    : key === 'body' ? 'CLICK TO PLACE · R TURNS BY 15° · ESC TO STOP'
    : key === 'crop' ? 'CLICK TWO OPPOSITE CORNERS · ESC TO CANCEL'
    : key === 'section' ? 'CLICK BOTH ENDS OF THE SECTION · ESC TO CANCEL'
    : key === 'rock' ? 'CLICK TO PLACE ROCKS · ESC TO STOP'
    : 'CLICK TO ADD POINTS · DOUBLE-CLICK TO FINISH · ESC TO CANCEL';
}

function commit(op) {
  if (shown && !shown.live) goLive();
  ops.push(op);
  worker.postMessage({ type: 'op', op });
  if (op.type === 'mesh') showBodies();
  notes();
}

// ---------------------------------------------------------------- geometry

const showBodies = () => view.setBodies(ops.filter((o) => o.type === 'mesh'));
let shape = null; // { key, body } of the current primitive
function currentBody() {
  if (state.bodyKind === 'file') return bodyFile?.body ?? null;
  const key = [state.bodyKind, state.bodyLength, state.bodyWidth, state.bodyHeight].join();
  if (shape?.key !== key) shape = { key, body: primitive(state.bodyKind, state.bodyLength, state.bodyWidth, state.bodyHeight) };
  return shape.body;
}
let pointer = null;
function placement(p) {
  const file = state.bodyKind === 'file';
  return { x: p[0], y: p[1], z: heightIn(shown.zb, p[0], p[1]) + state.bodyLift, turn: (state.bodyTurn * Math.PI) / 180, scale: file ? state.bodyScale : 1 };
}
function updateGhost() {
  if (tool !== 'body' || !pointer || !currentBody()) return;
  view.setGhost(currentBody(), placement(pointer));
}
function placeBody(p) {
  const body = currentBody();
  if (!body) { setStatus('LOAD A GEOMETRY FIRST'); return; }
  commit({ type: 'mesh', mode: state.bodyMode, triangles: placed(body, placement(p)) });
}
async function loadBody(file) {
  if (!file) return;
  try {
    setStatus('READING ' + file.name.toUpperCase());
    const t = await readBody(file, { m: 1, cm: 0.01, mm: 0.001 }[state.bodyUnits]);
    bodyFile = { ...centred(t), name: file.name };
    state.bodyKind = 'file'; state.bodyScale = 1;
    setStatus('GEOMETRY READY'); syncAll(); setTool('body');
  } catch (e) { setStatus('ERROR · ' + e.message); }
}
/** Geometry drawn in the coordinates of an export goes back to its place. */
function placeByCoordinates() {
  if (!bodyFile) return;
  const [x, y, z] = fromExport(bodyFile.origin), L = scene.nx * scene.dx, W = scene.ny * scene.dx;
  if (x < 0 || y < 0 || x > L || y > W) { setStatus('THE COORDINATES OF THIS FILE LIE OUTSIDE THE MODEL'); return; }
  commit({ type: 'mesh', mode: state.bodyMode, triangles: placed(bodyFile.body, { x, y, z, turn: swiss && state.coords !== 'local' ? -swiss.result.frame.angle : 0, scale: 1 }) });
  setTool(null);
}

// ------------------------------------------------------------- coordinates

const shiftOf = () => { const [e, n] = swiss.result.frame.toWorld([0, 0]); return [Math.floor(e / 1000) * 1000, Math.floor(n / 1000) * 1000]; };
/** Model coordinates → coordinates of the exported file. */
function toExport(x, y, z) {
  if (!swiss) return [x + (scene.x0 ?? 0), y + (scene.y0 ?? 0), z];
  const h = z + swiss.result.zRef;
  if (state.coords === 'local') return [x, y, h];
  const [e, n] = swiss.result.frame.toWorld([x, y]), [E, N] = state.coords === 'shifted' ? shiftOf() : [0, 0];
  return [e - E, n - N, h];
}
function fromExport([x, y, z]) {
  if (!swiss) return [x - (scene.x0 ?? 0), y - (scene.y0 ?? 0), z];
  const h = z - swiss.result.zRef;
  if (state.coords === 'local') return [x, y, h];
  const [E, N] = state.coords === 'shifted' && x < 1e6 ? shiftOf() : [0, 0];
  return [...swiss.result.frame.toLocal([x + E, y + N]), h];
}

let press = null;
view.canvas.addEventListener('pointerdown', (e) => { press = [e.clientX, e.clientY]; });
view.canvas.addEventListener('pointerup', (e) => {
  if (e.button !== 0 || !press || Math.hypot(e.clientX - press[0], e.clientY - press[1]) > 5) return;
  if (!tool && !(e.shiftKey && terrain)) return;
  const p = view.pick(e);
  if (!p) return;
  if (!tool) { terrain.inlet = p; useTerrain(); return; }
  if (tool === 'body') { placeBody(p); return; }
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
view.canvas.addEventListener('pointermove', (e) => {
  if (tool === 'body' && !e.buttons && shown) { pointer = view.pick(e) ?? pointer; updateGhost(); return; }
  if (tool && draft.length && !e.buttons) drawDraft(view.pick(e)); });
view.canvas.addEventListener('dblclick', () => {
  if (!tool || !draft.length || ['section', 'crop', 'rock', 'body'].includes(tool)) return;
  commit({ type: tool, points: draft, width: state.toolWidth, height: state.toolHeight });
  draft = []; drawDraft();
});
addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && tool) setTool(null);
  if (e.key.toLowerCase() === 'r' && tool === 'body') { state.bodyTurn = ((state.bodyTurn + 195) % 360) - 180; fields.bodyTurn.sync(); updateGhost(); }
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
  if (!on && film?.kind && running && !film.finishing) { running = false; worker.postMessage({ type: 'run', on: false }); finishFilm(); return; }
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
const fileName = () => `river-pulse-${swiss ? swiss.result.info.river.split(' | ')[0].toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-') : state.scene}-${duration(shown.stats.time).replace(/[ .]/g, '-')}`;

async function exportModel(format) {
  if (!shown) return;
  setStatus('PREPARING ' + format.toUpperCase());
  await new Promise((r) => setTimeout(r, 40));
  try {
    const { nx, ny, dx, outside } = scene, f = shown, n = nx * ny;
    const inside = (c) => !outside || !outside[c];
    const limit = { auto: 4e5, full: Infinity, light: 6e4 }[state.exportDetail];
    const step = Math.max(1, Math.ceil(Math.sqrt(n / limit)));
    if (format === 'stl') {
      const k = state.printSize / Math.max(nx * dx, ny * dx), v = k * state.printScale;
      let lo = Infinity;
      for (let c = 0; c < n; c++) if (inside(c) && f.zb[c] < lo) lo = f.zb[c];
      const mesh = surface({ nx, ny, dx, height: (c) => f.zb[c], valid: inside, stride: Math.max(1, Math.ceil(Math.sqrt(n / 1.2e6))), base: lo - state.printBase / v, map: (x, y, z) => [x * k, y * k, (z - lo) * v + state.printBase] });
      save(toSTL([mesh]), fileName() + '-print-mm.stl');
    } else {
      const layer = (name, color, height, valid, stride = step) => ({ name, color, ...surface({ nx, ny, dx, height, valid, stride, map: toExport }) });
      const after = () => layer('Terrain_after', [150, 140, 125], (c) => f.zb[c], inside), before = () => layer('Terrain_before', [110, 110, 110], (c) => f.z0[c], inside);
      const lim = 0.05 * state.channelDepth;
      const list = [];
      if (state.exportWhat === 'after' || state.exportWhat === 'all') list.push(after());
      if (state.exportWhat === 'before' || state.exportWhat === 'all') list.push(before());
      if (state.exportWhat === 'change' || state.exportWhat === 'all') {
        list.push(layer('Erosion', [225, 93, 93], (c) => f.zb[c], (c) => inside(c) && f.zb[c] - f.z0[c] < -lim), layer('Deposition', [75, 142, 232], (c) => f.zb[c], (c) => inside(c) && f.zb[c] - f.z0[c] > lim));
      }
      if (state.exportWhat === 'all') {
        list.push(layer('Water', [96, 178, 200], (c) => f.zb[c] + f.h[c], (c) => inside(c) && f.h[c] > f.hd));
        ops.filter((o) => o.type === 'mesh').forEach((o, i) => list.push({ name: `Geometry_${i + 1}_${o.mode}`, color: [221, 230, 245], ...soupMesh(o.triangles, toExport) }));
      }
      const meshes = list.filter((m) => m.tri.length);
      if (!meshes.length) throw new Error('Nothing has changed yet');
      const notes = { Source: 'River Pulse, https://dennishaus.github.io/riverpulse/', 'River time': duration(f.stats.time), Coordinates: swiss ? $('coordNote').textContent : 'local, metres' };
      save(format === '3dm' ? await to3DM(meshes, notes) : toOBJ(meshes, notes['River time'] + ', ' + notes.Coordinates), `${fileName()}.${format}`);
    }
    setStatus(running ? 'RUNNING' : 'PAUSED');
  } catch (e) { console.error(e); setStatus('ERROR · ' + e.message); }
}

// -------------------------------------------------------------------- film

let film = null; // { kind, width, images, stop, started }
const wants = (k) => state.filmWhat === 'both' || state.filmWhat === k;

function beginCapture() {
  const width = state.filmWidth === 'screen' ? 0 : +state.filmWidth;
  if (wants('section') && !state.showSection) { state.showSection = true; syncAll(); }
  film = { width };
  view.setWidth(width);
  redraw();
}
function endCapture() { film = null; view.setWidth(0); view.sectionLine.visible = state.showSection; redraw(); }
const nextDraw = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

async function record(kind) {
  if (film) { await finishFilm(); return; }
  try {
    beginCapture();
    film.kind = kind; film.started = performance.now();
    await nextDraw();
    if (kind === 'webm') {
      const stops = [];
      if (wants('view')) stops.push(['view', webm(view.canvas, 30, film.width >= 3000 ? 60 : 30)]);
      if (wants('section')) stops.push(['section', webm($('sectionCanvas'), 30, 12)]);
      film.stop = stops;
    } else {
      film.images = []; film.count = 0; film.bytes = 0;
      worker.postMessage({ type: 'every', value: state.filmStep * 60 });
    }
    $(kind === 'webm' ? 'webmButton' : 'sequenceButton').textContent = 'STOP AND SAVE';
    $(kind === 'webm' ? 'sequenceButton' : 'webmButton').disabled = true;
    if (!running) setRunning(true);
    setStatus('RECORDING');
  } catch (e) { endCapture(); setStatus('ERROR · ' + e.message); }
}

/** Store the drawn frame, then let the worker go on. */
async function grab() {
  const f = film;
  if (f.busy) return;
  f.busy = true;
  try {
    const id = String(f.count++).padStart(5, '0');
    for (const [k, c] of [['view', view.canvas], ['section', $('sectionCanvas')]]) {
      if (!wants(k)) continue;
      const data = new Uint8Array(await (await png(c)).arrayBuffer());
      f.images.push({ name: `${k}/${k}_${id}.png`, data }); f.bytes += data.length;
    }
    if (film === f) setStatus(`RECORDING · ${f.count} IMAGES · ${fmt(f.bytes / 1e6)} MB`);
    if (f.bytes > 1.8e9 && film === f) { f.busy = false; finishFilm(); return; }
  } catch (e) { setStatus('ERROR · ' + e.message); }
  f.busy = false;
  worker.postMessage({ type: 'drawn' });
}

async function finishFilm() {
  const f = film;
  if (f.finishing) return;
  f.finishing = true;
  setRunning(false);
  setStatus('SAVING FILM');
  if (f.images) {
    while (f.busy) await new Promise((r) => setTimeout(r, 20));
    worker.postMessage({ type: 'every', value: 0 });
    if (f.images.length) save(zip(f.images), fileName() + '-png.zip');
  } else for (const [k, stop] of f.stop) { save(await stop(), `${fileName()}-${k}.webm`); await new Promise((r) => setTimeout(r, 400)); }
  endCapture();
  worker.postMessage({ type: 'drawn' });
  $('webmButton').textContent = 'RECORD WEBM'; $('sequenceButton').textContent = 'RECORD PNG SEQUENCE';
  $('webmButton').disabled = $('sequenceButton').disabled = false;
  setStatus('PAUSED');
}

async function saveImages() {
  if (film) return;
  beginCapture();
  await nextDraw();
  try {
    if (wants('view')) save(await png(view.canvas), fileName() + '-view.png');
    if (wants('section')) { await new Promise((r) => setTimeout(r, 400)); save(await png($('sectionCanvas')), fileName() + '-section.png'); }
  } catch (e) { setStatus('ERROR · ' + e.message); }
  endCapture();
}

/** Scale of the orthographic top view. */
let barKey = '';
function scaleBar() {
  if (state.camera !== 'top' || !scene) return;
  const m = view.metresPerPixel, key = m.toPrecision(4) + state.northUp;
  if (key === barKey) return;
  barKey = key;
  const v = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000].findLast((x) => x / m <= 160) ?? 0.1;
  $('scaleBar').style.width = v / m + 'px';
  $('scaleBar').textContent = length(v) + (swiss && state.northUp ? ' · N ↑' : '');
}

/** Where the numbers of a Swiss river come from. */
function swissNote() {
  if (!swiss) { $('swissNote').textContent = ''; return; }
  const { info, limited } = swiss.result, f = info.flow, q = (v) => flow(v);
  const lines = [
    `${info.river.split(' | ')[0]} · ${fmt(info.length)} m long, ${fmt(info.width)} m wide, slope ${fmt(info.slope * 100)} %.` + (limited ? ` Finest possible cell for this area: ${fmt(scene.dx)} m.` : ''),
    `TERRAIN: swissALTI3D ${info.source} m, flown ${info.flight[0] === info.flight[1] ? info.flight[0] : info.flight.join('–')}.` + (scene.dx < info.source ? ' Finer cells are interpolated.' : ''),
    info.sections ? `RIVERBED: ${info.sections} surveyed cross-sections, FOEN ${info.sectionYears[0] === info.sectionYears[1] ? info.sectionYears[0] : info.sectionYears.join('–')}, interpolated between them.` : `RIVERBED: no survey here. Mean depth of ${length(info.meanDepth)} estimated from the mean discharge.`,
    f.station ? `DISCHARGE: ${f.station}, ${f.stationDistance < 1000 ? 'at the reach' : fmt(f.stationDistance / 1000) + ' km away'}${Math.abs(f.ratio - 1) > 0.05 ? `, scaled by the catchment × ${fmt(f.ratio)}` : ''}. Mean ${q(f.mean)}${f.now ? `, now ${q(f.now)}` : ''}.` : `DISCHARGE: no station on this river. Mean ${q(f.mean)}, ${f.meanSource}.`,
    f.estimated ? `FLOODS: rough estimate from the catchment, HQ100 about ${q(f.flood[100])}.` : `FLOODS: own statistics from ${f.count} yearly peaks ${f.years.join('–')}. HQ2 ${q(f.flood[2])}, HQ100 ${q(f.flood[100])}, highest ${q(f.flood.max)} (${f.maxYear}).`,
    info.protectedBanks > 0 ? `BANKS: ${fmt(info.protectedBanks)} m of protection from the surveys and the FOEN eco-morphology map.` : 'BANKS: no protection found in the data.',
    `GRAINS: ${fmt(info.d50 * 1000)} mm estimated from slope and flood depth, not measured.`
  ];
  $('swissNote').replaceChildren(...lines.map((t) => el('div', { textContent: t })));
}

const map = new RiverMap($('mapDialog'), (request) => loadSwiss(request));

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
$('bodyInput').addEventListener('change', (e) => { loadBody(e.target.files[0]); e.target.value = ''; });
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
