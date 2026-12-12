const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SOCIAL_FILE = path.join(DATA_DIR, "social.json");
const BAN_FILE = path.join(DATA_DIR, "bans.json");
const INVITE_COOLDOWN = 3000;
const SCORE_FILE = path.join(DATA_DIR, "scores.json");
const scores = new Map();
const seenKills = new Set();

const MODERATOR_URL =
  "https://raw.githubusercontent.com/achrozero-owner/callofzero-server/main/moderator.js";
const MOD_REFRESH_MS = 60000;
const TOUR_SLOTS = 25;
const TOUR_MOD_SLOTS = 3;
const TOUR_MIN = 2;

const players = new Map();
const rooms = new Map();
const pending = new Map();
const known = new Map();
const friends = new Map();
const friendReqs = new Map();
const bans = new Map();
const queue = [];

const GUNS = [
  { rate: 0.30, maxDmg: 150, range: 50 },
  { rate: 0.90, maxDmg: 220, range: 450 },
  { rate: 0.90, maxDmg: 220, range: 450 },
  { rate: 0.07, maxDmg: 45, range: 120 }
];

const MAX_SPEED = 24;
const MAX_VSPEED = 38;
const lowSet = new Set();
const LOW_FILE = path.join(DATA_DIR, "lowtex.json");

function loadLow() {
  try {
    JSON.parse(fs.readFileSync(LOW_FILE, "utf8")).forEach((n) => lowSet.add(n));
  } catch (e) {}
}

function saveLow() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LOW_FILE, JSON.stringify(Array.from(lowSet)));
  } catch (e) {}
}

loadLow();

function moveOk(prev, d, now) {
  if (!prev) return true;
  const dt = Math.max(0.05, (now - prev.t) / 1000);
  const dx = d.x - prev.x;
  const dz = d.z - prev.z;
  if (Math.sqrt(dx * dx + dz * dz) / dt > MAX_SPEED) return false;
  if (Math.abs((d.f || 0) - (prev.f || 0)) / dt > MAX_VSPEED) return false;
  return true;
}

function hitOk(a, t, dmg, now) {
  if (!a || !a.pos || !t || !t.pos) return false;
  const gun = Math.max(0, Math.min(3, Number(a.pos.gn) || 0));
  const G = GUNS[gun];
  if (!(dmg > 0) || dmg > G.maxDmg) return false;
  if (now - (a.lastHitAt || 0) < G.rate * 700) return false;

  const dx = t.pos.x - a.pos.x;
  const dz = t.pos.z - a.pos.z;
  const dist = Math.sqrt(dx * dx + dz * dz);

  if (dist > G.range + 8) return false;
  if (Math.abs((t.pos.f || 0) - (a.pos.f || 0)) > 45) return false;

  if (dist > 4) {
    let diff = Math.atan2(dx, dz) - (a.pos.yw || 0);
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    if (Math.abs(diff) > 0.9) return false;
  }

  a.lastHitAt = now;
  return true;
}

function addScore(name, pts) {
  const real = known.get(name.toLowerCase()) || name;
  scores.set(real, (scores.get(real) || 0) + pts);
  saveScores();
  return scores.get(real);
}

function leaderboardList() {
  const arr = [];
  scores.forEach((v, k) => arr.push({ n: k, s: v }));
  arr.sort((a, b) => b.s - a.s || a.n.localeCompare(b.n));
  return arr;
}

function settleMatch(r) {
  if (r.paid || !r.res || !r.host || !r.guest) return;

  const ra = r.res[r.host];
  const rb = r.res[r.guest];
  let winner = "";

  if (ra === true && rb !== true) winner = r.host;
  else if (rb === true && ra !== true) winner = r.guest;

  if (!winner) return;

  r.paid = true;
  sendTo(winner, {
    t: "scoreAdd",
    pts: 50,
    total: addScore(winner, 50),
    win: true
  });
}

const FFA_MAX = 12;
const ffa = [new Map(), new Map()];
const gHist = [];

function ffaCountMsg() {
  return { t: "ffaCount", a: ffa[0].size, b: ffa[1].size };
}

function ffaLeave(name) {
  for (let m = 0; m < 2; m++) {
    if (ffa[m].delete(name)) {
      ffa[m].forEach((v, n) => sendTo(n, { t: "fOut", n: name }));
    }
  }

  const p = players.get(name);
  if (p) {
    p.ffa = -1;
    p.active = false;
  }
}

setInterval(() => {
  for (let m = 0; m < 2; m++) {
    const room = ffa[m];
    if (room.size < 2) continue;

    const arr = [];

    room.forEach((v, n) => {
      if (!v.dead && v.pos && v.pos !== v.sent) {
        v.sent = v.pos;
        v.pos.n = n;
        arr.push(v.pos);
      }
    });

    if (arr.length === 0) continue;

    const msg = JSON.stringify({ t: "fSnap", p: arr });

    room.forEach((v, n) => {
      const q = players.get(n);
      if (q && q.ws.readyState === 1) q.ws.send(msg);
    });
  }
}, 100);

setInterval(() => {
  const now = Date.now();

  players.forEach((p) => {
    if (p.active && now - p.last > 12000) {
      try {
        p.ws.terminate();
      } catch (e) {}
    }
  });
}, 1000);

let modSet = new Set(["achrozero"]);

const tour = {
  isPublic: false,
  players: new Array(TOUR_SLOTS).fill(null),
  mods: new Array(TOUR_MOD_SLOTS).fill(null),
  ready: new Set(),
  started: false,
  match: null
};

function loadSocial() {
  try {
    const raw = JSON.parse(fs.readFileSync(SOCIAL_FILE, "utf8"));

    (raw.known || []).forEach((n) => known.set(n.toLowerCase(), n));

    Object.keys(raw.friends || {}).forEach((k) =>
      friends.set(k, new Set(raw.friends[k]))
    );

    Object.keys(raw.reqs || {}).forEach((k) =>
      friendReqs.set(k, new Set(raw.reqs[k]))
    );
  } catch (e) {}
}

function loadBans() {
  try {
    const raw = JSON.parse(fs.readFileSync(BAN_FILE, "utf8"));
    Object.keys(raw).forEach((k) => bans.set(k, raw[k]));
  } catch (e) {}
}

