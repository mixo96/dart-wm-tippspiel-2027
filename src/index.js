import { DRAW, GER, RANK, RANK_DATE } from "./draw.js";
import { PAGE } from "./page.js";
import { ICON192, ICON512 } from "./icons.js";
import { SW, MANIFEST, MANIFEST_ADMIN } from "./pwa.js";
import { vapidKeys, sendPush } from "./push.js";

// ---- Turnier-Struktur ----
const ROUNDS = ["1. Runde", "2. Runde", "3. Runde", "Achtelfinale", "Viertelfinale", "Halbfinale", "Finale"];
const FIRST_TO = [3, 3, 4, 4, 5, 6, 7];
const PLAYERS = DRAW.flat().map(t => {
  const m = t.match(/^\((\d+)\) (.+)$/);
  const n = m ? m[2] : t;
  return { n, seed: m ? +m[1] : 0, de: GER.includes(n), wr: RANK[n] || 0 };
});
const ALL_IDS = [];
for (let r = 0; r < 7; r++) for (let i = 0; i < 64 >> r; i++) ALL_IDS.push(r + "-" + i);
// Exaktes Ergebnis = so viele Punkte, wie der Sieger Sätze braucht (1./2. Runde 3 … Finale 7); richtiger Sieger 1
const PTS_WINNER = 1;
const roundOf = id => +String(id).split("-")[0];
const ptsExact = id => FIRST_TO[roundOf(id)];
const POT_MAIN = 10, POT_CHAMP = 5, SPLIT = [75, 25];

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS players(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE COLLATE NOCASE, salt TEXT, pin TEXT, paid INTEGER DEFAULT 0, champ_paid INTEGER DEFAULT 0, fails INTEGER DEFAULT 0, fail_until INTEGER DEFAULT 0, created INTEGER)",
  "CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, player_id INTEGER, admin INTEGER DEFAULT 0, created INTEGER)",
  "CREATE TABLE IF NOT EXISTS tips(player_id INTEGER, match TEXT, a INTEGER, b INTEGER, updated INTEGER, PRIMARY KEY(player_id, match))",
  "CREATE TABLE IF NOT EXISTS results(match TEXT PRIMARY KEY, a INTEGER, b INTEGER)",
  "CREATE TABLE IF NOT EXISTS times(match TEXT PRIMARY KEY, ts INTEGER, locked INTEGER DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS champ(player_id INTEGER PRIMARY KEY, pick INTEGER, updated INTEGER)",
  "CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT)",
  "CREATE TABLE IF NOT EXISTS push(endpoint TEXT PRIMARY KEY, player_id INTEGER, test INTEGER DEFAULT 0, created INTEGER)",
  "CREATE TABLE IF NOT EXISTS reminded(player_id INTEGER, match TEXT, PRIMARY KEY(player_id, match))",
  "CREATE TABLE IF NOT EXISTS pushmsg(endpoint TEXT PRIMARY KEY, title TEXT, body TEXT, created INTEGER)",
];
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  schemaReady = true;
}

