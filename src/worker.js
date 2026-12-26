// Runs the simulation outside the interface thread and sends frames to it.
import { RiverSim, WALL } from './sim.js';

let sim = null, running = false, effort = 1, session = 0;
let waiting = false; // the last frame has not been drawn yet

const channel = new MessageChannel();
channel.port1.onmessage = loop;
let every = 0;       // seconds of river time per frame; 0 = as fast as they can be drawn
let nextFrame = 0, sent = 0, cost = 0;
let queued = false;
function queue() {
  if (queued) return;
  queued = true;
  channel.port2.postMessage(0);
}

function loop() {
  queued = false;
  if (!sim || !running) return;
  const start = performance.now();
  const budget = 4 + 26 * effort;
  if (every > 0) {
    // Film: equal steps of river time, and no frame is left out.
    if (waiting) { setTimeout(queue, 5); return; }
    while (sim.time < nextFrame && performance.now() - start < 200) sim.step();
    if (sim.time >= nextFrame) { nextFrame = Math.max(nextFrame + every, sim.time); frame(); }
    queue();
    return;
  }
  do sim.step(); while (performance.now() - start < budget);
  // On large grids a frame is expensive. At most a fifth of the time goes there.
  if (!waiting && performance.now() - sent > 4 * cost) frame();
  if (effort < 1) setTimeout(queue, (1 - effort) * 60); else queue();
}

function frame() {
  const begin = performance.now();
  waiting = true;
  const { n, uc, vc } = sim;
  const speed = new Float32Array(n);
  for (let c = 0; c < n; c++) speed[c] = Math.sqrt(uc[c] * uc[c] + vc[c] * vc[c]);
  const k = sim.count;
  const parcels = new Float32Array(3 * k);
  for (let q = 0; q < k; q++) {
    parcels[3 * q] = sim.px[q]; parcels[3 * q + 1] = sim.py[q]; parcels[3 * q + 2] = sim.pbank[q];
  }
  let m = 0;
  const tracers = new Float32Array(4 * sim.tcap);
  const { nx, dx } = sim;
  for (let q = 0; q < sim.tcap; q++) {
    if (sim.tage[q] < 0) continue;
    const c = Math.floor(sim.tx[q] / dx) + Math.floor(sim.ty[q] / dx) * nx;
    tracers[4 * m] = sim.tx[q]; tracers[4 * m + 1] = sim.ty[q];
    tracers[4 * m + 2] = uc[c]; tracers[4 * m + 3] = vc[c];
    m++;
  }
  const out = {
    type: 'frame', session, stats: sim.stats(), hd: sim.hd,
    zb: Float32Array.from(sim.zb), z0: Float32Array.from(sim.z0), h: sim.h.slice(), speed,
    theta: sim.theta.slice(), bank: sim.bank.slice(), veg: sim.veg.slice(), struct: sim.struct.slice(),
    everWet: sim.everWet.slice(), parcels, tracers: tracers.slice(0, 4 * m)
  };
  if (sim.wall) for (let c = 0; c < n; c++) if (sim.wall[c]) { out.zb[c] -= WALL; out.z0[c] -= WALL; }
  postMessage(out, [out.zb.buffer, out.z0.buffer, out.h.buffer, out.speed.buffer, out.theta.buffer, out.bank.buffer,
    out.veg.buffer, out.struct.buffer, out.everWet.buffer, out.parcels.buffer, out.tracers.buffer]);
  sent = performance.now(); cost = sent - begin;
}

onmessage = ({ data }) => {
  switch (data.type) {
    case 'init':
      session = data.session;
      sim = new RiverSim(data.scene, data.params);
      for (const op of data.ops) sim.apply(op);
      running = false;
      // Fill the channel first, so that the river is there before PLAY.
      for (let k = 0, t = performance.now(); k < (data.scene.type === 'reach' ? 120 : 0) && performance.now() - t < 1500; k++) sim.step();
      frame();
      break;
    case 'params': if (sim) sim.setParams(data.params); break;
    case 'op': if (sim) { sim.apply(data.op); if (!running) frame(); } break;
    case 'run': running = data.on; if (running) queue(); break;
    case 'every': every = data.value; nextFrame = sim ? sim.time : 0; break;
    case 'effort': effort = data.value; break;
    case 'drawn': waiting = false; break;
  }
};
