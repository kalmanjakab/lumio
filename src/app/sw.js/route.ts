// A service worker szkript. Route handlerként szolgáljuk ki, hogy minden deploymentnél
// más legyen a tartalma (benne a build-azonosító): a böngésző ebből veszi észre a frissítést.
export const dynamic = "force-dynamic";

const BUILD_ID = process.env.NEXT_PUBLIC_BUILD_ID || "dev";
const BUILD_TIME = Date.parse(process.env.NEXT_PUBLIC_BUILD_TIME || "") || 0;

function script() {
  // A cache nevében a build ideje is benne van, így a cache-ek időrendbe rendezhetők.
  const cacheName = `flashly-static-${String(BUILD_TIME).padStart(15, "0")}-${BUILD_ID}`;
  return `/* Flashly service worker – build ${BUILD_ID}
   Offline működés: a statikus fájlokat (JS, CSS, ikonok), a meglátogatott (és a háttérben előre letöltött)
   oldalakat és a kártyaképeket tárolja, hogy az app net nélkül is működjön. API-választ nem tárol.
   Kijelentkezéskor az app törli az oldal- és képtárat (flashly:clear-user üzenet). */
const BUILD_ID = ${JSON.stringify(BUILD_ID)};
const STATIC_CACHE = ${JSON.stringify(cacheName)};
const CACHE_PREFIX = "flashly-static-";
// Az oldalak HTML-je a build JS-fájljaira hivatkozik, ezért az oldaltár buildhez kötött.
const PAGES_CACHE = "flashly-pages-" + STATIC_CACHE.slice(CACHE_PREFIX.length);
const PAGES_PREFIX = "flashly-pages-";
const IMG_CACHE = "flashly-img-v1";
const IMG_MAX = 1500;
const NO_CACHE_PAGES = ["/login", "/adm-internal", "/offline", "/api/"];
const OFFLINE_URL = "/offline";
const PRECACHE = [OFFLINE_URL, "/icons/icon-192.png", "/icons/icon.svg", "/manifest.webmanifest"];

// Az offline oldal saját JS/CSS fájljai is kellenek internet nélkül: kiolvassuk őket a HTML-ből.
// Hiba esetén nem akadályozza a telepítést (akkor első online látogatáskor kerülnek a cache-be).
async function precacheOfflineAssets(cache) {
  try {
    const res = await cache.match(OFFLINE_URL);
    if (!res) return;
    await precacheAssetsOf(await res.text(), cache);
  } catch (e) {
    /* nincs teendő */
  }
}

// Egy oldal HTML-jéből a hozzá tartozó /_next/static fájlok letöltése (ami még nincs meg).
async function precacheAssetsOf(html, cache) {
  try {
    const urls = new Set();
    const BACKSLASH = String.fromCharCode(92);
    for (const part of html.split(/["' <>]/)) {
      if (part.startsWith("/_next/static/") && part.length < 300) urls.add(part.split(BACKSLASH)[0]);
    }
    const list = [...urls].slice(0, 120);
    for (let i = 0; i < list.length; i += 8) {
      await Promise.all(
        list.slice(i, i + 8).map(async (u) => {
          if (await caches.match(u)) return;
          await cache.add(u).catch(() => {});
        }),
      );
    }
  } catch (e) {
    /* nincs teendő */
  }
}

function cacheablePage(url) {
  return url.origin === self.location.origin && !NO_CACHE_PAGES.some((p) => url.pathname === p || url.pathname.startsWith(p.endsWith("/") ? p : p + "/"));
}

function pageKey(url) {
  return url.origin + url.pathname + url.search;
}

// Sikeres oldalválasz eltárolása (átirányított, hibás vagy nem HTML választ nem tárolunk).
async function storePage(url, res) {
  if (!res || !res.ok || res.redirected || res.type !== "basic") return false;
  if (!(res.headers.get("content-type") || "").includes("text/html")) return false;
  const cache = await caches.open(PAGES_CACHE);
  await cache.put(pageKey(url), res);
  return true;
}

async function cachedPage(url) {
  const key = pageKey(url);
  const own = await caches.open(PAGES_CACHE);
  const hit = await own.match(key);
  if (hit) return hit;
  // Az előző build oldaltára is jó (a hozzá tartozó JS az előző statikus tárban még megvan).
  const keys = (await caches.keys()).filter((k) => k.startsWith(PAGES_PREFIX) && k !== PAGES_CACHE).sort().reverse();
  for (const k of keys) {
    const h = await (await caches.open(k)).match(key);
    if (h) return h;
  }
  return null;
}

// Háttérben előre letöltés: az app elküldi a fontos oldalak listáját, mi sorban eltároljuk őket.
let warming = null;
async function warm(urls) {
  const staticCache = await caches.open(STATIC_CACHE);
  let n = 0;
  for (const raw of urls.slice(0, 600)) {
    let url;
    try {
      url = new URL(raw, self.location.origin);
    } catch (e) {
      continue;
    }
    if (!cacheablePage(url)) continue;
    try {
      const res = await fetch(url.href, { credentials: "same-origin", headers: { Accept: "text/html" }, cache: "no-store" });
      if (await storePage(url, res.clone())) {
        n++;
        // A tárolt oldal JS/CSS fájljai is kellenek offline.
        await precacheAssetsOf(await res.text(), staticCache);
      }
    } catch (e) {
      // Nincs net: abbahagyjuk, legközelebb folytatjuk.
      break;
    }
  }
  return n;
}

async function warmImages(urls) {
  const cache = await caches.open(IMG_CACHE);
  for (const raw of urls.slice(0, IMG_MAX)) {
    try {
      const url = new URL(raw, self.location.origin);
      if (url.origin !== self.location.origin || !url.pathname.startsWith("/img/")) continue;
      if (await cache.match(url.href)) continue;
      const res = await fetch(url.href, { credentials: "same-origin" });
      if (res.ok && res.type === "basic") await cache.put(url.href, res);
    } catch (e) {
      break;
    }
  }
}

async function trimImages() {
  try {
    const cache = await caches.open(IMG_CACHE);
    const keys = await cache.keys();
    if (keys.length > IMG_MAX) await Promise.all(keys.slice(0, keys.length - IMG_MAX).map((k) => cache.delete(k)));
  } catch (e) {
    /* nincs teendő */
  }
}

self.addEventListener("install", (event) => {
  // Az új verzió azonnal átveszi az irányítást, nem vár a régi lapok bezárására.
  // Ha az előtöltés nem sikerül, a telepítés elbukik, és a régi (működő) verzió marad.
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) =>
        cache
          .addAll(PRECACHE.map((u) => new Request(u, { cache: "reload" })))
          .then(() => precacheOfflineAssets(cache)),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  // A legutóbbi előző cache-t megtartjuk, hogy a még régi kódot futtató, újratöltésre váró lap
  // be tudja tölteni a hiányzó darabjait. Minden régebbit és minden ismeretlent törlünk.
  event.waitUntil(
    caches
      .keys()
      .then((keys) => {
        const ours = keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== STATIC_CACHE).sort().reverse();
        const keepPrev = ours.find((k) => k < STATIC_CACHE);
        const keepPrevPages = keepPrev ? PAGES_PREFIX + keepPrev.slice(CACHE_PREFIX.length) : null;
        const keep = new Set([STATIC_CACHE, keepPrev, PAGES_CACHE, keepPrevPages, IMG_CACHE]);
        return Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k)));
      })
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "flashly:skip-waiting") self.skipWaiting();
  if (event.data === "flashly:version" && event.ports && event.ports[0]) event.ports[0].postMessage(BUILD_ID);
  const d = event.data;
  if (d && typeof d === "object" && d.type === "flashly:warm" && Array.isArray(d.pages)) {
    const port = event.ports && event.ports[0];
    const run = (warming || Promise.resolve())
      .then(() => warm(d.pages.filter((u) => typeof u === "string")))
      .then((n) => (Array.isArray(d.images) ? warmImages(d.images.filter((u) => typeof u === "string")).then(() => n) : n))
      .then((n) => {
        if (port) port.postMessage({ ok: true, pages: n });
      })
      .catch(() => {
        if (port) port.postMessage({ ok: false });
      });
    warming = run;
    event.waitUntil(run);
  }
  if (d && typeof d === "object" && d.type === "flashly:clear-user") {
    const port = event.ports && event.ports[0];
    event.waitUntil(
      caches
        .keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PAGES_PREFIX) || k === IMG_CACHE).map((k) => caches.delete(k))))
        .then(() => port && port.postMessage({ ok: true })),
    );
  }
});

// ---------- Push értesítések ----------
// A tartalom a szerverről jön (cím, szöveg, megnyitandó oldal). Csak saját oldalra navigálunk.
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { title: "Flashly", body: event.data ? event.data.text() : "" };
  }
  const title = typeof data.title === "string" && data.title ? data.title.slice(0, 120) : "Flashly";
  const url = typeof data.url === "string" && data.url.startsWith("/") && !data.url.startsWith("//") ? data.url : "/";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof data.body === "string" ? data.body.slice(0, 300) : "",
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      tag: typeof data.tag === "string" ? data.tag : "flashly",
      renotify: false,
      data: { url: url, id: typeof data.id === "string" ? data.id : null },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  const path = typeof d.url === "string" && d.url.startsWith("/") && !d.url.startsWith("//") ? d.url : "/";
  const target = new URL(path, self.location.origin).href;
  event.waitUntil(
    (async () => {
      if (d.id) {
        fetch("/api/me/notifications", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: [d.id] }) }).catch(() => {});
      }
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const w of wins) {
        if (new URL(w.url).origin === self.location.origin && "focus" in w) {
          await w.focus();
          if ("navigate" in w) return w.navigate(target).catch(() => {});
          return;
        }
      }
      return self.clients.openWindow(target);
    })(),
  );
});

function isPublicStatic(url) {
  return (
    url.pathname.startsWith("/_next/static/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname.startsWith("/avatars/") ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === "/favicon.ico"
  );
}

async function fromCaches(req) {
  const own = await caches.open(STATIC_CACHE);
  const hit = await own.match(req);
  if (hit) return { hit, own };
  // Az előző verzió cache-éből is kiszolgálunk (a /_next/static fájlok tartalom szerint vannak elnevezve).
  const any = await caches.match(req);
  return { hit: any, own };
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // API és minden más dinamikus kérés: mindig hálózat, semmi tárolás.
  if (url.pathname.startsWith("/api/") || url.pathname === "/sw.js") return;

  // Kártyaképek: a tárolt példány azonnal jön (a kép azonosítója a tartalomhoz kötött), különben hálózat + tárolás.
  if (url.pathname.startsWith("/img/")) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(IMG_CACHE);
        const hit = await cache.match(req.url);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok && res.type === "basic") {
          await cache.put(req.url, res.clone());
          trimImages();
        }
        return res;
      })(),
    );
    return;
  }

  if (isPublicStatic(url)) {
    const immutable = url.pathname.startsWith("/_next/static/");
    event.respondWith(
      (async () => {
        const { hit, own } = await fromCaches(req);
        if (hit && immutable) return hit;
        try {
          const res = await fetch(req);
          if (res.ok && res.type === "basic") own.put(req, res.clone());
          return res;
        } catch (err) {
          if (hit) return hit;
          throw err;
        }
      })(),
    );
    return;
  }

  if (req.mode === "navigate") {
    // Oldalak: elsősorban hálózatról (így mindig a legfrissebb jön), és a választ eltároljuk.
    // Net nélkül (vagy ha a hálózat 6 másodpercig nem válaszol) a tárolt példány jön; ha az sincs, az offline oldal.
    if (!cacheablePage(url)) {
      event.respondWith(fetch(req).catch(() => caches.match(OFFLINE_URL)));
      return;
    }
    event.respondWith(
      (async () => {
        const network = fetch(req).then(async (res) => {
          storePage(url, res.clone()).catch(() => {});
          return res;
        });
        const fallback = async () => (await cachedPage(url)) || (await caches.match(OFFLINE_URL));
        let timer;
        const slow = new Promise((resolve) => {
          timer = setTimeout(async () => resolve((await cachedPage(url)) || null), 6000);
        });
        try {
          const first = await Promise.race([network, slow.then((r) => r || network)]);
          clearTimeout(timer);
          return first;
        } catch (e) {
          clearTimeout(timer);
          return fallback();
        }
      })(),
    );
  }
});
`;
}

export function GET() {
  return new Response(script(), {
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      // A böngésző minden frissítés-ellenőrzésnél újra lekéri, sosem használ régi példányt.
      "Cache-Control": "no-cache, no-store, max-age=0, must-revalidate",
      "Service-Worker-Allowed": "/",
      "X-Robots-Tag": "noindex",
    },
  });
}
