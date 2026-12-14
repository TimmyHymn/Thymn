const CACHE_NAME = 'hymn-book-v12';
const HYMN_SONG_URL = 'https://timmyhymn.github.io/Thymn/hymnSong.js';
const ASSETS_TO_CACHE = [
  './',
  'https://timmyhymn.github.io/Thymn/HYMN30/index.html',
  'https://timmyhymn.github.io/Thymn/HYMN30/manifest.json',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/index-BEwYgx4f.js',
  'https://timmyhymn.github.io/Thymn/HYMN30/assets/index-BZ18cTGy.css',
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
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        ASSETS_TO_CACHE.map((url) => cache.add(url).catch(() => null))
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
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  const cleanUrl = event.request.url.split('?')[0];

  if (cleanUrl === HYMN_SONG_URL) {
    const forceRefresh = reqUrl.searchParams.has('refresh');
    event.respondWith(
      (forceRefresh
        ? Promise.resolve(null)
        : caches.match(HYMN_SONG_URL)
      ).then((cached) => {
        if (cached) return cached;
        return fetch(event.request, forceRefresh ? { cache: 'no-store' } : undefined)
          .then((response) => {
            if (response && response.ok) {
              const resClone = response.clone();
              caches.open(CACHE_NAME).then((cache) => {
                cache.put(HYMN_SONG_URL, resClone);
              });
            }
            return response;
          })
          .catch(() => caches.match(HYMN_SONG_URL));
      })
    );
    return;
  }

  const isExternalAsset = ASSETS_TO_CACHE.some(asset => asset.startsWith('http') && event.request.url.includes(asset));
  const isLocalAsset = event.request.url.includes(self.location.origin);

  if (!isLocalAsset && !isExternalAsset) return;

  event.respondWith(
    fetch(event.request, isLocalAsset ? { cache: 'no-cache' } : undefined)
      .then((response) => {
        if (response && response.ok) {
          const resClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(cleanUrl, resClone);
          });
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }).then((res) => res))
  );
});
