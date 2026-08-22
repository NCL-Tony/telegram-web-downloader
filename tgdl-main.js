// -----------------------------------------------------------------------------
// tgdl-main.js — Telegram Web K 終極攔截與下載核心（進入點 / 模組拆分版）
// -----------------------------------------------------------------------------
// 這是 content.js 實際注入到頁面裡的唯一入口檔案（type="module"），本身
// 不含攔截或下載邏輯，只負責：
//   1. 用 import 把所有攔截器模組載入（它們一被載入就會立刻掛上各自的
//      hook，屬於「副作用 import」，即使程式碼裡沒有直接用到它們匯出的
//      東西也要保留這些 import，不能刪）。
//   2. 建立右側下載排程面板。
//   3. 用 MutationObserver 監看聊天訊息列表，幫每則有媒體的訊息注入
//      下載按鈕/勾選圖示，點擊後交給 tgdl-capture-flow.js 處理。
//
// 【本次修改：修好「只有一個下載按鈕」的成因 + 相簿逐張勾選】
// 舊版邏輯是「每個 .bubble 只找第一個媒體元素、只長一個按鈕」，完全沒有
// 意識到 Telegram 的「相簿貼文」（is-album / is-grouped）其實是一個
// .bubble 裡塞了好幾個 .album-item.grouped-item（每個都是獨立一則訊息，
// 各自有自己的 data-mid），所以整篇相簿永遠只長出 1 個按鈕、也只能下載
// 到相簿裡的第一張——這不是選擇器失效，是「有沒有把相簿當成多媒體」的
// 邏輯本來就沒寫。
//
// 新做法：
//   - 非相簿貼文（.bubble 底下 .album-item.grouped-item 少於 2 個）：
//     維持原本「一鍵下載」的單一按鈕行為，完全不變。
//   - 相簿貼文（2 個以上 .album-item.grouped-item）：
//     對每一張縮圖疊加一個可勾選的勾選圖示（預設全部打勾），並且整則
//     貼文只放「一顆」批次下載按鈕，點下去會把目前勾選的縮圖各自排入
//     下載佇列（沿用 tgdl-capture-flow.js 既有的序列化佇列，不會互搶
//     彈出視窗），並在按鈕上顯示「下載中 (2/6)」這種即時進度。
//
// 勾選圖示目前先用內嵌樣式讓功能可以動，之後會在 style.css 補上正式樣式
// （疊在縮圖上不要跟 Telegram 原生介面衝突），這輪先確保邏輯正確。
//
// 【檔案總覽】（原本全部塞在一個 inject.js，現在拆成以下幾個檔案）：
//   tgdl-state.js            共用狀態、常數、小工具
//   tgdl-url-parser.js       Telegram 串流端點網址解析 + 網路請求診斷記錄
//   tgdl-intercept-network.js  攔截【方法一 Fetch】【方法二 XHR】
//   tgdl-intercept-dom.js      攔截【方法三 Blob/MediaSource】【方法四 屬性描述符/setAttribute】+ 診斷監聽
//   tgdl-intercept-mse.js      攔截【方法五 SourceBuffer 分軌】+ changeType 換軌偵測
//   tgdl-download-direct.js  下載核心：強制緩衝 + 分塊補完直接下載 + 組檔
//   tgdl-queue-ui.js          右側排程面板 + 佇列存檔
//   tgdl-capture-flow.js      點擊佇列 + 彈窗媒體偵測 + 輪詢主邏輯
//   tgdl-main.js（本檔）      進入點：載入以上全部、注入下載按鈕/勾選圖示
// -----------------------------------------------------------------------------

console.log("🕵️‍♂️ [Resource Hooking] 背景攔截腳本啟動 (v1.5 相簿多選版)");

// 【副作用 import：載入即生效，一定要放在最前面】
// 這幾個模組一被 import 就會立刻改寫 window.fetch / XMLHttpRequest /
// URL.createObjectURL / HTMLMediaElement.prototype.src / SourceBuffer... 等
// 全域物件，掛上各自的攔截邏輯。順序不重要（彼此不互相依賴載入順序），
// 但都要在 chatObserver 開始運作、使用者可能點擊下載按鈕之前完成。
import './tgdl-intercept-network.js';
import './tgdl-intercept-dom.js';
import './tgdl-intercept-mse.js';

