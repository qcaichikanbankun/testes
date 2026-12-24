// qr-worker.js
// シングルスレッド ZXing (WASM) メイン + jsQR フォールバック
// 複数QR同時検出対応（texts 配列 + 互換用 text を返却）
// すべてローカル ./vendor/ から読み込み（GitHub Pages / オフライン対応）

const ZXING_JS_URL = new URL("./vendor/zxing-reader.js", self.location.href).href;
const ZXING_WASM_URL = new URL("./vendor/zxing_reader.wasm", self.location.href).href;
const JSQR_URL = new URL("./vendor/jsQR.js", self.location.href).href;

// 1フレームで検出するQRの最大数（2QRかんばん＋周囲の別QR映り込み余裕分）
const MAX_SYMBOLS = 4;

let activeEngine = "init"; // "zxing" | "jsqr" | "none"
let engineError = "";
let zxingReadFn = null;
let zxingUseMinimalOpts = false;
let jsQRReady = false;
let isScanning = false;
let missCount = 0;

// 中央強調クロップ用の再利用バッファ（GC負荷を抑制）
let cachedCropSize = 0;
let cachedGray = null;
let cachedOut = null;

// QRCodeのみに限定して誤検出と無駄な負荷を排除
const ZXING_PRIMARY_OPTS = {
    formats: ["QRCode"],
    tryHarder: true,
    tryRotate: true,
    tryDownscale: true,
    tryInvert: false,
    binarizer: "LocalAverage",
    textMode: "Plain",
    maxNumberOfSymbols: MAX_SYMBOLS
};

const ZXING_GLARE_OPTS = {
    formats: ["QRCode"],
    tryHarder: true,
    tryRotate: true,
    tryDownscale: true,
    tryInvert: false,
    binarizer: "GlobalHistogram",
    textMode: "Plain",
    maxNumberOfSymbols: MAX_SYMBOLS
};

const ZXING_INVERT_OPTS = {
    formats: ["QRCode"],
    tryHarder: true,
    tryRotate: true,
    tryDownscale: true,
    tryInvert: true,
    binarizer: "LocalAverage",
    textMode: "Plain",
    maxNumberOfSymbols: MAX_SYMBOLS
};

const ZXING_MINIMAL_OPTS = {
    formats: ["QRCode"],
    tryHarder: true,
    maxNumberOfSymbols: MAX_SYMBOLS
};

function makeImageData(clamped, width, height) {
    if (typeof ImageData === "function") {
        return new ImageData(clamped, width, height);
    }
    return { data: clamped, width, height, colorSpace: "srgb" };
}

function loadJsQR() {
    if (jsQRReady) return true;
    try {
        importScripts(JSQR_URL);
        if (typeof self.jsQR === "function") {
            jsQRReady = true;
            return true;
        }
    } catch (e) {
        engineError = (engineError ? engineError + " / " : "") + "jsQR読込失敗: " + (e && e.message ? e.message : String(e));
    }
    return false;
}

function extractAllTexts(results) {
    if (!Array.isArray(results)) return [];
    const seen = new Set();
    const texts = [];
    for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r && r.isValid !== false && typeof r.text === "string" && r.text.length > 0) {
            if (!seen.has(r.text)) {
                seen.add(r.text);
                texts.push(r.text);
            }
        }
    }
    return texts;
}

async function initEngines() {
    // 1. メイン：ZXing (WebAssembly・シングルスレッド)
    try {
        importScripts(ZXING_JS_URL);
        const api = self.ZXingWASM || globalThis.ZXingWASM;
        if (!api) {
            throw new Error("ZXingWASM が定義されていません（vendor/zxing-reader.js を確認してください）");
        }

        const locateFile = (path, prefix) => {
            if (typeof path === "string" && path.endsWith(".wasm")) {
                return ZXING_WASM_URL;
            }
            return (prefix || "") + path;
        };

        if (typeof api.prepareZXingModule === "function") {
            const p = api.prepareZXingModule({
                overrides: { locateFile },
                fireImmediately: true
            });
            if (p && typeof p.then === "function") {
                await p;
            }
        } else if (typeof api.setZXingModuleOverrides === "function") {
            api.setZXingModuleOverrides({ locateFile });
        }

        const readFn =
            (typeof api.readBarcodes === "function") ? api.readBarcodes :
            (typeof api.readBarcodesFromImageData === "function") ? api.readBarcodesFromImageData :
            null;

        if (!readFn) {
            throw new Error("readBarcodes APIが見つかりません");
        }

        // 初回スキャン遅延ゼロ化＋WASM実体確認のためダミー画像でウォームアップ
        const dummy = makeImageData(new Uint8ClampedArray(32 * 32 * 4).fill(255), 32, 32);
        try {
            await readFn(dummy, ZXING_PRIMARY_OPTS);
            zxingUseMinimalOpts = false;
        } catch (optErr) {
            await readFn(dummy, ZXING_MINIMAL_OPTS);
            zxingUseMinimalOpts = true;
        }

        zxingReadFn = readFn;
        activeEngine = "zxing";
        engineError = "";
        self.postMessage({ type: "engine", engine: activeEngine, error: "" });
        return;
    } catch (e) {
        engineError = "ZXing読込失敗: " + (e && e.message ? e.message : String(e));
    }

    // 2. 予備：jsQR（ローカル同梱）
    if (loadJsQR()) {
        activeEngine = "jsqr";
    } else {
        activeEngine = "none";
    }
    self.postMessage({ type: "engine", engine: activeEngine, error: engineError });
}

const initPromise = initEngines();

