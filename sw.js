// build 1.0.0-9aef12d-d2c36b3a
// Offline support: the app shell and the current build are cached; a new build replaces the cache.
// build.json is always fetched from the network first, so a published update is picked up on the next launch.
const SHELL = "forma-shell";

self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil((async () => {
    const res = await fetch("build.json", { cache: "no-store" });
    const build = await res.clone().json();
    const cache = await caches.open(SHELL + "-" + build.version);
    await cache.addAll(["./", "index.html", "boot.js", "wasi.js", "runtime.mjs", "forma-webgpu-host.js",
                        "manifest.webmanifest", "icon-180.png", "icon-192.png", "icon-512.png", build.wasm]);
    // resources are content-addressed: fetch the ones not cached by an earlier version, reuse the rest
    for (const a of build.assets || []) {
      const hit = await caches.match(a.url, { ignoreSearch: true });
      if (hit) await cache.put(a.url, hit); else await cache.add(a.url).catch(() => {});
    }
    await cache.put("build.json", res);
  })());
});

self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    const res = await caches.match("build.json");
    const current = res ? SHELL + "-" + (await res.json()).version : null;
    for (const k of await caches.keys()) if (k.startsWith(SHELL) && k !== current) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.endsWith("/build.json")) {
    // network first; when a new version appears, install it in the background
    e.respondWith(fetch(e.request, { cache: "no-store" }).then(r => {
      r.clone().json().then(async b => {
        if (!(await caches.has(SHELL + "-" + b.version))) self.registration.update();
      }).catch(() => {});
      return r;
    }).catch(() => caches.match("build.json")));
    return;
  }
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request)));
});
