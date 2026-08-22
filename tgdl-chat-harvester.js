// -----------------------------------------------------------------------------
// tgdl-chat-harvester.js — 單一對話內：自動往上捲動 + 逐一點擊「擴充功能
// 自己加上去的下載按鈕」
// -----------------------------------------------------------------------------
// 【重要修正：改成只點擴充功能自己的按鈕，不再自己判斷「這個元素是不是
// 媒體」】
// 舊版做法是拿一組 CSS 選擇器（.media-photo/.media-video/.media-container）
// 自己掃描訊息 DOM、判斷「這則訊息看起來有媒體」就直接呼叫
// handleDownloadClick()。問題是這組選擇器比實際情況寬鬆，容易誤中頭像、
// 引用訊息裡的縮圖等非目標元素——點下去沒有任何彈窗會打開，
// captureOneMessage 最後逾時失敗，還會觸發 closeModal() 誤送 Escape，
// 被 Telegram 解讀成「離開聊天室」，導致捲動一路暴衝、跳出聊天室、
// 佇列裡塞進大量注定失敗的項目。
//
// 新做法：tgdl-main.js 的 MutationObserver 本來就已經在幫「真正有媒體」
// 的訊息注入 `.tg-dl-msg-btn`（單則）或 `.tg-dl-batch-btn`（相簿）按鈕
// ——這組判斷邏輯已經跑很久、被驗證過是準的。這裡不重新發明一套判斷，
// 改成單純「找畫面上還沒點過的擴充功能按鈕，點它、等它做完，再找下一
// 個」，等於是用程式代替人手去點你原本就在用、確定沒問題的按鈕。
//
// 另一個關鍵改動：改成嚴格一次一個（點擊 → 等待這一個完全結束 → 才找
// 下一個），不再一次掃描就把一整批塞進 tgdl-capture-flow.js 的
// clickQueue。這樣「停止」永遠最多只會有 1 筆還在執行中，不會像舊版
// 那樣就算按了停止、佇列裡還有幾十筆排隊項目繼續跑。
// -----------------------------------------------------------------------------

import { sleep } from './tgdl-state.js';

// 捲動判斷用：連續幾輪 scrollHeight 都沒變化才視為「已經捲到最舊」。
// 從 3 輪拉長到 5 輪、SCROLL_WAIT_MS 也拉長，因為之前實測「兩張下載成功
// 後就快速判定到頂」——訊息量大、網路較慢的對話，Telegram 載入更舊一批
// 訊息可能要一點時間，輪數/等待太短容易誤判成「已經到頂」而提早結束。
const STABLE_ROUNDS_TO_CONFIRM_TOP = 5;
// 保底上限，避免因為選擇器找錯容器、或頁面行為跟預期不同時無限迴圈跑下去。
const MAX_SCROLL_ROUNDS = 500;
// 每次捲到頂後，等待 Telegram 把更舊訊息載入進 DOM 的緩衝時間。
const SCROLL_WAIT_MS = 1200;
// 單一個按鈕從點下去到「看起來已經完成」的保底逾時，避免單一異常項目
// 卡死整個批次（正常情況下遠遠用不到這麼久，這只是安全網）。
const BUTTON_DONE_TIMEOUT_MS = 90 * 1000;

// -----------------------------------------------------------------------------
// 訊息捲動容器：已透過 devtools 實測確認為 .bubbles-scrollable。
// -----------------------------------------------------------------------------
function findScrollContainer() {
    const candidates = [
        '.bubbles-scrollable',
        '.bubbles .scrollable-y',
        '.bubbles-inner',
        '.chat-container .scrollable',
        '.messages-container',
    ];
    for (const sel of candidates) {
        const el = document.querySelector(sel);
        if (el && el.scrollHeight > el.clientHeight) return el;
    }
    return null;
}