// 中央65%を切り出し、軽めの3x3鮮鋭化（内カメラのわずかなピンボケ・小さな密QR対策）
function prepareSharpenedCenterCrop(rgba, width, height) {
    const ratio = 0.65;
    const cw = Math.max(16, Math.floor(Math.min(width, height) * ratio));
    const ch = cw;
    const ox = Math.floor((width - cw) / 2);
    const oy = Math.floor((height - ch) / 2);

    if (cachedCropSize !== cw) {
        cachedCropSize = cw;
        cachedGray = new Uint8Array(cw * ch);
        cachedOut = new Uint8ClampedArray(cw * ch * 4);
    }

    // 対象領域を輝度グレースケール化
    for (let y = 0; y < ch; y++) {
        const srcRow = (oy + y) * width + ox;
        const dstRow = y * cw;
        for (let x = 0; x < cw; x++) {
            const p = (srcRow + x) * 4;
            cachedGray[dstRow + x] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
        }
    }

    // 軽めのアンシャープマスク（k=0.375：均一領域は値不変、エッジのみ引き締め）
    for (let y = 0; y < ch; y++) {
        const rowOff = y * cw;
        const yUp = (y > 0 ? y - 1 : 0) * cw;
        const yDn = (y < ch - 1 ? y + 1 : ch - 1) * cw;
        for (let x = 0; x < cw; x++) {
            const idx = rowOff + x;
            const c = cachedGray[idx];
            const xL = x > 0 ? x - 1 : 0;
            const xR = x < cw - 1 ? x + 1 : cw - 1;
            const nSum = cachedGray[yUp + x] + cachedGray[yDn + x] + cachedGray[rowOff + xL] + cachedGray[rowOff + xR];
            let v = (c * 20 - nSum * 3) >> 3;
            if (v < 0) v = 0;
            else if (v > 255) v = 255;

            const o = idx * 4;
            cachedOut[o] = v;
            cachedOut[o + 1] = v;
            cachedOut[o + 2] = v;
            cachedOut[o + 3] = 255;
        }
    }

    return makeImageData(cachedOut, cw, ch);
}

async function scanWithZXing(rgba, width, height) {
    const fullImg = makeImageData(rgba, width, height);
    const primaryOpts = zxingUseMinimalOpts ? ZXING_MINIMAL_OPTS : ZXING_PRIMARY_OPTS;

    // Pass 1：等倍フルクロップ（LocalAverage / 最大MAX_SYMBOLS個）
    let texts = extractAllTexts(await zxingReadFn(fullImg, primaryOpts));
    if (texts.length > 0) {
        missCount = 0;
        return texts;
    }

    // Pass 2（未検出時のみ）：テカり・小QRピンボケ・白黒反転を交互に補強
    missCount++;
    const step = missCount % 3;
    if (step === 1 && !zxingUseMinimalOpts) {
        texts = extractAllTexts(await zxingReadFn(fullImg, ZXING_GLARE_OPTS));
    } else if (step === 2) {
        const sharpImg = prepareSharpenedCenterCrop(rgba, width, height);
        texts = extractAllTexts(await zxingReadFn(sharpImg, primaryOpts));
    } else if (!zxingUseMinimalOpts) {
        texts = extractAllTexts(await zxingReadFn(fullImg, ZXING_INVERT_OPTS));
    }

    if (texts.length > 0) {
        missCount = 0;
    }
    return texts;
}

function scanWithJsQR(rgba, width, height) {
    const invertMode = (missCount % 4 === 3) ? "attemptBoth" : "dontInvert";
    let code = self.jsQR(rgba, width, height, { inversionAttempts: invertMode });
    if (code && code.data) {
        missCount = 0;
        return [code.data];
    }

    missCount++;
    if (missCount % 2 === 0) {
        const sharpImg = prepareSharpenedCenterCrop(rgba, width, height);
        code = self.jsQR(sharpImg.data, sharpImg.width, sharpImg.height, { inversionAttempts: "dontInvert" });
        if (code && code.data) {
            missCount = 0;
            return [code.data];
        }
    }
    return [];
}

self.onmessage = async (e) => {
    const msg = e.data;
    if (!msg) return;

    if (msg.type === "ping") {
        await initPromise;
        self.postMessage({ type: "engine", engine: activeEngine, error: engineError });
        return;
    }

    if (msg.type !== "scan") return;
    await initPromise;

    if (isScanning) {
        self.postMessage({
            type: "result",
            gen: msg.gen,
            found: false,
            text: "",
            texts: [],
            engine: activeEngine,
            skipped: true
        });
        return;
    }

    isScanning = true;
    const t0 = performance.now();
    let texts = [];

    try {
        const rgba = new Uint8ClampedArray(msg.buffer);
        const width = msg.width;
        const height = msg.height;

        if (activeEngine === "zxing" && zxingReadFn) {
            try {
                texts = await scanWithZXing(rgba, width, height);
            } catch (zxErr) {
                // 実行時にZXingが致命エラーを起こしたらjsQR予備へフォールバック
                engineError = "ZXing実行エラー: " + (zxErr && zxErr.message ? zxErr.message : String(zxErr));
                zxingReadFn = null;
                activeEngine = loadJsQR() ? "jsqr" : "none";
                self.postMessage({ type: "engine", engine: activeEngine, error: engineError });
                if (activeEngine === "jsqr") {
                    texts = scanWithJsQR(rgba, width, height);
                }
            }
        } else if (activeEngine === "jsqr" && jsQRReady) {
            texts = scanWithJsQR(rgba, width, height);
        }
    } catch (err) {
        console.error("qr-worker scan error:", err);
    } finally {
        isScanning = false;
        const elapsedMs = Math.round(performance.now() - t0);
        self.postMessage({
            type: "result",
            gen: msg.gen,
            found: texts.length > 0,
            text: texts[0] || "",
            texts: texts,
            engine: activeEngine,
            elapsedMs: elapsedMs
        });
    }
};
