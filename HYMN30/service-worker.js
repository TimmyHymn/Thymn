const CACHE_NAME = 'hymn-book-v50';
const IS_DEV_HOST =
  self.location.hostname === 'localhost' ||
  self.location.hostname === '127.0.0.1' ||
  self.location.hostname.endsWith('.run.app') ||
  self.location.hostname.includes('webcontainer');
const HYMN_SONG_URL = 'https://timmyhymn.github.io/Thymn/hymnSong.js';
const ASSETS_TO_CACHE = [
  'https://timmyhymn.github.io/Thymn/HYMN30/',
  'https://timmyhymn.github.io/Thymn/HYMN30/index.html',
  'https://timmyhymn.github.io/Thymn/HYMN30/manifest.json',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/index-798aNgE6.js',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/index-BtE9ILPN.css',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/index_bc2d7201.html',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/style_30585ef1.css',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/app_6d927625.js',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/karaoke_2e2dcc4e.js',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_32.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_36.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_40.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_44.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_48.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_52.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_56.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_60.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_64.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_68.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_72.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_76.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_80.mp3',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/aistudio/samples/piano_84.mp3',
  'https://timmyhymn.github.io/Thymn/Bpm.ttf',
  'https://timmyhymn.github.io/Thymn/JianPu.ttf',
  'https://timmyhymn.github.io/Thymn/TimmyS192.png',
  'https://timmyhymn.github.io/Thymn/TimmyS512.png',
  'https://timmyhymn.github.io/Thymn/hymns.js',
  HYMN_SONG_URL
];

// Install event - install assets including remote hymnSong.js on user device for offline use
self.addEventListener('install', (event) => {
  if (IS_DEV_HOST) {
    self.skipWaiting();
    return;
  }
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        ASSETS_TO_CACHE.map((url) => {
          if (url === HYMN_SONG_URL) {
            return fetch(new Request(`${url}?refresh=${Date.now()}`, { cache: 'no-store', mode: 'cors' }))
              .then((res) => (res && res.ok ? cache.put(HYMN_SONG_URL, res) : null))
              .catch(() => null);
          }
          return cache.add(url).catch(() => null);
        })
      );
    })
  );
  self.skipWaiting();
});

// Activate event - cleanup old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cache) => {
          if (cache !== CACHE_NAME) {
            return caches.delete(cache);
          }
        })
      );
    })
  );
  return self.clients.claim();
});

// Fetch event - Cache-first for installed hymnSong.js (unless ?refresh=), Network-first for everything else
self.addEventListener('fetch', (event) => {
  if (IS_DEV_HOST) return;
  if (event.request.method !== 'GET') return;
  if (event.request.cache === 'only-if-cached' && event.request.mode !== 'same-origin') return;

  const reqUrl = new URL(event.request.url);
  // Skip Vite dev server internal requests so HMR/module loading is never intercepted
  if (
    reqUrl.origin === self.location.origin &&
    (reqUrl.pathname.includes('/@vite/') ||
      reqUrl.pathname.includes('/@react-refresh') ||
      reqUrl.pathname.includes('/src/') ||
      reqUrl.pathname.includes('/node_modules/'))
  ) {
    return;
  }

  const cleanUrl = event.request.url.split('?')[0];

  if (cleanUrl === HYMN_SONG_URL) {
    const forceRefresh = reqUrl.searchParams.has('refresh');
    event.respondWith(
      (forceRefresh
        ? Promise.resolve(null)
        : caches.open(CACHE_NAME).then((cache) => cache.match(HYMN_SONG_URL))
            .then((hit) => hit || caches.match(HYMN_SONG_URL))
      ).then((cached) => {
        if (cached) return cached;
        const netReq = forceRefresh
          ? new Request(event.request.url, { cache: 'no-store', mode: 'cors' })
          : event.request;
        return fetch(netReq)
          .then(async (response) => {
            if (response && response.ok) {
              const resClone = response.clone();
              const cache = await caches.open(CACHE_NAME);
              await cache.put(HYMN_SONG_URL, resClone);
            }
            return response;
          })
          .catch(async () => {
            const fallback = await caches.match(HYMN_SONG_URL);
            return fallback || Response.error();
          });
      })
    );
    return;
  }

  const isExternalAsset = ASSETS_TO_CACHE.some(asset => asset.startsWith('http') && event.request.url.includes(asset));
  const isLocalAsset = reqUrl.origin === self.location.origin;

  if (!isLocalAsset && !isExternalAsset) return;

  const fetchInit = isLocalAsset ? { cache: 'no-store' } : undefined;

  event.respondWith(
    fetch(event.request, fetchInit)
      .then((response) => {
        if (response && response.ok) {
          const resClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(cleanUrl, resClone);
          });
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(event.request, { ignoreSearch: true });
        return cached || Response.error();
      })
  );
});
