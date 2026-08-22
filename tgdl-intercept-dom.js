// -----------------------------------------------------------------------------
// tgdl-intercept-dom.js — 攔截器【方法三：Blob/MediaSource 虛擬網址】
//                          【方法四：屬性描述符與 setAttribute】+ 診斷監聽
// -----------------------------------------------------------------------------
// 這個檔案負責 DOM/元素層的攔截：
//   - URL.createObjectURL：只要傳進來的是圖片/影片 Blob 就扣留進
//     memoryCache；如果是 MediaSource，就在 mediaSourceInfo 裡幫它建一筆
//     獨立的記錄檔（每支影片各自登記，不會共用陣列）。
//   - HTMLMediaElement.prototype.src / srcObject 的屬性描述符，以及
//     Element.prototype.setAttribute('src', ...)：記錄下每次「畫面上的
//     <video> 被指到哪裡」，這是判斷一支影片到底是走 MSE（blob:）還是走
//     原生 <video src="一般網址">（繞過我們所有攔截）的關鍵依據。
//   - 診斷用：video 的 error 事件監聽，MediaError.code 對照表：
//       1=ABORTED 2=NETWORK 3=DECODE 4=SRC_NOT_SUPPORTED
// -----------------------------------------------------------------------------

import { memoryCache, mediaSourceInfo, urlToMediaSource, MIN_SIZE_THRESHOLD, isAvatarOrThumbUrl, setLatestCaptured, setLatestCapturedUrlOnly } from './tgdl-state.js';

// 【方法三：Blob / MediaSource 虛擬網址攔截】
const originalCreateObjectURL = window.URL.createObjectURL;
window.URL.createObjectURL = function(obj) {
    const objectUrl = originalCreateObjectURL.apply(this, arguments);
    if (obj instanceof Blob) {
        if ((obj.type.includes('image/') || obj.type.includes('video/')) && obj.size > MIN_SIZE_THRESHOLD) {
            memoryCache.set(objectUrl, obj);
            setLatestCaptured(objectUrl, obj.type);
            console.log(`[Blob 攔截] 成功扣留真實 Blob, 大小: ${obj.size}`);
        } else {
            // 診斷用：這裡印出「沒有通過篩選」的 Blob 資訊。如果 type 是空字串
            // 或不是 image/video 開頭（例如 Telegram 用 application/octet-stream
            // 建立），就算 Blob 本身資料完整、瀏覽器畫面上也顯示得出來，也會被
            // 上面的 if 濾掉、不會存進 memoryCache——這是排查「明明有畫面卻抓不到
            // 資料」這類問題時第一個要看的地方。
            console.log(`[Blob 攔截] ⚠️ 略過（未通過篩選）：type="${obj.type}" size=${obj.size}（需要 type 含 image/或video/ 且 size > ${MIN_SIZE_THRESHOLD}）`);
        }
    } else if (obj instanceof MediaSource) {
        // 每個 MediaSource 各自獨立登記，不會跟前一支影片共用陣列
        mediaSourceInfo.set(obj, { objectUrl, sourceBuffers: new Map() });
        urlToMediaSource.set(objectUrl, obj);
        console.log(`[串流攔截] 發現新的 MSE MediaSource 綁定: ${objectUrl}`);
    }
    return objectUrl;
};

// 【方法四：屬性描述符與 setAttribute 攔截】
const originalMediaSrcDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
if (originalMediaSrcDescriptor) {
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        set: function(val) {
            if (val && !isAvatarOrThumbUrl(val)) {
                setLatestCapturedUrlOnly(val);
            }
            if (this.tagName === 'VIDEO') {
                console.log(`🎬 [video.src 設定] ${val}`);
            }
            originalMediaSrcDescriptor.set.call(this, val);
        },
        get: function() {
            return originalMediaSrcDescriptor.get.call(this);
        }
    });
}

// 【診斷用：srcObject 攔截】
// C/D 頻道那幾支影片完全沒有觸發任何 MSE/XHR/fetch 攔截，卻 readyState
// 還是能跑到 4，代表資料根本不是走我們攔到的這幾條路徑進來的。
// 這裡把 srcObject 的設定也記下來，看看是不是重複使用了「舊的」
// MediaSource（而不是建立新的），或者根本連 srcObject 都沒設定
// （那就代表是走 video.src 指向一個一般 https 網址，讓瀏覽器原生處理，
// 完全繞過頁面層級的 JS fetch/XHR）。
const originalSrcObjectDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
if (originalSrcObjectDescriptor) {
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
        set: function(val) {
            if (this.tagName === 'VIDEO') {
                const isKnownMs = val instanceof MediaSource && mediaSourceInfo.has(val);
                console.log(`🎬 [video.srcObject 設定] ${val ? val.constructor.name : val}${val instanceof MediaSource ? (isKnownMs ? '（是我們已知的 MediaSource）' : '（⚠️ 未知的 MediaSource，不在我們的 mediaSourceInfo 記錄裡！）') : ''}`);
            }
            return originalSrcObjectDescriptor.set.call(this, val);
        },
        get: function() {
            return originalSrcObjectDescriptor.get.call(this);
        }
    });
}

// 【診斷用：video error 事件監聽】
// 如果以後又遇到新的頻道/格式下載不了，第一步就是看這裡有沒有噴錯誤碼。
document.addEventListener('error', function(e) {
    const v = e.target;
    if (v && v.tagName === 'VIDEO') {
        // 關閉播放器時，Telegram 自己的程式碼會把 video.src 清空來釋放資源，
        // 這會正常地觸發一次 code=4 (MEDIA_ELEMENT_ERROR: Empty src attribute)，
        // 是預期中的清理動作、不是真正的錯誤，濾掉避免混淆判讀。
        if (v.error && v.error.code === 4 && (!v.getAttribute('src') || v.getAttribute('src') === '')) {
            return;
        }
        console.warn(`⚠️ [video error 事件] code=${v.error ? v.error.code : '?'} message=${v.error ? v.error.message : '(無訊息)'} currentSrc=${v.currentSrc}`);
    }
}, true);

const originalSetAttribute = Element.prototype.setAttribute;
Element.prototype.setAttribute = function(name, val) {
    if ((this.tagName === 'IMG' || this.tagName === 'VIDEO') && name === 'src') {
        if (val && !isAvatarOrThumbUrl(val)) {
            setLatestCapturedUrlOnly(val);
        }
        if (this.tagName === 'VIDEO') {
            console.log(`🎬 [video setAttribute src] ${val}`);
        }
    }
    return originalSetAttribute.call(this, name, val);
};
