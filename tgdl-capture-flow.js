// -----------------------------------------------------------------------------
// tgdl-capture-flow.js — 主要擷取流程：點擊佇列 + 彈窗媒體偵測 + 輪詢主邏輯
// -----------------------------------------------------------------------------
// 這是「使用者點下載按鈕之後，到底發生什麼事」的主線邏輯，串起前面所有
// 攔截器跟下載模組：
//   1. handleDownloadClick / runClickQueue：把每次點擊排進佇列、序列化
//      一次只處理一則訊息，避免快速連點多則訊息時互搶同一個彈出視窗。
//   2. getActiveModalVideo / getActiveModalImage：準確找出「目前畫面上
//      看得見」的播放器/圖片元素（見下方修正說明）。
//   3. captureOneMessage：對單一則訊息做輪詢——每 500ms 檢查一次，依序
//      嘗試「狀況 A（已攔到完整 Blob）→ 狀況 B（彈窗媒體已知 Blob）→
//      狀況 C（有時長的影片，優先直接下載/必要時才強制緩衝）→
//      狀況 D（退回點擊前的舊快取）」，直到成功或逾時。
// -----------------------------------------------------------------------------

import {
    MAX_QUEUE, MIN_SIZE_THRESHOLD,
    memoryCache, mediaSourceInfo, urlToMediaSource, downloadQueue,
    getLatestCapturedUrl, resetLatestCaptured, sleep, formatBytes, isAvatarOrThumbUrl,
    registerAbortController, clearAbortController
} from './tgdl-state.js';
import { parseHlsStreamUrl, parseStreamUrl } from './tgdl-url-parser.js';
import { fetchFullFileDirect, fetchFullFileDirectByUrl, captureVideoFully, buildBlobsFromCapture } from './tgdl-download-direct.js';
import {
    addDownloadTask, addDownloadTaskMulti, updateQueueUI,
    createPendingTask, updateTaskProgress, finalizeTaskSuccess, finalizeTaskError, discardPendingTask
} from './tgdl-queue-ui.js';

let captureBusy = false;
const clickQueue = [];

// 【新增：clickQueue 上限，防止大量誤觸/批次掃描把佇列塞爆】
// 這個佇列本來只服務「使用者手動點擊」的情境，一次頂多幾筆，所以原本
// 沒有設上限。但 tgdl-chat-harvester.js 的批次擷取如果短時間內排進大量
// 項目（例如誤判太多假媒體元素），這個佇列會不斷累積，即使畫面上的
// downloadQueue 已經滿了（MAX_QUEUE=100）也擋不住，因為兩者是各自獨立
// 的佇列。加一個獨立上限做防呆，超過就直接拒絕排入。
const MAX_CLICK_QUEUE = 30;

// 【新增：讓外部（跨對話批次控制器）能真正清空這個佇列】
// 按下「停止批次」時，光是不再排入新項目還不夠——佇列裡已經排隊的舊
// 項目原本會照樣一筆一筆跑完，跑得比想像中久很多。這個函式讓呼叫端可以
// 立即清空還沒開始處理的部分（正在處理中的那一筆無法從中間中斷，會
// 自然跑完，但不會再有第二筆、第三筆接著跑）。
export function clearClickQueue() {
    const dropped = clickQueue.length;
    clickQueue.length = 0;
    if (dropped > 0) console.log(`[TG-DL] clearClickQueue：清空 ${dropped} 筆尚未開始的排隊項目`);
    return dropped;
}

// 【修正：第二部影片完全沒反應的核心成因】
// 舊版按鈕一點下去就永久 `disabled = true`，從頭到尾沒有任何地方把它
// 恢復。Telegram Web K 的訊息列表是虛擬滾動（virtualized list）—— DOM
// 節點會被回收，捲動後同一個容器可能被重新拿去顯示「不同的」新訊息，
// 但如果這個容器裡還留著上一則訊息用過、已經永久 disabled 的按鈕，
// MutationObserver 的 `!msg.querySelector('.tg-dl-msg-btn')` 判斷會看到
// 「已經有按鈕了」而不再新增，於是新訊息就繼承了一個點不動的舊按鈕——
// 看起來就像「下一部影片完全沒反應」。
// 修正：下載流程結束後（不管成功或失敗），一律把對應的按鈕恢復成可點擊
// 狀態，這樣不管是同一則訊息要重試、還是容器被回收顯示新訊息，按鈕永遠
// 是可用的。
function resetDownloadButton(btn, success) {
    if (!btn || !btn.isConnected) return;
    btn.disabled = false;
    btn.innerText = success ? '✅ 已完成（點此重新下載）' : '📥 下載此媒體';
}

// 【新增：onDone 回呼，支援相簿批次下載的進度追蹤】
// 原本 handleDownloadClick 只認得「真的按鈕 DOM 元素」，靠 resetDownloadButton
// 直接改按鈕文字/disabled 狀態。但相簿批次下載時，一次點擊要展開成「勾選了
// 幾張就排幾筆」，每一筆各自對應相簿裡不同的縮圖元素（.album-item），卻只有
// 「一顆」批次按鈕可以顯示狀態，不能每一筆都直接搶著改同一顆按鈕的文字。
// 所以這裡加一個可選的第三參數 onDone(success)：每一筆訊息的下載流程結束
// （不管成功或失敗）都會呼叫一次，呼叫端（例如 tgdl-main.js 的相簿批次
// 邏輯）可以自己統計「幾張完成了/總共幾張」，統一控管那顆共用按鈕要顯示
// 什麼文字，不會互搶。
// 注意：resetDownloadButton 本身已經有 `if (!btn || !btn.isConnected) return;`
// 的保護——如果呼叫端傳進來的 btn 不是真的掛在 DOM 上的元素（例如批次下載
// 時故意傳一個空物件 {}），resetDownloadButton 會直接跳過、什麼都不改，
// 剛好符合「單一項目的假 btn 不該直接影響畫面」的需求，不需要額外判斷。
export function handleDownloadClick(msgElement, btn, onDone) {
    if (downloadQueue.length >= MAX_QUEUE) {
        alert('排程已達 100 筆上限！');
        resetDownloadButton(btn, false);
        if (typeof onDone === 'function') onDone(false);
        return;
    }
    if (clickQueue.length >= MAX_CLICK_QUEUE) {
        // 靜靜拒絕、不彈 alert——這種情況通常是批次擷取短時間內排太快，
        // 跳出一堆 alert 反而會擋住畫面、讓使用者更難按到停止鍵。
        console.warn(`[TG-DL] clickQueue 已達上限 (${MAX_CLICK_QUEUE})，略過這筆排入:`, msgElement);
        resetDownloadButton(btn, false);
        if (typeof onDone === 'function') onDone(false);
        return;
    }
    clickQueue.push({ msgElement, btn, onDone });
    runClickQueue();
}