import { buildSidebar } from './tgdl-queue-ui.js';
import { handleDownloadClick } from './tgdl-capture-flow.js';
import { startBatchDownload, stopBatchDownload, isBatchRunning } from './tgdl-batch-controller.js';
import { getHarvestCheckpointEl, getHarvestCheckpointFingerprint, setHarvestCheckpointEl, clearHarvestCheckpointEl, onBatchStateChange } from './tgdl-state.js';

// -----------------------------------------------------------------------------
// 【新增：跨對話批次下載 — 把 batch-controller 接上 UI 面板的按鈕】
// -----------------------------------------------------------------------------
// tgdl-queue-ui.js 的批次面板按鈕是用 window.tgdlStartBatch/tgdlStopBatch
// 觸發（inline onclick，跟現有 window.abortTask 同一套寫法），實際的
// start/stop 邏輯留在 tgdl-batch-controller.js，這裡只是牽線，避免
// queue-ui ↔ batch-controller 之間產生不必要的循環 import。
// -----------------------------------------------------------------------------
// 【新增：批次下載起始勾選點 — 每則訊息旁的小方框】
// -----------------------------------------------------------------------------
// 讓使用者可以在畫面上「目前看得到的訊息」旁邊勾選一個小方框，標記
// 「批次下載要從這裡開始，往舊訊息的方向抓」，解決原本批次下載一啟動
// 就從不確定的位置開始、跟使用者視線對不上的問題。
//
// 規則（對應之前討論定案的三點）：
//   1. 全程只允許同時勾選一個：勾選新的，舊的自動取消（單選/互斥）。
//   2. 沒勾選就按「開始批次下載」：跳出提醒視窗，不會直接開始。
//   3. 起始點只會被套用在「使用者按下開始批次下載當下開著的那個對話」
//      （見 tgdl-batch-controller.js），批次結束後（無論正常跑完/使用者
//      停止/發生錯誤）都會清掉，並把畫面上的勾選視覺還原，避免下次忘記
//      重新勾選卻誤用舊的起始點。
// -----------------------------------------------------------------------------

// 目前畫面上被勾選的那個小方框 DOM 節點（不是訊息本身），只用來做「勾選
// 新的時，把舊的視覺樣式取消掉」這件事；真正給批次流程讀取的是
// tgdl-state.js 裡的 harvestCheckpointEl（訊息元素本身）。
let checkedStartBox = null;

// 計算一則訊息的簡易「內容指紋」：取文字內容前段 + 圖片網址片段組成
// 一個字串。用途是在真正開始批次下載前，重新核對「使用者勾選當下記住
// 的這個 DOM 節點，內容是否還是原本那則訊息」——虛擬滾動底下，节点有
// 可能在使用者勾選之後被 Telegram 拿去重新顯示成別的訊息（節點沒被
// 移除，只是內容被換掉），單看「節點還在不在畫面上」看不出這種情況，
// 一定要額外比對內容才可靠。
// 這不是要做到完全防偽（兩則訊息文字剛好一樣還是有可能誤判一致），只是
// 一個低成本的合理性檢查，抓到「內容顯然不一樣了」的明顯錯位情況。
function computeMessageFingerprint(msg) {
    const text = (msg.innerText || '').trim().slice(0, 80);
    const img = msg.querySelector('img');
    const imgSrc = img ? (img.currentSrc || img.src || '').slice(-60) : '';
    return `${text}|${imgSrc}`;
}

function setCheckboxVisual(box, checked) {
    box.dataset.checked = checked ? 'true' : 'false';
    box.classList.toggle('tg-dl-start-check-checked', checked);
    box.textContent = checked ? '✓' : '';
}

