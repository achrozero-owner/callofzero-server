"use strict";
const fs = require("fs");
const path = require("path");

module.exports = function (ctx) {
  const file = path.join(ctx.dataDir, "redeem.json");
  const CODE = "CALLOFZERO";
  const LIMIT = 50;
  let db = { count: 0, used: {} };
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8"));
    if (o && o.used) db = o;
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
    }, 500);
  }

  function hasLotus(name) {
    return !!db.used[String(name).toLowerCase()];
  }

  function handle(p, m, ws) {
    if (m.t !== "redeem") return;
    const now = Date.now();
    if (now - (p.lastRedeem || 0) < 600) return;
    p.lastRedeem = now;
    const code = String(m.code || "");
    const low = p.name.toLowerCase();
    if (db.used[low]) {
      ctx.send(ws, { t: "redeemResult", ok: false, reason: "used" });
      return;
    }
    if (code !== CODE) {
      ctx.send(ws, { t: "redeemResult", ok: false, reason: "invalid" });
      return;
    }
    if (db.count >= LIMIT) {
      ctx.send(ws, { t: "redeemResult", ok: false, reason: "limit" });
      return;
    }
    db.used[low] = true;
    db.count++;
    save();
    ctx.send(ws, { t: "redeemResult", ok: true });
  }

  function onLogin(p) {
    ctx.send(p.ws, { t: "lotusOwned", owned: hasLotus(p.name) });
  }

  return { handle, onLogin, hasLotus };
};
