/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, matchPrecache, precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst, StaleWhileRevalidate } from 'workbox-strategies';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import { ExpirationPlugin } from 'workbox-expiration';

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

interface SyncEvent extends ExtendableEvent {
  readonly tag: string;
  readonly lastChance: boolean;
}

const SHELL_CACHE = 'tb-shell-v1';
const API_CACHE = 'tb-api-v1';
const ASSETS_CACHE = 'tb-assets-v1';
const CDN_CACHE = 'tb-cdn-v1';
const TTS_CACHE = 'tb-tts-v1';

const DB_NAME = 'TableBotOfflineDB';
const DB_VERSION = 1;
const STORE_QUEUE = 'sync_queue';

const CORE_PREWARM_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icon.svg',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/apple-touch-icon.png',
  '/assets/aistudio/IMG_20261117_233433_326_78ae2938_78ae2938.jpg',
  '/assets/aistudio/file_000000003a3c8210ac093d7bf55b2a9c_7f2565a5_7f2565a5.png',
  '/assets/aistudio/file_000000002e1481f4b0a098ac50b472ae_e5f32c46_e5f32c46.png',
  '/assets/aistudio/file_000000007c048210acefecd95c486656_e7fa0c87.png',
  '/assets/aistudio/IMG_20261115_175858_499_9a85135f.jpg',
  '/assets/aistudio/IMG_20261120_222229_545_78ae2938.jpg',
  '/assets/aistudio/IMG_20261120_222226_034_accc22cd.jpg',
  '/assets/aistudio/IMG_20261120_222307_077_7dda1326.jpg',
  '/assets/aistudio/IMG_20261128_224814_263_e17a093c.jpg',
];

const CDN_PREWARM_URLS = [
  'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500;600;700;800&family=Noto+Sans+Ethiopic:wght@400;600;700;800&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap',
  'https://cdn.tailwindcss.com',
  'https://telegram.org/js/telegram-web-app.js',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2',
  'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js',
];

const CDN_HOSTS = new Set([
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdn.tailwindcss.com',
  'telegram.org',
  'cdn.jsdelivr.net',
  'cdn.sheetjs.com',
]);

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST || []);

function buildOfflineFallbackResponse(): Response {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"/>' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"/>' +
    '<title>TableBot - Offline</title>' +
    '<style>body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0F172A;color:#F8FAFC;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;}' +
    '.card{max-width:420px;background:#1E293B;border:1px solid rgba(148,163,184,0.25);border-radius:18px;padding:24px;text-align:center;box-shadow:0 18px 40px rgba(0,0,0,0.35);}' +
    'h1{margin:0 0 8px;font-size:20px;}p{margin:0 0 18px;font-size:14px;color:#CBD5E1;line-height:1.5;}' +
    'button{background:#10B981;color:#fff;border:none;border-radius:10px;padding:10px 18px;font-weight:700;font-size:14px;cursor:pointer;}</style></head>' +
    '<body><div class="card"><h1>TableBot Offline Mode</h1>' +
    '<p>Your connection is currently offline and the cached app shell is refreshing. Reconnect briefly or tap Retry.</p>' +
    '<button onclick="location.reload()">Retry</button></div></body></html>';
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

async function warmUrlIntoCache(cacheName: string, url: string): Promise<void> {
  try {
    const cache = await caches.open(cacheName);
    const req = new Request(url, { mode: url.startsWith('http') ? 'no-cors' : 'same-origin' });
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) {
      await cache.put(url, res);
    }
  } catch {
    // Ignore failures during offline/rate-limited install
  }
}

