// -----------------------------------------------------------------------------
// tgdl-state.js — 共用狀態與小工具
// -----------------------------------------------------------------------------
// 這個檔案是整個下載器的「共用記憶體」：所有攔截器抓到的資料、下載佇列、
// 目前是否正在下載…等跨檔案都要用到的狀態，統一放在這裡管理，其他檔案
// 一律用 import 進來讀寫，不要各自宣告一份。
//
// 【重要：ES Module 的變數是「唯讀連動」】
// 用 `export let x` 匯出的變數，其他檔案 `import { x }` 進去後只能「讀」，
// 不能直接 `x = ...` 賦值（會噴錯）。所以像 latestCapturedUrl、
// isDownloading 這種需要被「別的檔案」重新賦值的基本型別（字串/布林），
// 這裡都改成用 getter/setter 函式包起來，讓其他模組呼叫函式來改，而不是
// 直接改變數。
// 至於 Map / Array（memoryCache、mediaSourceInfo、downloadQueue…）因為
// 只會被「呼叫方法來改內容」（.set / .push），不會整個「重新賦值」，
// 所以直接 export 出去讓其他檔案用 .set()/.push() 操作即可，不需要額外包
// getter/setter。
// -----------------------------------------------------------------------------

export const MAX_QUEUE = 100;

// 分塊補完下載時的並行連線數上限。
// 原本寫死 4 條，長影片（2分鐘以上、檔案較大）容易被 TG 判定異常
// 而回 408 (Request Timed Out)。降到 1~2 條可以大幅降低 408 機率，
// 代價是補完速度變慢，但穩定性優先。想調整的話改這個數字就好。
// 【改成 1】一次只發一個分塊請求，不並行，進一步降低被 TG 判定異常
// 的機率（代價是補完速度會比 2 條並行時更慢一點）。
export const MAX_CONCURRENT_CHUNKS = 1;

// 單一分塊請求失敗時的重試次數（含第一次嘗試）。
// 408/連線被斷通常是暫時性的，重試通常就能過去，不需要整個放棄。
export const CHUNK_RETRY_LIMIT = 3;

// 重試之間的延遲（毫秒），並隨重試次數遞增（簡單的線性退避）。
export const CHUNK_RETRY_DELAY_MS = 1000;

// 過濾門檻：小於 12KB 視為頭像或縮圖
export const MIN_SIZE_THRESHOLD = 12288;

// 記憶體快取：不再重新發送請求，直接從攔截到的記憶體抓資料（objectUrl -> Blob）
export const memoryCache = new Map();

// MediaSource 註冊表：每個 MediaSource 底下再依 SourceBuffer 分軌儲存切片
// Map<MediaSource, { objectUrl, sourceBuffers: Map<SourceBuffer, {mime, chunks: Uint8Array[]}> }>
export const mediaSourceInfo = new Map();

// objectUrl -> MediaSource
export const urlToMediaSource = new Map();

// 下載排程佇列（陣列本身用 push/splice 操作，不需要 setter）
export const downloadQueue = [];

// ---- 【新增】taskId -> AbortController 登記表 ----
// 目的：讓「停止」按鈕不只是把任務標成錯誤（畫面上看起來停了，底層
// fetch/分塊補完迴圈其實還在跑，只是結果被忽略），而是真的中斷還在
// 進行中的網路請求跟強制緩衝迴圈。
// 做法：每個會發起網路請求的任務（目前只有影片，見
// tgdl-capture-flow.js 的 videoTaskId）在開始前建立一個
// AbortController，用 registerAbortController() 登記進來，並把
// controller.signal 一路傳進 tgdl-download-direct.js 的各個函式；
// 使用者按下停止時，tgdl-queue-ui.js 的 abortTask() 會呼叫
// abortTaskController() 觸發 controller.abort()，所有用同一個 signal
// 發出的 fetch 會立刻以 AbortError 中止，強制緩衝的逐段跳轉迴圈也會在
// 下一輪檢查 signal.aborted 時提早跳出。
// 任務結束（成功/失敗/捨棄）後呼叫端要記得呼叫 clearAbortController()
// 清掉，避免 Map 裡累積用不到的 controller。
export const activeAbortControllers = new Map();

export function registerAbortController(taskId, controller) {
    activeAbortControllers.set(taskId, controller);
}

export function getAbortController(taskId) {
    return activeAbortControllers.get(taskId);
}

