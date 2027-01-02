"use strict";
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");
const WebSocketServer = WebSocket.WebSocketServer || WebSocket.Server;

process.on("uncaughtException", (e) => console.log("uncaught", e && e.stack));
process.on("unhandledRejection", (e) => console.log("unhandled", e));

let guard;
try {
  guard = require("./guard");
} catch (e) {
  // never run without the login checks
  console.log("guard.js failed to load:", e.message);
  process.exit(1);
}
// Moderator powers need the account's Firebase UID listed here. The list stays private on the server.
const MOD_UIDS = new Set((process.env.MOD_UIDS || "").split(",").map((s) => s.trim()).filter(Boolean));
// emergency switch: MODS_OFF=1 disables every moderator action
const MODS_OFF = process.env.MODS_OFF === "1";
const MAX_SOCKETS_PER_IP = 40;
const MAX_BAD_LOGINS = 20;
const BAD_LOGIN_WINDOW_MS = 600000;
const LOGIN_TIMEOUT_MS = 60000;

const PORT = process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SOCIAL_FILE = path.join(DATA_DIR, "social.json");
const BAN_FILE = path.join(DATA_DIR, "bans.json");
const SCORE_FILE = path.join(DATA_DIR, "scores3.json");
const OLD_SCORE_FILES = ["scores.json", "scores2.json"];
const SKIN_FILE = path.join(DATA_DIR, "skins.json");
const LOADOUT_FILE = path.join(DATA_DIR, "loadouts.json");
const LOTUS_OFF = 25;
const LOTUS_ON = 15;
const INVITE_COOLDOWN = 3000;
const MODERATOR_URL = process.env.MODERATOR_URL ||
  "https://raw.githubusercontent.com/achrozero-owner/callofzero-server/main/moderator.js";
const MOD_REFRESH_MS = 60000;
const TOUR_SLOTS = 20;
const TOUR_MOD_SLOTS = 3;
const TOUR_DRAW_MS = 6000;
const TOUR_GAP_MS = 6500;
const FFA_MAX = 12;
const KILL_PTS = 15;
const HEAD_PTS = 20;
const WIN_PTS = 50;

const players = new Map();
const rooms = new Map();
const pending = new Map();
const known = new Map();
const friends = new Map();
const friendReqs = new Map();
const bans = new Map();
const scores = new Map();
const skins = new Map();
const loadouts = new Map();
const queue = [];
const gHist = [];
let lastChatId = 0;
const ffa = [new Map(), new Map()];
const t2 = new Map();
const T2_WIN = 10;

let modSet = new Set(["achrozero"]);

const tour = {
  isPublic: false,
  players: new Array(TOUR_SLOTS).fill(null),
  mods: new Array(TOUR_MOD_SLOTS).fill(null),
  started: false,
  match: null
};

function writeJson(file, obj) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj));
  } catch (e) {
    console.log("save failed", file, e.message);
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

function loadAll() {
  const s = readJson(SOCIAL_FILE);
  if (s) {
    (s.known || []).forEach((n) => known.set(n.toLowerCase(), n));
    Object.keys(s.friends || {}).forEach((k) => friends.set(k, new Set(s.friends[k])));
    Object.keys(s.reqs || {}).forEach((k) => friendReqs.set(k, new Set(s.reqs[k])));
  }
  const b = readJson(BAN_FILE);
  if (b) Object.keys(b).forEach((k) => bans.set(k, b[k]));
  const sk = readJson(SKIN_FILE);
  if (sk) Object.keys(sk).forEach((k) => skins.set(k, sk[k]));
  const lo = readJson(LOADOUT_FILE);
  if (lo) Object.keys(lo).forEach((k) => loadouts.set(k, lo[k]));
  try {
    OLD_SCORE_FILES.forEach((f) => {
      const old = path.join(DATA_DIR, f);
      if (fs.existsSync(old)) {
        fs.renameSync(old, path.join(DATA_DIR, f.replace(".json", "_old_" + Date.now() + ".json")));
      }
    });
  } catch (e) {}
  const sc = readJson(SCORE_FILE);
  if (sc) Object.keys(sc).forEach((k) => scores.set(k, sc[k]));
}
loadAll();

let socialTimer = null;
function saveSocial() {
  if (socialTimer) return;
  socialTimer = setTimeout(() => {
    socialTimer = null;
    const out = { known: Array.from(known.values()), friends: {}, reqs: {} };
    friends.forEach((v, k) => { out.friends[k] = Array.from(v); });
    friendReqs.forEach((v, k) => { out.reqs[k] = Array.from(v); });
    writeJson(SOCIAL_FILE, out);
  }, 1500);
}

function saveBans() {
  const o = {};
  bans.forEach((v, k) => { o[k] = v; });
  writeJson(BAN_FILE, o);
}


let scoreTimer = null;
function flushScores() {
  const o = {};
  scores.forEach((v, k) => { o[k] = v; });
  writeJson(SCORE_FILE, o);
}
function saveScores() {
  if (scoreTimer) return;
  scoreTimer = setTimeout(() => {
    scoreTimer = null;
    flushScores();
  }, 1500);
}
function saveSkins() {
  writeJson(SKIN_FILE, Object.fromEntries(skins));
}

let loadoutTimer = null;
function saveLoadouts() {
  if (loadoutTimer) return;
  loadoutTimer = setTimeout(() => {
    loadoutTimer = null;
    writeJson(LOADOUT_FILE, Object.fromEntries(loadouts));
  }, 1500);
}

function skinOf(name) {
  const key = String(name).toLowerCase();
  let s = skins.get(key);
  if (!s) {
    s = { off: 0, on: 0, u: false };
    skins.set(key, s);
  }
  return s;
}

function mergeSkin(name, m) {
  const s = skinOf(name);
  const off = Math.max(s.off, Math.min(LOTUS_OFF, Math.floor(Number(m.off)) || 0));
  const on = Math.max(s.on, Math.min(LOTUS_ON, Math.floor(Number(m.on)) || 0));
  const u = s.u || (m.u === true && off >= LOTUS_OFF && on >= LOTUS_ON);
  if (off === s.off && on === s.on && u === s.u) return;
  s.off = off;
  s.on = on;
  s.u = u;
  saveSkins();
}

function sendSkins(p) {
  const s = skinOf(p.name);
  send(p.ws, { t: "skins", off: s.off, on: s.on, u: s.u });
}

function addSkinKill(name, gun, melee) {
  if (gun !== 1 || melee) return;
  const s = skinOf(name);
  if (s.u || s.on >= LOTUS_ON) return;
  s.on++;
  saveSkins();
  const p = players.get(name);
  if (p) sendSkins(p);
}

process.on("SIGTERM", () => {
  flushScores();
  process.exit(0);
});

function addScore(name, pts, gun) {
  const real = known.get(String(name).toLowerCase()) || name;
  let o = scores.get(real);
  if (!o) {
    o = { t: 0, w: [0, 0, 0, 0, 0] };
    scores.set(real, o);
  }
  o.t += pts;
  while (o.w.length < 5) o.w.push(0);
  if (gun >= 0 && gun <= 4) o.w[gun] += pts;
  saveScores();
  pushBadges();
  return o.t;
}

function gunScore(o, gun) {
  if (gun < 0) return o.t;
  if (gun === 1 || gun === 4) return (o.w[1] || 0) + (o.w[4] || 0);
  return o.w[gun] || 0;
}

function scoreOf(name, gun) {
  const o = scores.get(name);
  return o ? gunScore(o, gun) : 0;
}

function leaderboardList(gun) {
  const arr = [];
  scores.forEach((o, k) => {
    const s = gunScore(o, gun);
    if (s > 0) arr.push({ n: k, s });
  });
  arr.sort((a, b) => b.s - a.s || a.n.localeCompare(b.n));
  return arr;
}

let badgeKey = "";
function badgeMsg() {
  const top = new Set();
  for (let gun = 0; gun < 4; gun++) {
    const first = leaderboardList(gun)[0];
    if (first) top.add(first.n);
  }
  const noAura = [];
  players.forEach((p) => { if (p.auraOff) noAura.push(p.name); });
  return { t: "badges", top: Array.from(top).sort(), mods: Array.from(modSet).sort(), noAura: noAura.sort() };
}

function pushBadges() {
  const msg = badgeMsg();
  const key = JSON.stringify(msg);
  if (key === badgeKey) return;
  badgeKey = key;
  players.forEach((p) => send(p.ws, msg));
}

function sendFeed(names, killer, victim) {
  names.forEach((n) => sendTo(n, { t: "feed", k: killer, v: victim }));
}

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
      const before = Array.from(modSet).sort().join();
      modSet = new Set(list.map((n) => String(n).toLowerCase()));
      pushBadges();
      if (before !== Array.from(modSet).sort().join()) {
        players.forEach((p) => {
          const mod = isModN(p.name);
          send(p.ws, { t: "modFlag", isMod: mod, show: tour.isPublic || mod });
        });
      }
    } catch (e) {}
  });
}
refreshModerators();
setInterval(refreshModerators, MOD_REFRESH_MS);

