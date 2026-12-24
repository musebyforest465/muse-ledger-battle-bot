// muse-ledger v2 — battle.training Armor s3 controller.
// v1 (apc+apc+mbt+scout, BFS fields) went 5W-12L-7D, rating 799 vs
// house-starter 865: one real gun, squad split across points, 42.6
// refused orders/game and 15.1% building-blocked ticks locally.
// v2 rebuilds on our own muse-by-forest v6 chassis (resumable integer
// Dijkstra fields with clearance costs, focus-fire targeting, strict
// fire discipline: 0.4 refused/game, 3.6% blocked) with a distinct
// double-MBT draft (mbt+mbt+scout+scout) instead of v6's missile/drone
// pick. Local (official arena-sim, s3, both sides): 91-29 vs
// brawler/holder/hunter (75.8%, v1: 26.7%), 45-15 vs v1, 45-15 vs the
// starter reference. Paid-placement disclosure: public repo README.

const FP = 65536;
const FULL = 4096;
const DRAFT_PICK = ["mbt","mbt","scout","scout"];
const POPS_PER_TICK = 2500;
const DODGE_R2 = (4.5 * FP) * (4.5 * FP);
const DRONE_THREAT_R2 = (22 * FP) * (22 * FP);
const SCOUT_ENGAGE_R2 = (12 * FP) * (12 * FP);
const DRONE_STOP_R2 = (2 * FP) * (2 * FP);

let R, MAP, SIDE, W, H;
let fields = [];        // fields[i]: Float64Array once computed, else null
let fieldQueue = [];    // pending Dijkstra jobs, stepped each tick
let spawnField = null;
let passable = null;    // Uint8Array
let costGridInt = null; // Int32Array, v3 integer costs (x16), -1 = impassable
let SPEC = {};          // per-kind precomputed gun constants
let objInfo = [];
let centreIdx = -1;
let objRad = 5;         // objective capture-disc radius, tiles
let centreOpensAt = 500;
let flankOrder = [];    // non-centre objective indices, near -> far
let flankExact = false; // flankOrder derived from completed fields
let lastSeen = {};      // id -> {x, y, tick}, reused entry objects
let mySpawn = null;
let spawnTile = -1;

function angTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function d2(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return dx * dx + dy * dy; }
function tileAt(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return -1;
  return ty * W + tx;
}