async function prewarmAppCaches(extraUrls: string[] = []): Promise<void> {
  const origin = self.location.origin;
  const scopePath = new URL(self.registration.scope).pathname.replace(/\/+$/, '');
  const shellTargets = new Set<string>(CORE_PREWARM_URLS);
  if (scopePath && scopePath !== '') {
    shellTargets.add(scopePath + '/');
    shellTargets.add(scopePath + '/index.html');
    shellTargets.add(scopePath + '/manifest.webmanifest');
  }
  shellTargets.add(origin + '/Hiriyaplc.bots/');
  extraUrls.forEach((u) => {
    if (typeof u === 'string' && u.trim()) shellTargets.add(u.trim());
  });

  await Promise.allSettled([
    ...Array.from(shellTargets).map((u) => warmUrlIntoCache(SHELL_CACHE, u)),
    ...CDN_PREWARM_URLS.map((u) => warmUrlIntoCache(CDN_CACHE, u)),
  ]);
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(prewarmAppCaches());
});

self.addEventListener('activate', (event) => {
  clientsClaim();
  const keep = new Set([SHELL_CACHE, API_CACHE, ASSETS_CACHE, CDN_CACHE, TTS_CACHE]);
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith('tb-') && !keep.has(k))
          .map((k) => caches.delete(k)),
      ),
    ),
  );
});

// Strip volatile cache-busting `ts` parameter for offline API state lookups
function normalizeApiCacheKey(requestUrl: URL): string {
  const clone = new URL(requestUrl.toString());
  clone.searchParams.delete('ts');
  return clone.toString();
}

// Navigation requests: NetworkFirst with quick offline fallback to cached shell
registerRoute(
  ({ request }) => request.mode === 'navigate',
  async ({ request }) => {
    const shellCache = await caches.open(SHELL_CACHE);
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 3500) : null;
    try {
      const networkRes = await fetch(request, ctrl ? { signal: ctrl.signal } : undefined);
      if (timer) clearTimeout(timer);
      if (networkRes && networkRes.ok) {
        await shellCache.put(request, networkRes.clone());
        await shellCache.put('/', networkRes.clone());
        await shellCache.put('/index.html', networkRes.clone());
        return networkRes;
      }
    } catch {
      if (timer) clearTimeout(timer);
    }

    const candidates: Array<Promise<Response | undefined>> = [
      shellCache.match(request),
      matchPrecache('index.html'),
      matchPrecache('/Hiriyaplc.bots/index.html'),
      shellCache.match('/'),
      shellCache.match('/index.html'),
      shellCache.match('/Hiriyaplc.bots/'),
      shellCache.match('/Hiriyaplc.bots/index.html'),
      caches.match(request),
    ];
    for (const cand of candidates) {
      const match = await cand;
      if (match) return match;
    }
    return buildOfflineFallbackResponse();
  },
);

// Read-only server state APIs: NetworkFirst with cached fallback so offline boots still see latest security/activity state
registerRoute(
  ({ request, url }) =>
    request.method === 'GET' &&
    url.origin === self.location.origin &&
    (url.pathname === '/api/security-state' || url.pathname === '/api/activity-state'),
  async ({ request, url }) => {
    const cache = await caches.open(API_CACHE);
    const cacheKey = normalizeApiCacheKey(url);
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 3000) : null;
    try {
      const res = await fetch(request, ctrl ? { signal: ctrl.signal } : undefined);
      if (timer) clearTimeout(timer);
      if (res && res.ok) {
        await cache.put(cacheKey, res.clone());
        return res;
      }
    } catch {
      if (timer) clearTimeout(timer);
    }
    const cached = (await cache.match(cacheKey)) || (await cache.match(url.pathname));
    if (cached) return cached;
    return new Response(JSON.stringify({ ok: false, offline: true }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  },
);

// Voice TTS audio: CacheFirst so spoken daily prompts work offline
registerRoute(
  ({ request, url }) =>
    request.method === 'GET' &&
    url.origin === self.location.origin &&
    url.pathname === '/api/tts',
  new CacheFirst({
    cacheName: TTS_CACHE,
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({ maxEntries: 64, maxAgeSeconds: 30 * 24 * 60 * 60 }),
    ],
  }),
);