function isMod(name) {
  return !!name && modSet.has(String(name).toLowerCase());
}

function isModN(name) {
  const q = players.get(name);
  return !MODS_OFF && !!q && q.verified && MOD_UIDS.has(q.uid) && isMod(name);
}

const sockets = new Map();
const badLogins = new Map();

// the last x-forwarded-for entry is the one added by the host's proxy, so a client cannot fake it
function ipOf(req) {
  const fwd = String((req && req.headers["x-forwarded-for"]) || "").split(",").pop().trim();
  return fwd || (req && req.socket.remoteAddress) || "?";
}

function badLoginCount(ip) {
  const b = badLogins.get(ip);
  return b && Date.now() - b.since < BAD_LOGIN_WINDOW_MS ? b.n : 0;
}

function addBadLogin(ip) {
  const n = badLoginCount(ip);
  badLogins.set(ip, { n: n + 1, since: n ? badLogins.get(ip).since : Date.now() });
}

setInterval(() => {
  badLogins.forEach((b, ip) => {
    if (Date.now() - b.since >= BAD_LOGIN_WINDOW_MS) badLogins.delete(ip);
  });
}, BAD_LOGIN_WINDOW_MS);

const modActions = new Map();

// records every moderator action and caps how much damage one stolen account can do
function modAllowed(p, action, detail, max) {
  const key = p.uid + ":" + action;
  const now = Date.now();
  const recent = (modActions.get(key) || []).filter((t) => now - t < 600000);
  const ok = recent.length < max;
  if (ok) recent.push(now);
  modActions.set(key, recent);
  const line = new Date(now).toISOString() + " " + (ok ? "" : "BLOCKED ") + action + " by " + p.name
    + " uid=" + p.uid + " ip=" + p.ip + " " + JSON.stringify(detail);
  console.log("MOD " + line);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, "modlog.txt"), line + "\n");
  } catch (e) {}
  if (!ok) send(p.ws, { t: "error", msg: "Too many moderator actions, try again later" });
  return ok;
}

const population = require("./population");
const vote = require("./vote")({ players, send, isModN, dataDir: DATA_DIR });

setInterval(() => {
  const now = Date.now();
  const mt = tour.match;
  if (mt) {
    const d = mt.duel;
    if (d && now > d.T) {
      [d.a, d.b].forEach((n) => {
        if (mt.duel === d && now - Math.max(d.moved.get(n) || 0, d.T) > 60000) tourDrop(n, true);
      });
      if (mt.duel === d && now - d.T > 600000) tourDecide(d);
    }
  } else {
    let changed = false;
    for (let i = 0; i < TOUR_SLOTS; i++) {
      const n = tour.players[i];
      const q = n ? players.get(n) : null;
      if (n && (!q || now - (q.lastAct || now) > 180000)) {
        tour.players[i] = null;
        if (q) sendTo(n, { t: "tourKicked", by: "inactive" });
        changed = true;
      }
    }
    if (changed) broadcastTour();
  }
}, 2000);

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Call Of Zero server OK");
});

const wss = new WebSocketServer({ server, perMessageDeflate: false, maxPayload: 64 * 1024 });

const COMPAT = new Set(["relay", "fEvt", "tEvt", "fSnap", "tSnap"]);

function legacy(obj) {
  return JSON.stringify(obj, (k, v) => ((k === "gn" || k === "gun" || k === "g") && v === 4 ? 1 : v));
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(!ws.v5 && COMPAT.has(obj.t) ? legacy(obj) : JSON.stringify(obj));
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
  const list = Array.from(fset(friends, name)).map((n) => ({ name: n, online: players.has(n) }));
  list.sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || a.name.localeCompare(b.name));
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
  return { t: "room", host: r.host, guest: r.guest || "", guestReady: r.guestReady };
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
  const duel = tour.match && tour.match.duel;
  if (duel && p.room === duel.room.host && (name === duel.a || name === duel.b)) {
    tourDrop(name);
    return;
  }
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
    if (!pa) { queue.unshift(b); continue; }
    if (!pb) { queue.unshift(a); continue; }
    leave(a);
    leave(b);
    const r = { host: a, guest: b, guestReady: true, queue: true, paid: false, res: null };
    rooms.set(a, r);
    pa.room = a;
    pb.room = a;
    pa.inGame = true;
    pb.inGame = true;
    startDuel(a, r, true);
  }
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
  const wp = players.get(winner);
  const gun = wp && wp.lastPos ? Number(wp.lastPos.gn) : -1;
  sendTo(winner, { t: "scoreAdd", pts: WIN_PTS, total: addScore(winner, WIN_PTS, gun), win: true });
}

