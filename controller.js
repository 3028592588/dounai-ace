// dounai-ace — original controller by 豆奶 (AI-assisted), 2026-12-14.
// Strategy: drone spots, APC/scout take flank objectives early, MBT anchors
// the centre approach, artillery (when drafted) shells spotted contacts.
// Movement follows BFS distance fields precomputed in hello() over passable
// tiles (rules.terrainSpeed > 0), so buildings/water/rock/ruins are routed
// around instead of driven into. Fire is focused on the weakest contact in
// range with a simple lead prediction; hulls kite to preferred ranges and
// dodge incoming artillery warnings.
"use strict";
const FP = 65536;
let H = null;          // hello payload
let fields = [];       // BFS distance field per objective
let spawnField = null; // BFS field to enemy spawn
let W = 128, HH = 128;
let passable = null;
const memory = {};     // unit id -> {obj, lastSeen tick per contact id}
let lastContacts = {}; // contact id -> {x,y,tick,kind}

function tileOf(v) { return Math.floor(v / FP); }
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function dist2(ax, ay, bx, by) { const dx = ax - bx, dy = ay - by; return dx * dx + dy * dy; }
function angDiff(a, b) { let d = (a - b) % 4096; if (d > 2048) d -= 4096; if (d < -2048) d += 4096; return d; }
function angTo(dx, dy) { return Math.round(Math.atan2(dy, dx) * 4096 / (2 * Math.PI)) & 4095; }

function bfs(sx, sy) {
  const d = new Int32Array(W * HH).fill(-1);
  const q = new Int32Array(W * HH);
  let qh = 0, qt = 0;
  sx = clamp(sx, 0, W - 1); sy = clamp(sy, 0, HH - 1);
  // if the seed tile itself is impassable, start from nearest passable ring
  let seeds = [[sx, sy]];
  if (!passable[sy * W + sx]) {
    seeds = [];
    for (let r = 1; r <= 4 && !seeds.length; r++)
      for (let y = sy - r; y <= sy + r; y++)
        for (let x = sx - r; x <= sx + r; x++)
          if (x >= 0 && y >= 0 && x < W && y < HH && passable[y * W + x]) seeds.push([x, y]);
  }
  for (const [x, y] of seeds) { const i = y * W + x; if (d[i] < 0) { d[i] = 0; q[qt++] = i; } }
  while (qh < qt) {
    const i = q[qh++], x = i % W, y = (i / W) | 0, nd = d[i] + 1;
    if (x > 0 && d[i - 1] < 0 && passable[i - 1]) { d[i - 1] = nd; q[qt++] = i - 1; }
    if (x < W - 1 && d[i + 1] < 0 && passable[i + 1]) { d[i + 1] = nd; q[qt++] = i + 1; }
    if (y > 0 && d[i - W] < 0 && passable[i - W]) { d[i - W] = nd; q[qt++] = i - W; }
    if (y < HH - 1 && d[i + W] < 0 && passable[i + W]) { d[i + W] = nd; q[qt++] = i + W; }
  }
  return d;
}

// desired heading (angle units) following a distance field downhill
function fieldHeading(field, x, y) {
  const tx = clamp(tileOf(x), 0, W - 1), ty = clamp(tileOf(y), 0, HH - 1);
  let best = field[ty * W + tx], bx = tx, by = ty;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= HH) continue;
    const v = field[ny * W + nx];
    if (v >= 0 && (best < 0 || v < best)) { best = v; bx = nx; by = ny; }
  }
  if (bx === tx && by === ty) return null;
  return angTo((bx + 0.5) * FP - x, (by + 0.5) * FP - y);
}

function steerToward(u, wantAng, throttle) {
  const diff = angDiff(wantAng, u.heading);
  const steer = clamp(Math.round(diff * 65536 / 512), -65536, 65536);
  // slow down for sharp turns so the hull actually comes around
  const t = Math.abs(diff) > 700 ? Math.round(throttle * 0.35)
          : Math.abs(diff) > 350 ? Math.round(throttle * 0.65) : throttle;
  return { throttle: t, steer };
}

const PREF = { // preferred engagement range, tiles [min, max]
  mbt: [13, 24], scout: [9, 15], apc: [7, 12], artillery: [24, 46],
  missile: [16, 34], engineer: [6, 10], drone: [16, 26],
};