// 供批次結束後呼叫，把畫面上的勾選視覺還原成未勾選（若對應節點已經被
// 虛擬滾動回收也沒關係，直接跳過即可，state.js 裡的起始點本來就已經被
// tgdl-batch-controller.js 清掉了）。
function resetCheckpointCheckboxVisual() {
    if (checkedStartBox && checkedStartBox.isConnected) {
        setCheckboxVisual(checkedStartBox, false);
    }
    checkedStartBox = null;
}

// 批次狀態一旦進入「done」，代表這次批次（不管成功/被使用者停止/出錯）
// 已經結束，起始點在 batch-controller 裡已經被清掉，這裡同步把畫面上的
// 勾選方塊也還原，讓使用者清楚看到「這個起始點已經被用掉了，要下一輪
// 批次記得重新勾選」。
onBatchStateChange((state) => {
    if (state.phase === 'done') {
        resetCheckpointCheckboxVisual();
    }
});

function injectStartCheckbox(msg) {
    if (msg.querySelector('.tg-dl-start-check')) return;

    const box = document.createElement('div');
    box.className = 'tg-dl-start-check';
    box.title = '勾選：批次下載從這裡開始，往舊訊息方向下載';
    box.dataset.checked = 'false';
    box.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();

        const isTogglingOff = checkedStartBox === box;
        // 先把「上一個」被勾選的方框取消掉（不管是不是同一個），確保
        // 全程只有一個是勾選狀態——多勾就以最後勾的為準。
        if (checkedStartBox && checkedStartBox !== box) {
            setCheckboxVisual(checkedStartBox, false);
        }

        if (isTogglingOff) {
            // 使用者點了「目前已勾選」的那一個 = 取消這次的起始點。
            setCheckboxVisual(box, false);
            checkedStartBox = null;
            clearHarvestCheckpointEl();
        } else {
            setCheckboxVisual(box, true);
            checkedStartBox = box;
            setHarvestCheckpointEl(msg, computeMessageFingerprint(msg));
        }
    };
    // 訊息本身通常已經是 position:relative（承接原本相簿勾選框的疊圖方式）；
    // 保險起見這裡明確補上，避免個別訊息樣式沒有設定 position 導致小方框
    // 位置跑掉。
    if (getComputedStyle(msg).position === 'static') {
        msg.style.position = 'relative';
    }
    msg.appendChild(box);
}

window.tgdlStartBatch = function () {
    if (isBatchRunning()) return;

    const checkpointEl = getHarvestCheckpointEl();
    if (!checkpointEl || !checkpointEl.isConnected) {
        alert('請先在畫面上勾選要從哪一則訊息開始下載（每則訊息旁邊的小方框），再開始批次下載。');
        return;
    }

    // 【內容核對】虛擬滾動底下，這個節點有可能在使用者勾選之後被
    // Telegram 拿去重新顯示成別的訊息（節點還在畫面上、isConnected 還是
    // true，但裝的已經不是原本那則訊息了）。重新算一次指紋、跟勾選當下
    // 記住的比對，不一樣就代表勾選點已經失效，不能沿用，請使用者重新
    // 勾選一次，避免默默從錯誤的位置開始下載。
    const savedFingerprint = getHarvestCheckpointFingerprint();
    const currentFingerprint = computeMessageFingerprint(checkpointEl);
    if (savedFingerprint !== currentFingerprint) {
        alert('偵測到您勾選的訊息內容已經改變（可能是畫面捲動後被重新使用），為避免下載到錯誤的位置，請重新勾選一次要開始下載的訊息，再按開始批次下載。');
        resetCheckpointCheckboxVisual();
        clearHarvestCheckpointEl();
        return;
    }

    if (!confirm('即將從您勾選的訊息開始，往舊訊息方向下載目前對話，抓完後再依序自動切換到下一個對話。\n過程中請不要手動操作聊天室，確定要開始嗎？')) return;
    startBatchDownload();
};
window.tgdlStopBatch = function () {
    stopBatchDownload();
};