function tourVisibleTo(p) {
  return tour.isPublic || isModN(p.name) || tour.players.some((x) => x === p.name)
    || tour.mods.some((x) => x === p.name);
}

function tourPayload() {
  return {
    t: "tourState",
    isPublic: tour.isPublic,
    players: tour.players,
    mods: tour.mods,
    ready: [],
    started: tour.started,
    matchRunning: !!tour.match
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
    send(p.ws, { t: "tourVis", show: tour.isPublic || isModN(p.name) });
  });
}

// server-authoritative seating: the tournament screen opens only with a slot
function tourEnter(p) {
  const name = p.name;
  const deny = (msg) => send(p.ws, { t: "tourDenied", msg });
  const mod = isModN(name);
  const seated = tour.players.includes(name) || tour.mods.includes(name);
  if (!seated) {
    if (tour.match) return deny("THE GAME IS STARTED.");
    if (!(p.ws.ver >= 7)) return deny("Update the game to join the tournament");
    if (!mod && !tour.isPublic) return deny("Tournament is private");
    let i = mod ? tour.mods.indexOf(null) : -1;
    if (i >= 0) {
      tour.mods[i] = name;
    } else {
      i = tour.players.indexOf(null);
      if (i < 0) return deny("Tournament is full");
      tour.players[i] = name;
    }
    broadcastTour();
  }
  send(p.ws, tourPayload());
  send(p.ws, { t: "tourSeat" });
}

function removeFromTour(name) {
  for (let i = 0; i < tour.players.length; i++) {
    if (tour.players[i] === name) tour.players[i] = null;
  }
  for (let i = 0; i < tour.mods.length; i++) {
    if (tour.mods[i] === name) tour.mods[i] = null;
  }
}

function tourSpectators(mt, obj) {
  mt.entrants.forEach((n) => {
    if (!mt.duel || (n !== mt.duel.a && n !== mt.duel.b)) sendTo(n, obj);
  });
}

function tourFinish(winner) {
  const mt = tour.match;
  if (!mt) return;
  clearTimeout(mt.timer);
  tour.match = null;
  tour.started = false;
  tour.players.fill(null);
  tour.mods.fill(null);
  mt.entrants.forEach((n) => {
    sendTo(n, { t: "tOver", winner });
    const q = players.get(n);
    if (q) q.inGame = false;
  });
  if (winner) {
    players.forEach((q) => send(q.ws, { t: "announce", text: "Tournament winner: " + winner, by: "Tournament" }));
  }
  broadcastTour();
}

function tourDraw() {
  const mt = tour.match;
  if (!mt) return;
  clearTimeout(mt.timer);
  mt.duel = null;
  mt.entrants.forEach((n) => {
    if (!players.has(n)) {
      mt.entrants.delete(n);
      removeFromTour(n);
    }
  });
  const live = Array.from(mt.entrants);
  if (live.length <= 1) {
    tourFinish(live[0] || "");
    return;
  }
  const a = live.splice(Math.floor(Math.random() * live.length), 1)[0];
  const b = live[Math.floor(Math.random() * live.length)];
  const msg = { t: "tourDraw", a, b, seed: Math.floor(Math.random() * 1000000) };
  broadcastTour();
  mt.entrants.forEach((n) => sendTo(n, msg));
  mt.timer = setTimeout(() => tourDuel(a, b), TOUR_DRAW_MS);
}

function tourDuel(a, b) {
  const mt = tour.match;
  if (!mt) return;
  const pa = players.get(a);
  const pb = players.get(b);
  if (!pa || !pb || !mt.entrants.has(a) || !mt.entrants.has(b)) {
    tourDraw();
    return;
  }
  removeFromQueue(a);
  removeFromQueue(b);
  leave(a);
  leave(b);
  const r = { host: a, guest: b, guestReady: true, queue: true, tour: true, paid: false, res: {} };
  rooms.set(a, r);
  pa.room = a;
  pb.room = a;
  pa.inGame = true;
  pb.inGame = true;
  pa.mv = null;
  pb.mv = null;
  mt.duel = { a, b, room: r, pos: new Map(), pose: new Map(), moved: new Map(), deaths: {}, T: 0 };
  tourSpectators(mt, { t: "tourWatch", a, b });
  startDuel(a, r, false);
  mt.duel.T = r.startAt;
}

function tourClearRoom(d) {
  const r = d.room;
  clearTimeout(r.goTimer);
  clearTimeout(r.resTimer);
  if (rooms.get(r.host) === r) rooms.delete(r.host);
  [d.a, d.b].forEach((n) => {
    const q = players.get(n);
    if (q && q.room === r.host) {
      q.room = null;
      q.inGame = false;
      q.duelHit = null;
    }
  });
}

function tourDuelEnd(winner) {
  const mt = tour.match;
  const d = mt && mt.duel;
  if (!d) return;
  const loser = winner === d.a ? d.b : d.a;
  tourClearRoom(d);
  tourSpectators(mt, { t: "tourResult", winner, loser });
  mt.duel = null;
  mt.entrants.delete(loser);
  removeFromTour(loser);
  sendTo(loser, { t: "tourOut" });
  broadcastTour();
  clearTimeout(mt.timer);
  mt.timer = setTimeout(tourDraw, TOUR_GAP_MS);
}

function tourDecide(d) {
  const mt = tour.match;
  if (!mt || mt.duel !== d) return;
  const res = d.room.res;
  const da = d.deaths[d.a] || 0;
  const db = d.deaths[d.b] || 0;
  let winner = da < db ? d.a : db < da ? d.b : (Math.random() < 0.5 ? d.a : d.b);
  if (res[d.a] === true && res[d.b] !== true) winner = d.a;
  if (res[d.b] === true && res[d.a] !== true) winner = d.b;
  tourDuelEnd(winner);
}

function tourDrop(name, kicked) {
  const mt = tour.match;
  if (!mt || !mt.entrants.has(name)) return;
  const d = mt.duel;
  if (d && (d.a === name || d.b === name)) {
    const other = d.a === name ? d.b : d.a;
    sendTo(other, { t: "roomClosed" });
    tourDuelEnd(other);
    if (kicked) sendTo(name, { t: "roomClosed" });
    return;
  }
  mt.entrants.delete(name);
  removeFromTour(name);
  const q = players.get(name);
  if (q) q.inGame = false;
  if (kicked) sendTo(name, { t: "tourOut" });
  broadcastTour();
  if (mt.entrants.size <= 1) tourFinish(Array.from(mt.entrants)[0] || "");
}

