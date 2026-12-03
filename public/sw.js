/* 천명비행록 : Celestial Blades 서비스워커
 * - 내비게이션: network-first, 오프라인이면 캐시된 index.html
 * - 같은 출처 정적 자산: stale-while-revalidate (NETWORK_FIRST_DESTINATIONS에 든 종류는 network-first)
 * - 프리캐시는 셸(index.html·manifest·아이콘)과 Vite가 만든 JS/CSS 번들. 그 외 자산은 처음 사용될 때 캐시된다.
 * 번들 파일명이 바뀌면 BUILD_ID가 바뀌어 새 캐시로 교체된다.
 */
// 빌드 시 vite.config.ts의 swPrecachePlugin이 BUILD_ID와 BUILD_ASSETS를 채운다.
const BUILD_ID = 'dev';
const BUILD_ASSETS = [];
const CACHE_VERSION = `v1-${BUILD_ID}`;
const CACHE_NAME = `celestial-blades-${CACHE_VERSION}`;
const CACHE_PREFIX = 'celestial-blades-';
// 해시 없는 파일명으로 배포되는 스크립트/스타일은 버전이 섞이지 않도록 network-first로 처리한다.
const NETWORK_FIRST_DESTINATIONS = [];
const PRECACHE_URLS = [
  ...BUILD_ASSETS,
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

// 프리캐시는 한 장만 실패해도 설치 전체가 실패하므로, 받지 못한 것만 잠시 뒤 다시 받는다(차례로 최대 세 번).
// 배포 직후 GitHub Pages가 한 장에 일시 오류(HTTP 503)를 내는 일이 있는데, 곧바로 다시 받으면 대개 받아진다.
// 끝내 받지 못하면 예전처럼 설치를 실패시킨다(이전 서비스워커와 캐시가 그대로 남고 다음 방문에 다시 설치한다).
const PRECACHE_RETRY_DELAYS_MS = [500, 1500, 3000];

async function precacheOne(cache, url) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await cache.add(url);
      return;
    } catch (err) {
      if (attempt >= PRECACHE_RETRY_DELAYS_MS.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, PRECACHE_RETRY_DELAYS_MS[attempt]));
    }
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => Promise.all(PRECACHE_URLS.map((url) => precacheOne(cache, url))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

// 캐시 쓰기 promise를 돌려주고, 호출하는 쪽에서 event.waitUntil()로 이벤트 수명 안에 묶는다.
function putInCache(request, response) {
  if (!response || !response.ok || response.type === 'opaque') return Promise.resolve();
  const copy = response.clone();
  return caches
    .open(CACHE_NAME)
    .then((cache) => cache.put(request, copy))
    .catch(() => {});
}

async function networkFirst(event) {
  const { request } = event;
  try {
    const response = await fetch(request);
    event.waitUntil(putInCache(request, response));
    return response;
  } catch (err) {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
    throw err;
  }
}

async function networkFirstNavigation(event) {
  const { request } = event;
  try {
    const response = await fetch(request);
    event.waitUntil(putInCache(request, response));
    return response;
  } catch (err) {
    const cache = await caches.open(CACHE_NAME);
    const cached = (await cache.match(request, { ignoreSearch: true })) || (await cache.match('./index.html'));
    if (cached) return cached;
    throw err;
  }
}

async function staleWhileRevalidate(event) {
  const { request } = event;
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const network = fetch(request).then(async (response) => {
    await putInCache(request, response);
    return response;
  });
  // 캐시 히트든 아니든 네트워크 갱신과 캐시 쓰기가 끝날 때까지 워커를 유지한다.
  event.waitUntil(network.catch(() => {}));
  if (cached) return cached;
  return network;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // 범위(scope) 밖 요청은 건드리지 않는다.
  if (!url.href.startsWith(self.registration.scope)) return;
  // Range 요청(오디오/비디오 스트리밍)은 브라우저 기본 처리에 맡긴다.
  if (request.headers.has('range')) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(event));
    return;
  }
  if (NETWORK_FIRST_DESTINATIONS.includes(request.destination)) {
    event.respondWith(networkFirst(event));
    return;
  }
  event.respondWith(staleWhileRevalidate(event));
});