// 找出「還沒點過」的擴充功能按鈕，並依照畫面座標排序，而不是 DOM 插入
// 順序。
//
// 【為什麼要這樣改】原本用 querySelectorAll 回傳的 DOM 順序，隱含假設
// 「DOM 樹順序 = 訊息新舊順序」，但實測發現 Telegram Web K 的訊息列表
// 疑似有虛擬滾動/節點回收之類的最佳化，新節點插入 DOM 的位置跟畫面上
// 實際新舊順序對不上，導致點擊順序亂跳（例如畫面上明明是 2、3、4...
// 依序往舊，程式卻跳著點成 4、3、2、6、5、7）。
//
// 改用 getBoundingClientRect().top 直接讀「這則訊息目前在畫面上的實際
// 位置」，不管 DOM 樹結構多亂都準確，因為這是瀏覽器排版後的真實座標，
// 跟使用者眼睛看到的順序保證一致。
//
// 排序方向：畫面座標 top 由大到小（由下往上）——訊息越新排版位置越靠
// 下（y 值越大），這裡故意讓「目前還沒處理、位置最靠下（最新）」的先
// 處理，逐步往上（越舊）推進，符合「從勾選的起始點開始，往舊訊息方向
// 依序下載」的直覺順序。top 相同時（例如相簿同一排並排的縮圖）用 left
// 由小到大排（由左到右）。
//
// 【效能考量】一次把候選按鈕全部讀完座標、排序完才開始點擊，而不是每
// 點一個就重新查一次、重新量測一次——getBoundingClientRect() 會強制
// 瀏覽器立刻做一次版面計算（reflow），高頻呼叫在訊息量大時會讓分頁明顯
// 卡頓，批次讀取可以大幅減少這個成本。
function collectSortedUntriedButtons(scrollContainer, triedButtons) {
    const candidates = Array.from(scrollContainer.querySelectorAll('.tg-dl-msg-btn')).filter(btn => {
        if (triedButtons.has(btn)) return false;
        const text = (btn.innerText || '').trim();
        return text.startsWith('📥');
    });

    const withRect = candidates.map(btn => {
        const msgEl = btn.closest('.message, .bubble, .message-container') || btn;
        const rect = msgEl.getBoundingClientRect();
        return { btn, top: rect.top, left: rect.left };
    });

    withRect.sort((a, b) => (b.top - a.top) || (a.left - b.left));

    return withRect.map(x => x.btn);
}

// 點下按鈕後，輪詢等待它「看起來已經完成」：main.js 的 onclick 一開始
// 會把按鈕設成 disabled + 文字改成「⏳ ...」，流程結束後
// resetDownloadButton()／enqueueAlbumDownloads() 會把它改回可點擊狀態、
// 文字開頭變成 ✅ 或 ⚠️。只要偵測到「不再是 disabled，且文字不再是
// ⏳ 開頭」就視為完成。
// 按鈕如果因為虛擬滾動被 DOM 回收（.isConnected 變 false），視為「已經
// 離開畫面，不必再等它」，直接當作完成處理，避免卡死在等一個已經看不到
// 的按鈕。
function waitForButtonSettled(btn, signal) {
    return new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
            if (signal && signal.aborted) { resolve(false); return; }
            if (!btn.isConnected) { resolve(true); return; }
            const text = (btn.innerText || '').trim();
            const stillWorking = btn.disabled || text.startsWith('⏳');
            if (!stillWorking) { resolve(true); return; }
            if (Date.now() - start > BUTTON_DONE_TIMEOUT_MS) {
                console.warn('[TG-DL] harvestCurrentChat：等待按鈕完成逾時，跳過繼續下一個', btn);
                resolve(false);
                return;
            }
            setTimeout(check, 300);
        };
        check();
    });
}

// 判斷 msgEl 是否比 checkpointRect 更「新」（畫面座標上比勾選點更靠
// 下）。跟 collectSortedUntriedButtons 用同一套「畫面座標」判斷依據，
// 不再用 DOM 文件順序（compareDocumentPosition）——原因同上，DOM 插入
// 順序不可靠。checkpointRect 在 harvestCurrentChat 一開始只量測一次，
// 這裡直接拿來比較，不會每個按鈕都重新量一次 checkpoint 本身的位置。
function isNewerThanCheckpoint(msgEl, checkpointEl, checkpointRect) {
    if (!msgEl || msgEl === checkpointEl) return false;
    const rect = msgEl.getBoundingClientRect();
    // 留一點誤差容忍（0.5px），避免同一列元素因浮點數計算誤差被誤判。
    return rect.top > checkpointRect.top + 0.5;
}