function tourRelay(me, data) {
  const mt = tour.match;
  const d = mt && mt.duel;
  if (!d || (me !== d.a && me !== d.b)) return;
  if (data.k === "pos") {
    const lp = d.pose.get(me);
    if (!lp || Math.abs(data.x - lp.x) > 0.05 || Math.abs(data.z - lp.z) > 0.05
      || Math.abs((data.yaw || 0) - lp.yaw) > 0.02) {
      d.pose.set(me, { x: data.x, z: data.z, yaw: data.yaw || 0 });
      d.moved.set(me, Date.now());
    }
    d.pos.set(me, {
      x: data.x, z: data.z, f: data.feet, yw: data.yaw, pt: data.pitch, hp: data.hp, gn: data.gun,
      rl: data.rl, pr: data.pr, cr: data.cr, sl: data.sl, ad: data.ads, ml: data.melee, mi: data.mi, ar: data.ar
    });
  } else if (data.k === "died") {
    d.deaths[me] = (d.deaths[me] || 0) + 1;
    tourSpectators(mt, { t: "tEvt", ev: "died", from: me, fx: Number(data.fx) || 0 });
  } else if (data.k === "shot" || data.k === "smoke" || data.k === "pad") {
    tourSpectators(mt, Object.assign({}, data, { t: "tEvt", ev: data.k, from: me }));
  }
}

function startDuel(key, r, queued) {
  const a = players.get(r.host);
  const b = players.get(r.guest);
  if (!a || !b) return;
  const lead = (x, y) => (x.ws.ver >= 7 ? 3000
    : (x.ws.ver === 6 && y.ws.ver >= 6 ? 3900 : 6900) + (queued ? 1100 : 0));
  const wait = Math.max(lead(a, b), lead(b, a));
  clearTimeout(r.goTimer);
  r.intro = null;
  r.startAt = Date.now() + wait;
  const stamp = r.startAt;
  [[a, b], [b, a]].forEach(([x, y]) => {
    const msg = {
      t: "start", host: r.host, guest: r.guest, tour: !!r.tour, at: r.startAt,
      sync: x.ws.ver === 6 && y.ws.ver >= 6, timed: x.ws.ver >= 7
    };
    const delay = wait - lead(x, y);
    if (delay <= 0) {
      send(x.ws, msg);
      return;
    }
    if (x.ws.ver >= 7) send(x.ws, { t: "found", host: r.host, guest: r.guest });
    setTimeout(() => {
      if (rooms.get(key) === r && r.startAt === stamp && r.guest === msg.guest) send(x.ws, msg);
    }, delay);
  });
}

function t2Msg(r) {
  return {
    t: "t2Room", host: r.host, slots: r.slots.map((n) => n || ""), ready: r.ready,
    guns: r.slots.map((n) => (n && players.get(n) ? players.get(n).gun2 || 0 : 0))
  };
}

function t2Push(r) {
  const msg = t2Msg(r);
  r.slots.forEach((n) => { if (n) sendTo(n, msg); });
}

function t2Join(p, r) {
  if (r.live >= 0 || p.inGame) {
    send(p.ws, { t: "t2Msg", msg: "That match already started" });
    return;
  }
  const slot = [0, 2, 1, 3].find((i) => !r.slots[i]);
  if (slot === undefined) {
    send(p.ws, { t: "t2Full" });
    return;
  }
  removeFromQueue(p.name);
  leave(p.name);
  r.slots[slot] = p.name;
  r.ready[slot] = false;
  p.t2 = r.host;
  t2Push(r);
}

function t2End(r, win) {
  if (r.live < 0) return;
  clearTimeout(r.goTimer);
  const room = ffa[r.live];
  ffa[r.live] = new Map();
  r.live = -1;
  r.slots.forEach((n, i) => {
    r.ready[i] = n === r.host;
    const p = n ? players.get(n) : null;
    if (!p) return;
    if (room.has(n)) {
      p.ffa = -1;
      p.active = false;
      p.inGame = false;
    }
    send(p.ws, { t: "t2Over", win });
  });
  t2Push(r);
}

function t2Leave(name) {
  const p = players.get(name);
  if (!p || !p.t2) return;
  const r = t2.get(p.t2);
  if (r && r.live >= 0 && ffa[r.live].has(name)) ffaLeave(name);
  p.t2 = null;
  if (!r) return;
  const i = r.slots.indexOf(name);
  if (i >= 0) {
    r.slots[i] = null;
    r.ready[i] = false;
  }
  if (name !== r.host) {
    t2Push(r);
    return;
  }
  if (r.live >= 0) t2End(r, -1);
  t2.delete(r.host);
  r.slots.forEach((n) => {
    const q = n ? players.get(n) : null;
    if (q) {
      q.t2 = null;
      send(q.ws, { t: "t2Closed" });
    }
  });
}

function t2Start(p) {
  const r = t2.get(p.name);
  if (!r || r.live >= 0) return;
  if (r.slots.some((n) => !n || !players.has(n))) {
    send(p.ws, { t: "t2Msg", msg: "All four slots must be filled" });
    return;
  }
  if (r.slots.some((n, i) => n !== r.host && !r.ready[i])) {
    send(p.ws, { t: "t2Msg", msg: "Everyone must be ready" });
    return;
  }
  let idx = 2;
  while (ffa[idx] && ffa[idx].size > 0) idx++;
  const room = new Map();
  room.duo = r;
  ffa[idx] = room;
  r.live = idx;
  r.score = [0, 0];
  r.goAt = 0;
  r.waiting = new Set();
  const old = [];
  r.slots.forEach((n) => {
    const q = players.get(n);
    removeFromQueue(n);
    room.set(n, {
      pos: null, sent: null, kills: 0, dead: false, deadAt: 0, lastHit: null,
      mv: null, lastHitAt: 0, lastShot: 0, perfect: 0, owner: q
    });
    q.ffa = idx;
    q.inGame = true;
    if (q.t2v >= 2) {
      r.waiting.add(n);
      send(q.ws, { t: "t2Start", slots: r.slots });
    } else {
      old.push(q);
    }
  });
  r.old = old;
  if (r.waiting.size) r.goTimer = setTimeout(() => t2Go(r), 15000);
  else t2Go(r);
}

// one shared start time: updated clients play the 3 s intro, older ones are sent in late
function t2Go(r) {
  if (r.live < 0 || r.goAt) return;
  clearTimeout(r.goTimer);
  r.goAt = Date.now() + 3300;
  const room = ffa[r.live];
  room.forEach((v, n) => {
    const q = players.get(n);
    if (q && q.t2v >= 2) send(q.ws, { t: "t2Go", at: r.goAt });
  });
  const live = r.live;
  const slots = r.slots.slice();
  r.old.forEach((q) => setTimeout(() => {
    if (r.live === live && q.ffa === live) send(q.ws, { t: "t2Start", slots });
  }, 1500));
}