export function clearAbortController(taskId) {
    activeAbortControllers.delete(taskId);
}

// 觸發中止：找得到對應 controller 就呼叫 .abort()，找不到（例如這個
// 任務本來就不是網路型任務，像 pending 狀態純粹在等存檔）就靜靜跳過，
// 呼叫端不需要額外判斷「這個任務到底有沒有 controller」。
export function abortTaskController(taskId) {
    const controller = activeAbortControllers.get(taskId);
    if (controller) {
        try { controller.abort(); } catch (e) { /* 部分瀏覽器對已完成的 controller 呼叫 abort 可能拋錯，忽略即可 */ }
    }
    activeAbortControllers.delete(taskId);
}

// ---- isDownloading（下載佇列是否正在處理中） ----
let _isDownloading = false;
export function getIsDownloading() { return _isDownloading; }
export function setIsDownloading(v) { _isDownloading = v; }

// ---- latestCapturedUrl / latestCapturedType（最近一次攔截到的完整資源） ----
let _latestCapturedUrl = null;
let _latestCapturedType = null;
export function getLatestCapturedUrl() { return _latestCapturedUrl; }
export function getLatestCapturedType() { return _latestCapturedType; }
export function setLatestCaptured(url, type) {
    _latestCapturedUrl = url;
    _latestCapturedType = type;
}
// 只更新網址、不動 type（對應原本 video.src / setAttribute('src', ...) 那兩處
// 只記網址、type 交給實際攔截到 Blob 的地方才會寫入的行為）
export function setLatestCapturedUrlOnly(url) {
    _latestCapturedUrl = url;
}
export function resetLatestCaptured() {
    _latestCapturedUrl = null;
    _latestCapturedType = null;
}

// 頭像/縮圖網址過濾（僅檢查關鍵字，不驗證網域——真正的網域安全檢查見
// 下方 ALLOWED_TELEGRAM_HOSTS / isAllowedTelegramHost()）
export function isAvatarOrThumbUrl(url) {
    if (!url) return true;
    const lowerUrl = url.toLowerCase();
    return lowerUrl.includes('avatar') || lowerUrl.includes('thumb') || lowerUrl.includes('profile');
}

// -----------------------------------------------------------------------------
// 【安全性：Telegram 媒體/串流網域白名單 — 單一來源 single source of truth】
// -----------------------------------------------------------------------------
// 依據：對整個專案做過完整搜尋，程式碼裡目前唯一出現過的 Telegram 網域字串
// 只有 "web.telegram.org"（manifest.json 的 host_permissions、
// content_scripts.matches、web_accessible_resources.matches 也都只匹配這個
// 網域；tgdl-download-direct.js 唯一寫死的下載端點也是這個網域）。沒有任何
// 證據顯示程式碼曾經合法使用過其他網域，因此不额外猜測、不多加其他網域。
//
// 這是所有「主動發出網路請求」前的最終防線：任何不在這個清單裡的
// hostname，一律拒絕發送請求（見 tgdl-download-direct.js 的
// fetchFullFileDirectByUrl / fetchOneRange）。
// 如果之後實測發現 Telegram Web K 確實會用到其他合法網域（例如某些帳號的
// 檔案改走專屬 CDN 網域），只需要在這裡新增一筆，不需要改動任何其他檔案。
// -----------------------------------------------------------------------------
export const ALLOWED_TELEGRAM_HOSTS = ['web.telegram.org'];

export function isAllowedTelegramHost(url) {
    try {
        const { hostname } = new URL(url, location.href);
        return ALLOWED_TELEGRAM_HOSTS.includes(hostname);
    } catch (e) {
        return false; // 解析失敗一律視為不允許，不要冒險放行
    }
}

export function formatBytes(bytes, decimals = 2) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

export function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// -----------------------------------------------------------------------------
// 【新增：跨對話批次下載狀態】
// -----------------------------------------------------------------------------
// 批次狀態跟 downloadQueue 不一樣，UI 需要在「每次進度變化」都重繪一小塊
// 面板，而不是整包 diff，所以這裡用「一個物件 + 監聽者陣列」的簡單
// pub/sub，而不是又包一層 getter/setter function。tgdl-batch-controller.js
// 呼叫 setBatchStatus()/setBatchProgress() 更新，tgdl-queue-ui.js 呼叫
// onBatchStateChange() 訂閱以重繪批次面板。
// -----------------------------------------------------------------------------
export const batchState = {
    status: 'idle',   // idle | running
    chatIndex: 0,
    chatName: '',
    phase: '',        // harvesting | switching | done
    queued: 0,
    completed: 0,
    reachedTop: false,
    stopReason: null,
};