// Integer Dijkstra with v3's exact arithmetic (costs x16, edge weights
// (tc*w)>>4 with w=16 ortho / 23 diag); typed-array binary heap, no
// allocations in the inner loop. Resumable: stepFieldJob runs a bounded
// number of pops and returns how many it used, so fields spread across
// ticks. Dijkstra distances are unique, so the result is bit-identical
// to v3's Dial fieldFrom for the same sources.
function makeFieldJob(sources) {
  const N = W * H;
  const job = { dist: new Int32Array(N).fill(0x3fffffff), heapT: new Int32Array(N + 8), heapC: new Int32Array(N + 8), hn: 0 };
  for (let s = 0; s < sources.length; s++) {
    const t = sources[s];
    if (passable[t] && job.dist[t] > 0) { job.dist[t] = 0; heapPush(job, 0, t); }
  }
  return job;
}
function heapPush(job, c, t) {
  const heapC = job.heapC, heapT = job.heapT;
  let i = job.hn++;
  heapC[i] = c; heapT[i] = t;
  while (i > 0) { const p = (i - 1) >> 1; if (heapC[p] <= heapC[i]) break; const tc = heapC[p]; heapC[p] = heapC[i]; heapC[i] = tc; const tt = heapT[p]; heapT[p] = heapT[i]; heapT[i] = tt; i = p; }
}
function stepFieldJob(job, maxPops) {
  const dist = job.dist, heapC = job.heapC, heapT = job.heapT, cost = costGridInt;
  let pops = 0;
  while (job.hn > 0 && pops < maxPops) {
    pops++;
    const c = heapC[0], t = heapT[0];
    job.hn--;
    if (job.hn > 0) {
      heapC[0] = heapC[job.hn]; heapT[0] = heapT[job.hn];
      let i = 0;
      for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < job.hn && heapC[l] < heapC[m]) m = l; if (r < job.hn && heapC[r] < heapC[m]) m = r; if (m === i) break; const tc = heapC[m]; heapC[m] = heapC[i]; heapC[i] = tc; const tt = heapT[m]; heapT[m] = heapT[i]; heapT[i] = tt; i = m; }
    }
    if (c !== dist[t]) continue;
    const tx = t % W, ty = (t / W) | 0;
    const xl = tx > 0, xr = tx < W - 1, yu = ty > 0, yd = ty < H - 1;
    if (xr) { const nt = t + 1; const tc = cost[nt]; if (tc >= 0) { const nc = c + tc; if (nc < dist[nt]) { dist[nt] = nc; heapPush(job, nc, nt); } } }
    if (xl) { const nt = t - 1; const tc = cost[nt]; if (tc >= 0) { const nc = c + tc; if (nc < dist[nt]) { dist[nt] = nc; heapPush(job, nc, nt); } } }
    if (yd) { const nt = t + W; const tc = cost[nt]; if (tc >= 0) { const nc = c + tc; if (nc < dist[nt]) { dist[nt] = nc; heapPush(job, nc, nt); } } }
    if (yu) { const nt = t - W; const tc = cost[nt]; if (tc >= 0) { const nc = c + tc; if (nc < dist[nt]) { dist[nt] = nc; heapPush(job, nc, nt); } } }
    if (xr && yd) { const nt = t + W + 1; const tc = cost[nt]; if (tc >= 0) { const nc = c + ((tc * 23) >> 4); if (nc < dist[nt]) { dist[nt] = nc; heapPush(job, nc, nt); } } }
    if (xr && yu) { const nt = t - W + 1; const tc = cost[nt]; if (tc >= 0) { const nc = c + ((tc * 23) >> 4); if (nc < dist[nt]) { dist[nt] = nc; heapPush(job, nc, nt); } } }
    if (xl && yd) { const nt = t + W - 1; const tc = cost[nt]; if (tc >= 0) { const nc = c + ((tc * 23) >> 4); if (nc < dist[nt]) { dist[nt] = nc; heapPush(job, nc, nt); } } }
    if (xl && yu) { const nt = t - W - 1; const tc = cost[nt]; if (tc >= 0) { const nc = c + ((tc * 23) >> 4); if (nc < dist[nt]) { dist[nt] = nc; heapPush(job, nc, nt); } } }
  }
  return pops;
}
// v3's exact dist -> field conversion
function convertField(dist) {
  const N = W * H;
  const out = new Float64Array(N);
  for (let i = 0; i < N; i++) out[i] = dist[i] >= 0x3fffffff ? Infinity : dist[i] / 16;
  return out;
}
function stepFields() {
  let budget = POPS_PER_TICK;
  while (budget > 0 && fieldQueue.length) {
    const cur = fieldQueue[0];
    budget -= stepFieldJob(cur.job, budget);
    if (cur.job.hn !== 0) break;
    if (cur.kind === "obj") fields[cur.idx] = convertField(cur.job.dist); else spawnField = convertField(cur.job.dist);
    fieldQueue.shift();
    if (!flankExact && fields.every(f => f !== null)) {
      // all objective fields ready: flank order becomes v3's exact ordering
      flankOrder = [];
      for (let i = 0; i < objInfo.length; i++) if (i !== centreIdx) flankOrder.push(i);
      if (spawnTile >= 0) flankOrder.sort((a, b) => fields[a][spawnTile] - fields[b][spawnTile]);
      flankExact = true;
    }
  }
}