// Same-origin static assets (JS, CSS, images, SVG, manifest, fonts)
registerRoute(
  ({ request, url }) =>
    request.method === 'GET' &&
    url.origin === self.location.origin &&
    !url.pathname.startsWith('/api/') &&
    request.mode !== 'navigate',
  new StaleWhileRevalidate({
    cacheName: ASSETS_CACHE,
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({ maxEntries: 200, maxAgeSeconds: 30 * 24 * 60 * 60 }),
    ],
  }),
);

// External CDN assets (Tailwind CDN, Telegram WebApp, Supabase JS, SheetJS, Google Fonts)
registerRoute(
  ({ request, url }) => request.method === 'GET' && CDN_HOSTS.has(url.hostname),
  new StaleWhileRevalidate({
    cacheName: CDN_CACHE,
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({ maxEntries: 80, maxAgeSeconds: 30 * 24 * 60 * 60 }),
    ],
  }),
);

// Keep NetworkFirst fallback available if a custom route explicitly requests it
export const _networkFirstHelper = new NetworkFirst({ cacheName: API_CACHE });

// IndexedDB Offline Outbox replay helpers inside the Service Worker
interface OfflineSyncItem {
  id: string;
  kind: string;
  url?: string;
  method?: string;
  body?: unknown;
  createdAt?: number;
}

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv_cache')) {
        db.createObjectStore('kv_cache', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        db.createObjectStore(STORE_QUEUE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function listQueueItems(): Promise<OfflineSyncItem[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_QUEUE, 'readonly');
      const store = tx.objectStore(STORE_QUEUE);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as OfflineSyncItem[]) : [];
        rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        resolve(rows);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

async function deleteQueueItem(id: string): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_QUEUE, 'readwrite');
      tx.objectStore(STORE_QUEUE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}

async function replayServerOutboxFromSw(): Promise<{ replayed: number; remaining: number }> {
  const items = await listQueueItems();
  let replayed = 0;
  let remaining = items.length;

  for (const item of items) {
    if (item.kind !== 'api_post' || !item.url) continue;
    try {
      const res = await fetch(item.url, {
        method: item.method || 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: item.body !== undefined ? JSON.stringify(item.body) : undefined,
      });
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) {
        await deleteQueueItem(item.id);
        replayed += 1;
        remaining = Math.max(0, remaining - 1);
      }
    } catch {
      // Still offline or unreachable; leave in queue for next sync
    }
  }

  const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of allClients) {
    client.postMessage({ type: 'TB_TRIGGER_SYNC', reason: 'sw_sync', replayed, remaining });
  }
  return { replayed, remaining };
}

self.addEventListener('sync', (event: Event) => {
  const syncEv = event as SyncEvent;
  if (syncEv.tag === 'tablebot-offline-sync') {
    syncEv.waitUntil(replayServerOutboxFromSw());
  }
});

self.addEventListener('message', (event) => {
  const data = event.data as { type?: string; urls?: string[] } | undefined;
  if (!data || !data.type) return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'TB_WARM_SHELL') {
    event.waitUntil(prewarmAppCaches(Array.isArray(data.urls) ? data.urls : []));
    return;
  }

  if (data.type === 'TB_REPLAY_OUTBOX') {
    event.waitUntil(replayServerOutboxFromSw());
    return;
  }

  if (data.type === 'TB_GET_STATUS') {
    event.waitUntil(
      (async () => {
        const items = await listQueueItems();
        const cacheNames = await caches.keys();
        const port = event.ports && event.ports[0];
        const payload = {
          type: 'TB_STATUS',
          pendingCount: items.length,
          cacheCount: cacheNames.length,
        };
        if (port) {
          port.postMessage(payload);
        } else if (event.source && 'postMessage' in event.source) {
          (event.source as Client).postMessage(payload);
        }
      })(),
    );
  }
});
