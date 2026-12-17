"use strict";
const fs = require("fs");
const path = require("path");

module.exports = function (ctx) {
  const file = path.join(ctx.dataDir, "vote.json");
  let st = { active: false, id: "", title: "", opts: [], votes: [], voters: {}, names: {}, isPublic: false };
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8"));
    if (o && Array.isArray(o.opts)) st = Object.assign(st, o);
  } catch (e) {}

  function save() {
    try {
      fs.mkdirSync(ctx.dataDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(st));
    } catch (e) {}
  }

  function key(p) {
    return p.uid ? "u:" + p.uid : "n:" + p.name.toLowerCase();
  }

  function visible(p) {
    return st.active && (st.isPublic || ctx.isModN(p.name));
  }

  function stateFor(p) {
    if (!visible(p)) return { t: "voteState", active: false, public: st.isPublic };
    const mine = st.voters[key(p)];
    return {
      t: "voteState", active: true, public: st.isPublic, id: st.id, title: st.title,
      opts: st.opts, counts: st.votes, voted: mine !== undefined || st.names[p.name.toLowerCase()] !== undefined,
      mine: mine === undefined ? -1 : mine
    };
  }

  function pushAll() {
    ctx.players.forEach((p) => ctx.send(p.ws, stateFor(p)));
  }

  function handle(p, m, ws) {
    const now = Date.now();
    if (now - (p.lastVote || 0) < 300) return;
    p.lastVote = now;
    if (m.t === "voteGet") {
      ctx.send(ws, stateFor(p));
    } else if (m.t === "voteMode") {
      if (!ctx.isModN(p.name)) return;
      st.isPublic = !!m.on;
      save();
      pushAll();
    } else if (m.t === "voteCreate") {
      if (!ctx.isModN(p.name)) return;
      const title = String(m.title || "").trim().slice(0, 60);
      const raw = Array.isArray(m.opts) ? m.opts : [];
      const opts = raw.map((x) => String(x || "").trim().slice(0, 30)).filter((x) => x.length > 0).slice(0, 4);
      if (title.length === 0 || opts.length < 2) {
        ctx.send(ws, { t: "voteErr", msg: "Title and two options are required" });
        return;
      }
      st = {
        active: true, id: now.toString(36), title, opts, votes: opts.map(() => 0),
        voters: {}, names: {}, isPublic: st.isPublic
      };
      save();
      pushAll();
    } else if (m.t === "voteCast") {
      if (!visible(p)) {
        ctx.send(ws, { t: "voteErr", msg: "You cannot vote on this poll" });
        return;
      }
      if (String(m.id) !== st.id) {
        ctx.send(ws, { t: "voteErr", msg: "This poll has changed" });
        return;
      }
      const opt = Number(m.opt);
      if (!Number.isInteger(opt) || opt < 0 || opt >= st.opts.length) return;
      const k = key(p);
      const nm = p.name.toLowerCase();
      if (st.voters[k] !== undefined || st.names[nm] !== undefined) {
        ctx.send(ws, { t: "voteErr", msg: "You already voted" });
        return;
      }
      st.voters[k] = opt;
      st.names[nm] = opt;
      st.votes[opt]++;
      save();
      ctx.send(ws, { t: "voteOk" });
      pushAll();
    }
  }

  function onLogin(p) {
    ctx.send(p.ws, stateFor(p));
  }

  return { handle, onLogin, pushAll };
};
