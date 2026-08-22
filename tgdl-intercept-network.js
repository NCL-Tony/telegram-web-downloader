// -----------------------------------------------------------------------------
// tgdl-intercept-network.js — 攔截器【方法一：Fetch】【方法二：XHR】
// -----------------------------------------------------------------------------
// 這個檔案負責網路層的攔截：改寫 window.fetch 跟 XMLHttpRequest 的
// open/send，讓每一筆請求的回應都會被檢查一次——如果是圖片/影片而且大小
// 超過門檻，就整個扣留進 memoryCache，供之後的下載流程直接取用，不用
// 再重新發一次請求。
//
// 這裡匯出的 originalFetch 是「還沒被我們自己攔截包過」的原生 fetch，
// 專門給 tgdl-download-direct.js 用來發乾淨的 Range 請求——如果直接
// 用 window.fetch（已經被我們攔截過），會多繞一層記錄邏輯、也可能誤把
// 分塊下載的中繼資料塞進 memoryCache，所以下載模組一律要用這裡匯出的
// originalFetch，不要用全域的 window.fetch。
// -----------------------------------------------------------------------------

import { memoryCache, MIN_SIZE_THRESHOLD, setLatestCaptured } from './tgdl-state.js';
import { logNetRequest } from './tgdl-url-parser.js';

// 【方法一：Fetch 攔截】
export const originalFetch = window.fetch;
window.fetch = async function(...args) {
    const req = args[0];
    const reqUrl = (typeof req === 'string') ? req : (req && req.url) || '(未知 URL)';
    const reqMethod = (args[1] && args[1].method) || (req && req.method) || 'GET';
    const startT = performance.now();
    console.log(`➡️ [Fetch 發出] ${reqMethod} ${reqUrl}`);

    const response = await originalFetch.apply(this, args);
    const clone = response.clone();

    logNetRequest({
        url: response.url || reqUrl,
        method: reqMethod,
        status: response.status,
        contentType: response.headers.get('content-type'),
        contentLength: response.headers.get('content-length'),
        contentRange: response.headers.get('content-range'),
        tookMs: (performance.now() - startT).toFixed(1)
    });

    clone.blob().then(blob => {
        if ((blob.type.includes('image/') || blob.type.includes('video/')) && blob.size > MIN_SIZE_THRESHOLD) {
            const objectUrl = URL.createObjectURL(blob);
            memoryCache.set(objectUrl, blob);
            setLatestCaptured(objectUrl, blob.type);
            console.log(`[Fetch 攔截] 成功捕獲資源並存入記憶體, 大小: ${blob.size}, URL: ${response.url || reqUrl}`);
        }
    }).catch(e => {});

    return response;
};

// 【方法二：XHR 攔截】
const originalXHROpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    this.__tgMethod = method;
    this.__tgUrl = url;
    console.log(`➡️ [XHR 發出] ${method} ${url}`);
    return originalXHROpen.call(this, method, url, ...rest);
};

const originalXHRSend = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.send = function(...args) {
    const startT = performance.now();
    this.addEventListener('load', function() {
        logNetRequest({
            url: this.__tgUrl || this.responseURL || '(未知 URL)',
            method: this.__tgMethod || '?',
            status: this.status,
            contentType: this.getResponseHeader('content-type'),
            contentLength: this.getResponseHeader('content-length'),
            contentRange: this.getResponseHeader('content-range'),
            tookMs: (performance.now() - startT).toFixed(1)
        });

        if (this.responseType === 'blob' && this.response instanceof Blob) {
            if ((this.response.type.includes('image/') || this.response.type.includes('video/')) && this.response.size > MIN_SIZE_THRESHOLD) {
                const objectUrl = URL.createObjectURL(this.response);
                memoryCache.set(objectUrl, this.response);
                setLatestCaptured(objectUrl, this.response.type);
                console.log(`[XHR 攔截] 成功捕獲資源並存入記憶體, 大小: ${this.response.size}, URL: ${this.__tgUrl || this.responseURL}`);
            }
        }
    });
    return originalXHRSend.apply(this, args);
};
