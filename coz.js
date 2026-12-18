"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

module.exports = function (ctx) {
  const V = 2;
  const file = path.join(ctx.dataDir, "coz.json");
  const CODE = String(process.env.COZ_CODE || "6767");
  const TOUR_COINS = Number(process.env.TOUR_COINS || 3);
  let db = { _v: V, u: {} };
  try {
    const raw = fs.readFileSync(file, "utf8");
    const o = JSON.parse(raw);
    if (o && o._v === V && o.u) db = o;
  } catch (e) {}
  let timer = null;

  function save() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        fs.mkdirSync(ctx.dataDir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(db));
      } catch (e) {}
    }, 800);
  }

  function rec(name) {
    const k = String(name).toLowerCase();
    if (!db.u[k]) db.u[k] = { n: name, c: 0, a: false, o: true, s: crypto.randomInt(8), e: [] };
    if (db.u[k].o === undefined) db.u[k].o = true;
    return db.u[k];
  }

  function view(name) {
    const r = db.u[String(name).toLowerCase()];
    if (!r) return { t: "coz", coins: 0, aura: false, on: true, slot: -1, empties: [] };
    return { t: "coz", coins: r.c, aura: r.a, on: r.o !== false, slot: r.a ? r.s : -1, empties: r.e };
  }

  function push(name) {
    ctx.sendTo(name, view(name));
  }

  function auraOf(name) {
    const r = db.u[String(name).toLowerCase()];
    return !!(r && r.a && r.o !== false);
  }

  function add(name, n) {
    const r = rec(name);
    r.c = Math.min(99999, r.c + n);
    save();
    push(name);
  }

  function safeEq(a, b) {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  }

  function handle(p, m, ws) {
    const now = Date.now();
    if (m.t === "cozGet") {
      ctx.send(ws, view(p.name));
    } else if (m.t === "auraToggle") {
      if (now - (p.lastTog || 0) < 400) return;
      p.lastTog = now;
      const r = rec(p.name);
      r.o = !!m.on;
      p.aura = r.a && r.o;
      save();
      push(p.name);
    } else if (m.t === "auraSpin") {
      if (now - (p.lastSpin || 0) < 1500) return;
      p.lastSpin = now;
      const r = rec(p.name);
      if (r.a) {
        ctx.send(ws, { t: "auraErr", msg: "You already own this aura." });
        return;
      }
      if (r.c < 1) {
        ctx.send(ws, { t: "auraErr", msg: "You don't have enough COZ coins." });
        return;
      }
      r.c -= 1;
      const left = [];
      for (let i = 0; i < 8; i++) {
        if (i !== r.s && !r.e.includes(i)) left.push(i);
      }
      const win = left.length === 0 ? true : crypto.randomInt(100) < 40;
      let slot;
      if (win) {
        slot = r.s;
        r.a = true;
        p.aura = r.o !== false;
      } else {
        slot = left[crypto.randomInt(left.length)];
        r.e.push(slot);
      }
      save();
      ctx.send(ws, { t: "auraResult", win, slot, coins: r.c, aura: r.a, empties: r.e });
    } else if (m.t === "cozCode") {
      if (!ctx.isModN(p.name)) return;
      if ((p.cozLock || 0) > now) {
        ctx.send(ws, { t: "cozCode", ok: false });
        return;
      }
      if (safeEq(m.code, CODE)) {
        p.cozOk = true;
        p.cozFail = 0;
        ctx.send(ws, { t: "cozCode", ok: true });
      } else {
        p.cozFail = (p.cozFail || 0) + 1;
        if (p.cozFail >= 5) {
          p.cozLock = now + 30000;
          p.cozFail = 0;
        }
        ctx.send(ws, { t: "cozCode", ok: false });
      }
    } else if (m.t === "cozSend") {
      if (!ctx.isModN(p.name) || !p.cozOk) return;
      if (now - (p.lastSend || 0) < 800) return;
      p.lastSend = now;
      const real = ctx.known.get(String(m.name || "").toLowerCase());
      const v = Number(m.value);
      if (!real) {
        ctx.send(ws, { t: "error", msg: "Account not found" });
        return;
      }
      if (!Number.isInteger(v) || v < 1 || v > 99) {
        ctx.send(ws, { t: "error", msg: "Value must be 1 to 99" });
        return;
      }
      add(real, v);
      ctx.send(ws, { t: "modOk", msg: "Sent " + v + " COZ Coins to " + real });
    }
  }

  function onLogin(p) {
    p.aura = auraOf(p.name);
    ctx.send(p.ws, view(p.name));
  }

  return { handle, onLogin, add, auraOf, TOUR_COINS };
};