async function runClickQueue() {
    if (captureBusy) return;
    const item = clickQueue.shift();
    if (!item) return;
    const { msgElement, btn, onDone } = item;

    captureBusy = true;
    let success = false;
    try {
        success = await captureOneMessage(msgElement);
    } catch (err) {
        console.error('[TG-DL] 擷取流程發生未預期例外:', err);
        addDownloadTask(null, 'mp4', false, '未預期例外: ' + (err && err.message ? err.message : String(err)));
    } finally {
        resetDownloadButton(btn, success);
        if (typeof onDone === 'function') {
            try { onDone(success); } catch (e) { console.error('[TG-DL] onDone callback 例外:', e); }
        }
        captureBusy = false;
        // 【延長：對應使用者提供片段裡的「等待關閉動畫」】從 400ms 延長
        // 到 800ms，讓 closeModal() 觸發的關閉/收起動畫有足夠時間跑完，
        // 再處理下一則，避免動畫還沒結束就搶開下一個檢視器。
        setTimeout(runClickQueue, 800);
    }
}

// 【修正 v8：放棄覆蓋層，改用使用者提供的版本】
// v7 的遮罩層方案在使用者實測時「蓋不住」（畫面上彈窗依然可見），
// 所以改回「嘗試點擊明確的關閉按鈕，找不到就退回模擬 Escape」這個
// 寫法。提醒一下：v1～v3 階段已經測過這兩招單獨都沒用（JS 產生的事件
// isTrusted 是 false，會被 Telegram 忽略；.media-viewer-close 等
// 選擇器當時也確認找不到元素），這裡只是照使用者指定的程式碼實作，
// 實際效果要靠實測 log 才能確認。
// 【新增修正：避免誤觸「離開聊天室」】
// 舊版邏輯是「找不到明確的關閉按鈕，就一律模擬 Escape」，但如果當下
// 根本沒有任何彈窗開著（例如點到誤判的假媒體元素，從頭到尾沒開出檢視
// 器），這個 Escape 沒有彈窗可以消化，會被 Telegram 自己的全域快捷鍵
// 解讀成「離開目前聊天室」——這正是批次擷取誤觸假媒體元素時，會把整個
// 聊天室切走、後續全部失敗的根本原因。
// 修正：改用 getActiveModalVideo()/getActiveModalImage()（本檔案下方
// 已有的「畫面上是否真的有可見的彈窗媒體」判斷）先確認「現在真的有東西
// 開著」，確定有才送出 Escape；如果兩者都是 null，代表根本沒有彈窗，
// 直接跳過、什麼都不做。
// 【新增修正：closeBtn 的搜尋範圍收窄，避免點到頁面上其他無關的
// 「Close」按鈕】
// 舊版用 document.querySelector(...) 完全沒有範圍限制——只要頁面上任何
// 地方（不管是不是媒體檢視器）剛好有一個 title="Close" 的按鈕，就可能
// 被誤點，做出「關閉了完全不相干的東西」的動作。改成優先只在媒體檢視器
// 容器內找，範圍內找不到才退回全頁面搜尋（維持原本的保底行為，只是順序
// 調整成「先精準、再保底」）。
function closeModal() {
    const scopedCloseBtn = document.querySelector(
        '.media-viewer button[title="Close"], .media-viewer .btn-icon[title="Close"], ' +
        '.popup button[title="Close"], .popup .btn-icon[title="Close"], ' +
        '[class*="viewer"] button[title="Close"], [class*="viewer"] .btn-icon[title="Close"], ' +
        '.media-viewer-close'
    );
    const closeBtn = scopedCloseBtn || document.querySelector('button[title="Close"], .btn-icon[title="Close"]');
    if (closeBtn) {
        console.log('[TG-DL Debug][closeModal] 找到關閉按鈕，執行 click():', closeBtn);
        closeBtn.click();
        return;
    }
    if (!getActiveModalVideo() && !getActiveModalImage()) {
        console.log('[TG-DL Debug][closeModal] 找不到關閉按鈕，且畫面上也沒有偵測到任何彈窗媒體，判斷根本沒有彈窗需要關閉，略過（避免誤送 Escape 把使用者踢出聊天室）');
        return;
    }
    console.log('[TG-DL Debug][closeModal] 找不到關閉按鈕，但偵測到仍有彈窗媒體存在，改用模擬 Escape 鍵盤事件');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
}


// 【修正：只能下載對話中第一部影片的成因】
// 舊版最後一道保底選擇器是不加任何範圍限制的 `document.querySelector('video')`，
// 永遠只會抓到「整個文件順序上第一個」<video> 元素。第一部影片下載時剛好抓對，
// 但只要頁面上還存在其他 <video>（聊天列表其他訊息的預覽影片、或彈窗關閉後
// 沒被真的移除、只是隱藏起來的舊播放器、甚至是跟本次下載完全無關的錄影
// 預覽元件），第二部之後點下載永遠還是抓到同一個「第一個」，跟目前點開的
// 訊息無關，導致下載結果永遠是同一部（或抓到不相干的元素、一直讀不到資料）。
//
// 新做法：只挑「目前畫面上看得見」的候選元素（用 offsetParent /
// getClientRects 過濾掉隱藏或已卸載但殘留在 DOM 裡的舊元素），並優先挑有
// ckin__video 這個 class 的——這是 TG Web K 播放器套件（ckin）固定會加在
// 「目前正在播放」的影片元素上的 class，遠比泛用的 `video` 選擇器準確。
// 有多個候選同時符合時，取 DOM 中最後一個（通常對應最新開啟、疊在最上層
// 的那個彈窗）。
function getVisibleCandidates(selector) {
    const nodes = Array.from(document.querySelectorAll(selector));
    const unique = Array.from(new Set(nodes));
    return unique.filter(el => el.isConnected && (el.offsetParent !== null || el.getClientRects().length > 0));
}

export function getActiveModalVideo() {
    const scoped = getVisibleCandidates(
        '.media-viewer video, .popup video, .PopupMediaViewer video, [class*="viewer"] video'
    );
    // 【修正：拿掉不安全的全域 fallback】
    // 原本「範圍內找不到 video 時，改抓整個頁面任何一個看得見的 video」
    // 這個 fallback 本身設計就有問題：Telegram 頁面上到處都有跟目前
    // 點開的媒體完全無關、但同樣「看得見」的 video 元素——已經抓到過
    // 至少兩種：錄音/錄影預覽用的 <video class="video-recording-preview">，
    // 以及貼圖動畫 <video class="media-sticker">（其他訊息、聊天列表、
    // 表情回應都會有）。這種「已知誤判元素」是列不完的，繼續一個一個
    // 排除只是打地鼠。真正的修法是拿掉這個全域 fallback：只信任
    // `.media-viewer`/`.popup`/`.PopupMediaViewer`/`[class*="viewer"]`
    // 範圍內找到的 video。如果範圍內真的沒有，代表這則訊息本來就是
    // 純照片、沒有 video，回傳 null 才是正確行為，不該再去頁面其他
    // 角落亂抓一個不相干的 video 回來當作這則訊息的內容。
    // 額外保留 .media-sticker / .video-recording-preview 的排除，
    // 防守萬一貼圖或錄音預覽哪天真的被包在符合 scoped 選擇器的容器裡。
    const excludeIrrelevant = (list) => list.filter(v => !(v.classList && (
        v.classList.contains('video-recording-preview') ||
        v.classList.contains('media-sticker')
    )));
    const pool = excludeIrrelevant(scoped);
    if (pool.length === 0) return null;
    const ckinMatches = pool.filter(v => v.classList && v.classList.contains('ckin__video'));
    const finalPool = ckinMatches.length > 0 ? ckinMatches : pool;
    const picked = finalPool[finalPool.length - 1];
    if (finalPool.length > 1) {
        console.log(`[TG-DL Debug] getActiveModalVideo 找到 ${finalPool.length} 個候選 video 元素，已排除文件順序誤判，挑選最後一個（最上層/最新開啟）:`, picked);
    }
    return picked;
}