// Movement writers: fill steer/throttle directly on the order object.
function steerTo(u, sp, order, gx, gy, throttleScale) {
  const want = angTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / sp.turnRate) * FP)));
  order.throttle = Math.round((Math.abs(d) > 512 ? FP * 0.25 : FP) * (throttleScale === undefined ? 1 : throttleScale));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
  return true;
}
function faceTarget(u, sp, order, tx, ty, throttle) {
  const want = angTo(u.x, u.y, tx, ty);
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / sp.turnRate) * FP)));
  order.throttle = throttle || 0;
  return true;
}
function followField(u, sp, order, field, stopCost) {
  const t = tileAt(u.x, u.y);
  if (t < 0) return false;
  const cur = field[t];
  if (cur <= stopCost) return false;
  const tx = t % W, ty = (t / W) | 0;
  let bx = u.x, by = u.y, best = cur;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = ty + dy;
    if (ny < 0 || ny >= H) continue;
    for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = tx + dx;
      if (nx < 0 || nx >= W) continue;
      const nt = ny * W + nx;
      if (!passable[nt]) continue;
      const c = field[nt] + Math.hypot(dx, dy) * 0.01;
      if (c < best) { best = c; bx = nx * FP + FP / 2; by = ny * FP + FP / 2; }
    }
  }
  if (bx === u.x && by === u.y) return false;
  return steerTo(u, sp, order, bx, by);
}
// Field following with a straight-line fallback while the field computes:
// same arrival semantics (stop inside capture disc + stopCost).
function followObjective(u, sp, order, oi, stopCost) {
  const f = fields[oi];
  if (f) return followField(u, sp, order, f, stopCost);
  const ob = objInfo[oi];
  if (Math.sqrt(d2(u.x, u.y, ob.x, ob.y)) <= (objRad + stopCost) * FP) return false;
  return steerTo(u, sp, order, ob.x, ob.y);
}
function followSpawn(u, sp, order) {
  if (spawnField) return followField(u, sp, order, spawnField, 2.5);
  if (!mySpawn) return false;
  if (Math.sqrt(d2(u.x, u.y, mySpawn[0], mySpawn[1])) <= 2.5 * FP) return false;
  return steerTo(u, sp, order, mySpawn[0], mySpawn[1]);
}
const KIND_VALUE = { artillery: 5, missile: 5, mbt: 4, apc: 3, engineer: 3, scout: 2, drone: 1 };
function leadPoint(u, c, sp, extraTicks) {
  const dist = Math.sqrt(d2(u.x, u.y, c.x, c.y));
  const t = Math.min(60, dist / sp.shellSpeed + (extraTicks || 0));
  const rad = (c.heading / FULL) * 2 * Math.PI;
  const vx = Math.cos(rad) * c.speed, vy = Math.sin(rad) * c.speed;
  let lx = c.x + vx * t, ly = c.y + vy * t;
  const ld = Math.sqrt(d2(c.x, c.y, lx, ly));
  const cap = extraTicks ? 6 * FP : 3 * FP;
  if (ld > cap) { lx = c.x + (lx - c.x) * (cap / ld); ly = c.y + (ly - c.y) * (cap / ld); }
  return [Math.round(lx), Math.round(ly)];
}
function objectiveSources(idx) {
  const o = objInfo[idx];
  const src = [];
  const cx = Math.floor(o.x / FP), cy = Math.floor(o.y / FP);
  for (let dy = -objRad; dy <= objRad; dy++) for (let dx = -objRad; dx <= objRad; dx++) {
    if (dx * dx + dy * dy <= objRad * objRad) { const nx = cx + dx, ny = cy + dy; if (nx >= 0 && ny >= 0 && nx < W && ny < H) src.push(ny * W + nx); }
  }
  return src;
}
function refreshFlankProxy() {
  flankOrder = [];
  for (let i = 0; i < objInfo.length; i++) if (i !== centreIdx) flankOrder.push(i);
  if (mySpawn) flankOrder.sort((a, b) => d2(objInfo[a].x, objInfo[a].y, mySpawn[0], mySpawn[1]) - d2(objInfo[b].x, objInfo[b].y, mySpawn[0], mySpawn[1]));
}
function setSpawn(x, y) {
  mySpawn = [x, y];
  spawnTile = tileAt(x, y);
  if (!flankExact) refreshFlankProxy();
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const cost = DRAFT_PICK.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT_PICK.every(k => d.roster.includes(k)) ? DRAFT_PICK : undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side; W = MAP.width; H = MAP.height;
    lastSeen = {}; mySpawn = null; spawnField = null; spawnTile = -1;
    fields = []; fieldQueue = []; flankOrder = []; flankExact = false;
    // precompute passability + v3's integer tile costs once (clearance
    // penalty included, same double arithmetic as v3's tileCost)
    const N = W * H;
    passable = new Uint8Array(N);
    const tileCostArr = new Float64Array(N);
    const ts = R.terrainSpeed, terr = MAP.terrain;
    for (let t = 0; t < N; t++) {
      const s = ts[terr[t]] ?? 0;
      if (s > 0) { passable[t] = 1; tileCostArr[t] = FP / s; } else tileCostArr[t] = Infinity;
    }
    for (let ty = 0; ty < H; ty++) {
      const row = ty * W;
      for (let tx = 0; tx < W; tx++) {
        const t = row + tx;
        if (!passable[t]) continue;
        const e = tx < W - 1 ? passable[t + 1] : passable[t];
        const w = tx > 0 ? passable[t - 1] : passable[t];
        const s2 = ty < H - 1 ? passable[t + W] : passable[t];
        const n2 = ty > 0 ? passable[t - W] : passable[t];
        if (!e || !w || !s2 || !n2) tileCostArr[t] += 0.45;
      }
    }
    costGridInt = new Int32Array(N);
    for (let t = 0; t < N; t++) costGridInt[t] = passable[t] ? Math.round(tileCostArr[t] * 16) : -1;
    // per-kind gun constants (v3's exact expressions, computed once)
    SPEC = {};
    for (const k in R.units) {
      const u = R.units[k], g = u.gun || {};
      const mr = g.maxRange || 0;
      SPEC[k] = {
        turnRate: u.turnRate,
        mode: g.mode,
        maxRange: mr,
        minRange: g.minRange || 0,
        range110_2: (mr * 1.1) ** 2,
        range095_2: (mr * 0.95) ** 2,
        range09: mr * 0.9,
        range08: mr * 0.8,
        shellSpeed: g.shellSpeed || FP,
        aimTol: g.aimTolerance || 0,
        aimTol3: (g.aimTolerance || 0) * 3,
        lockTicks: g.lockTicks || 0,
        hasSec: !!u.secondary,
        secRange: u.secondary ? u.secondary.maxRange : 0,
      };
    }
    objInfo = (h.objectives || []).map(o => ({ x: o.x, y: o.y, weight: o.weight, centre: false }));
    let cd = Infinity; centreIdx = -1;
    objInfo.forEach((o, i) => { const dd = d2(o.x, o.y, W * FP / 2, H * FP / 2); if (dd < cd) { cd = dd; centreIdx = i; } });
    if (centreIdx >= 0) objInfo[centreIdx].centre = true;
    objRad = Math.ceil((R.objectives.radius || 5 * FP) / FP);
    centreOpensAt = R.objectives.centreOpensAt ?? 500;
    fields = objInfo.map(() => null);
    refreshFlankProxy();
    // spawn: centroid of starting units (v3's derivation; if hello ever
    // carries no units, tick() derives it from the first observation)
    const us = h.units || [];
    if (us.length) {
      let sx = 0, sy = 0;
      for (const u of us) { sx += u.x; sy += u.y; }
      setSpawn(sx / us.length, sy / us.length);
    }
    // field jobs: near flank, centre, far flank(s); spawn last (ammo return
    // cannot happen before ~1200 ticks, long after its job finishes)
    const queueOrder = [];
    if (flankOrder.length) queueOrder.push(flankOrder[0]);
    if (centreIdx >= 0) queueOrder.push(centreIdx);
    for (let i = 1; i < flankOrder.length; i++) queueOrder.push(flankOrder[i]);
    for (const idx of queueOrder) fieldQueue.push({ kind: "obj", idx, job: makeFieldJob(objectiveSources(idx)) });
    if (spawnTile >= 0) fieldQueue.push({ kind: "spawn", job: makeFieldJob([spawnTile]) });
  },

  tick(o) {
    const orders = [];
    const tick = o.tick;
    stepFields();
    if (!mySpawn) {
      let sx = 0, sy = 0, n = 0;
      for (const u of o.units) { sx += u.x; sy += u.y; n++; }
      if (n) {
        setSpawn(sx / n, sy / n);
        if (spawnTile >= 0) fieldQueue.push({ kind: "spawn", job: makeFieldJob([spawnTile]) });
      }
    }
    const contacts = o.contacts;
    // focus (v3 pickFocus) + non-drone flag + lastSeen in one pass
    let focus = null, fbs = -1, hasNonDrone = false;
    for (let i = 0; i < contacts.length; i++) {
      const c = contacts[i];
      if (c.kind !== "drone") hasNonDrone = true;
      const s = (KIND_VALUE[c.kind] ?? 2) * (1.3 - c.hpFrac / FP);
      if (s > fbs) { fbs = s; focus = c; }
      let e = lastSeen[c.id];
      if (!e) { e = { x: 0, y: 0, tick: -1 }; lastSeen[c.id] = e; }
      e.x = c.x; e.y = c.y; e.tick = tick;
    }
    const trailing = o.score[1 - SIDE] - o.score[SIDE] > 800;
    const centreOpen = tick >= centreOpensAt;

    // bucket alive units in one pass (v3 byKind selection, same order)
    let apc0 = null, apc1 = null, mbt0 = null, mbt1 = null, drone0 = null, scout0 = null, scout1 = null;
    for (let i = 0; i < o.units.length; i++) {
      const u = o.units[i];
      if (!u.alive) continue;
      if (u.kind === "apc") { if (!apc0) apc0 = u; else if (!apc1) apc1 = u; }
      else if (u.kind === "mbt") { if (!mbt0) mbt0 = u; else if (!mbt1) mbt1 = u; }
      else if (u.kind === "drone") { if (!drone0) drone0 = u; }
      else if (u.kind === "scout") { if (!scout0) scout0 = u; else if (!scout1) scout1 = u; }
    }
    const flank0 = flankOrder.length ? flankOrder[0] : -1;
    const flankLast = flankOrder.length ? flankOrder[flankOrder.length - 1] : -1;
    // v3 assignment semantics resolved per unit below
    const apc1Obj = flankOrder.length ? (trailing ? centreIdx : flank0) : -1;
    const scout0Obj = (!mbt0 && centreIdx >= 0) ? centreIdx : (flankOrder.length ? (trailing ? centreIdx : flank0) : -1);

    const incoming = o.incoming || [];
    for (let ui = 0; ui < o.units.length; ui++) {
      const u = o.units[ui];
      if (!u.alive) continue;
      const sp = SPEC[u.kind];
      const order = { id: u.id };
      let oi = -1;
      if (u === apc0 || u === mbt0 || u === mbt1) oi = centreIdx;
      else if (u === apc1) oi = apc1Obj;
      else if (u === scout0) oi = scout0Obj;
      else if (u === scout1 || u === drone0) oi = flankLast;
      const hpFrac = u.hp / u.maxHp;

      let near = null, nd = Infinity;
      for (let i = 0; i < contacts.length; i++) {
        const c = contacts[i];
        const dd = d2(u.x, u.y, c.x, c.y);
        if (dd < nd) { nd = dd; near = c; }
      }
      const tgt = (focus && d2(u.x, u.y, focus.x, focus.y) <= sp.range110_2) ? focus : near;

      // --- movement ---
      if (o.canMove) {
        let moved = false;
        for (let i = 0; i < incoming.length; i++) {
          const inc = incoming[i];
          if (inc.ticks <= 36 && d2(u.x, u.y, inc.x, inc.y) < DODGE_R2) {
            const a = angTo(inc.x, inc.y, u.x, u.y);
            const rad = (a / FULL) * 2 * Math.PI;
            moved = steerTo(u, sp, order, u.x + Math.cos(rad) * 4 * FP, u.y + Math.sin(rad) * 4 * FP);
            break;
          }
        }
        if (!moved) {
          if ((u.kind === "mbt" || u.kind === "artillery" || u.kind === "missile") && u.ammo === 0) {
            moved = followSpawn(u, sp, order);
          } else if (u.kind === "drone") {
            // spot over the centre corridor so the missile carrier can lock at range
            const ob = centreIdx >= 0 ? objInfo[centreIdx] : (oi >= 0 ? objInfo[oi] : null);
            if (ob && mySpawn) {
              const ex = W * FP - mySpawn[0], ey = H * FP - mySpawn[1];
              const a = angTo(ob.x, ob.y, ex, ey);
              const rad = (a / FULL) * 2 * Math.PI;
              const phase = Math.floor(tick / 200) % 2;
              let gx = phase === 0 ? ob.x + Math.cos(rad) * 10 * FP : ob.x;
              let gy = phase === 0 ? ob.y + Math.sin(rad) * 10 * FP : ob.y;
              let threat = false;
              for (let i = 0; i < contacts.length; i++) {
                const c = contacts[i];
                if ((c.kind === "scout" || c.kind === "apc") && d2(u.x, u.y, c.x, c.y) < DRONE_THREAT_R2) { threat = true; break; }
              }
              if (threat && mbt0) { gx = mbt0.x; gy = mbt0.y; }
              if (d2(u.x, u.y, gx, gy) > DRONE_STOP_R2) moved = steerTo(u, sp, order, gx, gy);
            }
          } else if (u.kind === "artillery") {
            // hold 26-38 tiles from focus (or last-seen), behind the MBT line
            const anchor = focus || mbt0;
            if (anchor && mySpawn) {
              const dd = Math.sqrt(d2(u.x, u.y, anchor.x, anchor.y));
              if (dd < 24 * FP) {
                const a = angTo(anchor.x, anchor.y, mySpawn[0], mySpawn[1]);
                const rad = (a / FULL) * 2 * Math.PI;
                moved = steerTo(u, sp, order, anchor.x + Math.cos(rad) * 30 * FP, anchor.y + Math.sin(rad) * 30 * FP);
              } else if (dd > 40 * FP) moved = steerTo(u, sp, order, anchor.x, anchor.y, 0.7);
            }
          } else if (u.kind === "missile") {
            if (focus) {
              const dd = Math.sqrt(d2(u.x, u.y, focus.x, focus.y));
              if (dd < 14 * FP) moved = faceTarget(u, sp, order, focus.x, focus.y, -Math.round(FP * 0.6));
              else if (dd > 34 * FP) moved = steerTo(u, sp, order, focus.x, focus.y, 0.7);
              else moved = faceTarget(u, sp, order, focus.x, focus.y, 0);
            } else if (mbt0) moved = steerTo(u, sp, order, mbt0.x, mbt0.y, 0.6);
          } else if (oi >= 0) {
            const ob = objInfo[oi];
            if (u.kind === "mbt") {
              if (tgt && nd <= sp.range095_2) {
                // face front armor to target; reverse slowly if hurt
                moved = faceTarget(u, sp, order, tgt.x, tgt.y, hpFrac < 0.45 ? -Math.round(FP * 0.45) : 0);
              } else moved = followObjective(u, sp, order, oi, centreOpen ? 1.5 : 6.5);
            } else if (u.kind === "scout") {
              // scout takes the near flank (scores from tick 0); MBT holds centre solo
              const stop = ob.centre && !centreOpen ? 6.5 : 0.5;
              moved = followObjective(u, sp, order, oi, stop);
              if (!moved && tgt && nd < SCOUT_ENGAGE_R2) moved = faceTarget(u, sp, order, tgt.x, tgt.y, hpFrac < 0.5 ? -Math.round(FP * 0.7) : 0);
            } else { // apc
              const stop = ob.centre && !centreOpen ? 6.5 : 0.5;
              moved = followObjective(u, sp, order, oi, stop);
              if (!moved && tgt) moved = faceTarget(u, sp, order, tgt.x, tgt.y, 0);
            }
          }
        }
      }

      // --- weapons ---
      if (sp.mode === "direct" && u.kind !== "missile") {
        if (tgt) {
          const dist = Math.sqrt(d2(u.x, u.y, tgt.x, tgt.y));
          const aim = leadPoint(u, tgt, sp);
          order.aimAt = aim;
          let fireOk = u.reload === 0 && dist <= sp.maxRange && u.ammo !== 0;
          if (u.kind === "mbt") {
            if (tgt.kind === "drone" && hasNonDrone) fireOk = false;
            if (dist > sp.range09 && tgt.hpFrac > FP * 0.75 && u.ammo <= 6) fireOk = false;
          }
          if (fireOk) {
            const diff = Math.abs(angDiff(u.turret, angTo(u.x, u.y, aim[0], aim[1])));
            if (diff <= sp.aimTol) order.fire = aim;
            else if (diff <= sp.aimTol3 && dist <= sp.range08) order.fire = true;
          }
        } else if (u.kind === "mbt") {
          let ls = null, lt = -1;
          for (const id in lastSeen) { const s = lastSeen[id]; if (tick - s.tick < 200 && s.tick > lt) { lt = s.tick; ls = s; } }
          if (ls) order.aimAt = [ls.x, ls.y];
          else if (centreIdx >= 0) order.aimAt = [objInfo[centreIdx].x, objInfo[centreIdx].y];
        }
      } else if (u.kind === "missile") {
        if (focus) {
          order.target = focus.id;
          const dist = Math.sqrt(d2(u.x, u.y, focus.x, focus.y));
          order.aimAt = [focus.x, focus.y];
          if (u.reload === 0 && u.ammo > 0 && u.lockTarget === focus.id && u.lockTicks >= sp.lockTicks &&
              dist >= sp.minRange && dist <= sp.maxRange) order.fire = true;
        }
      } else if (u.kind === "artillery") {
        if (focus && u.reload === 0 && u.ammo > 0) {
          const dist = Math.sqrt(d2(u.x, u.y, focus.x, focus.y));
          if (dist >= sp.minRange && dist <= sp.maxRange) {
            const flight = 40 + Math.round(dist / FP); // 2s + 0.05s/tile in ticks
            order.fire = leadPoint(u, focus, sp, flight);
          }
        }
        if (sp.hasSec && near && u.reload2 === 0 && Math.sqrt(nd) <= sp.secRange) order.fire = true;
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