// ========================================================================
// DOM 監聽：為訊息注入下載按鈕 / 相簿勾選圖示
// ========================================================================
const chatObserver = new MutationObserver(() => {
    const messages = document.querySelectorAll('.message, .bubble, .message-container');
    messages.forEach(msg => {
        // 起始勾選框跟訊息本身有沒有媒體無關（純粹是「定位用」），所以
        // 每一則訊息都要加，不像下載按鈕只在有媒體時才加。
        injectStartCheckbox(msg);

        // querySelectorAll 只會找 msg 底下的子孫節點，範圍已經是這一則訊息，
        // 不會誤抓到旁邊其他訊息的相簿/檔案群組項目。
        //
        // 【新增：多檔案打包訊息】跟相簿是同一種設計邏輯，只是 Telegram
        // 換了個 class 名稱：相簿貼文用 .album-item.grouped-item，多檔案
        // 打包訊息（截圖那種一行一個檔名+大小的清單樣式）用的是
        // .document-container.grouped-item——這是實測 log 確認過的
        // （10 個檔案的訊息裡，剛好找到 10 組 .document-container.grouped-item，
        // 每組結構固定重複：document-selection / document-wrapper /
        // document-name / document-size...）。兩種情況共用同一套
        // 「多選勾選 + 批次下載」邏輯，只是掃描用的 selector 不同。
        const albumItems = msg.querySelectorAll('.album-item.grouped-item');
        const fileGroupItems = msg.querySelectorAll('.document-container.grouped-item');

        if (albumItems.length >= 2) {
            injectGroupControls(msg, albumItems, '.album-item.grouped-item');
        } else if (fileGroupItems.length >= 2) {
            injectGroupControls(msg, fileGroupItems, '.document-container.grouped-item');
        } else {
            injectSingleButton(msg);
        }
    });
});

// 非相簿貼文：跟原本邏輯一樣，一則訊息一顆「下載此媒體」按鈕。
function injectSingleButton(msg) {
    if (msg.querySelector('.tg-dl-msg-btn')) return;
    const mediaTarget = msg.querySelector('.media-photo:not(.avatar), .media-video, .media-container');
    if (!mediaTarget) return;

    const btn = document.createElement('button');
    btn.className = 'tg-dl-msg-btn';
    btn.innerText = '📥 下載此媒體';
    btn.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        btn.disabled = true;
        btn.innerText = '⏳ 已排入佇列';
        handleDownloadClick(msg, btn);
    };
    msg.appendChild(btn);
}

