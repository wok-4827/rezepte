"use strict";
// Offline-Betrieb der eigenständigen Seite: hält die Seite selbst bereit. Rezepte und Bilder
// speichert app.js; fehlende Bilder werden nie aus dem Internet geholt.
// VERSION setzt tools/build_page.py ein; ändert sie sich, werden alle Dateien gemeinsam ersetzt.
const SHELL = "seite-f2d366bd30c4f891";
const FILES = ["./", "app.js", "style.css", "icon.png", "symbole.ttf"];

self.addEventListener("install", event => event.waitUntil((async () => {
  const cache = await caches.open(SHELL);
  await cache.addAll(FILES.map(f => new Request(f, { cache: "reload" })));
  await self.skipWaiting();
})()));

self.addEventListener("activate", event => event.waitUntil((async () => {
  for (const name of await caches.keys())
    if (name.startsWith("seite-") && name !== SHELL) await caches.delete(name);
  await self.clients.claim();
})()));

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url), scope = new URL(self.registration.scope);
  if (event.request.method !== "GET" || url.origin !== scope.origin
      || !url.pathname.startsWith(scope.pathname)) return;
  const name = url.pathname.slice(scope.pathname.length);
  const cacheName = name.startsWith("bild/") ? "bilder"
    : name === "" || FILES.includes(name) ? SHELL : null;
  if (!cacheName) return;   // nicht Teil der Seite
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    return await cache.match(event.request, { ignoreSearch: cacheName === SHELL })
      || (cacheName === "bilder" ? new Response(null, { status: 404 }) : fetch(event.request));
  })());
});