export function getActiveModalImage() {
    const scoped = getVisibleCandidates(
        '.media-viewer img:not(.avatar), .popup img:not(.avatar), [class*="viewer"] img:not(.avatar)'
    );
    if (scoped.length === 0) return null;
    return scoped[scoped.length - 1];
}

// 【暫時診斷用，之後確認完 DOM 結構就會拿掉】
// 只有在 getActiveModalImage() 完全找不到圖片時才會被呼叫，把畫面上
// 「所有看得見的 img」以及「所有 class 名稱含 popup/viewer/modal 的
// 可見容器」都印出來，藉此比對「單張照片」的彈窗，用的到底是什麼
// class 名稱、跟相簿檢視器的 .media-viewer/.popup/[class*="viewer"]
// 差在哪裡，才能對症下藥修正 getActiveModalImage() 的選擇器。
function debugDumpModalStructure() {
    console.log('%c[TG-DL 診斷] 找不到圖片，列出目前畫面上的線索：', 'color:#ff9800;font-weight:bold;');

    // 1. 所有可見的 img（不限定容器），列出它自己 + 往上四層祖先的 tag+class
    const allImgs = getVisibleCandidates('img:not(.avatar)');
    console.log(`[TG-DL 診斷] 找到 ${allImgs.length} 個可見的 img:not(.avatar)`);
    allImgs.forEach((img, i) => {
        const chain = [];
        let el = img;
        for (let depth = 0; depth < 5 && el; depth++) {
            const cls = el.className ? '.' + String(el.className).trim().replace(/\s+/g, '.') : '';
            chain.push(`${el.tagName ? el.tagName.toLowerCase() : '?'}${cls}`);
            el = el.parentElement;
        }
        console.log(`[TG-DL 診斷] img #${i}: src=${(img.src || '').slice(0, 60)}... 祖先鏈(由內而外): ${chain.join(' ← ')}`);
    });

    // 2. 所有 class 名稱包含 popup / viewer / modal 的可見元素
    const candidates = Array.from(document.querySelectorAll('[class*="popup"], [class*="viewer"], [class*="modal"]'))
        .filter(el => el.isConnected && (el.offsetParent !== null || el.getClientRects().length > 0));
    console.log(`[TG-DL 診斷] 找到 ${candidates.length} 個 class 含 popup/viewer/modal 的可見元素`);
    candidates.forEach((el, i) => {
        console.log(`[TG-DL 診斷] 容器 #${i}: <${el.tagName.toLowerCase()} class="${el.className}">`);
    });
}