const _batchListeners = [];
export function onBatchStateChange(fn) {
    _batchListeners.push(fn);
}
function _notifyBatchStateChange() {
    _batchListeners.forEach(fn => { try { fn(batchState); } catch (e) { console.error('[TG-DL] batch listener 例外:', e); } });
}

export function setBatchStatus(status) {
    batchState.status = status;
    _notifyBatchStateChange();
}

export function setBatchProgress(patch) {
    Object.assign(batchState, patch);
    _notifyBatchStateChange();
}

export function resetBatchProgress() {
    Object.assign(batchState, {
        chatIndex: 0, chatName: '', phase: '',
        queued: 0, completed: 0, reachedTop: false, stopReason: null,
    });
    _notifyBatchStateChange();
}

// -----------------------------------------------------------------------------
// 【新增：批次下載起始勾選點】
// -----------------------------------------------------------------------------
// 使用者在聊天畫面裡勾選「要從哪一則訊息開始往舊訊息方向下載」，這裡只
// 存「目前勾選的那則訊息的 DOM 元素」本身，不做序列化/持久化——這個
// 勾選只在使用者按下批次下載的當下才會被讀取一次（見
// tgdl-batch-controller.js），元素在虛擬滾動被回收後也不需要救回來，
// 直接請使用者重新勾選即可。
// 全程只允許同時勾選一個（單選），UI 端（tgdl-main.js）負責在使用者勾選
// 新的一個時，把舊的視覺樣式取消掉；這裡只單純記錄「目前是哪一個」。
// -----------------------------------------------------------------------------
let _harvestCheckpointEl = null;
let _harvestCheckpointFingerprint = null;
export function getHarvestCheckpointEl() { return _harvestCheckpointEl; }
export function getHarvestCheckpointFingerprint() { return _harvestCheckpointFingerprint; }
// fingerprint：勾選當下這則訊息內容的簡易「指紋」（見 tgdl-main.js 的
// computeMessageFingerprint），用來在真正開始下載前重新核對一次「這個
// DOM 節點現在裝的內容，還是不是使用者當初勾選的那則訊息」。虛擬滾動
// 底下，節點可能在使用者勾選之後被 Telegram 拿去重新顯示成別的訊息，
// 光看「這個節點還在不在畫面上（isConnected）」無法偵測到這種情況，
// 一定要額外比對內容才會準。
export function setHarvestCheckpointEl(el, fingerprint) {
    _harvestCheckpointEl = el;
    _harvestCheckpointFingerprint = fingerprint || null;
}
export function clearHarvestCheckpointEl() {
    _harvestCheckpointEl = null;
    _harvestCheckpointFingerprint = null;
}

// -----------------------------------------------------------------------------
// 【新增：自訂下載檔名】
// -----------------------------------------------------------------------------
// 格式固定是「名稱 + 日期 + 時分秒 + 序號」，使用者只能調整「名稱」這段
// 前綴；不指定就用預設值 'Download'，不會出現看起來像亂數的檔名
// （原本是 `TG_${Date.now()}_${隨機碼}`）。
// -----------------------------------------------------------------------------
export const namingConfig = { prefix: '' };

export function setNamingPrefix(p) {
    namingConfig.prefix = (p || '').trim();
}

// 全域遞增序號，同一次瀏覽器分頁的使用期間持續累加（重新整理頁面會
// 歸零，這是預期行為——序號的用途是「同一批次裡分辨先後」，不是拿來
// 跨次執行防止檔名重複，檔名裡已經有精確到秒的時間戳可以做到這件事）。
let _fileSequence = 0;
function nextFileSequence() {
    return ++_fileSequence;
}

// label 是選填的額外標記（例如影片換編碼分段時的 'video_part1of2'、
// 或音軌的 'audio'），會插在時間戳跟序號中間，維持跟原本 addDownloadTaskMulti
// 的分段標記習慣一致。
export function buildDownloadFilename(ext, label) {
    const prefix = namingConfig.prefix || 'Download';
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dateStr = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const timeStr = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const seq = String(nextFileSequence()).padStart(3, '0');
    const labelPart = label ? `_${label}` : '';
    return `${prefix}_${dateStr}_${timeStr}${labelPart}_${seq}.${ext}`;
}