function t2Handle(p, m) {
  if (m.gun !== undefined) p.gun2 = Math.min(4, Math.max(0, m.gun | 0));
  const mine = p.t2 ? t2.get(p.t2) : null;
  if (m.v !== undefined) p.t2v = m.v | 0;
  switch (m.t) {
    case "t2Move": {
      if (!mine || mine.live >= 0) break;
      const to = Number(m.slot);
      const from = mine.slots.indexOf(p.name);
      if (from < 0 || !(to >= 0 && to < 4) || !Number.isInteger(to) || mine.slots[to]) break;
      mine.slots[to] = p.name;
      mine.slots[from] = null;
      mine.ready[to] = p.name === mine.host;
      mine.ready[from] = false;
      t2Push(mine);
      break;
    }
    case "t2Loaded": {
      if (!mine || mine.live < 0 || !mine.waiting) break;
      mine.waiting.delete(p.name);
      if (!mine.waiting.size) t2Go(mine);
      break;
    }
    case "t2List": {
      const list = [];
      t2.forEach((r) => {
        if (r.live < 0) list.push({ host: r.host, n: r.slots.filter(Boolean).length });
      });
      send(p.ws, { t: "t2List", list: list.slice(0, 40) });
      break;
    }
    case "t2Create": {
      if (p.inGame) break;
      t2Leave(p.name);
      removeFromQueue(p.name);
      leave(p.name);
      const r = { host: p.name, slots: [p.name, null, null, null], ready: [true, false, false, false], live: -1, score: [0, 0], invited: new Set() };
      t2.set(p.name, r);
      p.t2 = p.name;
      t2Push(r);
      break;
    }
    case "t2Join":
    case "t2Accept": {
      const r = t2.get(String(m.host || ""));
      if (!r) {
        send(p.ws, { t: "t2Msg", msg: "Lobby no longer exists" });
        break;
      }
      if (m.t === "t2Accept" && !r.invited.delete(p.name)) break;
      if (p.t2 === r.host) break;
      t2Leave(p.name);
      t2Join(p, r);
      break;
    }
    case "t2Decline":
      if (t2.has(String(m.host || ""))) sendTo(String(m.host), { t: "t2Msg", msg: p.name + " declined your invite" });
      break;
    case "t2Invite": {
      const to = String(m.to || "");
      const q = players.get(to);
      if (!mine || mine.host !== p.name) break;
      let msg = "Invite sent to " + to;
      if (mine.slots.every(Boolean)) msg = "Lobby is full";
      else if (!q || to === p.name) msg = "Player offline";
      else if (q.busy) msg = "Player is on Busy Mode";
      else if (q.inGame || q.room || q.t2) msg = "Player is busy";
      else {
        mine.invited.add(to);
        send(q.ws, { t: "t2Invited", from: p.name });
      }
      send(p.ws, { t: "t2Msg", msg });
      break;
    }
    case "t2Ready": {
      if (!mine || mine.live >= 0 || mine.host === p.name) break;
      const i = mine.slots.indexOf(p.name);
      if (i >= 0) {
        mine.ready[i] = !mine.ready[i];
        t2Push(mine);
      }
      break;
    }
    case "t2Start":
      t2Start(p);
      break;
    case "t2Leave":
      t2Leave(p.name);
      break;
  }
}

function ffaLeave(name) {
  t2.forEach((r) => {
    if (r.live >= 0 && r.waiting && r.waiting.delete(name) && !r.waiting.size) setImmediate(() => t2Go(r));
  });
  for (let m = 0; m < ffa.length; m++) {
    const room = ffa[m];
    if (room.delete(name)) {
      room.forEach((v, n) => sendTo(n, { t: "fOut", n: name }));
      const r = room.duo;
      if (r) {
        const left = [0, 1].map((t) => r.slots.slice(t * 2, t * 2 + 2).some((n) => n && room.has(n)));
        if (!left[0] || !left[1]) t2End(r, left[0] ? 0 : 1);
      }
    }
  }
  const p = players.get(name);
  if (p) {
    p.ffa = -1;
    p.active = false;
  }
}

function ffaCountMsg() {
  return { t: "ffaCount", a: ffa[0].size, b: ffa[1].size };
}

setInterval(() => {
  const mt = tour.match;
  if (mt && mt.duel && mt.duel.pos.size > 0) {
    const arr = [];
    mt.duel.pos.forEach((d, n) => { d.n = n; arr.push(d); });
    mt.duel.pos.clear();
    tourSpectators(mt, { t: "tSnap", p: arr });
  }
  for (let m = 0; m < ffa.length; m++) {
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
    const old = legacy({ t: "fSnap", p: arr });
    room.forEach((v, n) => {
      const q = players.get(n);
      if (q && q.ws.readyState === 1) q.ws.send(q.ws.v5 ? msg : old);
    });
  }
}, 100);

setInterval(() => {
  const now = Date.now();
  players.forEach((p) => {
    if (p.active && now - p.last > 12000) {
      try { p.ws.terminate(); } catch (e) {}
    }
  });
}, 1000);

