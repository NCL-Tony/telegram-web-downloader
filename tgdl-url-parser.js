// -----------------------------------------------------------------------------
// tgdl-url-parser.js — Telegram 串流端點網址解析 + 網路請求診斷記錄
// -----------------------------------------------------------------------------
// 這裡負責兩件事：
//   1. 解析 Telegram Web K 兩種已知的串流端點網址格式，把裡面的 docId /
//      dcId / size 挖出來，供直接下載模組使用。
//   2. 提供一個全域的網路請求記錄器（window.__tgNetLog），把每一筆攔截到
//      的 fetch / XHR 請求記下來，方便在 devtools console 用
//      __tgDumpNetLog() 整理成表格，跟 appendBuffer / changeType 的
//      時間戳互相比對抓漏。
// -----------------------------------------------------------------------------

// 【關鍵發現】TG Web K 的串流其實不是走 m3u8，是直接用一個帶 docId/dcId/size
// 的 JSON 包在 URL 路徑裡的 HTTP 端點（/hls_stream/{...}），可以用標準的
// Range 請求存取。這裡把 URL 解析出來，記下 docId/dcId/size，
// 之後就能繞過 MSE、繞過 hls.js 的分段邏輯，直接對這個端點發一個乾淨的
// fetch 把完整檔案一次抓下來。
export function parseHlsStreamUrl(url) {
    if (!url) return null;
    const marker = 'hls_stream/';
    const idx = url.indexOf(marker);
    if (idx === -1) return null;
    try {
        const jsonPart = decodeURIComponent(url.slice(idx + marker.length));
        const obj = JSON.parse(jsonPart);
        if (obj && obj.docId) {
            return { docId: String(obj.docId), dcId: obj.dcId, size: obj.size, mimeType: obj.mimeType || 'video/mp4' };
        }
    } catch (e) {}
    return null;
}

// 【第二種端點：/stream/{dcId,location:{...inputDocumentFileLocation...},size,mimeType,fileName}】
// 這是 C/D 頻道那幾支「完全沒觸發 MSE/fetch/XHR 攔截」影片在用的端點——
// 不走 hls.js 多畫質切換，是直接把這個網址塞給原生 <video src="">，讓
// 瀏覽器自己的網路層處理 Range 請求、progressive download。因為是瀏覽器
// 原生處理，完全不經過頁面層級的 JS fetch/XHR，我們的攔截器天生看不到。
// 但網址本身格式仍是「路徑裡包一個 JSON payload」，一樣可以解析、一樣
// 可以自己另外發一個帶 Range 的 fetch 去要完整檔案。
export function parseStreamUrl(url) {
    if (!url) return null;
    const marker = '/stream/';
    const idx = url.indexOf(marker);
    if (idx === -1) return null;
    try {
        const jsonPart = decodeURIComponent(url.slice(idx + marker.length));
        const obj = JSON.parse(jsonPart);
        if (obj && obj.size && obj.location) {
            return { size: obj.size, mimeType: obj.mimeType || 'video/mp4', fileName: obj.fileName || null };
        }
    } catch (e) {}
    return null;
}

export function parseContentRangeTotal(headerStr) {
    if (!headerStr) return null;
    const m = /\/(\d+)\s*$/.exec(headerStr);
    return m ? parseInt(m[1], 10) : null;
}

// 【診斷用：網路請求記錄器】
// 把每一筆 fetch / XHR 請求的 URL、method、回應標頭都記下來，方便事後
// 用 performance.now() 的時間戳跟 appendBuffer / changeType 的 log 對起來，
// 才能知道「哪一塊 MSE 資料是打哪個 URL 要來的」。
window.__tgNetLog = [];

// 最近一次看到「有效的 hls_stream 請求」資訊（不管是 fetch 還是 XHR），
// 用來跟緊接在後面發生的 appendBuffer 做關聯，猜出這塊資料是哪個
// docId/dcId/size 來的。這是時間序的關聯，不是 100% 嚴謹，但從目前
// log 來看順序都是「請求完成 → 緊接著 appendBuffer」，準確度很高。
window.__tgLastHlsStreamInfo = null;

export function logNetRequest(entry) {
    entry.t = performance.now().toFixed(1);
    window.__tgNetLog.push(entry);
    console.log(
        `🌐 [網路請求 #${window.__tgNetLog.length}] t=${entry.t}ms ${entry.method} ${entry.url}\n` +
        `   → status=${entry.status} content-type=${entry.contentType} content-length=${entry.contentLength} content-range=${entry.contentRange}`
    );

    const parsed = parseHlsStreamUrl(entry.url);
    if (parsed) {
        const rangeTotal = parseContentRangeTotal(entry.contentRange);
        window.__tgLastHlsStreamInfo = {
            docId: parsed.docId,
            dcId: parsed.dcId,
            size: rangeTotal || parsed.size, // content-range 的 total 是伺服器親口說的，優先採用
            url: entry.url,
            t: entry.t
        };
    }
}

// 【診斷用】在 devtools console 直接執行 __tgDumpNetLog() 即可看到
// 目前為止攔截到的所有 fetch/XHR 請求，整理成表格（含 URL / 狀態 / 內容類型 /
// 內容長度 / content-range / 耗時），方便跟 appendBuffer、changeType 的
// 時間戳互相比對，找出「av01 那段」跟「avc1 那段」各自打的是哪個 URL。
window.__tgDumpNetLog = function() {
    console.table(window.__tgNetLog);
    return window.__tgNetLog;
};
