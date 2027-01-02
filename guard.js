
"use strict";
const fs = require("fs");
const path = require("path");
const https = require("https");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const ID_FILE = path.join(DATA_DIR, "idmap.json");
const DEV_FILE = path.join(DATA_DIR, "devmap.json");
const UBAN_FILE = path.join(DATA_DIR, "uidbans.json");
const API_KEY = process.env.FIREBASE_API_KEY || "";
const MIN_VERSION = Number(process.env.MIN_VERSION || 0);
const SIGS = (process.env.APK_SIGS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const DEV_EXEMPT = new Set((process.env.DEV_EXEMPT || "achrozero").split(",")
  .map((s) => s.trim().toLowerCase()).filter(Boolean));

const GUNS = [
  { rate: 0.30, maxDmg: 150, range: 50 },
  { rate: 0.90, maxDmg: 220, range: 450 },
  { rate: 0.90, maxDmg: 220, range: 450 },
  { rate: 0.07, maxDmg: 45, range: 120 },
  { rate: 0.90, maxDmg: 220, range: 450 }
];
const MELEE = { rate: 0.45, maxDmg: 60, range: 6 };
const MAX_SPEED = 24;
const MAX_VSPEED = 38;

const nameToUid = new Map();
const uidToName = new Map();
const DEVICE_MAX = Number(process.env.DEVICE_MAX || 2);
const devToUids = new Map();
const uidBans = new Map();

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

function save(file, map) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const o = Object.fromEntries(map);
    fs.writeFileSync(file, JSON.stringify(o));
  } catch (e) {}
}

(function load() {
  const a = readJson(ID_FILE);
  if (a) Object.keys(a).forEach((k) => { nameToUid.set(k, a[k]); uidToName.set(a[k], k); });
  const b = readJson(UBAN_FILE);
  if (b) Object.keys(b).forEach((k) => uidBans.set(k, b[k]));
})();

function enforcing() {
  return !!API_KEY;
}

// Accounts are "<username>@czero.app", so a verified token also proves the username.
const MAIL = "@czero.app";
const NAME_RULE = /^[a-z0-9_]{3,16}$/;

// cb(account) for a valid token, cb(null) for a bad one, cb(undefined) if Google cannot be reached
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
        if (res.statusCode >= 500) { fin(undefined); return; }
        const u = (JSON.parse(b).users || [])[0];
        const mail = String((u && u.email) || "").toLowerCase();
        const name = mail.endsWith(MAIL) ? mail.slice(0, -MAIL.length) : "";
        fin(u && !u.disabled && NAME_RULE.test(name) ? { uid: u.localId, name } : null);
      } catch (e) { fin(undefined); }
    });
  });
  req.on("error", () => fin(undefined));
  req.setTimeout(5000, () => { req.destroy(); fin(undefined); });
  req.write(data);
  req.end();
}

// the caller has already proved that this uid owns this username
function bindName(name, uid) {
  const low = name.toLowerCase();
  const oldUid = nameToUid.get(low);
  const oldName = uidToName.get(uid);
  if (oldUid === uid && oldName === low) return;
  if (oldUid) uidToName.delete(oldUid);
  if (oldName) nameToUid.delete(oldName);
  nameToUid.set(low, uid);
  uidToName.set(uid, low);
  save(ID_FILE, nameToUid);
}

function loadDevMulti() {
  const d = readJson(DEV_FILE);
  if (d) Object.keys(d).forEach((k) => devToUids.set(k, Array.isArray(d[k]) ? d[k] : [d[k]]));
}
loadDevMulti();

function bindDevice(dev, uid, name) {
  if (!dev || dev.length < 16 || DEV_EXEMPT.has(name.toLowerCase())) return { ok: true };
  const list = devToUids.get(dev) || [];
  if (list.includes(uid)) return { ok: true };
  if (list.length >= DEVICE_MAX) return { ok: false, limit: true };
  list.push(uid);
  devToUids.set(dev, list);
  save(DEV_FILE, devToUids);
  return { ok: true };
}

function initTrust(verified, flags) {
  let t = 100;
  if (!verified) t -= 20;
  if (flags & (1 | 2 | 4 | 64)) t -= 30;
  return t;
}

function checkLogin(m, name, cb) {
  const v = Number(m.v) || 0;
  if (MIN_VERSION && v < MIN_VERSION) { cb({ ok: false, msg: "Please update the game" }); return; }
  let flags = Number(m.ig) || 0;
  const sg = String(m.sg || "").toLowerCase();
  if (SIGS.length && sg && SIGS.indexOf(sg) < 0) flags |= 64;
  const dev = String(m.dev || "");
  verifyToken(String(m.tok || ""), (account) => {
    if (account === undefined) {
      cb({ ok: false, msg: "Login check is unavailable, try again" });
      return;
    }
    if (!account) {
      cb({ ok: false, auth: true, msg: "Please log in again" });
      return;
    }
    if (account.name !== name.toLowerCase()) {
      cb({ ok: false, auth: true, msg: "Account name mismatch" });
      return;
    }
    const uid = account.uid;
    if (uidBans.has(uid)) { cb({ ok: false, banned: true, reason: uidBans.get(uid), msg: "Banned" }); return; }
    bindName(name, uid);
    const dr = bindDevice(dev, uid, name);
    if (!dr.ok) {
      cb({ ok: false, limit: true, msg: "Maximum of 2 accounts per device." });
      return;
    }
    cb({ ok: true, verified: true, uid, flags, trust: initTrust(true, flags) });
  });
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

function penalize(p, n) {
  p.trust = Math.max(0, (p.trust === undefined ? 100 : p.trust) - n);
}

function moveOk(prev, d, now) {
  if (!d || !isFinite(d.x) || !isFinite(d.z)) return false;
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
  const gun = Math.max(0, Math.min(GUNS.length - 1, Number(a.pos.gn) || 0));
  const G = a.pos.ml || (dmg === MELEE.maxDmg && t.pos && Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z) <= MELEE.range)
    ? MELEE : GUNS[gun];
  if (!(dmg > 0) || dmg > G.maxDmg) return false;
  if (now - (a.lastHitAt || 0) < G.rate * 700) return false;
  const dx = t.pos.x - a.pos.x;
  const dz = t.pos.z - a.pos.z;
  const dist = Math.sqrt(dx * dx + dz * dz);
  if (dist > G.range + 8) return false;
  if (Math.abs((t.pos.f || 0) - (a.pos.f || 0)) > 45) return false;
  let diff = 0;
  if (dist > 4) {
    diff = Math.atan2(dx, dz) - (a.pos.yw || 0);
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
    p.lastPos = { x: d.x, z: d.z, f: d.f, yw: Number(data.yaw) || 0, gn: Number(data.gun) || 0, ml: !!data.melee };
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

module.exports = {
  GUNS, enforcing, checkLogin, banName, unbanName, penalize,
  moveOk, hitOk, relayOk, sanitizeName
};
