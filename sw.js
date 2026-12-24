// sw.js
// WASM / JS をローカルキャッシュしてオフラインでも照合を止めない構成
// ※ファイル（特に vendor/ 配下）を差し替えたら CACHE_NAME の数字を更新すること

const CACHE_NAME = "kanban-checker-zxing-v4";

const CORE_ASSETS = [
    "./",
    "./index.html",
    "./qr-worker.js",
    "./vendor/zxing-reader.js",
    "./vendor/zxing_reader.wasm",
    "./vendor/jsQR.js"
];

self.addEventListener("install", (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then(async (cache) => {
            // 1ファイルでも404だとインストール全体が落ちるのを防ぐため個別キャッシュ
            await Promise.allSettled(
                CORE_ASSETS.map(async (url) => {
                    const res = await fetch(url, { cache: "reload" });
                    if (res && res.ok) {
                        await cache.put(url, res);
                    }
                })
            );
        })
    );
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(
                keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
            )
        ).then(() => self.clients.claim())
    );
});

self.addEventListener("fetch", (event) => {
    const req = event.request;
    if (req.method !== "GET") return;

    const url = new URL(req.url);
    // 外部通信（GAS通知/メール送信、カスタムURLスキーム等）は一切触らない
    if (url.origin !== self.location.origin) return;

    const isVendorAsset = url.pathname.includes("/vendor/") || url.pathname.endsWith(".wasm");

    if (isVendorAsset) {
        // WASM・ライブラリ：キャッシュ優先（高速起動＋オフライン耐性）
        event.respondWith(
            caches.match(req).then((cached) => {
                if (cached) return cached;
                return fetch(req).then((res) => {
                    if (res && res.ok) {
                        const copy = res.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
                    }
                    return res;
                });
            })
        );
        return;
    }

    // index.html / qr-worker.js 等：ネット優先（更新を即反映）＋オフライン時はキャッシュ
    event.respondWith(
        fetch(req)
            .then((res) => {
                if (res && res.ok) {
                    const copy = res.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
                }
                return res;
            })
            .catch(() => caches.match(req))
    );
});
