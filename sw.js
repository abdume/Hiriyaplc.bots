/* TableBot Standalone Service Worker for GitHub Pages (Instant Cache-First Shell) */
'use strict';

var SHELL_CACHE = 'tb-gh-shell-v1';
var ASSETS_CACHE = 'tb-gh-assets-v1';
var CDN_CACHE = 'tb-gh-cdn-v1';
var KEEP_CACHES = [SHELL_CACHE, ASSETS_CACHE, CDN_CACHE];

var CDN_HOSTS = {
  'fonts.googleapis.com': true,
  'fonts.gstatic.com': true,
  'cdn.jsdelivr.net': true,
  'cdn.sheetjs.com': true,
  'telegram.org': true,
};

function getScopeBase() {
  return self.registration.scope.replace(/\/+$/, '/');
}

function isSlowOrSaveData() {
  try {
    var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!conn) return false;
    return Boolean(conn.saveData || /slow-2g|2g/i.test(String(conn.effectiveType || '')));
  } catch (e) {
    return false;
  }
}

function offlineFallback() {
  var html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"/>' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"/>' +
    '<title>TableBot - Offline</title>' +
    '<style>body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0F172A;color:#F8FAFC;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;}' +
    '.card{max-width:400px;background:#1E293B;border:1px solid rgba(148,163,184,0.25);border-radius:16px;padding:24px;text-align:center;}' +
    'h1{margin:0 0 8px;font-size:19px;}p{margin:0 0 16px;font-size:14px;color:#CBD5E1;line-height:1.5;}' +
    'button{background:#10B981;color:#fff;border:none;border-radius:10px;padding:10px 18px;font-weight:700;cursor:pointer;}</style></head>' +
    '<body><div class="card"><h1>TableBot Offline</h1><p>Reconnect briefly to load TableBot, then it opens instantly from cache.</p>' +
    '<button onclick="location.reload()">Retry</button></div></body></html>';
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

function warmShellOnce() {
  var base = getScopeBase();
  return caches.open(SHELL_CACHE).then(function (cache) {
    var indexUrl = base + 'index.html';
    var targets = [indexUrl];
    if (!isSlowOrSaveData()) {
      targets.push(base + 'manifest.webmanifest', base + 'icon.svg', base + 'pwa-192x192.png');
    }
    return Promise.all(
      targets.map(function (url) {
        return cache.match(url).then(function (hit) {
          if (hit) return;
          return fetch(url)
            .then(function (res) {
              if (res && res.ok) return cache.put(url, res);
            })
            .catch(function () {});
        });
      })
    );
  });
}

self.addEventListener('install', function (event) {
  self.skipWaiting();
  event.waitUntil(warmShellOnce());
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        return Promise.all(
          keys
            .filter(function (k) {
              return k.indexOf('tb-') === 0 && KEEP_CACHES.indexOf(k) === -1;
            })
            .map(function (k) {
              return caches.delete(k);
            })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (!req || req.method !== 'GET') return;

  var url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }

  // Never cache live API, Supabase, Gemini, or Edge Function requests
  if (url.pathname.indexOf('/api/') !== -1 || url.hostname.indexOf('supabase.co') !== -1) {
    return;
  }

  // Navigation requests: INSTANT cache-first (0ms repeat open) + silent background refresh
  if (req.mode === 'navigate') {
    var base = getScopeBase();
    var indexKey = base + 'index.html';
    event.respondWith(
      caches.open(SHELL_CACHE).then(function (cache) {
        return cache.match(indexKey).then(function (cached) {
          var bgUpdate = fetch(req)
            .then(function (res) {
              if (res && res.ok) {
                cache.put(indexKey, res.clone());
              }
              return res;
            })
            .catch(function () {
              return null;
            });

          if (cached) {
            event.waitUntil(bgUpdate);
            return cached;
          }
          return bgUpdate.then(function (res) {
            return res && res.ok ? res : offlineFallback();
          });
        });
      })
    );
    return;
  }

  // External CDN assets (fonts, Supabase SDK, SheetJS, Telegram SDK): Stale-While-Revalidate
  if (CDN_HOSTS[url.hostname]) {
    event.respondWith(
      caches.open(CDN_CACHE).then(function (cache) {
        return cache.match(req).then(function (cached) {
          var net = fetch(req)
            .then(function (res) {
              if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
              return res;
            })
            .catch(function () {
              return cached;
            });
          return cached || net;
        });
      })
    );
    return;
  }

  // Same-origin static assets (JS, SVG, PNG, manifest, voice): Stale-While-Revalidate
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.open(ASSETS_CACHE).then(function (cache) {
        return cache.match(req).then(function (cached) {
          var net = fetch(req)
            .then(function (res) {
              if (res && res.ok) cache.put(req, res.clone());
              return res;
            })
            .catch(function () {
              return cached;
            });
          return cached || net;
        });
      })
    );
  }
});

self.addEventListener('message', function (event) {
  var data = event && event.data;
  if (!data || !data.type) return;
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (data.type === 'TB_WARM_SHELL') {
    event.waitUntil(warmShellOnce());
  }
});
