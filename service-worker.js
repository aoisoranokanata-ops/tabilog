'use strict';

/* =====================================================
   旅ログ Service Worker
   - 自分のアプリ本体（同一オリジンのHTML/JS/CSS等）は Network First
     → オンラインなら常に最新を配信。オフライン時はキャッシュにフォールバック
   - Leaflet(CDN)やアイコンなど滅多に変わらないものは Cache First（高速）
   - 地図タイルは膨大になるためキャッシュしない
   - ユーザーデータは IndexedDB にあるので SW では扱わない
   - ファイルを追加/削除したら CACHE_NAME の番号を上げる
     → activate で古いキャッシュが自動削除される
   ===================================================== */

// ★ アセット構成を変えたらこの番号を上げること
const CACHE_NAME = 'tabilog-v4';   // v4: fetchをNetwork Firstへ変更（更新反映を確実に）

// プリキャッシュする app shell（＝オフライン起動用のスナップショット）
const APP_SHELL = [
  './',
  './index.html',
  './app.js',
  './style.css',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/icon.svg',
  // Leaflet本体（CDN）。地図UIの初期化に必要
  // ※ 地図タイル(tile.openstreetmap.org)は膨大になるため意図的にキャッシュしない
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
];

// install：app shell を先読みキャッシュ
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
});

// activate：バージョンの違う古いキャッシュを削除して制御を引き継ぐ
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// ページ側の更新導線から「新バージョンに切り替えて」と言われたら待機を解除
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

/* ---------- fetch ---------- */
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;  // 書き込み系はSWを素通し

  const url = new URL(req.url);

  // 地図タイルはキャッシュしない（膨大になるため常にネットワークへ）
  if (url.hostname.endsWith('tile.openstreetmap.org')) return;

  const isSameOrigin = url.origin === self.location.origin;

  if (isSameOrigin) {
    // 自分のアプリ本体 → Network First：
    // オンラインなら常に最新を取得し、ついでにキャッシュも更新（オフライン用）。
    // 取得できなければキャッシュ、ページ遷移なら index.html にフォールバック。
    event.respondWith(
      // cache:'no-cache' でHTTPキャッシュを再検証させ、更新を確実に取得する
      // （変更が無ければ304で済むので転送量はほぼ増えない）
      fetch(req, { cache: 'no-cache' })
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          return res;
        })
        .catch(() =>
          caches.match(req).then((cached) =>
            cached || (req.mode === 'navigate' ? caches.match('./index.html') : undefined)
          )
        )
    );
    return;
  }

  // それ以外（Leaflet の CDN 等・滅多に変わらない）→ Cache First（高速）
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req))
  );
});