function loadScores() {
  try {
    const raw = JSON.parse(fs.readFileSync(SCORE_FILE, "utf8"));
    Object.keys(raw).forEach((k) => scores.set(k, raw[k]));
  } catch (e) {}
}

let scoreTimer = null;

function saveScores() {
  if (scoreTimer) return;

  scoreTimer = setTimeout(() => {
    scoreTimer = null;

    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });

      const o = {};
      scores.forEach((v, k) => {
        o[k] = v;
      });

      fs.writeFileSync(SCORE_FILE, JSON.stringify(o));
    } catch (e) {
      console.log("score save failed", e.message);
    }
  }, 2000);
}

function saveBans() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const o = {};
    bans.forEach((v, k) => {
      o[k] = v;
    });

    fs.writeFileSync(BAN_FILE, JSON.stringify(o));
  } catch (e) {
    console.log("ban save failed", e.message);
  }
}

let saveTimer = null;

function saveSocial() {
  if (saveTimer) return;

  saveTimer = setTimeout(() => {
    saveTimer = null;

    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });

      const out = {
        known: Array.from(known.values()),
        friends: {},
        reqs: {}
      };

      friends.forEach((v, k) => {
        out.friends[k] = Array.from(v);
      });

      friendReqs.forEach((v, k) => {
        out.reqs[k] = Array.from(v);
      });

      fs.writeFileSync(SOCIAL_FILE, JSON.stringify(out));
    } catch (e) {
      console.log("save failed", e.message);
    }
  }, 1500);
}

loadSocial();
loadBans();
loadScores();

const guard = (() => {
const fs = require("fs");
const path = require("path");
const https = require("https");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const ID_FILE = path.join(DATA_DIR, "idmap.json");
const UBAN_FILE = path.join(DATA_DIR, "uidbans.json");
const API_KEY = process.env.FIREBASE_API_KEY || "";
const MIN_VERSION = Number(process.env.MIN_VERSION || 0);
const SIGS = (process.env.APK_SIGS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

const GUNS = [
  { rate: 0.30, maxDmg: 150, range: 50 },
  { rate: 0.90, maxDmg: 220, range: 450 },
  { rate: 0.90, maxDmg: 220, range: 450 },
  { rate: 0.07, maxDmg: 45, range: 120 }
];
const MAX_SPEED = 24;
const MAX_VSPEED = 38;

const nameToUid = new Map();
const uidToName = new Map();
const uidBans = new Map();

function load() {
  try {
    const o = JSON.parse(fs.readFileSync(ID_FILE, "utf8"));
    Object.keys(o).forEach((k) => { nameToUid.set(k, o[k]); uidToName.set(o[k], k); });
  } catch (e) {}
  try {
    const o = JSON.parse(fs.readFileSync(UBAN_FILE, "utf8"));
    Object.keys(o).forEach((k) => uidBans.set(k, o[k]));
  } catch (e) {}
}

function save(file, map) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const o = {};
    map.forEach((v, k) => { o[k] = v; });
    fs.writeFileSync(file, JSON.stringify(o));
  } catch (e) {}
}
load();

function verifyToken(tok, cb) {
  let done = false;
  const fin = (v) => { if (!done) { done = true; cb(v); } };
  if (!API_KEY || !tok) { fin(null); return; }
  const data = JSON.stringify({ idToken: tok });
  const req = https.request({
    hostname: "identitytoolkit.googleapis.com",
    path: "/v1/accounts:lookup?key=" + encodeURIComponent(API_KEY),
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }
  }, (res) => {
    let b = "";
    res.on("data", (c) => (b += c));
    res.on("end", () => {
      try {
        const j = JSON.parse(b);
        fin(j.users && j.users[0] ? j.users[0].localId : null);
      } catch (e) { fin(null); }
    });
  });
  req.on("error", () => fin(null));
  req.setTimeout(5000, () => { req.destroy(); fin(null); });
  req.write(data);
  req.end();
}

function bind(name, uid) {
  const low = name.toLowerCase();
  const pu = nameToUid.get(low);
  const pn = uidToName.get(uid);
  if (pu && pu !== uid) return "name-taken";
  if (pn && pn !== low) return "uid-has-other-name";
  nameToUid.set(low, uid);
  uidToName.set(uid, low);
  save(ID_FILE, nameToUid);
  return "ok";
}

function banName(name, reason) {
  const uid = nameToUid.get(String(name).toLowerCase());
  if (uid) {
    uidBans.set(uid, reason || "Banned");
    save(UBAN_FILE, uidBans);
  }
}

function unbanName(name) {
  const uid = nameToUid.get(String(name).toLowerCase());
  if (uid && uidBans.delete(uid)) save(UBAN_FILE, uidBans);
}

function checkLogin(m, name, cb) {
  const v = Number(m.v) || 0;
  if (MIN_VERSION && v < MIN_VERSION) { cb({ ok: false, msg: "Please update the game" }); return; }
  let flags = Number(m.ig) || 0;
  const sg = String(m.sg || "").toLowerCase();
  if (SIGS.length && sg && SIGS.indexOf(sg) < 0) flags |= 64;
  verifyToken(String(m.tok || ""), (uid) => {
    if (!uid) { cb({ ok: true, verified: false, flags, trust: initTrust(false, flags) }); return; }
    if (uidBans.has(uid)) { cb({ ok: false, banned: true, reason: uidBans.get(uid), msg: "Banned" }); return; }
    if (bind(name, uid) !== "ok") { cb({ ok: false, msg: "Account name mismatch" }); return; }
    cb({ ok: true, verified: true, flags, uid, trust: initTrust(true, flags) });
  });
}

function initTrust(verified, flags) {
  let t = 100;
  if (!verified) t -= 30;
  if (flags & (1 | 2 | 64)) t -= 40;
  return t;
}

function trusted(p) {
  return !!(p && p.verified && p.trust >= 50);
}

function penalize(p, n) {
  p.trust = Math.max(0, (p.trust === undefined ? 100 : p.trust) - n);
}

function moveOk(prev, d, now) {
  if (!prev) return true;
  const dt = Math.max(0.05, (now - prev.t) / 1000);
  const dx = d.x - prev.x;
  const dz = d.z - prev.z;
  if (Math.sqrt(dx * dx + dz * dz) / dt > MAX_SPEED) return false;
  const df = d.f !== undefined ? Number(d.f) : Number(d.feet || 0);
  const pf = prev.f !== undefined ? Number(prev.f) : Number(prev.feet || 0);
  if (Math.abs(df - pf) / dt > MAX_VSPEED) return false;
  return true;
}

