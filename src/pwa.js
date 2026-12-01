// Service Worker (für Benachrichtigungen) und App-Manifest (fürs Handy-Startbildschirm)
export const SW = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => {
  e.waitUntil((async () => {
    let msg = { title: "Darts-WM Tippspiel", body: "Ein Spiel beginnt bald – hast du schon getippt?" };
    try {
      const sub = await self.registration.pushManager.getSubscription();
      if (sub) {
        const r = await fetch("/api/push/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
        if (r.ok) msg = await r.json();
      }
    } catch (err) {}
    await self.registration.showNotification(msg.title, { body: msg.body, icon: "/icon-192.png", badge: "/icon-192.png", tag: "tipp", renotify: true, data: { url: "/" } });
  })());
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { if ("focus" in c) { c.navigate("/"); return c.focus(); } }
    return self.clients.openWindow("/");
  })());
});
`;

export const MANIFEST = JSON.stringify({
  name: "Darts-WM Tippspiel",
  short_name: "WM-Tippspiel",
  start_url: "/",
  scope: "/",
  id: "/",
  display: "standalone",
  background_color: "#f4f1e8",
  theme_color: "#0f2a1d",
  lang: "de",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  ],
});

export const MANIFEST_ADMIN = JSON.stringify({
  name: "Tippspiel Admin",
  short_name: "Tipp-Admin",
  start_url: "/admin",
  scope: "/",
  id: "/admin",
  display: "standalone",
  background_color: "#f4f1e8",
  theme_color: "#c8102e",
  lang: "de",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  ],
});