// ---- Helfer ----
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const err = (msg, status = 400) => json({ error: msg }, status);
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const randHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
async function hashPin(salt, pin) { return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ":" + pin))); }
const validPin = p => typeof p === "string" && /^\d{4}$/.test(p);
const cleanName = n => typeof n === "string" ? n.trim().replace(/\s+/g, " ").slice(0, 24) : "";
async function setting(db, k) { const r = await db.prepare("SELECT v FROM settings WHERE k=?").bind(k).first(); return r ? r.v : null; }
async function setSetting(db, k, v) { await db.prepare("INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, String(v)).run(); }

async function session(db, req, body) {
  const t = (body && body.token) || req.headers.get("x-token");
  if (!t) return null;
  return await db.prepare("SELECT s.token, s.player_id, s.admin, p.name FROM sessions s LEFT JOIN players p ON p.id=s.player_id WHERE s.token=?").bind(t).first();
}

// Teilnehmer jeder Partie aus Auslosung + eingetragenen Ergebnissen
function bracket(results) {
  const W = {}; // match -> Spieler-Index des Siegers
  const part = {};
  for (let r = 0; r < 7; r++) for (let i = 0; i < 64 >> r; i++) {
    const id = r + "-" + i;
    const p = r === 0 ? [2 * i, 2 * i + 1] : [W[(r - 1) + "-" + 2 * i] ?? null, W[(r - 1) + "-" + (2 * i + 1)] ?? null];
    part[id] = p;
    const res = results[id];
    if (res && p[0] !== null && p[1] !== null) W[id] = res.a > res.b ? p[0] : p[1];
  }
  return { part, W };
}
const validScore = (r, a, b) => { const n = FIRST_TO[r]; return Number.isInteger(a) && Number.isInteger(b) && ((a === n && b >= 0 && b < n) || (b === n && a >= 0 && a < n)); };
const isExact = (tip, res) => !!tip && !!res && tip.a === res.a && tip.b === res.b;
const points = (tip, res, id) => !tip || !res ? 0 : isExact(tip, res) ? ptsExact(id ?? tip.match) : ((tip.a > tip.b) === (res.a > res.b) ? PTS_WINNER : 0);

async function loadAll(db) {
  const [players, tips, results, times, champ, champLocked] = await Promise.all([
    db.prepare("SELECT id, name, paid, champ_paid FROM players ORDER BY name").all(),
    db.prepare("SELECT player_id, match, a, b FROM tips").all(),
    db.prepare("SELECT match, a, b FROM results").all(),
    db.prepare("SELECT match, ts, locked FROM times").all(),
    db.prepare("SELECT player_id, pick FROM champ").all(),
    setting(db, "champ_locked"),
  ]);
  const R = {}; for (const r of results.results) R[r.match] = { a: r.a, b: r.b };
  const T = {}; for (const t of times.results) T[t.match] = t;
  return { players: players.results, tips: tips.results, R, T, champ: champ.results, champLocked: champLocked === "1" };
}
const isLocked = (id, R, T, now) => !!R[id] || !!(T[id] && (T[id].locked || (T[id].ts && now >= T[id].ts)));

function standings(players, tips, R) {
  const byP = {};
  for (const p of players) byP[p.id] = { id: p.id, name: p.name, pts: 0, exact: 0, winner: 0, tipped: 0, paid: !!p.paid };
  for (const t of tips) {
    const s = byP[t.player_id]; if (!s) continue;
    s.tipped++;
    const pt = points(t, R[t.match]);
    s.pts += pt; if (isExact(t, R[t.match])) s.exact++; else if (pt === PTS_WINNER) s.winner++;
  }
  const list = Object.values(byP).sort((x, y) => y.pts - x.pts || y.exact - x.exact || x.name.localeCompare(y.name, "de"));
  let rank = 0, prev = null;
  list.forEach((s, k) => { if (!prev || prev.pts !== s.pts || prev.exact !== s.exact) rank = k + 1; s.rank = rank; prev = s; });
  return list;
}

async function state(db, me) {
  const now = Date.now();
  const { players, tips, R, T, champ, champLocked } = await loadAll(db);
  const { part, W } = bracket(R);
  const matches = ALL_IDS.map(id => {
    const r = +id.split("-")[0];
    const locked = isLocked(id, R, T, now);
    const m = { id, r, p: part[id], res: R[id] || null, ts: T[id]?.ts || null, locked };
    if (me && !me.admin) { const t = tips.find(x => x.player_id === me.player_id && x.match === id); m.mine = t ? { a: t.a, b: t.b } : null; }
    if (locked || (me && me.admin)) m.all = tips.filter(t => t.match === id).map(t => ({ n: players.find(p => p.id === t.player_id)?.name || "?", a: t.a, b: t.b, pts: points(t, R[id], id) }));
    return m;
  });
  const table = standings(players, tips, R);
  const paidCount = players.filter(p => p.paid).length;
  const potBase = paidCount || players.length;
  const champion = W["6-0"] ?? null;
  const champTips = champ.map(c => ({ n: players.find(p => p.id === c.player_id)?.name || "?", pick: c.pick, player_id: c.player_id }));
  const champPaid = players.filter(p => p.champ_paid).length;
  const champPot = (champPaid || champ.length) * POT_CHAMP;
  // Hat niemand den Weltmeister richtig getippt, geht der Extra-Topf in den Tippspiel-Topf
  const champRollover = champion !== null && champPot > 0 && !champ.some(c => c.pick === champion) ? champPot : 0;
  const pot = potBase * POT_MAIN + champRollover;
  const out = {
    players: PLAYERS, rankDate: RANK_DATE, rounds: ROUNDS, firstTo: FIRST_TO, matches, table,
    pot: { total: pot, champRollover, paidCount, playerCount: players.length, split: SPLIT.map(s => Math.round(pot * s) / 100) },
    champ: {
      locked: champLocked, champion, potTotal: champPot, rollover: champRollover, count: champ.length, paidCount: champPaid,
      mine: me && !me.admin ? (champ.find(c => c.player_id === me.player_id)?.pick ?? null) : null,
      all: champLocked || (me && me.admin) ? champTips.map(c => ({ n: c.n, pick: c.pick })) : null,
    },
    me: me ? { name: me.name, admin: !!me.admin } : null,
    now,
  };
  if (me && me.admin) out.admin = { players: players.map(p => ({ id: p.id, name: p.name, paid: !!p.paid, champ_paid: !!p.champ_paid })) };
  return out;
}

async function rateCheck(db, name) {
  const p = await db.prepare("SELECT * FROM players WHERE name=?").bind(name).first();
  if (p && p.fail_until > Date.now()) return { p, blocked: true };
  return { p, blocked: false };
}
async function newSession(db, player_id, admin) {
  const token = randHex(24);
  await db.prepare("INSERT INTO sessions(token, player_id, admin, created) VALUES(?,?,?,?)").bind(token, player_id, admin ? 1 : 0, Date.now()).run();
  return token;
}

async function api(req, env, path) {
  const db = env.DB;
  await ensureSchema(db);
  let body = {};
  if (req.method === "POST") { try { body = await req.json(); } catch { return err("Ungültige Anfrage"); } }
  const me = await session(db, req, body);

  if (path === "/api/state") return json(await state(db, me));

  if (path === "/api/register") {
    const name = cleanName(body.name), pin = body.pin;
    if (name.length < 2) return err("Bitte einen Namen mit mindestens 2 Zeichen eingeben.");
    if (!validPin(pin)) return err("Die PIN muss genau 4 Ziffern haben.");
    if ((await setting(db, "reg_closed")) === "1") return err("Die Anmeldung ist geschlossen. Frag Michael.");
    const exists = await db.prepare("SELECT id FROM players WHERE name=?").bind(name).first();
    if (exists) return err("Diesen Namen gibt es schon. Wenn du das bist: oben anmelden.");
    const salt = randHex(8);
    const r = await db.prepare("INSERT INTO players(name, salt, pin, created) VALUES(?,?,?,?)").bind(name, salt, await hashPin(salt, pin), Date.now()).run();
    return json({ token: await newSession(db, r.meta.last_row_id, false) });
  }

  if (path === "/api/login") {
    const name = cleanName(body.name), pin = String(body.pin || "");
    const { p, blocked } = await rateCheck(db, name);
    if (!p) return err("Diesen Namen gibt es nicht. Neu hier? Dann unten registrieren.");
    if (blocked) return err("Zu viele falsche Versuche. Bitte in 15 Minuten nochmal.");
    if (await hashPin(p.salt, pin) !== p.pin) {
      const fails = p.fails + 1;
      await db.prepare("UPDATE players SET fails=?, fail_until=? WHERE id=?").bind(fails >= 8 ? 0 : fails, fails >= 8 ? Date.now() + 15 * 60e3 : 0, p.id).run();
      return err("Falsche PIN.");
    }
    await db.prepare("UPDATE players SET fails=0, fail_until=0 WHERE id=?").bind(p.id).run();
    return json({ token: await newSession(db, p.id, false) });
  }

  if (path === "/api/tip") {
    if (!me || me.admin) return err("Bitte erst anmelden.", 401);
    const id = String(body.match || ""); if (!ALL_IDS.includes(id)) return err("Unbekanntes Spiel.");
    const r = +id.split("-")[0];
    const { R, T } = await loadAll(db);
    if (isLocked(id, R, T, Date.now())) return err("Dieses Spiel ist schon gesperrt.");
    const { part } = bracket(R);
    if (part[id][0] === null || part[id][1] === null) return err("Die Paarung steht noch nicht fest.");
    if (body.clear) { await db.prepare("DELETE FROM tips WHERE player_id=? AND match=?").bind(me.player_id, id).run(); return json({ ok: true }); }
    const a = body.a, b = body.b;
    if (!validScore(r, a, b)) return err("Ungültiges Ergebnis.");
    await db.prepare("INSERT INTO tips(player_id, match, a, b, updated) VALUES(?,?,?,?,?) ON CONFLICT(player_id, match) DO UPDATE SET a=excluded.a, b=excluded.b, updated=excluded.updated").bind(me.player_id, id, a, b, Date.now()).run();
    return json({ ok: true });
  }

  if (path === "/api/champ") {
    if (!me || me.admin) return err("Bitte erst anmelden.", 401);
    if ((await setting(db, "champ_locked")) === "1") return err("Der Weltmeister-Tipp ist schon geschlossen.");
    if (body.clear) { await db.prepare("DELETE FROM champ WHERE player_id=?").bind(me.player_id).run(); return json({ ok: true }); }
    const pick = body.pick;
    if (!Number.isInteger(pick) || pick < 0 || pick > 127) return err("Ungültiger Spieler.");
    await db.prepare("INSERT INTO champ(player_id, pick, updated) VALUES(?,?,?) ON CONFLICT(player_id) DO UPDATE SET pick=excluded.pick, updated=excluded.updated").bind(me.player_id, pick, Date.now()).run();
    return json({ ok: true });
  }


  // ---- Erinnerungen (Web Push) ----
  if (path === "/api/push/key") { await setSetting(db, "origin", new URL(req.url).origin); return json({ key: (await vapidKeys(db, setting, setSetting)).pub }); }
  if (path === "/api/push/subscribe") {
    if (!me || me.admin) return err("Bitte erst anmelden.", 401);
    const ep = String(body.endpoint || "");
    if (!/^https:\/\//.test(ep) || ep.length > 1000) return err("Ungültige Anmeldung für Benachrichtigungen.");
    await setSetting(db, "origin", new URL(req.url).origin);
    await db.prepare("INSERT INTO push(endpoint, player_id, created) VALUES(?,?,?) ON CONFLICT(endpoint) DO UPDATE SET player_id=excluded.player_id").bind(ep, me.player_id, Date.now()).run();
    return json({ ok: true });
  }
  if (path === "/api/push/unsubscribe") {
    if (!me) return err("Bitte erst anmelden.", 401);
    await db.prepare("DELETE FROM push WHERE endpoint=? AND player_id=?").bind(String(body.endpoint || ""), me.player_id).run();
    return json({ ok: true });
  }
  if (path === "/api/push/status") {
    if (!me || me.admin) return json({ on: false });
    const r = await db.prepare("SELECT 1 FROM push WHERE endpoint=? AND player_id=?").bind(String(body.endpoint || ""), me.player_id).first();
    return json({ on: !!r });
  }
  if (path === "/api/push/test") {
    if (!me || me.admin) return err("Bitte erst anmelden.", 401);
    const ep = String(body.endpoint || "");
    const r = await db.prepare("SELECT endpoint FROM push WHERE endpoint=? AND player_id=?").bind(ep, me.player_id).first();
    if (!r) return err("Erinnerungen sind auf diesem Handy nicht aktiv.");
    await db.prepare("INSERT INTO pushmsg(endpoint,title,body,created) VALUES(?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET title=excluded.title, body=excluded.body, created=excluded.created").bind(ep, "Test geklappt 🎯", "So sieht deine Tipp-Erinnerung aus.", Date.now()).run();
    const res = await sendPush(db, ep, setting, setSetting);
    if (res === "gone") { await db.prepare("DELETE FROM push WHERE endpoint=?").bind(ep).run(); return err("Dieses Handy ist nicht mehr angemeldet. Bitte Erinnerungen neu einschalten."); }
    if (res !== "ok") return err("Senden hat nicht geklappt (" + res + ").");
    return json({ ok: true });
  }
  if (path === "/api/push/info") {
    const r = await db.prepare("SELECT title, body FROM pushmsg WHERE endpoint=?").bind(String(body.endpoint || "")).first();
    return json(r || { title: "Darts-WM Tippspiel", body: "Ein Spiel beginnt bald – hast du schon getippt?" });
  }

  if (path === "/api/logout") { if (me) await db.prepare("DELETE FROM sessions WHERE token=?").bind(me.token).run(); return json({ ok: true }); }

  // ---- Admin ----
  if (path === "/api/admin/status") return json({ setup: !!(await setting(db, "admin_pin")) });
  if (path === "/api/admin/setup") {
    if (await setting(db, "admin_pin")) return err("Die Admin-PIN ist schon festgelegt.");
    if (typeof body.pin !== "string" || !/^\d{6}$/.test(body.pin)) return err("Die Admin-PIN muss genau 6 Ziffern haben.");
    const salt = randHex(8);
    await setSetting(db, "admin_salt", salt); await setSetting(db, "admin_pin", await hashPin(salt, body.pin));
    return json({ token: await newSession(db, 0, true) });
  }
  if (path === "/api/admin/login") {
    const until = +(await setting(db, "admin_fail_until") || 0);
    if (until > Date.now()) return err("Zu viele falsche Versuche. Bitte in 15 Minuten nochmal.");
    const salt = await setting(db, "admin_salt"), h = await setting(db, "admin_pin");
    if (!h || await hashPin(salt, String(body.pin || "")) !== h) {
      const f = +(await setting(db, "admin_fails") || 0) + 1;
      await setSetting(db, "admin_fails", f >= 5 ? 0 : f);
      if (f >= 5) await setSetting(db, "admin_fail_until", Date.now() + 15 * 60e3);
      return err("Falsche Admin-PIN.");
    }
    await setSetting(db, "admin_fails", 0);
    return json({ token: await newSession(db, 0, true) });
  }
  if (path.startsWith("/api/admin/")) {
    if (!me || !me.admin) return err("Nur für den Spielleiter.", 401);
    const id = String(body.match || "");
    if (path === "/api/admin/result") {
      if (!ALL_IDS.includes(id)) return err("Unbekanntes Spiel.");
      if (body.clear) {
        // Ergebnis löschen + alle Folgeergebnisse, die davon abhängen
        let [r, i] = id.split("-").map(Number); const del = [id];
        while (r < 6) { r++; i >>= 1; del.push(r + "-" + i); }
        await db.batch(del.map(d => db.prepare("DELETE FROM results WHERE match=?").bind(d)));
        return json({ ok: true });
      }
      const r = +id.split("-")[0];
      const { R } = await loadAll(db); const { part } = bracket(R);
      if (part[id][0] === null || part[id][1] === null) return err("Die Paarung steht noch nicht fest.");
      if (!validScore(r, body.a, body.b)) return err("Ungültiges Ergebnis.");
      await db.prepare("INSERT INTO results(match,a,b) VALUES(?,?,?) ON CONFLICT(match) DO UPDATE SET a=excluded.a, b=excluded.b").bind(id, body.a, body.b).run();
      return json({ ok: true });
    }
    if (path === "/api/admin/lock") {
      const ids = Array.isArray(body.matches) ? body.matches.filter(x => ALL_IDS.includes(x)) : [];
      const v = body.locked ? 1 : 0;
      await db.batch(ids.map(x => db.prepare("INSERT INTO times(match, locked) VALUES(?,?) ON CONFLICT(match) DO UPDATE SET locked=excluded.locked").bind(x, v)));
      return json({ ok: true });
    }
    if (path === "/api/admin/time") {
      if (!ALL_IDS.includes(id)) return err("Unbekanntes Spiel.");
      const ts = body.ts === null ? null : Number(body.ts);
      await db.prepare("INSERT INTO times(match, ts) VALUES(?,?) ON CONFLICT(match) DO UPDATE SET ts=excluded.ts").bind(id, ts).run();
      return json({ ok: true });
    }
    if (path === "/api/admin/player") {
      const pid = Number(body.id);
      if (body.delete) { await db.batch(["DELETE FROM tips WHERE player_id=?", "DELETE FROM champ WHERE player_id=?", "DELETE FROM sessions WHERE player_id=? AND admin=0", "DELETE FROM push WHERE player_id=?", "DELETE FROM reminded WHERE player_id=?", "DELETE FROM players WHERE id=?"].map(q => db.prepare(q).bind(pid))); return json({ ok: true }); }
      if (body.newPin !== undefined) {
        if (!validPin(body.newPin)) return err("Die PIN muss genau 4 Ziffern haben.");
        const salt = randHex(8);
        await db.prepare("UPDATE players SET salt=?, pin=?, fails=0, fail_until=0 WHERE id=?").bind(salt, await hashPin(salt, body.newPin), pid).run();
        return json({ ok: true });
      }
      if (body.paid !== undefined) await db.prepare("UPDATE players SET paid=? WHERE id=?").bind(body.paid ? 1 : 0, pid).run();
      if (body.champ_paid !== undefined) await db.prepare("UPDATE players SET champ_paid=? WHERE id=?").bind(body.champ_paid ? 1 : 0, pid).run();
      return json({ ok: true });
    }
    if (path === "/api/admin/champlock") { await setSetting(db, "champ_locked", body.locked ? "1" : "0"); return json({ ok: true }); }
    if (path === "/api/admin/regclose") { await setSetting(db, "reg_closed", body.closed ? "1" : "0"); return json({ ok: true }); }
    if (path === "/api/admin/settings") return json({ reg_closed: (await setting(db, "reg_closed")) === "1", champ_locked: (await setting(db, "champ_locked")) === "1" });
  }
  return err("Nicht gefunden", 404);
}

// Alle 5 Minuten: Wer hat ein Spiel in den nächsten 35 Minuten noch nicht getippt?
async function remind(env) {
  const db = env.DB; await ensureSchema(db);
  const now = Date.now(), soon = now + 35 * 60e3;
  const { tips, R, T } = await loadAll(db);
  const { part } = bracket(R);
  const due = ALL_IDS.filter(id => T[id] && T[id].ts && T[id].ts > now && T[id].ts <= soon && !isLocked(id, R, T, now) && part[id][0] !== null && part[id][1] !== null);
  if (!due.length) return;
  const subs = (await db.prepare("SELECT endpoint, player_id FROM push").all()).results;
  const done = new Set((await db.prepare("SELECT player_id, match FROM reminded").all()).results.map(r => r.player_id + "|" + r.match));
  const byPlayer = {};
  for (const s of subs) {
    const open = due.filter(id => !tips.some(t => t.player_id === s.player_id && t.match === id) && !done.has(s.player_id + "|" + id));
    if (open.length) (byPlayer[s.player_id] ||= { open, eps: [] }).eps.push(s.endpoint);
  }
  for (const [pid, { open, eps }] of Object.entries(byPlayer)) {
    const names = open.map(id => PLAYERS[part[id][0]].n.split(" ").pop() + " – " + PLAYERS[part[id][1]].n.split(" ").pop());
    const mins = Math.max(1, Math.round((Math.min(...open.map(id => T[id].ts)) - now) / 60e3));
    const title = open.length === 1 ? "Noch nicht getippt: " + names[0] : open.length + " Spiele noch nicht getippt";
    const bodyTxt = (open.length === 1 ? "" : names.slice(0, 4).join(", ") + (open.length > 4 ? " …" : "") + " – ") + "Los geht's in " + mins + " Minuten. Jetzt schnell tippen!";
    for (const ep of eps) {
      await db.prepare("INSERT INTO pushmsg(endpoint,title,body,created) VALUES(?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET title=excluded.title, body=excluded.body, created=excluded.created").bind(ep, title, bodyTxt, now).run();
      const res = await sendPush(db, ep, setting, setSetting);
      if (res === "gone") await db.prepare("DELETE FROM push WHERE endpoint=?").bind(ep).run();
    }
    await db.batch(open.map(id => db.prepare("INSERT OR IGNORE INTO reminded(player_id, match) VALUES(?,?)").bind(+pid, id)));
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await api(req, env, url.pathname); }
      catch (e) { return err("Serverfehler: " + (e && e.message || e), 500); }
    }
    if (url.pathname === "/sw.js") return new Response(SW, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
    if (url.pathname === "/admin-manifest.json") return new Response(MANIFEST_ADMIN, { headers: { "content-type": "application/manifest+json" } });
    if (url.pathname === "/manifest.json") return new Response(MANIFEST, { headers: { "content-type": "application/manifest+json" } });
    if (url.pathname === "/icon-192.png" || url.pathname === "/icon-512.png") {
      const b = atob(url.pathname.includes("192") ? ICON192 : ICON512);
      return new Response(Uint8Array.from(b, c => c.charCodeAt(0)), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
    }
    if (url.pathname === "/" || url.pathname === "/admin") return new Response(url.pathname === "/admin" ? PAGE.replace('href="/manifest.json"', 'href="/admin-manifest.json"').replace('content="WM-Tippspiel"', 'content="Tipp-Admin"').replace('<title>Darts-WM Tippspiel 2027</title>', '<title>Tippspiel Admin</title>') : PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    return new Response("Nicht gefunden", { status: 404 });
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(remind(env)); },
};