// 相簿貼文 / 多檔案打包訊息：共用同一套邏輯——每個項目疊加勾選圖示
// （預設全勾）+ 整則訊息一顆批次下載按鈕。itemSelector 決定要用哪種
// class 重新查詢目前項目（'.album-item.grouped-item' 或
// '.document-container.grouped-item'），確保虛擬滾動換內容後還能抓到
// 正確、最新的項目清單。
function injectGroupControls(msg, groupItems, itemSelector) {
    // 【新增：即時更新按鈕上的勾選數量】
    // 每次勾選/取消勾選都呼叫這個函式重新統計，取代原本「按鈕文字建立時
    // 寫死一次、之後永遠不變」的問題。用 querySelector 即時查目前的按鈕
    // 和勾選狀態，而不是用閉包裡的舊變數，避免虛擬滾動換內容後資料過期。
    // 下載進行中（btn.disabled 為 true，文字是「下載中 (x/y)」）時不要
    // 覆蓋，避免蓋掉進度顯示。
    const updateBatchLabel = () => {
        const btn = msg.querySelector('.tg-dl-batch-btn');
        if (!btn || btn.disabled) return;
        const currentItems = Array.from(msg.querySelectorAll(itemSelector));
        const checkedCount = currentItems.filter(item => {
            const check = item.querySelector('.tg-dl-check');
            return !check || check.dataset.checked === 'true';
        }).length;
        btn.innerText = `📥 下載已勾選 (${checkedCount})`;
    };

    groupItems.forEach(item => {
        if (item.querySelector('.tg-dl-check')) return; // 已經加過了，不重複加

        // 檔案群組是清單列樣式（一行一個檔案），跟相簿的縮圖格狀排列不
        // 一樣；確保 item 本身是 position:relative，勾選框才能正確疊在
        // 這一行的左上角，不會跑位到別的地方去。
        if (getComputedStyle(item).position === 'static') {
            item.style.position = 'relative';
        }

        const check = document.createElement('div');
        check.className = 'tg-dl-check tg-dl-check-checked';
        check.dataset.checked = 'true';
        // 先用內嵌樣式讓功能可用，正式外觀等 style.css 那輪再補（要對照
        // Telegram 原生介面，避免疊圖蓋到縮圖上的其他控制項）。
        check.style.cssText = [
            'position:absolute', 'top:6px', 'left:6px', 'width:22px', 'height:22px',
            'border-radius:6px', 'background:rgba(0,0,0,0.55)', 'border:2px solid #fff',
            'display:flex', 'align-items:center', 'justify-content:center',
            'color:#fff', 'font-size:14px', 'line-height:1', 'cursor:pointer',
            'z-index:5', 'user-select:none'
        ].join(';');
        check.textContent = '✓';
        check.onclick = (e) => {
            e.stopPropagation();
            e.preventDefault();
            const nowChecked = check.dataset.checked !== 'true';
            check.dataset.checked = nowChecked ? 'true' : 'false';
            check.classList.toggle('tg-dl-check-checked', nowChecked);
            check.style.background = nowChecked ? 'rgba(0,0,0,0.55)' : 'rgba(0,0,0,0.2)';
            check.textContent = nowChecked ? '✓' : '';
            updateBatchLabel();
        };
        item.appendChild(check);
    });

    if (msg.querySelector('.tg-dl-batch-btn')) return; // 批次按鈕已存在，不重複加

    const btn = document.createElement('button');
    btn.className = 'tg-dl-msg-btn tg-dl-batch-btn';
    btn.innerText = `📥 下載已勾選 (${groupItems.length})`;
    btn.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        // 每次點擊都重新查一次目前實際存在的項目 + 勾選狀態，不要用
        // 閉包裡舊的 groupItems（虛擬滾動可能已經換過內容）。
        const currentItems = Array.from(msg.querySelectorAll(itemSelector));
        const selected = currentItems.filter(item => {
            const check = item.querySelector('.tg-dl-check');
            return !check || check.dataset.checked === 'true';
        });
        if (selected.length === 0) {
            alert('請至少勾選一項要下載的媒體/檔案');
            return;
        }
        enqueueGroupDownloads(selected, btn);
    };
    msg.appendChild(btn);
}

// 把「已勾選的項目」逐一交給 handleDownloadClick 排隊下載，並在同一顆
// 按鈕上顯示「幾個完成了/總共幾個」的即時進度。相簿跟檔案群組共用這
// 一份邏輯，不分項目類型。
// 注意：故意傳一個空物件 {} 當作每一筆的 btn 參數，而不是真的按鈕元素——
// tgdl-capture-flow.js 的 resetDownloadButton 只在「btn 是掛在 DOM 上的
// 真元素」時才會去改按鈕文字/disabled，空物件沒有 isConnected，會被直接
// 跳過，剛好符合「單張的完成狀態不要直接搶著改共用按鈕」的需求；真正的
// 進度顯示改由這裡的 onDone callback 統一控管。
function enqueueGroupDownloads(items, btn) {
    const total = items.length;
    let completed = 0;
    let ok = 0;

    btn.disabled = true;
    btn.innerText = `⏳ 下載中 (0/${total})`;

    items.forEach(item => {
        handleDownloadClick(item, {}, (success) => {
            completed++;
            if (success) ok++;
            if (completed < total) {
                btn.innerText = `⏳ 下載中 (${completed}/${total})`;
            } else {
                btn.disabled = false;
                btn.innerText = (ok === total)
                    ? `✅ 已完成 (${ok}/${total})，點此重新下載`
                    : `⚠️ 完成 ${ok}/${total}（部分失敗，點此重試）`;
            }
        });
    });
}

function init() {
    buildSidebar();
    chatObserver.observe(document.body, { childList: true, subtree: true });
}

if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', init);
} else {
    init();
}

console.log('💡 提示：想看目前攔截到的所有網路請求列表，在 console 打 __tgDumpNetLog() 即可。');
