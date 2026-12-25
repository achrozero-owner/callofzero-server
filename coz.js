"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

module.exports = function (ctx) {
  const file = path.join(ctx.dataDir, "coz.json");
  const CODE = String(process.env.COZ_CODE || "6767");
  const TOUR_COINS = Number(process.env.TOUR_COINS || 3);
  let db = {};
  try {
    db = JSON.parse(fs.readFileSync(file, "utf8")) || {};
  } catch (e) {
    db = {};
  }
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
    if (!db[k]) db[k] = { n: name, c: 0, a: false };
    return db[k];
  }

  function view(name) {
    const r = db[String(name).toLowerCase()];
    return { t: "coz", coins: r ? r.c : 0, aura: !!(r && r.a) };
  }

  function push(name) {
    ctx.sendTo(name, view(name));
  }

  function auraOf(name) {
    const r = db[String(name).toLowerCase()];
    return !!(r && r.a);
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
    } else if (m.t === "auraSpin") {
      if (now - (p.lastSpin || 0) < 1500 || p.spinning) return;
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
      const win = crypto.randomInt(100) < 25;
      const slot = crypto.randomInt(8);
      if (win) r.a = true;
      p.aura = r.a;
      save();
      ctx.send(ws, { t: "auraResult", win, slot, coins: r.c, aura: r.a });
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
      console.log("COZ", p.name, "->", real, v);
      ctx.send(ws, { t: "modOk", msg: "Sent " + v + " COZ Coins to " + real });
    }
  }

  function onLogin(p) {
    p.aura = auraOf(p.name);
    ctx.send(p.ws, view(p.name));
  }

  return { handle, onLogin, add, auraOf, TOUR_COINS };
};