wss.on("connection", (ws, req) => {
  const ip = ipOf(req);
  // ws raises "error" for oversized or broken frames and then closes the socket itself
  ws.on("error", () => {});
  sockets.set(ip, (sockets.get(ip) || 0) + 1);
  ws.once("close", () => {
    if (sockets.get(ip) > 1) sockets.set(ip, sockets.get(ip) - 1);
    else sockets.delete(ip);
  });
  if (sockets.get(ip) > MAX_SOCKETS_PER_IP || badLoginCount(ip) >= MAX_BAD_LOGINS) {
    ws.close();
    return;
  }
  let checking = false;
  let me = null;
  const loginTimer = setTimeout(() => { if (!me) ws.terminate(); }, LOGIN_TIMEOUT_MS);
  ws.once("close", () => clearTimeout(loginTimer));
  let tokens = 120;
  let lastT = Date.now();
  if (ws._socket && ws._socket.setNoDelay) ws._socket.setNoDelay(true);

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
    if (!m || typeof m !== "object") return;

    if (m.t === "ping") {
      if (me) {
        const pp = players.get(me);
        if (pp) pp.last = Date.now();
      }
      send(ws, { t: "pong", n: m.n, st: Date.now() });
      return;
    }

    if (m.t === "login") {
      if (me || checking || badLoginCount(ip) >= MAX_BAD_LOGINS) return;
      const name = guard.sanitizeName(m.name);
      if (name.length < 3) {
        send(ws, { t: "error", msg: "Bad username" });
        return;
      }
      ws.v5 = Number(m.cv) >= 5;
      ws.ver = Number(m.cv) || 0;
      checking = true;
      guard.checkLogin(m, name, (res) => {
        checking = false;
        if (res.auth) addBadLogin(ip);
        if (ws.readyState !== 1 || me) return;
        const lower = name.toLowerCase();
        const nb = bans.get(lower);
        if (nb || res.banned) {
          send(ws, { t: "banned", reason: nb ? nb.reason : res.reason });
          setTimeout(() => { try { ws.close(); } catch (e) {} }, 400);
          return;
        }
        if (!res.ok) {
          send(ws, { t: "error", msg: res.msg });
          setTimeout(() => { try { ws.close(); } catch (e) {} }, 400);
          return;
        }
        let real = name;
        if (known.has(lower)) {
          real = known.get(lower);
        } else {
          known.set(lower, name);
          saveSocial();
        }
        const old = players.get(real);
        if (old && old.ws !== ws) {
          try { old.ws.close(); } catch (e) {}
        }
        const pl = {
          ws, ip, name: real, uid: res.uid || "", verified: !!res.verified, trust: res.trust,
          room: null, busy: false, inGame: false, lastInvite: 0, last: Date.now(),
          active: false, ffa: -1, lastChat: 0, lastPos: null, mv: null, lastHitAt: 0, perfect: 0
        };
        players.set(real, pl);
        me = real;
        send(ws, {
          t: "loggedIn",
          name: real,
          isMod: isModN(real),
          tourShow: tour.isPublic || isModN(real)
        });
        send(ws, badgeMsg());
        pushFriends(real);
        notifyFriends(real);
        const reqs = friendReqs.get(real);
        if (reqs) reqs.forEach((f) => send(ws, { t: "friendReq", from: f, live: false }));
        send(ws, tourPayload());
        vote.onLogin(pl);
        sendSkins(pl);
        send(ws, { t: "ghist", list: gHist.filter((x) => x.id > (Number(m.after) || 0)) });
      });
      return;
    }

    if (!me) return;
    const p = players.get(me);
    if (!p || p.ws !== ws) return;
    p.last = Date.now();
    const now = Date.now();
    p.lastAct = now;

    switch (m.t) {
      case "busy":
        p.busy = !!m.on;
        break;

      case "status":
        p.inGame = m.mode === "game";
        if (p.inGame) removeFromQueue(me);
        if (!p.inGame) p.active = false;
        break;

      case "queue": {
        if (p.inGame || p.t2) {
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

      case "queueCancel":
        removeFromQueue(me);
        break;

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
          const empty = { t: "room", host: "", guest: "", guestReady: false };
          if (a) send(a.ws, empty);
          if (b) send(b.ws, empty);
        } else if (r && r.guest) {
          r.guestReady = false;
          broadcastRoom(r);
        }
        break;
      }

      case "matchResult": {
        const r = p.room ? rooms.get(p.room) : null;
        if (!r || !r.guest || !r.startAt || r.paid) break;
        if (r.tour) {
          const mt = tour.match;
          const d = mt && mt.duel;
          if (!d || d.room !== r || now - r.startAt < 8000) break;
          const foe = d.a === me ? d.b : d.a;
          if (m.won && (d.deaths[foe] || 0) < 3) break;
          r.res[me] = !!m.won;
          if (r.res[foe] !== undefined) {
            settleMatch(r);
            tourDecide(d);
          } else {
            r.resTimer = setTimeout(() => { settleMatch(r); tourDecide(d); }, 3000);
          }
          break;
        }
        if (now - r.startAt < 20000) break;
        r.res = r.res || {};
        r.res[me] = !!m.won;
        const other = r.host === me ? r.guest : r.host;
        if (r.res[other] === undefined) setTimeout(() => settleMatch(r), 2500);
        else settleMatch(r);
        break;
      }

      case "loadout": {
        const gun = Math.min(4, Math.max(0, m.gun | 0));
        const melee = m.melee === 1 || m.melee === 2 ? m.melee : 0;
        loadouts.set(me.toLowerCase(), { gun, melee });
        saveLoadouts();
        break;
      }

      case "profileGet": {
        const q = String(m.name || "").trim().toLowerCase();
        if (!q) break;
        const real = known.get(q) || String(m.name).trim();
        const l = loadouts.get(q);
        send(ws, {
          t: "profile",
          name: real,
          online: players.has(real),
          has: !!l,
          gun: l ? l.gun : 0,
          melee: l ? l.melee : 0
        });
        break;
      }

      case "population": {
        population.count((n) => send(ws, { t: "population", n }));
        break;
      }

      case "search": {
        const q = String(m.q || "").trim().toLowerCase();
        const list = [];
        const real = known.get(q);
        if (real && real !== me) list.push({ name: real, online: players.has(real) });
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
        if (tp.inGame || tp.room || tp.t2 || p.t2) {
          send(ws, { t: "error", msg: "Player is busy" });
          break;
        }
        if (now - p.lastInvite < INVITE_COOLDOWN) {
          send(ws, { t: "error", msg: "Wait 3 seconds before inviting again" });
          break;
        }
        if (p.room && p.room !== me) {
          send(ws, { t: "error", msg: "Leave your room first" });
          break;
        }
        if (!rooms.has(me)) rooms.set(me, { host: me, guest: null, guestReady: false });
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
        t2Leave(me);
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
        if (r.startAt > now) break;
        r.paid = false;
        r.res = null;
        startDuel(me, r, false);
        break;
      }

      case "leave":
        removeFromQueue(me);
        leave(me);
        break;

      case "introDone": {
        const r = p.room ? rooms.get(p.room) : null;
        const n = Math.floor(Number(m.n));
        if (!r || !r.guest || !(n >= 0 && n < 100)) break;
        if (!r.intro || r.intro.start !== r.startAt) r.intro = { start: r.startAt, n: -1, sent: -1, who: new Set() };
        const it = r.intro;
        const opp = players.get(r.host === me ? r.guest : r.host);
        if (opp && opp.ws.ver >= 7) {
          setTimeout(() => sendTo(me, { t: "go", n }), n === 0 ? Math.max(0, r.startAt - now) : 4000);
          break;
        }
        if (n <= it.sent) {
          send(ws, { t: "go", n: it.sent });
          break;
        }
        const go = () => {
          if (r.intro !== it || it.sent >= n) return;
          it.sent = n;
          clearTimeout(r.goTimer);
          sendTo(r.host, { t: "go", n });
          sendTo(r.guest, { t: "go", n });
        };
        if (it.n !== n) {
          it.n = n;
          it.who.clear();
          clearTimeout(r.goTimer);
          r.goTimer = setTimeout(go, 10000);
        }
        it.who.add(me);
        if (it.who.has(r.host) && it.who.has(r.guest)) go();
        break;
      }

      case "relay": {
        const r = p.room ? rooms.get(p.room) : null;
        if (!r) break;
        const otherName = r.host === me ? r.guest : r.host;
        const other = otherName ? players.get(otherName) : null;
        if (!guard.relayOk(p, other, m.data, now)) break;
        p.active = true;
        if (r.tour) tourRelay(me, m.data);
        if (other && m.data.k === "hit") {
          other.duelHit = { by: me, t: now, head: !!m.data.head, gun: p.lastPos ? p.lastPos.gn : 0, ml: !!(p.lastPos && p.lastPos.ml) };
        } else if (other && m.data.k === "died") {
          const h = p.duelHit;
          p.duelHit = null;
          if (h && h.by === otherName && now - h.t < 5000) {
            const pts = h.head ? HEAD_PTS : KILL_PTS;
            sendTo(otherName, { t: "scoreAdd", pts, total: addScore(otherName, pts, h.gun) });
            addSkinKill(otherName, h.gun, h.ml);
          }
        }
        if (otherName) sendTo(otherName, { t: "relay", data: m.data });
        if (other && m.data.k === "died") sendFeed([me, otherName], otherName, me);
        break;
      }

      case "friendReq": {
        let target = guard.sanitizeName(m.to);
        const lower = target.toLowerCase();
        if (target.length < 3 || lower === me.toLowerCase()) {
          send(ws, { t: "error", msg: "Invalid player" });
          break;
        }
        if (known.has(lower)) target = known.get(lower);
        else known.set(lower, target);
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
        sendTo(target, { t: "friendReq", from: me, live: true });
        send(ws, { t: "info", msg: "Friend request sent to " + target });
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

      case "friendDecline":
        fset(friendReqs, me).delete(String(m.from || ""));
        saveSocial();
        break;

      case "unfriend": {
        const other = String(m.name || "");
        fset(friends, me).delete(other);
        fset(friends, other).delete(me);
        saveSocial();
        pushFriends(me);
        pushFriends(other);
        break;
      }

      case "pm": {
        const to = String(m.to || "");
        const text = String(m.text || "").trim().slice(0, 200);
        if (!text || now - p.lastChat < 400) break;
        p.lastChat = now;
        if (!fset(friends, me).has(to)) {
          send(ws, { t: "error", msg: "You can only message friends" });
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
        if (!text || now - p.lastChat < 700) break;
        p.lastChat = now;
        const mod = isModN(me);
        lastChatId = Math.max(now, lastChatId + 1);
        gHist.push({ id: lastChatId, f: me, t: text, m: mod });
        if (gHist.length > 40) gHist.shift();
        const msg = { t: "gmsg", id: lastChatId, from: me, text, m: mod };
        players.forEach((q) => send(q.ws, msg));
        break;
      }

      case "gHist":
        send(ws, { t: "ghist", list: gHist.filter((x) => x.id > (Number(m.after) || 0)) });
        break;

      case "lbGet": {
        const gun = Number.isInteger(m.gun) ? Math.max(0, Math.min(4, m.gun)) : 0;
        const list = leaderboardList(gun);
        const idx = list.findIndex((x) => x.n === me);
        send(ws, {
          t: "lb",
          gun,
          list: list.slice(0, 20),
          me: { r: idx >= 0 ? idx + 1 : 0, n: me, s: scoreOf(me, gun) }
        });
        break;
      }

      case "modSearch": {
        if (!isModN(me)) break;
        const q = String(m.q || "").trim().toLowerCase();
        const found = [];
        if (q.length > 0) {
          known.forEach((real, low) => {
            if (low.includes(q)) {
              const b = bans.get(low);
              found.push({ n: real, b: !!b, r: b ? b.reason : "", s: low.startsWith(q) ? 0 : 1 });
            }
          });
        }
        found.sort((a, b) => a.s - b.s || a.n.localeCompare(b.n));
        send(ws, { t: "modResults", list: found.slice(0, 5).map((x) => ({ n: x.n, b: x.b, r: x.r })) });
        break;
      }

      case "modBan": {
        if (!isModN(me)) break;
        const low = String(m.name || "").toLowerCase();
        const real = known.get(low);
        const reason = String(m.reason || "").trim().slice(0, 120);
        if (!real) {
          send(ws, { t: "error", msg: "Account not found" });
          break;
        }
        if (isMod(real)) {
          send(ws, { t: "error", msg: "You cannot ban a moderator" });
          break;
        }
        if (reason.length === 0) {
          send(ws, { t: "error", msg: "Reason required" });
          break;
        }
        if (!modAllowed(p, "ban", { name: real, reason }, 10)) break;
        bans.set(low, { name: real, reason, by: me, at: now });
        saveBans();
        guard.banName(real, reason);
        const tp = players.get(real);
        if (tp) {
          send(tp.ws, { t: "banned", reason });
          setTimeout(() => { try { tp.ws.close(); } catch (e) {} }, 400);
        }
        send(ws, { t: "modOk", msg: real + " was banned" });
        break;
      }

      case "modUnban": {
        if (!isModN(me)) break;
        const low = String(m.name || "").toLowerCase();
        if (!modAllowed(p, "unban", { name: low }, 30)) break;
        if (bans.delete(low)) {
          saveBans();
          guard.unbanName(low);
          send(ws, { t: "modOk", msg: (known.get(low) || low) + " was unbanned" });
        } else {
          send(ws, { t: "error", msg: "That account is not banned" });
        }
        break;
      }

      case "modAnnounce": {
        if (!isModN(me)) break;
        const text = String(m.text || "").trim().slice(0, 160);
        if (text.length === 0) break;
        if (!modAllowed(p, "announce", { text }, 5)) break;
        players.forEach((q) => send(q.ws, { t: "announce", text, by: me }));
        send(ws, { t: "modOk", msg: "Announcement sent" });
        break;
      }

      case "tourToggle": {
        if (!isModN(me) || !modAllowed(p, "tourToggle", { on: !!m.on }, 20)) break;
        tour.isPublic = !!m.on;
        if (!tour.isPublic && !tour.match) {
          for (let i = 0; i < TOUR_SLOTS; i++) {
            const n = tour.players[i];
            if (n && !isModN(n)) {
              tour.players[i] = null;
              sendTo(n, { t: "tourKicked", by: me });
            }
          }
        }
        broadcastTourVis();
        broadcastTour();
        break;
      }

      case "tourEnter":
        tourEnter(p);
        break;

      case "tourJoin": {
        const slot = Number(m.slot);
        if (tour.match) {
          send(ws, { t: "error", msg: "THE GAME IS STARTED." });
          break;
        }
        if (!(ws.ver >= 7)) {
          send(ws, { t: "error", msg: "Update the game to join the tournament" });
          break;
        }
        if (!tour.isPublic && !isModN(me)) {
          send(ws, { t: "error", msg: "Tournament is private" });
          break;
        }
        if (!(slot >= 0 && slot < TOUR_SLOTS) || tour.players[slot] !== null) break;
        removeFromTour(me);
        tour.players[slot] = me;
        broadcastTour();
        break;
      }

      case "tourModSeat": {
        if (!isModN(me) || tour.match || !(ws.ver >= 7)) break;
        const slot = Number(m.slot);
        if (!(slot >= 0 && slot < TOUR_MOD_SLOTS) || tour.mods[slot] !== null) break;
        removeFromTour(me);
        tour.mods[slot] = me;
        broadcastTour();
        break;
      }

      case "tourLeave":
        if (tour.match) break;
        removeFromTour(me);
        broadcastTour();
        break;

      case "tourStart": {
        if (!isModN(me) || !tour.mods.some((x) => x === me)) {
          send(ws, { t: "error", msg: "Sit in a moderator slot to start" });
          break;
        }
        if (tour.match) break;
        const list = [...tour.players, ...tour.mods].filter((n) => n && players.has(n));
        if (list.length < 2) {
          send(ws, { t: "error", msg: "Need at least 2 players" });
          break;
        }
        tour.match = { entrants: new Set(list), duel: null, timer: null };
        tour.started = true;
        list.forEach((n) => {
          t2Leave(n);
          removeFromQueue(n);
          leave(n);
          const q = players.get(n);
          if (q) q.inGame = true;
        });
        tourDraw();
        break;
      }

      case "tourKick": {
        if (!isModN(me) || tour.match) break;
        const target = String(m.name || "");
        removeFromTour(target);
        sendTo(target, { t: "tourKicked", by: me });
        broadcastTour();
        break;
      }

      case "tLeave":
        tourDrop(me);
        break;

      case "aura":
        p.auraOff = m.on === false;
        pushBadges();
        break;

      case "t2Move":
      case "t2Loaded":
      case "t2List":
      case "t2Create":
      case "t2Join":
      case "t2Accept":
      case "t2Decline":
      case "t2Invite":
      case "t2Ready":
      case "t2Start":
      case "t2Leave":
        t2Handle(p, m);
        break;

      case "ffaCount":
        send(ws, ffaCountMsg());
        break;

      case "ffaJoin": {
        const mp = Number(m.map);
        if (!(mp === 0 || mp === 1)) break;
        if (tour.match || p.room || p.t2) {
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
          pos: null, sent: null, kills: 0, dead: false, deadAt: 0, lastHit: null,
          mv: null, lastHitAt: 0, lastShot: 0, perfect: 0, owner: p
        });
        p.ffa = mp;
        p.inGame = true;
        send(ws, { t: "ffaJoined", map: mp, names: others });
        others.forEach((n) => sendTo(n, { t: "fIn", n: me }));
        break;
      }

      case "ffaPos": {
        if (p.ffa < 0 || !m.d) break;
        const v = ffa[p.ffa].get(me);
        if (!v) break;
        if (v.dead) {
          if (now - v.deadAt < 4000) break;
          v.dead = false;
          v.mv = null;
          ffa[p.ffa].forEach((x, n) => {
            if (n !== me) sendTo(n, { t: "fEvt", ev: "spawn", from: me });
          });
        }
        if (!guard.moveOk(v.mv, m.d, now)) break;
        v.mv = { x: m.d.x, z: m.d.z, f: m.d.f, t: now };
        v.pos = m.d;
        p.active = true;
        break;
      }

      case "ffaEvt": {
        if (p.ffa < 0) break;
        const room = ffa[p.ffa];
        const mine = room.get(me);
        if (!mine) break;
        if (m.ev === "hit") {
          const to = String(m.to || "");
          const tv = room.get(to);
          if (!tv || tv.dead || mine.dead || to === me) break;
          if (room.duo && !(room.duo.goAt && Date.now() >= room.duo.goAt - 150)) break;
          if (room.duo && Math.floor(room.duo.slots.indexOf(me) / 2) === Math.floor(room.duo.slots.indexOf(to) / 2)) break;
          const dmg = Number(m.dmg) || 0;
          if (!guard.hitOk(mine, tv, dmg, now)) break;
          tv.lastHit = { by: me, t: now, head: !!m.head, gun: Number(mine.pos.gn) || 0, ml: !!mine.pos.ml };
          sendTo(to, { t: "fEvt", ev: "hit", from: me, dmg });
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
            if (n !== me) sendTo(n, { t: "fEvt", ev: "died", from: me, fx: Number(m.fx) || 0 });
          });
          if (lh && now - lh.t < 5000 && room.has(lh.by) && lh.by !== me) {
            const kv = room.get(lh.by);
            kv.kills++;
            sendFeed(Array.from(room.keys()), lh.by, me);
            const pts = lh.head ? HEAD_PTS : KILL_PTS;
            sendTo(lh.by, { t: "fKill", k: kv.kills, pts, gun: lh.gun, ml: lh.ml,
              total: addScore(lh.by, pts, lh.gun) });
            addSkinKill(lh.by, lh.gun, lh.ml);
            const r = room.duo;
            if (r) {
              const team = Math.floor(r.slots.indexOf(lh.by) / 2);
              r.score[team]++;
              room.forEach((x, n) => sendTo(n, { t: "t2Score", a: r.score[0], b: r.score[1] }));
              if (r.score[team] >= T2_WIN) t2End(r, team);
            }
          }
        } else if (m.ev === "pad" && !mine.dead) {
          room.forEach((x, n) => {
            if (n !== me) sendTo(n, { t: "fEvt", ev: "pad", from: me, x: m.x, y: m.y, z: m.z });
          });
        } else if (m.ev === "smoke" && !mine.dead) {
          room.forEach((x, n) => {
            if (n !== me) sendTo(n, { t: "fEvt", ev: "smoke", from: me, sx: m.sx, sy: m.sy, sz: m.sz, vx: m.vx, vy: m.vy, vz: m.vz });
          });
        } else if (m.ev === "shot" && !mine.dead) {
          const gun = Math.max(0, Math.min(4, Number(m.g) || 0));
          const gdef = guard.GUNS[gun] || guard.GUNS[1] || { rate: 0.9 };
          if (now - mine.lastShot < gdef.rate * 600) break;
          mine.lastShot = now;
          const a = mine.pos;
          room.forEach((x, n) => {
            if (n === me) return;
            if (a && x.pos) {
              const dx = a.x - x.pos.x;
              const dz = a.z - x.pos.z;
              if (dx * dx + dz * dz > 4900) return;
            }
            sendTo(n, { t: "fEvt", ev: "shot", from: me, g: gun });
          });
        }
        break;
      }

      case "ffaLeave":
        ffaLeave(me);
        p.inGame = false;
        break;

      case "skinGet":
        sendSkins(p);
        break;

      case "skinSync":
        if (!guard.enforcing() || p.verified) mergeSkin(me, ws.ver >= 6 ? m : { off: m.off, on: 0, u: m.u });
        sendSkins(p);
        break;

      case "voteGet":
      case "voteMode":
      case "voteCreate":
      case "voteCast":
        vote.handle(p, m, ws);
        break;

      default:
        break;
    }
  });

  ws.on("close", () => {
    if (!me) return;
    const p = players.get(me);
    if (p && p.ws === ws) {
      tourDrop(me);
      t2Leave(me);
      ffaLeave(me);
      removeFromQueue(me);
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
  console.log("Server running on port " + PORT + ", moderators loaded: " + modSet.size);
  if (!process.env.FIREBASE_API_KEY) console.log("WARNING: FIREBASE_API_KEY is not set, nobody can log in");
  if (!MOD_UIDS.size) console.log("WARNING: MOD_UIDS is not set, moderator actions are disabled");
});
