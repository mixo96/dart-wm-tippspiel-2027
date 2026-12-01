// Web Push ohne Nutzdaten: Wir schicken nur ein "Wecksignal" mit VAPID-Anmeldung.
// Der Service Worker holt sich den Text danach selbst über /api/push/info.
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uStr = s => b64u(new TextEncoder().encode(s));

let cache = null;
export async function vapidKeys(db, setting, setSetting) {
  if (cache) return cache;
  let pub = await setting(db, "vapid_pub"), priv = await setting(db, "vapid_priv");
  if (!pub || !priv) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    pub = b64u(await crypto.subtle.exportKey("raw", kp.publicKey));
    priv = JSON.stringify(await crypto.subtle.exportKey("jwk", kp.privateKey));
    // nur speichern, wenn noch keiner da ist (zwei gleichzeitige Aufrufe)
    await db.prepare("INSERT OR IGNORE INTO settings(k,v) VALUES('vapid_pub',?)").bind(pub).run();
    await db.prepare("INSERT OR IGNORE INTO settings(k,v) VALUES('vapid_priv',?)").bind(priv).run();
    pub = await setting(db, "vapid_pub"); priv = await setting(db, "vapid_priv");
  }
  const key = await crypto.subtle.importKey("jwk", JSON.parse(priv), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  cache = { pub, key };
  return cache;
}

export async function sendPush(db, endpoint, setting, setSetting) {
  try {
    const { pub, key } = await vapidKeys(db, setting, setSetting);
    const aud = new URL(endpoint).origin;
    const sub = (await setting(db, "origin")) || "https://dart-wm-tippspiel-2027.wondralabs.workers.dev";
    const head = b64uStr(JSON.stringify({ typ: "JWT", alg: "ES256" }));
    const body = b64uStr(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub }));
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + body));
    const jwt = head + "." + body + "." + b64u(sig);
    const r = await fetch(endpoint, { method: "POST", headers: { TTL: "1800", Urgency: "high", Authorization: `vapid t=${jwt}, k=${pub}`, "Content-Length": "0" } });
    if (r.status === 404 || r.status === 410) return "gone";
    return r.ok ? "ok" : "HTTP " + r.status;
  } catch (e) {
    return "Fehler: " + (e && e.message || e);
  }
}