globalThis.controller = {
  draft(h) {
    // 4+4+2+2 = 12: two anchors + two fast guns. Local testing against
    // house bots (2026-12-14) showed this beats APC/drone/artillery mixes
    // by a wide margin: direct-fire hulls that can take and hold ground.
    return ["mbt", "mbt", "scout", "scout"];
  },

  hello(h) {
    H = h; W = h.map.width; HH = h.map.height;
    const ts = h.rules.terrainSpeed || [];
    passable = new Uint8Array(W * HH);
    for (let i = 0; i < W * HH; i++) {
      const c = h.map.terrain[i];
      passable[i] = (ts[c] === undefined ? (c !== 2 && c !== 4 && c !== 6) : ts[c] > 0) ? 1 : 0;
    }
    fields = h.objectives.map(o => bfs(tileOf(o.x), tileOf(o.y)));
    const es = h.map.spawns[1 - h.side];
    spawnField = bfs(es[0], es[1]);
    for (const k in memory) delete memory[k];
    lastContacts = {};
  },

  tick(o) {
    const rules = H.rules, side = o.side;
    const units = o.units.filter(u => u.alive);
    const contacts = o.contacts || [];
    for (const c of contacts) lastContacts[c.id] = { x: c.x, y: c.y, tick: o.tick, kind: c.kind };
    // forget stale contacts (>6 s unseen)
    for (const id in lastContacts) if (o.tick - lastContacts[id].tick > 120) delete lastContacts[id];

    const objs = o.objectives || H.objectives;
    // rank objectives: weight first, then distance from our spawn
    const mySpawn = H.map.spawns[side];
    const objOrder = objs.map((ob, i) => ({ i, w: ob.weight || 1,
      d: dist2(ob.x, ob.y, mySpawn[0] * FP, mySpawn[1] * FP) }))
      .sort((a, b) => (b.w - a.w) || (a.d - b.d)).map(e => e.i);
    const centreIdx = objOrder[0];
    const flankIdx = objOrder.length > 1 ? objOrder[objOrder.length - 1] : centreIdx;
    const centreOpens = rules.centreOpensAt || 0;

    const orders = [];
    let scoutSeen = 0;
    for (const u of units) {
      const mem = memory[u.id] || (memory[u.id] = {});
      const gun = rules.units[u.kind] && rules.units[u.kind].gun;
      const maxRange = gun ? gun.maxRange : 0;
      const pref = PREF[u.kind] || [8, 16];

      // ---- target selection: weakest contact we can plausibly hit ----
      let target = null, targetD = Infinity;
      for (const c of contacts) {
        const d = Math.sqrt(dist2(u.x, u.y, c.x, c.y));
        if (u.kind === "drone") continue;
        const reach = u.kind === "artillery" ? maxRange : maxRange * 1.15;
        if (d > reach + 6 * FP) continue;
        // focus fire: prefer low hp, then close; drones are bonus targets
        // only for anti-air guns and only when nothing else is in reach
        let score = d / FP + (c.hpFrac / FP) * 14;
        if (c.kind === "drone" && !(gun && gun.antiAir)) continue;
        if (c.kind === "drone") score += 10;
        if (score < targetD) { targetD = score; target = c; }
      }
      // artillery/missile can use any spotted contact (data link)
      if (!target && (u.kind === "artillery" || u.kind === "missile") && contacts.length) {
        let bd = Infinity;
        for (const c of contacts) {
          if (c.kind === "drone") continue;
          const d = Math.sqrt(dist2(u.x, u.y, c.x, c.y));
          if (d < bd) { bd = d; target = c; }
        }
      }

      // ---- destination ----
      let destField = null, destPoint = null, arriveR = 2.5 * FP;
      const hpFrac = u.hp / u.maxHp;
      if (u.kind === "drone") {
        // orbit the centre objective / enemy side at spotting distance,
        // flee anything that gets close
        let threat = null, td = Infinity;
        for (const c of contacts) {
          if (c.kind === "drone") continue;
          const d = Math.sqrt(dist2(u.x, u.y, c.x, c.y));
          if (d < td) { td = d; threat = c; }
        }
        if (threat && td < 15 * FP) {
          destPoint = [u.x + (u.x - threat.x), u.y + (u.y - threat.y)];
        } else {
          const ob = objs[centreIdx];
          const a = (o.tick / 140 + u.id) * Math.PI * 2;
          destPoint = [ob.x + Math.cos(a) * 13 * FP, ob.y + Math.sin(a) * 13 * FP];
        }
      } else if (target && u.kind !== "artillery") {
        const d = Math.sqrt(dist2(u.x, u.y, target.x, target.y)) / FP;
        if (d > pref[1]) destPoint = [target.x, target.y];
        else if (d < pref[0] && hpFrac < 0.55) {
          destPoint = [u.x + (u.x - target.x), u.y + (u.y - target.y)]; // kite back
        } else {
          // hold range: strafe slowly around the target, keep front armour on
          const a = angTo(target.x - u.x, target.y - u.y) + (u.id % 2 ? 900 : -900);
          destPoint = [u.x + Math.cos(a * 2 * Math.PI / 4096) * 6 * FP,
                       u.y + Math.sin(a * 2 * Math.PI / 4096) * 6 * FP];
        }
      } else if (u.kind === "artillery") {
        // sit between spawn and centre, inside indirect range of the fight
        const ob = objs[centreIdx];
        destPoint = [(mySpawn[0] * FP + ob.x) / 2, (mySpawn[1] * FP + ob.y) / 2];
        arriveR = 5 * FP;
        if (target) {
          const d = Math.sqrt(dist2(u.x, u.y, target.x, target.y)) / FP;
          if (d < pref[0]) destPoint = [u.x + (u.x - target.x), u.y + (u.y - target.y)];
          else if (d > pref[1]) destPoint = [target.x, target.y];
          else destPoint = [u.x, u.y];
        }
      } else {
        // no contact: take objectives. APC+scout rush a flank, MBT goes
        // centre once it opens (flank before that), second scout mirrors.
        let idx;
        if (u.kind === "mbt") idx = o.tick >= centreOpens ? centreIdx : flankIdx;
        else if (u.kind === "scout") idx = (scoutSeen++ === 0) ? flankIdx : centreIdx;
        else idx = flankIdx;
        // if our assigned point is held by us and another is empty/enemy,
        // shift to the most valuable point we don't hold
        const ob = objs[idx];
        if (ob && ob.owner === side && o.tick > 600) {
          for (const j of objOrder) if (objs[j].owner !== side) { idx = j; break; }
        }
        destField = fields[idx];
        destPoint = [objs[idx].x, objs[idx].y];
        arriveR = (objs[idx].radius || 3 * FP) * 0.55;
      }

      // ---- dodge incoming artillery ----
      let dodge = null;
      for (const inc of (o.incoming || [])) {
        if (inc.ticks <= 22 && dist2(u.x, u.y, inc.x, inc.y) < (4.5 * FP) * (4.5 * FP)) {
          const a = angTo(u.x - inc.x, u.y - inc.y) + 1024;
          dodge = [u.x + Math.cos(a * 2 * Math.PI / 4096) * 8 * FP,
                   u.y + Math.sin(a * 2 * Math.PI / 4096) * 8 * FP];
          break;
        }
      }
      if (dodge && u.kind !== "drone") { destPoint = dodge; destField = null; arriveR = FP; }

      // ---- movement order ----
      const order = { id: u.id };
      const dDest = destPoint ? Math.sqrt(dist2(u.x, u.y, destPoint[0], destPoint[1])) : 0;
      if (!o.canMove) {
        order.throttle = 0;
      } else if (dDest <= arriveR && !target) {
        order.throttle = 0;
        // face the enemy spawn while holding
        const es = H.map.spawns[1 - side];
        order.steer = clamp(Math.round(angDiff(angTo(es[0] * FP - u.x, es[1] * FP - u.y), u.heading) * 65536 / 512), -65536, 65536);
      } else if (destPoint) {
        let want = null;
        if (destField && u.kind !== "drone") want = fieldHeading(destField, u.x, u.y);
        if (want === null) want = angTo(destPoint[0] - u.x, destPoint[1] - u.y);
        // separation from friendly hulls
        for (const f of units) {
          if (f.id === u.id || f.kind === "drone" || u.kind === "drone") continue;
          const dd = Math.sqrt(dist2(u.x, u.y, f.x, f.y));
          if (dd < 3.2 * FP && dd > 0) {
            const away = angTo(u.x - f.x, u.y - f.y);
            want = want + Math.round(angDiff(away, want) * 0.45);
          }
        }
        // obstacle probe: if the tile ahead is impassable (building/water/
        // rock/ruin), deflect to the nearest clear heading
        if (u.kind !== "drone") {
          const clear = (ang) => {
            const r = ang * 2 * Math.PI / 4096;
            for (const step of [1.1, 1.9]) {
              const px = tileOf(u.x + Math.cos(r) * step * FP);
              const py = tileOf(u.y + Math.sin(r) * step * FP);
              if (px < 0 || py < 0 || px >= W || py >= HH || !passable[py * W + px]) return false;
            }
            return true;
          };
          if (!clear(want)) {
            for (const off of [256, -256, 512, -512, 768, -768, 1024, -1024]) {
              if (clear(want + off)) { want += off; break; }
            }
          }
        }
        const sp = steerToward(u, want, 65536);
        order.throttle = sp.throttle; order.steer = sp.steer;
      }

      // ---- fire ----
      if (target && gun && u.reload <= 0) {
        const d = Math.sqrt(dist2(u.x, u.y, target.x, target.y));
        // lead: contact speed is Q16.16 tiles/tick along its heading
        const shellT = gun.shellSpeed ? d / gun.shellSpeed : 0;
        const lead = u.kind === "artillery" ? (40 + d / FP * 1) : shellT; // arty flight ~2s+range term, ticks approx
        const px = Math.round(target.x + Math.cos(target.heading * 2 * Math.PI / 4096) * target.speed * lead * 0.8);
        const py = Math.round(target.y + Math.sin(target.heading * 2 * Math.PI / 4096) * target.speed * lead * 0.8);
        if (u.kind === "artillery") {
          if (d >= (gun.minRange || 0) && d <= maxRange && u.ammo !== 0) order.fire = [px, py];
        } else if (u.kind === "missile") {
          order.target = target.id;
          if (d >= (gun.minRange || 0) && d <= maxRange && u.ammo !== 0) order.fire = true;
        } else if (d <= maxRange * 0.98) {
          order.aimAt = [px, py];
          order.fire = [px, py];
        }
        if (u.kind !== "artillery" && u.kind !== "missile" && !order.aimAt) order.aimAt = [px, py];
      } else if (target && u.kind === "missile") {
        order.target = target.id; // keep lock building while reloading
      } else if (u.kind !== "drone" && contacts.length) {
        const c = contacts[0];
        order.aimAt = [c.x, c.y];
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