function hitOk(a, t, dmg, now) {
  if (!a || !a.pos || !t || !t.pos) return false;
  const gun = Math.max(0, Math.min(3, Number(a.pos.gn !== undefined ? a.pos.gn : a.pos.gun) || 0));
  const G = GUNS[gun];
  if (!(dmg > 0) || dmg > G.maxDmg) return false;
  if (now - (a.lastHitAt || 0) < G.rate * 700) return false;
  const dx = t.pos.x - a.pos.x;
  const dz = t.pos.z - a.pos.z;
  const dist = Math.sqrt(dx * dx + dz * dz);
  if (dist > G.range + 8) return false;
  if (Math.abs((t.pos.f || t.pos.feet || 0) - (a.pos.f || a.pos.feet || 0)) > 45) return false;
  let diff = 0;
  if (dist > 4) {
    diff = Math.atan2(dx, dz) - (a.pos.yw !== undefined ? a.pos.yw : (a.pos.yaw || 0));
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    if (Math.abs(diff) > 0.9) return false;
  }
  if (dist > 10 && Math.abs(diff) < 0.012) a.perfect = (a.perfect || 0) + 1;
  else a.perfect = 0;
  if (a.perfect >= 12 && a.owner) { penalize(a.owner, 25); a.perfect = 0; }
  a.lastHitAt = now;
  return true;
}

function relayOk(p, other, data, now) {
  if (!data || typeof data !== "object") return false;
  if (data.k === "pos") {
    const d = { x: Number(data.x), z: Number(data.z), f: Number(data.feet) || 0 };
    if (!isFinite(d.x) || !isFinite(d.z)) return false;
    if (!moveOk(p.mv, d, now)) return false;
    p.mv = { x: d.x, z: d.z, f: d.f, t: now };
    p.lastPos = { x: d.x, z: d.z, f: d.f, yw: Number(data.yaw) || 0, gn: Number(data.gun) || 0 };
    return true;
  }
  if (data.k === "hit") {
    const A = { pos: p.lastPos, lastHitAt: p.lastHitAt || 0, owner: p, perfect: p.perfect || 0 };
    const ok = hitOk(A, { pos: other && other.lastPos }, Number(data.dmg) || 0, now);
    p.lastHitAt = A.lastHitAt;
    p.perfect = A.perfect;
    return ok;
  }
  return true;
}

function sanitizeName(s) {
  return String(s || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 16);
}

return { checkLogin, banName, unbanName, trusted, moveOk, hitOk, relayOk, sanitizeName };

})();

function fetchText(url, cb) {
  https.get(url, (res) => {
    let data = "";
    res.on("data", (c) => (data += c));
    res.on("end", () => cb(res.statusCode === 200 ? data : null));
  }).on("error", () => cb(null));
}

function refreshModerators() {
  fetchText(MODERATOR_URL + "?t=" + Date.now(), (txt) => {
    if (!txt) return;

    try {
      const obj = JSON.parse(txt.trim());
      const list = Array.isArray(obj.moderators) ? obj.moderators : [];
      modSet = new Set(list.map((n) => String(n).toLowerCase()));
    } catch (e) {}
  });
}

refreshModerators();
setInterval(refreshModerators, MOD_REFRESH_MS);

function isMod(name) {
  return !!name && modSet.has(String(name).toLowerCase());
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Call Of Zero server OK");
});

const wss = new WebSocketServer({ server, perMessageDeflate: false });

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function sendTo(name, obj) {
  const p = players.get(name);
  if (p) send(p.ws, obj);
}

function fset(map, name) {
  if (!map.has(name)) map.set(name, new Set());
  return map.get(name);
}

function friendList(name) {
  const list = Array.from(fset(friends, name)).map((n) => ({
    name: n,
    online: players.has(n)
  }));

  list.sort((a, b) =>
    (b.online ? 1 : 0) - (a.online ? 1 : 0) ||
    a.name.localeCompare(b.name)
  );

  return list;
}

function pushFriends(name) {
  const p = players.get(name);
  if (p) send(p.ws, { t: "friends", list: friendList(name) });
}

function notifyFriends(name) {
  fset(friends, name).forEach((f) => pushFriends(f));
}

function roomState(r) {
  return {
    t: "room",
    host: r.host,
    guest: r.guest || "",
    guestReady: r.guestReady
  };
}

function broadcastRoom(r) {
  const s = roomState(r);
  sendTo(r.host, s);
  if (r.guest) sendTo(r.guest, s);
}

function removeFromQueue(n) {
  const i = queue.indexOf(n);
  if (i >= 0) queue.splice(i, 1);
}

function leave(name) {
  const p = players.get(name);
  if (!p) return;

  pending.delete(name);

  if (rooms.has(name)) {
    const r = rooms.get(name);

    if (r.guest) {
      sendTo(r.guest, { t: "roomClosed" });
      const gp = players.get(r.guest);
      if (gp) gp.room = null;
    }

    p.room = null;
    rooms.delete(name);
    return;
  }

  if (p.room) {
    const r = rooms.get(p.room);
    p.room = null;

    if (r && r.guest === name) {
      r.guest = null;
      r.guestReady = false;
      broadcastRoom(r);
    }
  }
}

function tryMatch() {
  while (queue.length >= 2) {
    const a = queue.shift();
    const b = queue.shift();

    const pa = players.get(a);
    const pb = players.get(b);

    if (!pa) {
      queue.unshift(b);
      continue;
    }

    if (!pb) {
      queue.unshift(a);
      continue;
    }

    leave(a);
    leave(b);

    const r = {
      host: a,
      guest: b,
      guestReady: true,
      queue: true,
      startAt: Date.now(),
      paid: false,
      res: null
    };

    rooms.set(a, r);
    pa.room = a;
    pb.room = a;
    pa.inGame = true;
    pb.inGame = true;

    const s = { t: "start", host: a, guest: b };
    send(pa.ws, s);
    send(pb.ws, s);
  }
}

function tourVisibleTo(p) {
  return tour.isPublic ||
    isMod(p.name) ||
    tour.players.some((x) => x === p.name) ||
    tour.mods.some((x) => x === p.name);
}

function tourMatchRunning() {
  return !!tour.match &&
    tour.match.matches.some((mt) => !mt.finished);
}

