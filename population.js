"use strict";
const https = require("https");
const crypto = require("crypto");

const CACHE_MS = 15000;
let account = null;
try {
  account = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "null");
} catch (e) {
  console.log("FIREBASE_SERVICE_ACCOUNT is not valid JSON");
}

let cached = -1;
let cachedAt = 0;
let waiting = null;
let token = "";
let tokenUntil = 0;

function post(hostname, path, headers, body, cb) {
  let done = false;
  const fin = (v) => { if (!done) { done = true; cb(v); } };
  const req = https.request({
    hostname,
    path,
    method: "POST",
    headers: Object.assign({ "Content-Length": Buffer.byteLength(body) }, headers)
  }, (res) => {
    let data = "";
    res.on("data", (c) => (data += c));
    res.on("end", () => {
      try {
        fin(res.statusCode === 200 ? JSON.parse(data) : null);
      } catch (e) {
        fin(null);
      }
    });
  });
  req.setTimeout(6000, () => { req.destroy(); fin(null); });
  req.on("error", () => fin(null));
  req.end(body);
}

function b64(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function getToken(cb) {
  const now = Math.floor(Date.now() / 1000);
  if (token && now < tokenUntil) {
    cb(token);
    return;
  }
  let assertion;
  try {
    const head = b64({ alg: "RS256", typ: "JWT" });
    const claim = b64({
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/identitytoolkit",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600
    });
    const sig = crypto.sign("RSA-SHA256", Buffer.from(head + "." + claim), account.private_key).toString("base64url");
    assertion = head + "." + claim + "." + sig;
  } catch (e) {
    cb("");
    return;
  }
  const body = "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")
    + "&assertion=" + assertion;
  post("oauth2.googleapis.com", "/token", { "Content-Type": "application/x-www-form-urlencoded" }, body, (j) => {
    token = j && j.access_token ? j.access_token : "";
    tokenUntil = now + 3000;
    cb(token);
  });
}

function count(cb) {
  if (!account) {
    cb(-1);
    return;
  }
  if (cached >= 0 && Date.now() - cachedAt < CACHE_MS) {
    cb(cached);
    return;
  }
  if (waiting) {
    waiting.push(cb);
    return;
  }
  waiting = [cb];
  const finish = (n) => {
    if (n >= 0) {
      cached = n;
      cachedAt = Date.now();
    }
    const list = waiting;
    waiting = null;
    list.forEach((f) => f(n >= 0 ? n : cached));
  };
  getToken((t) => {
    if (!t) {
      finish(-1);
      return;
    }
    post("identitytoolkit.googleapis.com",
      "/v1/projects/" + encodeURIComponent(account.project_id) + "/accounts:query",
      { "Content-Type": "application/json", Authorization: "Bearer " + t },
      JSON.stringify({ returnUserInfo: false }),
      (j) => finish(j && j.recordsCount !== undefined ? Number(j.recordsCount) : -1));
  });
}

module.exports = { count };