// -----------------------------------------------------------------------------
// 主流程
// -----------------------------------------------------------------------------
// options.signal：AbortSignal，外部（跨對話批次控制器）用來中止整個流程。
//                 每點完一個按鈕、每次捲動前後都會檢查，中止後最多只有
//                 「正在等待完成的那一個」會繼續跑完，不會再開始下一個。
// options.onProgress({ queued, completed }：即時進度回報，供 UI 顯示。
// options.checkpointEl：使用者在畫面上勾選的起始訊息 DOM 元素（見
//                 tgdl-main.js 的起始勾選框）。有傳且目前仍在畫面上
//                 （isConnected）的話，會先把「比它更新」的按鈕直接標記
//                 為略過，確保這次 harvest 只從勾選點開始往舊訊息方向
//                 抓，不會誤抓使用者刻意跳過的新訊息。之後透過往上捲動
//                 載入的訊息位置一定更舊，不需要重複套用這個過濾。
//                 沒傳、或元素已經不在畫面上（例如虛擬滾動回收），視同
//                 沒有起始點限制，維持原本「這個對話全部抓」的行為。
//
// 回傳 Promise<{ queued, completed, reachedTop, aborted }>
export function harvestCurrentChat({ signal, onProgress, checkpointEl } = {}) {
    return new Promise(async (resolve) => {
        const scrollContainer = findScrollContainer();
        if (!scrollContainer) {
            resolve({ queued: 0, completed: 0, reachedTop: false, error: '找不到訊息捲動容器（請檢查 findScrollContainer 的 selector）' });
            return;
        }

        const triedButtons = new WeakSet();

        // 起始點過濾：只做這一次。把目前畫面上「比勾選點更新」的按鈕直接
        // 加進 triedButtons（視同已處理但不下載），後續
        // collectSortedUntriedButtons 自然就找不到它們，等於跳過。
        if (checkpointEl && checkpointEl.isConnected) {
            const checkpointRect = checkpointEl.getBoundingClientRect();
            const allButtons = scrollContainer.querySelectorAll('.tg-dl-msg-btn');
            allButtons.forEach(btn => {
                const msgEl = btn.closest('.message, .bubble, .message-container');
                if (isNewerThanCheckpoint(msgEl, checkpointEl, checkpointRect)) {
                    triedButtons.add(btn);
                }
            });
        }
        let queued = 0;
        let completed = 0;
        const report = () => { if (onProgress) { try { onProgress({ queued, completed }); } catch (e) {} } };

        let stableRounds = 0;
        let lastScrollHeight = -1;
        let reachedTop = false;
        let aborted = false;

        for (let round = 0; round < MAX_SCROLL_ROUNDS; round++) {
            if (signal && signal.aborted) { aborted = true; break; }

            // 【一次一個，嚴格序列化】先把畫面上目前所有「還沒點過」的
            // 按鈕依照畫面座標排序（由下往上＝由新到舊）一次讀取排序完，
            // 才開始逐一點擊；點擊過程中不重新量測座標——getBoundingClientRect
            // 會強制觸發版面重算，每點一個就重讀一次在訊息量大時會很卡。
            // 這一輪點擊當中如果有新按鈕冒出來（例如捲動剛好補上新內容），
            // 留到下一輪 for 迴圈開頭、或到頂前的補查（leftover）階段自然
            // 會抓到，不會漏掉，只是會晚一點點被處理，不影響最終完整性。
            // 每點一個都完整等它結束，絕不會在還有一個在跑的時候就去點
            // 下一個或去捲動。
            const sortedButtons = collectSortedUntriedButtons(scrollContainer, triedButtons);
            for (const btn of sortedButtons) {
                if (signal && signal.aborted) { aborted = true; break; }
                if (triedButtons.has(btn)) continue; // 保險：理論上不會發生
                triedButtons.add(btn);
                queued++;
                report();
                btn.click();
                await waitForButtonSettled(btn, signal);
                completed++;
                report();
                if (signal && signal.aborted) { aborted = true; break; }
            }
            if (aborted) break;

            // 往上捲（往更舊的訊息方向）。Telegram 偵測到捲到頂部附近會自動
            // 觸發載入更舊訊息，不需要我們手動呼叫任何 API。
            scrollContainer.scrollTop = 0;
            await sleep(SCROLL_WAIT_MS);

            const newScrollHeight = scrollContainer.scrollHeight;
            if (newScrollHeight === lastScrollHeight) {
                stableRounds++;
                if (stableRounds >= STABLE_ROUNDS_TO_CONFIRM_TOP) {
                    // 到頂前再檢查一次是否有漏點的按鈕（可能剛好在這個空窗期
                    // 才被 main.js 的 MutationObserver 補上）。
                    const leftoverButtons = collectSortedUntriedButtons(scrollContainer, triedButtons);
                    for (const leftover of leftoverButtons) {
                        if (signal && signal.aborted) { aborted = true; break; }
                        triedButtons.add(leftover);
                        queued++;
                        report();
                        leftover.click();
                        await waitForButtonSettled(leftover, signal);
                        completed++;
                        report();
                    }
                    reachedTop = true;
                    break;
                }
            } else {
                stableRounds = 0;
            }
            lastScrollHeight = newScrollHeight;
        }

        resolve({ queued, completed, reachedTop, aborted });
    });
}