// 智能輪詢 + 強制緩衝，回傳 Promise<boolean>（成功與否），流程結束前不會 resolve
export function captureOneMessage(msgElement) {
    return new Promise((resolve) => {
        // 1. 先看看這則訊息以前有沒有已經載入過且還在快取裡的媒體
        const existingMedia = msgElement.querySelector('video, img.media-photo:not(.avatar)');
        let preCachedUrl = null;
        if (existingMedia && existingMedia.src && memoryCache.has(existingMedia.src)) {
            preCachedUrl = existingMedia.src;
        }

        // 2. 清空「單張圖片/小檔」用的暫存狀態
        resetLatestCaptured();

        // 3. 對「目前已知的所有 SourceBuffer」拍一張切片數量快照，
        //    之後只取「快照之後新增」的切片，避免抓到別支影片的殘留資料
        const snapshotLengths = new Map();
        for (const info of mediaSourceInfo.values()) {
            for (const [sb, entry] of info.sourceBuffers) {
                snapshotLengths.set(sb, entry.chunks.length);
            }
        }
        const knownMediaSourcesBefore = new Set(mediaSourceInfo.keys());




        // 【修正】原本用逗號並列的 querySelector('.media-photo:not(.avatar),
        // .media-video, .video-container, .media-container') 有個常見誤解：
        // 逗號分隔的多個選擇器，瀏覽器是照「文件裡誰先出現」決定要選誰，
        // 不是照你寫的順序決定優先權。
        //
        // 單張照片訊息的外層容器 div.attachment 本身也帶有 .media-container
        // 這個 class，而且比裡面真正的 img.media-photo 更早出現在 DOM
        // 裡，所以原本的寫法點到的其實是「整個附件外框」，不是照片本身
        // ——這個外框沒有掛 Telegram「開啟大圖檢視器」的點擊事件，點了
        // 完全沒反應、彈窗根本沒打開，後面才會誤判成要找影片、卡在假的
        // video-recording-preview 元件上逾時。
        //
        // 相簿照片之所以沒事，只是運氣好：它貼身的容器 div.album-item-media
        // 剛好也帶 .media-container 這個 class，所以原本的寫法「矇對」了。
        //
        // 改成明確、由內而外的優先順序，確保不管相簿還是單張，點到的都
        // 是同一種「貼身」層級。影片專屬容器排在最前面優先判斷，避免
        // 影片訊息載入前顯示的縮圖也帶有 img.media-photo 這個 class，
        // 被下面的照片邏輯搶先點到縮圖、而不是真正該點的影片容器：
        //   1. 影片專屬容器 .video-container / .media-video
        //   2. 照片本身 img.media-photo
        //   3. 貼身容器（相簿用 .album-item-media，單張用 .media-container-aspecter）
        //   4. 最後才退到最外層 .media-container（保底，理論上不該用到）
        const mediaTarget =
            msgElement.querySelector('.video-container, .media-video') ||
            msgElement.querySelector('img.media-photo:not(.avatar)') ||
            msgElement.querySelector('.album-item-media, .media-container-aspecter') ||
            msgElement.querySelector('.media-container');

        // 【暫時診斷用，之後確認沒問題可以拿掉】記錄這次實際點中的是誰，
        // 方便跟「有沒有成功打開彈窗」對照，確認這次修正是否真的有效。
        if (mediaTarget) {
            console.log(`[TG-DL 診斷] 點擊目標: <${mediaTarget.tagName.toLowerCase()} class="${mediaTarget.className}">`);
        }

        if (mediaTarget) {
            // 【暫時診斷用】懷疑「群組化的檔案項目」點擊縮圖後，Telegram
            // 可能根本沒有註冊「開啟大圖檢視器」這個行為（不是點錯地方，
            // 是這個互動本身可能不存在，或存在但綁在別的元素上）。這裡
            // 用 MutationObserver 在點擊後短暫觀察 800ms，記錄畫面上
            // 「新增了哪些元素」，藉此確認 Telegram 對這次點擊到底有沒有
            // 任何反應——完全沒反應，代表點擊本身沒被接收到；有反應但
            // 不是開檢視器，代表觸發了別的行為（例如進入選取模式）。
            const diagObserver = new MutationObserver((mutations) => {
                mutations.forEach(m => {
                    m.addedNodes.forEach(node => {
                        if (node.nodeType !== 1) return; // 只看元素節點
                        console.log(
                            `[TG-DL 診斷][點擊後 DOM 變化] 新增了 <${node.tagName.toLowerCase()}` +
                            `${node.className ? ' class="' + node.className + '"' : ''}>`
                        );
                    });
                });
            });
            diagObserver.observe(document.body, { childList: true, subtree: true });
            setTimeout(() => {
                diagObserver.disconnect();
                console.log('[TG-DL 診斷][點擊後 DOM 變化] 觀察結束（800ms）');
            }, 800);

            mediaTarget.click();
        } else {
            addDownloadTask(null, 'mp4', false, '找不到可點擊的媒體元素');
            resolve(false);
            return;
        }

        let attempts = 0;
        // 輪詢間隔從 500ms 縮短到 150ms，加上上面新增的「非 MSE 直接串流
        // 不等 duration」捷徑，一起讓影片開始可視播放到被接手下載的時間
        // 差從原本 2.5~4.5 秒壓到通常 1 次輪詢（150ms）內就能接手。
        // maxAttempts 同步調整，維持總逾時時間還是原本的 15 秒
        // （100 次 x 150ms = 15000ms）。
        const POLL_INTERVAL_MS = 150;
        const maxAttempts = 100;
        let handledVideoStream = false;
        let handledImageStream = false;
        let diagLogged = false; // 【暫時診斷用】確保 debugDumpModalStructure 只印一次

        // 【訊號判斷用，非計時】追蹤彈窗圖片的 src 有沒有變化。Telegram
        // 開圖時通常先給一張低解析度縮圖頂著，背景載完高清圖後才把
        // src 換掉；不管網路快慢，只要連續兩次檢查（隔 150ms）src 都
        // 沒再變，就代表「這張圖穩定下來了」，可以放心當作是最終版本
        // ——這個判斷跟實際經過幾毫秒無關，網路快就很快穩定，網路慢
        // （VPN/Tor）就多等幾輪，結果一樣準確。
        let lastSeenImageSrc = null;
        let stableImageSrcCount = 0;
        const STABLE_CHECKS_REQUIRED = 2;

        // 【暫時診斷用】懷疑相簿情境下可能不是「縮圖→大圖」兩階段，
        // 而是「縮圖→相簿共用中畫質→原始大圖」三階段，中畫質那關
        // 可能很快就穩定、把 STABLE_CHECKS_REQUIRED 騙過去。這裡在
        // 「初步穩定」之後，先不要馬上動手抓，再多觀察幾輪，確認真
        // 的沒有第三階段換圖才正式抓取。確認完之後可以視情況縮短或
        // 拿掉這段，不用永遠付出這個等待成本。
        const EXTRA_OBSERVATION_CHECKS = 8; // 初步穩定後再多看 8 輪（約 1.2 秒）
        let extraObservationLogged = false;

        let finished = false;
        let checkInterval = null;

        // finish() 會把「這次下載到底成不成功」回報給 runClickQueue，
        // 讓它知道要不要在按鈕上顯示成功還是失敗，而不是無條件永久卡死。
        const finish = (fn, isSuccess = true) => {
            if (finished) return;
            finished = true;
            if (checkInterval) clearInterval(checkInterval);
            try { fn(); } finally { resolve(isSuccess); }
        };

        // 【拿掉舊版寫死的 2.5 秒等待】
        // 原本這裡固定等 2.5 秒才開始輪詢，想靠「賭一個夠長的時間」讓
        // 縮圖換成高清圖的動作跑完。但這個賭法在不同網路環境（尤其
        // VPN、Tor 這種延遲落差很大的情況）不可靠：網路快時白白浪費
        // 2.5 秒，網路慢時 2.5 秒可能還不夠，縮圖依然沒換完。
        // 改成立刻開始輪詢，真正判斷「縮圖是否已經換成高清圖」的邏輯
        // 改用下面的「連續幾次檢查 src 都沒變化」訊號來判斷，跟實際
        // 花多少時間無關，快網路會很快穩定、慢網路就多等幾輪，兩邊都
        // 準確。
        // （實際啟動 setInterval 的那一行搬到 checkOnce 定義完之後，
        // 避免 const checkOnce 還沒宣告就被引用而噴 TDZ 錯誤。）

        const checkOnce = async () => {
            if (finished) return;
            attempts++;
            try {
                let targetBlob = null;
                let ext = 'jpg';

                // 【修正：影片封面縮圖被誤判成照片的成因】
                // Telegram 開影片檢視器時，會先塞一張 <img class="thumbnail">
                // （影片封面縮圖）進 DOM，跟 <video> 同時存在。下面狀況 B / B2
                // 的圖片邏輯原本只要看到彈窗裡有 img 就當成「這是一張照片」
                // 處理，完全沒分辨「這個 img 其實是某支影片的封面縮圖」——
                // 只要縮圖檔案剛好大於 MIN_SIZE_THRESHOLD（12KB），就會被誤判
                // 成「成功抓到照片」直接存檔收工，影片本身反而沒被下載到。
                // 修正：只要畫面上偵測到有作用中的 <video> 元素，就代表這是
                // 「影片訊息」，完全跳過狀況 B/B2 的圖片邏輯，直接讓流程往下
                // 走到狀況 C 的影片下載路徑，不會再被封面縮圖搶先結束。
                const hasActiveVideoElement = !!getActiveModalVideo();

                // 狀況 A: 攔截到新載入的完整 Blob（圖片，或一次抓完的小檔案影片）
                const latestCapturedUrl = getLatestCapturedUrl();
                if (latestCapturedUrl && memoryCache.has(latestCapturedUrl)) {
                    targetBlob = memoryCache.get(latestCapturedUrl);
                    if (targetBlob.type.includes('video')) ext = 'mp4';
                    else if (targetBlob.type.includes('png')) ext = 'png';
                } else {
                    // 狀況 B: 檢查畫面上彈出的播放器是否已經綁定可用的 Blob
                    // 【修正】有作用中的 video 元素時，優先直接用 video 本身的
                    // src 去比對 memoryCache，不要讓封面縮圖 img 搶先比對到。
                    const modalMedia = hasActiveVideoElement
                        ? getActiveModalVideo()
                        : (getActiveModalImage() || getActiveModalVideo());
                    if (modalMedia && modalMedia.src && memoryCache.has(modalMedia.src)) {
                        targetBlob = memoryCache.get(modalMedia.src);
                        if (modalMedia.tagName === 'VIDEO') ext = 'mp4';
                    }
                }

                // 狀況 B2：彈窗圖片沒被 memoryCache 捕捉到（很可能是 Telegram
                // 建立這個 Blob 時 obj.type 不是明確的 image/xxx，導致
                // tgdl-intercept-dom.js 裡 createObjectURL 攔截器的 type 篩選
                // 條件把它濾掉，沒有存進 memoryCache——但 Blob 本身確實存在，
                // src 是一個 blob: 網址）。這種情況不需要靠攔截器事先存好，
                // 直接對 blob: 網址重新 fetch() 一次，瀏覽器會直接從自己的
                // blob 登記表回傳原始資料，不會發送任何網路請求、不受
                // type/size 篩選條件影響。
                // 如果 src 不是 blob:（一般網址），則代表這張圖是被 Service
                // Worker 在網路層接管的情況，改走跟影片一樣的直接完整下載，
                // 一樣會經過同一個 Service Worker 正確解密回傳。
                // 只試一次（用 handledImageStream 擋住），失敗就放行給狀況 D
                // /逾時邏輯處理，不會卡在這裡重試洗版。
                // 【修正】同上，有作用中的 video 元素時，代表這是影片訊息，
                // 完全跳過這整段「直接抓圖片 src」的狀況 B2 邏輯，交給下面
                // 狀況 C 的影片下載路徑處理，不會再被封面縮圖搶先結束。
                if (!targetBlob && !handledImageStream && !hasActiveVideoElement) {
                    const modalImage = getActiveModalImage();

                    // 【暫時診斷用】完全找不到圖片元素時（這正是懷疑的
                    // 「單張照片彈窗結構跟相簿不一樣」的情況），只在第一次
                    // 檢查時 dump 一次畫面結構，避免每 150ms 洗一次版。
                    if (!modalImage && !diagLogged) {
                        diagLogged = true;
                        debugDumpModalStructure();
                    }

                    if (modalImage && modalImage.src && !isAvatarOrThumbUrl(modalImage.src)) {
                        // 【訊號判斷，非計時】檢查這次看到的 src 跟上次是否一樣
                        if (modalImage.src !== lastSeenImageSrc) {
                            console.log(
                                `[TG-DL 診斷] 第${attempts}次檢查（距點擊${(attempts * POLL_INTERVAL_MS)}ms 左右）` +
                                `圖片 src ${lastSeenImageSrc ? '換了（可能是又進入下一階段畫質）' : '首次出現'}：` +
                                `...${modalImage.src.slice(-16)} | 目前實際解析度: ${modalImage.naturalWidth}x${modalImage.naturalHeight}`
                            );
                            lastSeenImageSrc = modalImage.src;
                            stableImageSrcCount = 1;
                            extraObservationLogged = false; // 換圖了，重新計算延長觀察窗口
                        } else {
                            stableImageSrcCount++;
                        }

                        const nearTimeout = attempts >= maxAttempts - 5;

                        // 還沒連續穩定夠次數（初步穩定門檻），先跳過這輪，讓
                        // Telegram 有機會把縮圖換成高清圖。
                        if (stableImageSrcCount < STABLE_CHECKS_REQUIRED && !nearTimeout) {
                            return;
                        }

                        // 【暫時診斷用】初步穩定之後，先別急著抓，再多觀察
                        // EXTRA_OBSERVATION_CHECKS 輪，確認相簿情境下是不是
                        // 還有「縮圖 → 中畫質 → 原始大圖」這種第三階段換圖，
                        // 若延長觀察期間又偵測到 src 變化，上面的判斷會重置
                        // stableImageSrcCount，等於重新從頭數，直到真的穩定
                        // 那麼久都沒再變，才會走到下面正式抓取。
                        const totalRequired = STABLE_CHECKS_REQUIRED + EXTRA_OBSERVATION_CHECKS;
                        if (stableImageSrcCount < totalRequired && !nearTimeout) {
                            if (!extraObservationLogged) {
                                extraObservationLogged = true;
                                console.log(`[TG-DL 診斷] src 連續 ${stableImageSrcCount} 次沒變化，初步穩定，繼續延長觀察 ${EXTRA_OBSERVATION_CHECKS} 輪，確認是否還有更高畫質會換上來...`);
                            }
                            return;
                        }

                        if (stableImageSrcCount >= totalRequired) {
                            console.log(`[TG-DL 診斷] 延長觀察期間 src 都沒再變化（連續 ${stableImageSrcCount} 次），確認是最終版本，開始抓取`);
                        } else {
                            console.log(`[TG-DL 診斷] 逼近逾時上限，觀察還沒跑完就先抓目前版本（用來確認是否真的來不及穩定）`);
                        }

                        handledImageStream = true;
                        const isBlobSrc = modalImage.src.startsWith('blob:');
                        console.log(`[TG-DL Debug] 圖片未被 memoryCache 捕捉到，改為直接抓取 src（${isBlobSrc ? 'blob 網址' : '一般網址'}）: ${modalImage.src}`);

                        // 【v9 修正：拿掉這裡提早呼叫的 closeModal()】
                        // 這行原本是 v6/v7「盡快隱藏彈窗」時代的邏輯，當時
                        // closeModal() 只是單純隱藏（display:none），呼叫幾次
                        // 都沒差。但現在 closeModal() 已經換成「真的觸發關閉
                        // 按鈕或模擬 Escape」，這裡提早呼叫一次、finish() 裡
                        // 結束時又呼叫一次，等於每張圖關閉了兩次——第二次因為
                        // 彈窗通常已經被第一次關掉、找不到關閉按鈕，就會掉進
                        // else 分支又對 document 發一次 Escape，這個多出來的
                        // Escape 沒有彈窗可以消化，就被 Telegram 自己的全域
                        // 快捷鍵解讀成「離開目前聊天室」，導致下載途中畫面
                        // 整個退回到聊天室外。改成只在 finish() 裡關閉一次。
                        try {
                            let directBlob = null;
                            if (isBlobSrc) {
                                const res = await fetch(modalImage.src);
                                directBlob = await res.blob();
                            } else {
                                directBlob = await fetchFullFileDirectByUrl(modalImage.src, null, 'photo');
                            }
                            if (directBlob && directBlob.size > MIN_SIZE_THRESHOLD) {
                                const imgExt = directBlob.type.includes('png') ? 'png'
                                    : directBlob.type.includes('webp') ? 'webp' : 'jpg';
                                finish(() => { closeModal(); addDownloadTask(directBlob, imgExt, true); });
                                return;
                            } else {
                                console.log(`[TG-DL Debug] 直接抓取圖片${directBlob ? '成功但檔案過小或為空（大小=' + directBlob.size + '）' : '失敗（回傳空值）'}，交給後續邏輯處理。`);
                            }
                        } catch (e) {
                            console.log('[TG-DL Debug] 直接抓取圖片 src 失敗:', e);
                        }
                    }
                }

                // 狀況 C: 畫面上有正在播放、且已知時長的影片 -> 走強制緩衝流程
                if (!targetBlob && !handledVideoStream) {
                    const modalVideo = getActiveModalVideo();

                    console.log('[TG-DL Debug] 第', attempts, '次檢查 -> modalVideo:', modalVideo,
                        'readyState:', modalVideo && modalVideo.readyState,
                        'duration:', modalVideo && modalVideo.duration,
                        '已知 MediaSource 數量:', mediaSourceInfo.size,
                        '| src:', modalVideo && modalVideo.src,
                        '| currentSrc:', modalVideo && modalVideo.currentSrc,
                        '| srcObject:', modalVideo && modalVideo.srcObject,
                        '| srcObject是否已知MediaSource:', modalVideo && modalVideo.srcObject instanceof MediaSource ? mediaSourceInfo.has(modalVideo.srcObject) : 'N/A(非MediaSource)');

                    // 【新增：非 MSE 直接串流不用等 duration，減少可視播放時間】
                    // 像 A/B 頻道這種原生 <video src="stream/...">（或 hls_stream/...）
                    // 播放的影片，currentSrc 通常在第 1 次檢查就已經是完整可解析的
                    // 網址了（docId/dcId/size 全都在裡面）——原本卡在等
                    // readyState>=1 && duration>0，其實只是在等瀏覽器把 metadata
                    // 讀出來，跟我們要不要開始下載完全無關，白白讓影片在畫面上
                    // 多播了 2~4 秒（5~9 次輪詢 x 500ms）。這裡改成只要偵測到
                    // currentSrc 是可解析的直接串流網址，就不等 duration，立刻接手。
                    // 走 MSE（blob: src）的影片沒有這個捷徑可用，維持原本等
                    // duration 的邏輯（forceFullBuffer 本來就需要 duration 才能算
                    // 要跳幾段）。
                    const earlyCurrentSrc = modalVideo && modalVideo.currentSrc;
                    const isDirectStreamReady = earlyCurrentSrc && !earlyCurrentSrc.startsWith('blob:') &&
                        (parseHlsStreamUrl(earlyCurrentSrc) || parseStreamUrl(earlyCurrentSrc));
                    const isMseReady = modalVideo && modalVideo.readyState >= 1 && isFinite(modalVideo.duration) && modalVideo.duration > 0;

                    if (modalVideo && (isDirectStreamReady || isMseReady)) {
                        handledVideoStream = true;

                        // 立刻靜音＋暫停，把「使用者看得到/聽得到影片在播放」的
                        // 時間壓到最低（尤其是上面新增的直接串流捷徑，可能連一幀
                        // 都還沒真的顯示出來就接手了）。
                        try {
                            modalVideo.muted = true;
                            modalVideo.pause();
                        } catch (e) { /* 忽略，不影響下載流程 */ }

                        // 【v9 修正】拿掉這裡提早呼叫的 closeModal()，理由同上面
                        // 圖片路徑的說明——現在 closeModal() 是真的關閉/模擬
                        // Escape，提早呼叫 + finish() 裡再呼叫一次 = 關閉兩次，
                        // 多出來的第二次 Escape 會被 Telegram 解讀成離開聊天室。
                        // 改成只在 finish() 裡關閉一次。

                        // 【新增：即時進度】確定要接手處理這支影片了，立刻在排程
                        // 面板佔一個「下載中」位置，不用等到整個 Blob 組完才出現。
                        // 下面不管走哪一條路徑（直接完整下載 / 強制緩衝），都共用
                        // 這個 videoTaskId 回報進度，最後由成功/失敗那條路徑各自
                        // 呼叫 finalizeTaskSuccess / finalizeTaskError / discardPendingTask
                        // 收尾（多檔輸出的情況用 discardPendingTask，因為那種情況
                        // 產出不只一個檔案，不適合套用「單一任務」的模型）。
                        const videoTaskId = createPendingTask('video');
                        const reportBytesProgress = (loaded, total) => {
                            const percent = total ? (loaded / total) * 100 : 0;
                            updateTaskProgress(videoTaskId, percent, formatBytes(loaded), total ? formatBytes(total) : '未知');
                        };
                        const reportPercent = (percent) => updateTaskProgress(videoTaskId, percent);

                        // 【新增：讓停止鍵真的能中斷這支影片的下載】
                        // 建一個跟 videoTaskId 綁在一起的 AbortController，登記進
                        // tgdl-state.js 的全域表；下面所有會發網路請求或跑強制緩衝
                        // 迴圈的呼叫都會帶上 videoSignal。使用者按下停止時，
                        // tgdl-queue-ui.js 的 abortTask() 會找到這個 controller 並
                        // 呼叫 .abort()，所有掛同一個 signal 的 fetch 會立刻中止。
                        // 包三個小 wrapper 是為了確保「不管這支影片最後走哪條路徑
                        // 收尾（成功/失敗/多檔輸出捨棄單一任務）」，都會呼叫
                        // clearAbortController() 把用完的 controller 從登記表移除，
                        // 不會漏掉任何一個結束路徑造成登記表越堆越多。
                        const videoAbortController = new AbortController();
                        registerAbortController(videoTaskId, videoAbortController);
                        const videoSignal = videoAbortController.signal;
                        const finalizeVideoSuccess = (blob, ext) => {
                            clearAbortController(videoTaskId);
                            finalizeTaskSuccess(videoTaskId, blob, ext);
                        };
                        const finalizeVideoError = (msg) => {
                            clearAbortController(videoTaskId);
                            finalizeTaskError(videoTaskId, msg);
                        };
                        const discardVideoTask = () => {
                            clearAbortController(videoTaskId);
                            discardPendingTask(videoTaskId);
                        };

                        // 【修正：15 秒逾時跟長時間分塊下載互搶的 race condition】
                        // 舊版這裡不會停掉外層的 setInterval，所以就算已經進入了
                        // 「準備開始下載」的分支，setInterval 還是每 500ms 繼續觸發
                        // 新的一輪檢查、繼續累加 attempts。對 30MB 以上、需要靠
                        // 分塊補完抓好一陣子的大檔案來說，等分塊下載真的跑完時，
                        // attempts 可能早就超過 maxAttempts，另一個並行的檢查會
                        // 搶先呼叫 finish(..., false) 判定「15 秒逾時」失敗，等到
                        // 真正成功的分塊下載完成再呼叫 finish() 時，因為
                        // `finished` 已經是 true 直接被忽略——log 看起來完全
                        // 成功、佇列卻顯示逾時失敗，就是這樣來的。
                        // 修正：一旦確定要接手處理這支影片（不管接下來是走直接
                        // 下載還是強制緩衝），就立刻停掉輪詢用的 setInterval，
                        // 讓後續流程單純用自己的 await 鏈往下跑，不會再有其他
                        // 併發的檢查跳出來搶著判定逾時。
                        clearInterval(checkInterval);

                        // 精準找出「這支 video 目前綁定的那個 MediaSource」，
                        // 不再從整個 Map 裡隨便抓最後一筆。提前到這裡解析，
                        // 是因為接下來的 captureVideoFully 需要用它來判斷/處理中途換 codec 的情況。
                        let matchedInfo = urlToMediaSource.has(modalVideo.src)
                            ? mediaSourceInfo.get(urlToMediaSource.get(modalVideo.src))
                            : null;

                        if (!matchedInfo) {
                            // 退而求其次：找「這次點擊之後才新出現」的 MediaSource
                            for (const [ms, info] of mediaSourceInfo.entries()) {
                                if (!knownMediaSourcesBefore.has(ms)) {
                                    matchedInfo = info;
                                }
                            }
                        }

                        let handled = false;

                        // 【效能與穩定性修正，解決「第二部影片完全沒反應」的成因之一】
                        // 如果這支影片根本不是走 MSE（matchedInfo 是 null）、currentSrc
                        // 是一般網址而不是 blob:，代表它是原生 <video src="..."> 直接播放，
                        // 完全沒有 SourceBuffer 可言。這種情況下底下的 forceFullBuffer()
                        // 「逐段跳轉播放進度」完全用不上——我們根本不是靠它拼資料，而是
                        // 直接對來源端點發 Range request。但硬跑下去卻有害：對超大檔案
                        // （例如 542 秒那支 170MB 影片）它會硬跳最多 60 段、每段都要等
                        // seeked 事件或 2.5 秒逾時，實測會逼 Telegram 自己的原生播放器
                        // 不斷重置 src/srcObject，白白拖慢整個流程十幾秒到幾十秒，且有
                        // 機會讓播放器卡在不正常狀態，連帶讓下一則訊息的彈窗打不開。
                        // 修正：只要偵測到「非 MSE + currentSrc 是一般網址」，直接跳過
                        // forceFullBuffer，優先嘗試對端點網址直接完整下載。
                        if (!matchedInfo && modalVideo.currentSrc && !modalVideo.currentSrc.startsWith('blob:')) {
                            const parsedHls = parseHlsStreamUrl(modalVideo.currentSrc);
                            const parsedStream = !parsedHls ? parseStreamUrl(modalVideo.currentSrc) : null;
                            console.log(`[TG-DL Debug] （跳過 forceFullBuffer，優先直接下載）currentSrc: ${modalVideo.currentSrc}，hls_stream解析:`, parsedHls, `stream解析:`, parsedStream);

                            // 【回應「影片播完才關、跟下載搶頻寬」的需求】
                            // 這條路徑（parsedHls / parsedStream）走的是對 Telegram
                            // 端點直接發 Range request 分塊抓取，完全不需要
                            // modalVideo 這個 <video> 元素繼續存在或播放——網址、
                            // 檔案大小這些該讀的資訊都已經在上面讀完了。既然接下來
                            // 要跑的分塊下載可能要好幾秒到幾十秒，不需要讓彈窗、
                            // 影片播放跟著等這麼久，這裡確定要走這條路徑後就立刻
                            // 關閉一次（只關這一次，下面對應的 finish() 就不再重複
                            // 呼叫，避免 v9 修過的「關閉兩次」問題再度發生）。
                            if (parsedHls || parsedStream) {
                                closeModal();
                            }

                            if (parsedHls) {
                                const blob = await fetchFullFileDirect(parsedHls.docId, parsedHls.dcId, parsedHls.size, reportBytesProgress, videoSignal);
                                if (blob) {
                                    finish(() => { finalizeVideoSuccess(blob, 'mp4'); });
                                    handled = true;
                                }
                            } else if (parsedStream) {
                                const blob = await fetchFullFileDirectByUrl(modalVideo.currentSrc, parsedStream.size, 'stream', reportBytesProgress, videoSignal);
                                if (blob) {
                                    finish(() => { finalizeVideoSuccess(blob, 'mp4'); });
                                    handled = true;
                                }
                            }
                        }

                        // 走到這裡代表：要嘛是 MSE 影片（有 matchedInfo，需要靠強制緩衝
                        // 逼出切片），要嘛上面「跳過強制緩衝直接下載」沒有成功——這兩種
                        // 情況才需要 forceFullBuffer。
                        // 【新增】如果使用者已經在上面那段直接下載進行時就按了停止，
                        // videoSignal 會是 aborted，這裡直接跳過 forceFullBuffer，
                        // 不需要再逼影片逐段跳轉一次（跳了也沒意義，最後還是會被
                        // 判定失敗）。
                        if (!handled && !videoSignal.aborted) {
                            await captureVideoFully(modalVideo, matchedInfo, reportPercent, videoSignal);
                            await sleep(500);

                            // 【修正：停止後仍然跑出多個檔案的成因】
                            // captureVideoFully 內部的 forceFullBuffer 是用逐段
                            // seek 累積切片的，使用者按停止的當下通常只是「跑到
                            // 一半」，已經抓到的切片本來就不完整。問題是下面
                            // buildBlobsFromCapture() 不知道這件事，只要偵測到
                            // 「這段時間內 codec 有換過」就會照樣把手上不完整的
                            // 切片切成好幾段、當成「换軌保留」的正常產出繼續往下
                            // 走 addDownloadTaskMulti() 下載——這就是先前回報的
                            // 「停止後還是生出兩個檔案（一個幾秒前、一個幾秒後）」
                            // 的真正原因：那兩個檔案根本不是完整影片，是被中止時
                            // 手上剛好抓到、被誤判成「多段換軌」的殘缺切片。
                            // 修正：captureVideoFully 一結束就先檢查 signal 是否
                            // 已經被中止，中止的話直接視為失敗收尾，不再嘗試組檔、
                            // 也不再往下嘗試任何保底路徑（memoryCache / 直接下載 /
                            // blob fetch），確保按下停止之後真的不會再產生檔案。
                            if (videoSignal.aborted) {
                                finish(() => { closeModal(); finalizeVideoError('使用者手動停止'); }, false);
                                return;
                            }

                            if (matchedInfo) {
                                const { videoSegments, audioSegments } = buildBlobsFromCapture(matchedInfo, snapshotLengths);
                                const totalVideoBytes = videoSegments.reduce((sum, s) => sum + s.blob.size, 0);

                                if (videoSegments.length > 0 && totalVideoBytes > MIN_SIZE_THRESHOLD) {
                                    finish(() => {
                                        closeModal();

                                        const parts = [];
                                        if (videoSegments.length === 1) {
                                            parts.push({ blob: videoSegments[0].blob, ext: 'mp4', label: 'video' });
                                        } else {
                                            // 中途換過 codec，每段各自完整輸出，不再丟資料
                                            videoSegments.forEach((seg, i) => {
                                                parts.push({
                                                    blob: seg.blob,
                                                    ext: 'mp4',
                                                    label: `video_part${i + 1}of${videoSegments.length}_${seg.codecTag}`
                                                });
                                            });
                                            console.warn(
                                                `[TG-DL] 這支影片中途切換了編碼格式（例如 av01 → avc1），` +
                                                `已完整保留、分成 ${videoSegments.length} 段各自輸出，無法直接串接播放。\n` +
                                                `因為 codec 不同，不能用 ffmpeg -c copy 直接接起來，需要重新編碼銜接，例如：\n` +
                                                `ffmpeg -i part1.mp4 -i part2.mp4 -filter_complex ` +
                                                `"[0:v:0][1:v:0]concat=n=2:v=1:a=0[outv]" -map "[outv]" 輸出.mp4`
                                            );
                                        }

                                        if (audioSegments.length > 0) {
                                            audioSegments.forEach((seg, i) => {
                                                parts.push({
                                                    blob: seg.blob,
                                                    ext: 'm4a',
                                                    label: audioSegments.length > 1 ? `audio_part${i + 1}of${audioSegments.length}` : 'audio'
                                                });
                                            });
                                            console.warn('[TG-DL] 影像與聲音是分開的獨立軌道，已分別輸出，需要用 ffmpeg 合併：ffmpeg -i 影片檔 -i audio檔 -c copy 輸出.mp4');
                                        }

                                        // 多檔輸出（可能是換過 codec 的分段影片、也可能還有獨立
                                        // 音軌），不適合套用「單一任務」的進度模型，把原本先佔位
                                        // 的進度任務捨棄，改用 addDownloadTaskMulti 各自建立任務。
                                        discardVideoTask();
                                        addDownloadTaskMulti(parts);
                                    });
                                    handled = true;
                                }
                            }

                            if (!handled && memoryCache.has(modalVideo.src)) {
                                targetBlob = memoryCache.get(modalVideo.src);
                                finish(() => { closeModal(); finalizeVideoSuccess(targetBlob, 'mp4'); });
                                handled = true;
                            }

                            // 保底：forceFullBuffer 跑完之後 currentSrc 才變成可解析網址的
                            // 情況（理論上少見，但保留這道安全網避免漏接）。
                            if (!handled && modalVideo.currentSrc && !modalVideo.currentSrc.startsWith('blob:')) {
                                const parsedHls = parseHlsStreamUrl(modalVideo.currentSrc);
                                const parsedStream = !parsedHls ? parseStreamUrl(modalVideo.currentSrc) : null;
                                console.log(`[TG-DL Debug] currentSrc 不是 blob:，是一般網址: ${modalVideo.currentSrc}，hls_stream解析:`, parsedHls, `stream解析:`, parsedStream);

                                if (parsedHls) {
                                    const blob = await fetchFullFileDirect(parsedHls.docId, parsedHls.dcId, parsedHls.size, reportBytesProgress, videoSignal);
                                    if (blob) {
                                        finish(() => { closeModal(); finalizeVideoSuccess(blob, 'mp4'); });
                                        handled = true;
                                    }
                                } else if (parsedStream) {
                                    const blob = await fetchFullFileDirectByUrl(modalVideo.currentSrc, parsedStream.size, 'stream', reportBytesProgress, videoSignal);
                                    if (blob) {
                                        finish(() => { closeModal(); finalizeVideoSuccess(blob, 'mp4'); });
                                        handled = true;
                                    }
                                }
                            }

                            if (!handled && modalVideo.currentSrc && modalVideo.currentSrc.startsWith('blob:')) {
                                try {
                                    const res = await fetch(modalVideo.currentSrc, { signal: videoSignal });
                                    const blob = await res.blob();
                                    if (blob && blob.size > MIN_SIZE_THRESHOLD) {
                                        finish(() => { closeModal(); finalizeVideoSuccess(blob, 'mp4'); });
                                        handled = true;
                                    }
                                } catch (e) {
                                    console.log('[TG-DL Debug] 直接 fetch currentSrc 失敗（或使用者已中止）:', e);
                                }
                            }
                        }

                        if (!handled && preCachedUrl && memoryCache.has(preCachedUrl)) {
                            const cachedBlob = memoryCache.get(preCachedUrl);
                            const cachedExt = cachedBlob.type.includes('video') ? 'mp4' : (cachedBlob.type.includes('png') ? 'png' : 'jpg');
                            finish(() => { closeModal(); finalizeVideoSuccess(cachedBlob, cachedExt); });
                            handled = true;
                        }

                        if (!handled) {
                            // 【新增】區分「真的找不到媒體資料」跟「使用者主動停止」
                            // 兩種錯誤訊息，這裡如果 videoSignal 已經是 aborted，
                            // 代表是使用者按了停止（task.status 應該已經是 'error'
                            // 且訊息是 abortTask() 寫入的「使用者手動停止」），
                            // finalizeVideoError 內部會檢查 status==='error' 直接
                            // 跳過、不會覆蓋掉使用者按停止時看到的那則訊息。
                            finish(() => {
                                closeModal();
                                finalizeVideoError(videoSignal.aborted ? '使用者手動停止' : '強制緩衝後仍找不到對應的媒體資料');
                            }, false);
                        }
                        return;
                    }
                }

                // 狀況 D: 這段時間內什麼新的都沒抓到，退回點擊前就存在的快取
                if (!targetBlob && preCachedUrl) {
                    targetBlob = memoryCache.get(preCachedUrl);
                    if (targetBlob.type.includes('video')) ext = 'mp4';
                    else if (targetBlob.type.includes('png')) ext = 'png';
                }

                if (targetBlob) {
                    finish(() => { closeModal(); addDownloadTask(targetBlob, ext, true); });
                } else if (attempts >= maxAttempts) {
                    finish(() => { closeModal(); addDownloadTask(null, ext, false, '等待超時 (15秒)，檔案過大未載入完畢或無法解密。'); }, false);
                }
            } catch (err) {
                console.error('[TG-DL] 輪詢流程發生例外:', err);
                finish(() => { closeModal(); addDownloadTask(null, 'mp4', false, '輪詢時發生例外: ' + (err && err.message ? err.message : String(err))); }, false);
            }
        };

        // checkOnce 定義完成後才啟動輪詢，確保不會有 TDZ（暫時性死區）問題。
        checkInterval = setInterval(checkOnce, POLL_INTERVAL_MS);
    });
}
