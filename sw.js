"use strict";
// Offline-Betrieb: hält die Seite selbst bereit. Rezepte und Bilder speichert app.js.
// VERSION setzt der Server ein; ändert sie sich, werden alle Dateien gemeinsam ersetzt.
const SHELL = "seite-de914b1715e16477";
const FROM_FILE = self.location.search === "?datei";   // Bilder nur aus der Rezeptdatei
const FILES = ["./", "app.js", "style.css", "icon.png"];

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
  if (!cacheName) return;   // data.json: app.js entscheidet selbst
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    return await cache.match(event.request, { ignoreSearch: cacheName === SHELL })
      || (FROM_FILE && cacheName === "bilder" ? new Response(null, { status: 404 }) : fetch(event.request));
  })());
});
