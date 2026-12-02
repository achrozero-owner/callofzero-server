const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const players = new Map();
const rooms = new Map();
const pending = new Map();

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

function statsOf(name) {
  const p = players.get(name);
  return p ? { name: p.name, k: p.k, d: p.d, w: p.w } : null;
}

const friends = new Map();
const friendReqs = new Map();

function friendSet(name) {
  if (!friends.has(name)) friends.set(name, new Set());
  return friends.get(name);
}

function friendList(name) {
  return Array.from(friendSet(name)).map((n) => ({ name: n, online: players.has(n) }));
}

function pushFriends(name) {
  const p = players.get(name);
  if (p) send(p.ws, { t: "friends", list: friendList(name) });
}

function notifyFriends(name) {
  friendSet(name).forEach((f) => pushFriends(f));
}

function roomState(r) {
  const h = players.get(r.host);
  const g = r.guest ? players.get(r.guest) : null;
  return {
    t: "room",
    host: r.host,
    guest: r.guest || "",
    guestReady: r.guestReady,
    hk: h ? h.k : 0, hd: h ? h.d : 0, hw: h ? h.w : 0,
    gk: g ? g.k : 0, gd: g ? g.d : 0, gw: g ? g.w : 0
  };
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
      const name = String(m.name || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 16);
      if (name.length < 3) {
        send(ws, { t: "error", msg: "Bad username" });
        return;
      }
      const old = players.get(name);
      if (old && old.ws !== ws) {
        try { old.ws.close(); } catch (e) {}
      }
      players.set(name, { ws, name, k: m.k | 0, d: m.d | 0, w: m.w | 0, room: null });
      me = name;
      send(ws, { t: "loggedIn", name });
      pushFriends(name);
      notifyFriends(name);

      const pending = friendReqs.get(name);
      if (pending) {
        pending.forEach((f) => send(ws, { t: "friendReq", from: f, live: false }));
      }

      return;
    }

    if (!me) return;
    const p = players.get(me);
    if (!p || p.ws !== ws) return;

    switch (m.t) {
      case "search": {
        const q = String(m.q || "").toLowerCase();
        const list = [];
        players.forEach((o) => {
          if (o.name !== me && q.length > 0 && o.name.toLowerCase() === q && list.length < 1) {
            list.push({ name: o.name, online: true });
          }
        });
        send(ws, { t: "results", list });
        break;
      }

      case "friendReq": {
        const target = String(m.to || "");
        if (target.length < 3 || target === me) {
          send(ws, { t: "error", msg: "Invalid player" });
          break;
        }
        if (friendSet(me).has(target)) {
          send(ws, { t: "info", msg: "You are already friends" });
          break;
        }
        if (!friendReqs.has(target)) friendReqs.set(target, new Set());
        friendReqs.get(target).add(me);
        sendTo(target, { t: "friendReq", from: me, live: true });
        send(ws, { t: "info", msg: "Friend request sent to " + target });
        break;
      }

      case "friendAccept": {
        const from = String(m.from || "");
        if (friendReqs.has(me)) friendReqs.get(me).delete(from);
        friendSet(me).add(from);
        friendSet(from).add(me);
        pushFriends(me);
        pushFriends(from);
        break;
      }

      case "friendDecline": {
        const from = String(m.from || "");
        if (friendReqs.has(me)) friendReqs.get(me).delete(from);
        sendTo(from, { t: "info", msg: me + " declined your friend request" });
        break;
      }

      case "invite": {
        const target = String(m.to || "");
        const tp = players.get(target);
        if (!tp || target === me) {
          send(ws, { t: "error", msg: "Player offline" });
          break;
        }
        if (tp.room) {
          send(ws, { t: "error", msg: "Player is busy" });
          break;
        }
        if (p.room && p.room !== me) {
          send(ws, { t: "error", msg: "Leave your room first" });
          break;
        }
        if (!rooms.has(me)) {
          rooms.set(me, { host: me, guest: null, guestReady: false });
        }
        if (rooms.get(me).guest) {
          send(ws, { t: "error", msg: "Room is full" });
          break;
        }
        p.room = me;
        pending.set(target, me);
        sendTo(target, { t: "invited", from: me, k: p.k, d: p.d, w: p.w });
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