function tourPayload() {
  return {
    t: "tourState",
    isPublic: tour.isPublic,
    players: tour.players,
    mods: tour.mods,
    ready: Array.from(tour.ready),
    started: tour.started,
    matchRunning: tourMatchRunning()
  };
}

function broadcastTour() {
  const state = tourPayload();

  players.forEach((p) => {
    if (tourVisibleTo(p)) send(p.ws, state);
  });
}

function broadcastTourVis() {
  players.forEach((p) => {
    send(p.ws, {
      t: "tourVis",
      show: tour.isPublic || isMod(p.name)
    });
  });
}

function removeFromTour(name) {
  for (let i = 0; i < tour.players.length; i++) {
    if (tour.players[i] === name) tour.players[i] = null;
  }

  for (let i = 0; i < tour.mods.length; i++) {
    if (tour.mods[i] === name) tour.mods[i] = null;
  }

  tour.ready.delete(name);
}

function tourSend(mt, obj, except) {
  mt.alive.forEach((n) => {
    if (n !== except) sendTo(n, obj);
  });

  mt.specs.forEach((n) => {
    if (n !== except) sendTo(n, obj);
  });
}

function getTourMatch(name) {
  if (!tour.match) return null;

  return tour.match.matches.find((mt) =>
    !mt.finished && mt.alive.has(name)
  ) || null;
}

function tourEndCheck(mt) {
  if (!mt || mt.finished || mt.alive.size > 1) return;

  const winner = mt.alive.size === 1
    ? Array.from(mt.alive)[0]
    : "";

  mt.finished = true;

  mt.names.forEach((n) => {
    sendTo(n, { t: "tOver", winner });

    const q = players.get(n);
    if (q) {
      q.inGame = false;
      q.active = false;
    }
  });

  if (winner) {
    players.forEach((q) => send(q.ws, {
      t: "announce",
      text: "Tournament match winner: " + winner,
      by: "Tournament"
    }));
  }

  if (!tourMatchRunning()) {
    tour.match = null;
    tour.started = false;
    tour.ready.clear();
  }

  broadcastTour();
}

function tourDeath(mt, name, fx) {
  if (!mt || !mt.alive.has(name)) return;

  mt.alive.delete(name);
  mt.pos.delete(name);
  mt.mv.delete(name);
  mt.hitAt.delete(name);
  mt.specs.add(name);

  tourSend(mt, {
    t: "tEvt",
    ev: "died",
    from: name,
    fx: fx || 0
  }, name);

  tourEndCheck(mt);
}

function tourSpectate(name, slot) {
  if (!tour.match || !isMod(name)) return;

  const mt = tour.match.matches.find((x) =>
    !x.finished && x.slots.includes(slot)
  );

  if (!mt || mt.specs.has(name) || mt.names.has(name)) return;

  mt.specs.add(name);

  const p = players.get(name);
  if (p) {
    p.inGame = true;
    p.active = false;
  }

  sendTo(name, {
    t: "tourBegin",
    players: Array.from(mt.names),
    idx: -1,
    role: "s"
  });

  broadcastTour();
}

setInterval(() => {
  if (!tour.match) return;

  tour.match.matches.forEach((mt) => {
    if (mt.finished || mt.pos.size === 0) return;

    const arr = [];

    mt.pos.forEach((d, n) => {
      d.n = n;
      arr.push(d);
    });

    const msg = JSON.stringify({ t: "tSnap", p: arr });
    const recv = new Set([...mt.alive, ...mt.specs]);

    recv.forEach((n) => {
      const q = players.get(n);
      if (q && q.ws.readyState === 1) q.ws.send(msg);
    });
  });
}, 100);

