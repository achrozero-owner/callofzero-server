const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SOCIAL_FILE = path.join(DATA_DIR, "social.json");
const INVITE_COOLDOWN = 3000;

const players = new Map();
const rooms = new Map();
const pending = new Map();
const known = new Map();
const friends = new Map();
const friendReqs = new Map();

function loadSocial() {
  try {
    const raw = JSON.parse(fs.readFileSync(SOCIAL_FILE, "utf8"));
    (raw.known || []).forEach((n) => known.set(n.toLowerCase(), n));
    Object.keys(raw.friends || {}).forEach((k) => friends.set(k, new Set(raw.friends[k])));
    Object.keys(raw.reqs || {}).forEach((k) => friendReqs.set(k, new Set(raw.reqs[k])));
  } catch (e) {}
}

let saveTimer = null;
function saveSocial() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const out = { known: Array.from(known.values()), friends: {}, reqs: {} };
      friends.forEach((v, k) => { out.friends[k] = Array.from(v); });
      friendReqs.forEach((v, k) => { out.reqs[k] = Array.from(v); });
      fs.writeFileSync(SOCIAL_FILE, JSON.stringify(out));
    } catch (e) {
      console.log("save failed", e.message);
    }
  }, 1500);
}
loadSocial();

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Call Of Zero server OK");
});

const wss = new WebSocketServer({ server });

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

wss.on("connection", (ws) => {
  let me = null;

  ws.on("message", (raw) => {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch (e) {
      return;
    }

    if (m.t === "ping") {
      send(ws, { t: "pong", n: m.n });
      return;
    }

    if (m.t === "login") {
      let name = String(m.name || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 16);
      if (name.length < 3) {
        send(ws, { t: "error", msg: "Bad username" });
        return;
      }
      const lower = name.toLowerCase();
      if (known.has(lower)) {
        name = known.get(lower);
      } else {
        known.set(lower, name);
        saveSocial();
      }
      const old = players.get(name);
      if (old && old.ws !== ws) {
        try { old.ws.close(); } catch (e) {}
      }
      players.set(name, { ws, name, room: null, busy: false, lastInvite: 0 });
      me = name;
      send(ws, { t: "loggedIn", name });
      pushFriends(name);
      notifyFriends(name);
      const reqs = friendReqs.get(name);
      if (reqs) reqs.forEach((f) => send(ws, { t: "friendReq", from: f, live: false }));
      return;
    }

    if (!me) return;
    const p = players.get(me);
    if (!p || p.ws !== ws) return;

    switch (m.t) {
      case "busy": {
        p.busy = !!m.on;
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
          send(ws, { t: "error", msg: target + " is in Busy Mode" });
          break;
        }
        if (tp.room) {
          send(ws, { t: "error", msg: "Player is busy" });
          break;
        }
        const now = Date.now();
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
        const s = { t: "start", host: r.host, guest: r.guest };
        sendTo(r.host, s);
        sendTo(r.guest, s);
        break;
      }

      case "leave": {
        leave(me);
        break;
      }

      case "relay": {
        const r = p.room ? rooms.get(p.room) : null;
        if (!r) break;
        const other = r.host === me ? r.guest : r.host;
        if (other) sendTo(other, { t: "relay", data: m.data });
        break;
      }

      case "friendReq": {
        let target = String(m.to || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 16);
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

      default:
        break;
    }
  });

  ws.on("close", () => {
    if (!me) return;
    const p = players.get(me);
    if (p && p.ws === ws) {
      leave(me);
      players.delete(me);
      notifyFriends(me);
    }
  });
});

setInterval(() => {
  wss.clients.forEach((c) => {
    if (c.readyState === 1) c.ping();
  });
}, 25000);

server.listen(PORT, () => {
  console.log("Server running on port " + PORT);
});