wss.on("connection", (ws) => {
  let me = null;
  let tokens = 120;
  let lastT = Date.now();

  if (ws._socket && ws._socket.setNoDelay) {
    ws._socket.setNoDelay(true);
  }

  ws.on("error", (err) => {
    console.log("WebSocket error:", err.message);
  });

  ws.on("message", (raw) => {
    const nowT = Date.now();

    tokens = Math.min(120, tokens + (nowT - lastT) * 0.08);
    lastT = nowT;

    if (tokens < 1) return;
    tokens -= 1;

    let m;

    try {
      m = JSON.parse(raw.toString());
    } catch (e) {
      return;
    }

    if (!m || typeof m !== "object" || Array.isArray(m)) return;

    if (m.t === "ping") {
      if (me) {
        const pp = players.get(me);
        if (pp) pp.last = Date.now();
      }

      send(ws, { t: "pong", n: m.n });
      return;
    }

    if (m.t === "login") {
      let name = guard.sanitizeName(m.name);

      if (name.length < 3) {
        send(ws, { t: "error", msg: "Bad username" });
        return;
      }

      guard.checkLogin(m, name, (res) => {
        if (res.banned) {
          send(ws, { t: "banned", reason: res.reason });
          setTimeout(() => { try { ws.close(); } catch (e) {} }, 400);
          return;
        }
        if (!res.ok) {
          send(ws, { t: "error", msg: res.msg });
          setTimeout(() => { try { ws.close(); } catch (e) {} }, 400);
          return;
        }

      const lower = name.toLowerCase();
      const ban = bans.get(lower);

      if (ban) {
        send(ws, { t: "banned", reason: ban.reason });

        setTimeout(() => {
          try {
            ws.close();
          } catch (e) {}
        }, 400);

        return;
      }

      if (known.has(lower)) {
        name = known.get(lower);
      } else {
        known.set(lower, name);
        saveSocial();
      }

      const old = players.get(name);

      if (old && old.ws !== ws) {
        try {
          old.ws.close();
        } catch (e) {}
      }

      players.set(name, {
        ws,
        name,
        verified: res.verified,
        trust: res.trust,
        room: null,
        busy: false,
        inGame: false,
        lastInvite: 0,
        last: Date.now(),
        active: false,
        ffa: -1,
        lastChat: 0,
        lastScore: 0
      });

      me = name;

      send(ws, {
        t: "loggedIn",
        name,
        isMod: isMod(name),
        tourShow: tour.isPublic || isMod(name),
        lowtex: lowSet.has(name.toLowerCase())
      });

      pushFriends(name);
      notifyFriends(name);

      const reqs = friendReqs.get(name);
      if (reqs) {
        reqs.forEach((f) =>
          send(ws, { t: "friendReq", from: f, live: false })
        );
      }

      send(ws, tourPayload());
      send(ws, { t: "ghist", list: gHist });
      return;
      });
      return;
    }

    if (!me) return;

    const p = players.get(me);
    if (!p || p.ws !== ws) return;

    p.last = Date.now();

    switch (m.t) {
      case "busy": {
        p.busy = !!m.on;
        break;
      }

      case "status": {
        p.inGame = m.mode === "game";
        if (m.mode !== "game") p.active = false;
        break;
      }

      case "queue": {
        if (p.inGame) {
          send(ws, { t: "error", msg: "You are busy" });
          break;
        }

        const r0 = p.room ? rooms.get(p.room) : null;

        if (r0 && r0.guest) {
          send(ws, { t: "error", msg: "Leave your room first" });
          break;
        }

        leave(me);
        removeFromQueue(me);
        queue.push(me);

        send(ws, { t: "queued" });
        tryMatch();
        break;
      }

      case "queueCancel": {
        removeFromQueue(me);
        break;
      }

      case "matchEnd": {
        p.inGame = false;
        p.active = false;

        const r = p.room ? rooms.get(p.room) : null;

        if (r && r.queue) {
          rooms.delete(r.host);

          const a = players.get(r.host);
          const b = players.get(r.guest);

          if (a) a.room = null;
          if (b) b.room = null;

          const empty = {
            t: "room",
            host: "",
            guest: "",
            guestReady: false
          };

          if (a) send(a.ws, empty);
          if (b) send(b.ws, empty);
        } else if (r && r.guest) {
          r.guestReady = false;
          broadcastRoom(r);
        }

        break;
      }

      case "search": {
        const q = String(m.q || "").trim().toLowerCase();
        const list = [];
        const real = known.get(q);

        if (real && real !== me) {
          list.push({
            name: real,
            online: players.has(real)
          });
        }

        send(ws, { t: "results", list });
        break;
      }

      case "invite": {
        const target = String(m.to || "");
        const tp = players.get(target);

        if (!tp || target === me) {
          send(ws, { t: "error", msg: "Player offline" });
          break;
        }

        if (tp.busy) {
          send(ws, { t: "error", msg: "Player is on Busy Mode" });
          break;
        }

        if (tp.inGame || tp.room) {
          send(ws, { t: "error", msg: "Player is busy" });
          break;
        }

        const now = Date.now();

        if (now - p.lastInvite < INVITE_COOLDOWN) {
          send(ws, {
            t: "error",
            msg: "Wait 3 seconds before inviting again"
          });
          break;
        }

        if (p.room && p.room !== me) {
          send(ws, { t: "error", msg: "Leave your room first" });
          break;
        }

        if (!rooms.has(me)) {
          rooms.set(me, {
            host: me,
            guest: null,
            guestReady: false
          });
        }

        if (rooms.get(me).guest) {
          send(ws, { t: "error", msg: "Room is full" });
          break;
        }

        p.lastInvite = now;
        p.room = me;
        pending.set(target, me);

        sendTo(target, { t: "invited", from: me });
        send(ws, { t: "info", msg: "Invite sent to " + target });
        break;
      }

      case "accept": {
        const host = pending.get(me);
        pending.delete(me);

        const r = host ? rooms.get(host) : null;

        if (!r || r.guest) {
          send(ws, { t: "error", msg: "Invite expired" });
          break;
        }

        if (p.inGame || p.busy) {
          send(ws, { t: "error", msg: "You are busy" });
          break;
        }

        removeFromQueue(host);
        removeFromQueue(me);

        r.guest = me;
        r.guestReady = false;
        p.room = host;

        broadcastRoom(r);
        break;
      }

      case "decline": {
        const host = pending.get(me);
        pending.delete(me);

        if (host) sendTo(host, { t: "declined", by: me });
        break;
      }

      case "ready": {
        const r = p.room ? rooms.get(p.room) : null;

        if (r && r.guest === me) {
          r.guestReady = !r.guestReady;
          broadcastRoom(r);
        }

        break;
      }

      case "kick": {
        const r = rooms.get(me);
        const target = String(m.name || "");

        if (!r || !r.guest || r.guest !== target) {
          send(ws, { t: "error", msg: "Nobody to kick" });
          break;
        }

        r.guest = null;
        r.guestReady = false;

        const gp = players.get(target);

        if (gp) {
          gp.room = null;
          send(gp.ws, { t: "kicked", by: me });
        }

        broadcastRoom(r);
        break;
      }

      case "start": {
        const r = rooms.get(me);

        if (!r || !r.guest) {
          send(ws, { t: "error", msg: "No opponent yet" });
          break;
        }

        if (!r.guestReady) {
          send(ws, { t: "error", msg: "Opponent is not ready" });
          break;
        }

        r.startAt = Date.now();
        r.paid = false;
        r.res = null;

        const s = {
          t: "start",
          host: r.host,
          guest: r.guest
        };

        sendTo(r.host, s);
        sendTo(r.guest, s);
        break;
      }

      case "matchResult": {
        if (!guard.trusted(p)) break;
        const r = p.room ? rooms.get(p.room) : null;

        if (!r || !r.guest || !r.startAt || r.paid) break;
        if (Date.now() - r.startAt < 20000) break;

        r.res = r.res || {};
        r.res[me] = !!m.won;

        const other = r.host === me ? r.guest : r.host;

        if (r.res[other] === undefined) {
          setTimeout(() => settleMatch(r), 2500);
        } else {
          settleMatch(r);
        }

        break;
      }

      case "leave": {
        p.active = false;
        removeFromQueue(me);
        leave(me);
        break;
      }

      case "relay": {
        p.active = true;

        const r = p.room ? rooms.get(p.room) : null;
        if (!r) break;

        const other = r.host === me ? r.guest : r.host;
        if (other && !guard.relayOk(p, players.get(other), m.data, Date.now())) break;
        if (other) sendTo(other, { t: "relay", data: m.data });
        break;
      }

      case "pm": {
        const to = String(m.to || "");
        const text = String(m.text || "").trim().slice(0, 200);
        const now = Date.now();

        if (!text || now - p.lastChat < 400) break;
        p.lastChat = now;

        if (!fset(friends, me).has(to)) {
          send(ws, {
            t: "error",
            msg: "You can only message friends"
          });
          break;
        }

        const tp = players.get(to);

        if (!tp) {
          send(ws, { t: "pmFail", to, msg: "Player is offline" });
          break;
        }

        send(tp.ws, { t: "pm", from: me, text });
        break;
      }

      case "gchat": {
        const text = String(m.text || "").trim().slice(0, 160);
        const now = Date.now();

        if (!text || now - p.lastChat < 700) break;
        p.lastChat = now;

        const mod = isMod(me);

        gHist.push({ f: me, t: text, m: mod });
        if (gHist.length > 40) gHist.shift();

        const msg = {
          t: "gmsg",
          from: me,
          text,
          m: mod
        };

        players.forEach((q) => send(q.ws, msg));
        break;
      }

      case "gHist": {
        send(ws, { t: "ghist", list: gHist });
        break;
      }

      case "lbGet": {
        const list = leaderboardList();
        const real = known.get(me.toLowerCase()) || me;
        const idx = list.findIndex((x) => x.n === real);

        send(ws, {
          t: "lb",
          list: list.slice(0, 20),
          me: {
            r: idx >= 0 ? idx + 1 : list.length + 1,
            n: real,
            s: scores.get(real) || 0
          }
        });

        break;
      }

      case "killScore": {
        if (!guard.trusted(p)) break;
        const victim = String(m.victim || "");
        const kid = String(m.killId || "");
        const tp = players.get(victim);
        const now = Date.now();

        if (!kid || !tp || victim === me || !p.room ||
            p.room !== tp.room || p.ffa >= 0) break;

        if (now - (p.lastScore || 0) < 3000) break;

        const key = me + "|" + victim + "|" + kid;
        if (seenKills.has(key)) break;

        seenKills.add(key);
        if (seenKills.size > 20000) seenKills.clear();

        p.lastScore = now;

        const pts = m.head ? 20 : 15;

        send(ws, {
          t: "scoreAdd",
          pts,
          total: addScore(me, pts)
        });

        break;
      }

      case "ffaCount": {
        send(ws, ffaCountMsg());
        break;
      }

      case "ffaJoin": {
        const mp = Number(m.map);

        if (!(mp === 0 || mp === 1)) break;

        if (tour.match || p.room) {
          send(ws, { t: "error", msg: "Leave your room first" });
          break;
        }

        ffaLeave(me);

        if (ffa[mp].size >= FFA_MAX) {
          send(ws, { t: "error", msg: "Lobby is full" });
          break;
        }

        removeFromQueue(me);

        const others = Array.from(ffa[mp].keys());

        ffa[mp].set(me, {
          pos: null,
          sent: null,
          kills: 0,
          dead: false,
          deadAt: 0,
          lastHit: null,
          mv: null,
          lastHitAt: 0
        });

        p.ffa = mp;
        p.inGame = true;

        send(ws, {
          t: "ffaJoined",
          map: mp,
          names: others
        });

        others.forEach((n) => sendTo(n, { t: "fIn", n: me }));
        break;
      }

      case "ffaPos": {
        if (p.ffa < 0 || !m.d) break;

        const v = ffa[p.ffa].get(me);
        if (!v) break;

        const now = Date.now();

        if (v.dead) {
          if (now - v.deadAt < 4000) break;

          v.dead = false;
          v.mv = null;

          ffa[p.ffa].forEach((x, n) => {
            if (n !== me) {
              sendTo(n, {
                t: "fEvt",
                ev: "spawn",
                from: me
              });
            }
          });
        }

        if (!guard.moveOk(v.mv, m.d, now)) break;

        v.mv = {
          x: m.d.x,
          z: m.d.z,
          f: m.d.f,
          t: now
        };

        v.pos = m.d;
        p.active = true;
        break;
      }

      case "ffaEvt": {
        if (p.ffa < 0) break;

        const room = ffa[p.ffa];
        const mine = room.get(me);

        if (!mine) break;

        const now = Date.now();

        if (m.ev === "hit") {
          const to = String(m.to || "");
          const tv = room.get(to);

          if (!tv || tv.dead || mine.dead || to === me) break;

          const dmg = Number(m.dmg) || 0;
          if (!guard.hitOk(mine, tv, dmg, now)) break;

          tv.lastHit = {
            by: me,
            t: now,
            head: !!m.head,
            gun: Number(mine.pos.gn) || 0
          };

          sendTo(to, {
            t: "fEvt",
            ev: "hit",
            from: me,
            dmg
          });
        } else if (m.ev === "died") {
          if (mine.dead) break;

          mine.dead = true;
          mine.deadAt = now;
          mine.pos = null;
          mine.sent = null;
          mine.mv = null;

          const lh = mine.lastHit;
          mine.lastHit = null;

          room.forEach((x, n) => {
            if (n !== me) {
              sendTo(n, {
                t: "fEvt",
                ev: "died",
                from: me,
                fx: Number(m.fx) || 0
              });
            }
          });

          if (lh && now - lh.t < 5000 &&
              room.has(lh.by) && lh.by !== me) {
            const kv = room.get(lh.by);
            kv.kills++;

            const pts = lh.head ? 20 : 15;

            if (guard.trusted(players.get(lh.by))) {
              sendTo(lh.by, {
                t: "fKill",
                k: kv.kills,
                pts,
                gun: lh.gun,
                total: addScore(lh.by, pts)
              });
            }
          }
        } else if (m.ev === "pad" && !mine.dead) {
          room.forEach((x, n) => {
            if (n !== me) {
              sendTo(n, {
                t: "fEvt",
                ev: "pad",
                from: me,
                x: m.x,
                y: m.y,
                z: m.z
              });
            }
          });
        } else if (m.ev === "smoke" && !mine.dead) {
          room.forEach((x, n) => {
            if (n !== me) {
              sendTo(n, {
                t: "fEvt",
                ev: "smoke",
                from: me,
                x: m.x,
                y: m.y,
                z: m.z
              });
            }
          });
        } else if (m.ev === "shot" && !mine.dead) {
          if (Number(m.g) === 9) {
            const a = mine.pos;

            room.forEach((x, n) => {
              if (n === me) return;

              if (a && x.pos) {
                const dx = a.x - x.pos.x;
                const dz = a.z - x.pos.z;
                if (dx * dx + dz * dz > 4900) return;
              }

              sendTo(n, {
                t: "fEvt",
                ev: "shot",
                from: me,
                g: 9
              });
            });

            break;
          }

          const gun = Math.max(0, Math.min(3, Number(m.g) || 0));

          if (now - (mine.lastShot || 0) < GUNS[gun].rate * 600) break;

          mine.lastShot = now;
          const a = mine.pos;

          room.forEach((x, n) => {
            if (n === me) return;

            if (a && x.pos) {
              const dx = a.x - x.pos.x;
              const dz = a.z - x.pos.z;
              if (dx * dx + dz * dz > 4900) return;
            }

            sendTo(n, {
              t: "fEvt",
              ev: "shot",
              from: me,
              g: gun
            });
          });
        }

        break;
      }

      case "ffaLeave": {
        ffaLeave(me);
        p.inGame = false;
        break;
      }

      case "friendReq": {
        let target = String(m.to || "")
          .replace(/[^A-Za-z0-9_]/g, "")
          .slice(0, 16);

        const lower = target.toLowerCase();

        if (target.length < 3 || lower === me.toLowerCase()) {
          send(ws, { t: "error", msg: "Invalid player" });
          break;
        }

        if (known.has(lower)) {
          target = known.get(lower);
        } else {
          known.set(lower, target);
        }

        if (fset(friends, me).has(target)) {
          send(ws, { t: "info", msg: "You are already friends" });
          break;
        }

        if (fset(friendReqs, me).has(target)) {
          fset(friendReqs, me).delete(target);
          fset(friends, me).add(target);
          fset(friends, target).add(me);

          saveSocial();
          pushFriends(me);
          pushFriends(target);
          break;
        }

        fset(friendReqs, target).add(me);
        saveSocial();

        sendTo(target, {
          t: "friendReq",
          from: me,
          live: true
        });

        send(ws, {
          t: "info",
          msg: "Friend request sent to " + target
        });

        break;
      }

      case "friendAccept": {
        const from = String(m.from || "");
        const reqs = fset(friendReqs, me);

        if (!reqs.has(from)) break;

        reqs.delete(from);
        fset(friends, me).add(from);
        fset(friends, from).add(me);

        saveSocial();
        pushFriends(me);
        pushFriends(from);
        break;
      }

      case "friendDecline": {
        const from = String(m.from || "");
        fset(friendReqs, me).delete(from);
        saveSocial();
        break;
      }

      case "unfriend": {
        const other = String(m.name || "");

        fset(friends, me).delete(other);
        fset(friends, other).delete(me);

        saveSocial();
        pushFriends(me);
        pushFriends(other);
        break;
      }

      case "modSearch": {
        if (!isMod(me)) break;

        const q = String(m.q || "").trim().toLowerCase();
        const found = [];

        if (q.length > 0) {
          known.forEach((real, low) => {
            if (low.includes(q)) {
              const b = bans.get(low);

              found.push({
                n: real,
                b: !!b,
                r: b ? b.reason : "",
                s: low.startsWith(q) ? 0 : 1
              });
            }
          });
        }

        found.sort((a, b) =>
          a.s - b.s || a.n.localeCompare(b.n)
        );

        send(ws, {
          t: "modResults",
          list: found.slice(0, 5).map((x) => ({
            n: x.n,
            b: x.b,
            r: x.r
          }))
        });

        break;
      }

      case "modBan": {
        if (!isMod(me)) break;

        const low = String(m.name || "").toLowerCase();
        const real = known.get(low);
        const reason = String(m.reason || "").trim().slice(0, 120);

        if (!real) {
          send(ws, { t: "error", msg: "Account not found" });
          break;
        }

        if (isMod(real)) {
          send(ws, {
            t: "error",
            msg: "You cannot ban a moderator"
          });
          break;
        }

        if (reason.length === 0) {
          send(ws, { t: "error", msg: "Reason required" });
          break;
        }

        bans.set(low, {
          name: real,
          reason,
          by: me,
          at: Date.now()
        });
        guard.banName(real, reason);

        saveBans();

        const tp = players.get(real);

        if (tp) {
          send(tp.ws, { t: "banned", reason });

          setTimeout(() => {
            try {
              tp.ws.close();
            } catch (e) {}
          }, 400);
        }

        send(ws, {
          t: "modOk",
          msg: real + " was banned"
        });

        break;
      }

      case "modUnban": {
        if (!isMod(me)) break;

        const low = String(m.name || "").toLowerCase();

        if (bans.delete(low)) {
          guard.unbanName(known.get(low) || low);
          saveBans();

          send(ws, {
            t: "modOk",
            msg: (known.get(low) || low) + " was unbanned"
          });
        } else {
          send(ws, {
            t: "error",
            msg: "That account is not banned"
          });
        }

        break;
      }

      case "modAnnounce": {
        if (!isMod(me)) break;

        const text = String(m.text || "").trim().slice(0, 160);
        if (text.length === 0) break;

        players.forEach((q) =>
          send(q.ws, {
            t: "announce",
            text,
            by: me
          })
        );

        send(ws, {
          t: "modOk",
          msg: "Announcement sent"
        });

        break;
      }

      case "modLowTex": {
        if (!isMod(me)) break;

        const low = String(m.name || "").toLowerCase();
        const real = known.get(low);

        if (!real) {
          send(ws, { t: "error", msg: "Account not found" });
          break;
        }

        lowSet.add(low);
        saveLow();

        sendTo(real, { t: "lowtexGrant" });

        send(ws, {
          t: "modOk",
          msg: "LowTex sent to " + real
        });

        break;
      }

      case "tourToggle": {
        if (!isMod(me)) break;

        tour.isPublic = !!m.on;

        if (!tour.isPublic) {
          for (let i = 0; i < TOUR_SLOTS; i++) {
            const n = tour.players[i];

            if (n && !isMod(n)) {
              tour.players[i] = null;
              tour.ready.delete(n);
              sendTo(n, { t: "tourKicked", by: me });
            }
          }
        }

        broadcastTourVis();
        broadcastTour();
        break;
      }

      case "tourJoin": {
        if (!guard.trusted(p)) {
          send(ws, { t: "error", msg: "Account not verified" });
          break;
        }
        const slot = Number(m.slot);

        if (tour.match) {
          send(ws, {
            t: "error",
            msg: "Tournament in progress"
          });
          break;
        }

        if (!tour.isPublic && !isMod(me)) {
          send(ws, {
            t: "error",
            msg: "Tournament is private"
          });
          break;
        }

        if (!(slot >= 0 && slot < TOUR_SLOTS) ||
            tour.players[slot] !== null) break;

        removeFromTour(me);
        tour.players[slot] = me;

        broadcastTour();
        break;
      }

      case "tourModSeat": {
        if (!isMod(me) || tour.match) break;

        const slot = Number(m.slot);

        if (!(slot >= 0 && slot < TOUR_MOD_SLOTS) ||
            tour.mods[slot] !== null) break;

        removeFromTour(me);
        tour.mods[slot] = me;

        broadcastTour();
        break;
      }

      case "tourLeave": {
        if (tour.match) break;

        p.active = false;
        removeFromTour(me);
        broadcastTour();
        break;
      }

      case "tourReady": {
        if (tour.match || !tour.players.some((x) => x === me)) break;

        if (tour.ready.has(me)) {
          tour.ready.delete(me);
        } else {
          tour.ready.add(me);
        }

        broadcastTour();
        break;
      }

      case "tourStart": {
        if (!isMod(me) || !tour.mods.some((x) => x === me)) {
          send(ws, {
            t: "error",
            msg: "Sit in a moderator slot to start"
          });
          break;
        }

        if (tour.match) break;

        const readyPlayers = [];

        for (let i = 0; i < TOUR_SLOTS; i++) {
          const name = tour.players[i];

          if (name && tour.ready.has(name) && players.has(name)) {
            readyPlayers.push({
              name,
              slot: i
            });
          }
        }

        if (readyPlayers.length < TOUR_MIN) {
          send(ws, {
            t: "error",
            msg: "Need at least 2 ready players"
          });
          break;
        }

        const matches = [];

        for (let i = 0; i + 1 < readyPlayers.length; i += 2) {
          const a = readyPlayers[i];
          const b = readyPlayers[i + 1];

          matches.push({
            slots: [a.slot, b.slot],
            names: new Set([a.name, b.name]),
            alive: new Set([a.name, b.name]),
            specs: new Set(),
            pos: new Map(),
            mv: new Map(),
            hitAt: new Map(),
            finished: false
          });
        }

        if (matches.length === 0) break;

        tour.match = { matches };
        tour.started = true;

        matches.forEach((mt) => {
          const pair = Array.from(mt.names);

          pair.forEach((name, idx) => {
            removeFromQueue(name);
            leave(name);

            const q = players.get(name);

            if (q) {
              q.inGame = true;
              q.active = false;

              send(q.ws, {
                t: "tourBegin",
                players: pair,
                idx,
                role: "p"
              });
            }
          });
        });

        broadcastTour();
        break;
      }

      case "tourSpec": {
        const slot = Number(m.slot);

        if (!Number.isInteger(slot) ||
            slot < 0 || slot >= TOUR_SLOTS) break;

        tourSpectate(me, slot);
        break;
      }

      case "tourKick": {
        if (!isMod(me) || tour.match) break;

        const target = String(m.name || "");

        removeFromTour(target);
        sendTo(target, { t: "tourKicked", by: me });

        broadcastTour();
        break;
      }

      case "tPos": {
        const mt = getTourMatch(me);

        if (!mt || !m.d) break;

        const now = Date.now();

        if (!guard.moveOk(mt.mv.get(me), m.d, now)) break;

        mt.mv.set(me, {
          x: m.d.x,
          z: m.d.z,
          f: m.d.f,
          t: now
        });

        mt.pos.set(me, m.d);
        break;
      }

      case "tEvt": {
        const mt = getTourMatch(me);

        if (!mt) break;

        if (m.ev === "hit") {
          const to = String(m.to || "");

          if (!mt.alive.has(to) || to === me) break;

          const A = {
            pos: mt.pos.get(me),
            lastHitAt: mt.hitAt.get(me) || 0,
            owner: p
          };

          const dmg = Number(m.dmg) || 0;

          if (!guard.hitOk(
            A,
            { pos: mt.pos.get(to) },
            dmg,
            Date.now()
          )) break;

          mt.hitAt.set(me, A.lastHitAt);

          sendTo(to, {
            t: "tEvt",
            ev: "hit",
            from: me,
            dmg
          });
        } else if (m.ev === "died") {
          tourDeath(mt, me, Number(m.fx) || 0);
        } else if (m.ev === "pad") {
          tourSend(mt, {
            t: "tEvt",
            ev: "pad",
            from: me,
            x: m.x,
            y: m.y,
            z: m.z
          }, me);
        } else if (m.ev === "smoke") {
          tourSend(mt, {
            t: "tEvt",
            ev: "smoke",
            from: me,
            x: m.x,
            y: m.y,
            z: m.z
          }, me);
        } else if (m.ev === "shot") {
          const a = mt.pos.get(me);

          const msg = {
            t: "tEvt",
            ev: "shot",
            from: me,
            g: Number(m.g) || 0
          };

          const recv = new Set([...mt.alive, ...mt.specs]);

          recv.forEach((n) => {
            if (n === me) return;

            const b = mt.pos.get(n);

            if (a && b) {
              const dx = a.x - b.x;
              const dz = a.z - b.z;

              if (dx * dx + dz * dz > 4900) return;
            }

            sendTo(n, msg);
          });
        }

        break;
      }

      case "tLeave": {
        const mt = getTourMatch(me);

        if (mt) {
          tourDeath(mt, me, 0);
        }

        if (tour.match) {
          tour.match.matches.forEach((match) => {
            match.specs.delete(me);
          });
        }

        p.inGame = false;
        p.active = false;
        break;
      }

      default:
        break;
    }
  });

  ws.on("close", () => {
    if (!me) return;

    const p = players.get(me);

    if (p && p.ws === ws) {
      const mt = getTourMatch(me);

      if (mt) {
        tourDeath(mt, me, 0);
      }

      if (tour.match) {
        tour.match.matches.forEach((match) => {
          match.specs.delete(me);
        });
      }

      removeFromQueue(me);
      ffaLeave(me);
      leave(me);
      removeFromTour(me);
      players.delete(me);
      notifyFriends(me);
      broadcastTour();
    }
  });
});

setInterval(() => {
  wss.clients.forEach((c) => {
    if (c.readyState === 1) c.ping();
  });
}, 25000);

server.listen(PORT, () => {
  console.log(
    "Server running on port " + PORT +
    ", moderators loaded: " + modSet.size
  );
});
