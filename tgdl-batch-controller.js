// -----------------------------------------------------------------------------
// tgdl-batch-controller.js — 跨對話批次協調層
// -----------------------------------------------------------------------------
// 職責：從目前開啟的對話開始，一個接一個切換到「下一個」對話（由
// goToNextChat 決定方向與順序），每切到一個新對話就呼叫
// tgdl-chat-harvester.js 把該對話捲到底、抓完所有媒體，抓完才切下一個。
//
// 這層完全不理解「怎麼找媒體」「怎麼組檔」這些細節——它只認得
// harvestCurrentChat() 回傳的 { queued, completed, reachedTop } 這個
// 交付物，符合「批次層只等信號、不插手內部邏輯」的解耦原則。
//
// 狀態機：
//   idle → running → (harvest 一個對話 → 切下一個對話 → harvest 下一個…) → done
//                  ↘ stopped（使用者按停止 / 找不到下一個對話 / 逾時）
// -----------------------------------------------------------------------------

import { sleep, setBatchStatus, setBatchProgress, resetBatchProgress, getHarvestCheckpointEl, clearHarvestCheckpointEl } from './tgdl-state.js';
import { harvestCurrentChat } from './tgdl-chat-harvester.js';
import { clearClickQueue } from './tgdl-capture-flow.js';

let controller = null; // 整個批次流程共用一個 AbortController

export function isBatchRunning() {
    return !!controller && !controller.signal.aborted;
}

// 【修正：真正讓「停止」立即生效】
// 光是 abort() 只能讓 harvestCurrentChat / goToNextChat 內部「還沒開始
// 的下一步」不要再繼續，但 tgdl-capture-flow.js 自己的 clickQueue 是
// 完全獨立的佇列，就算這裡喊停，裡面已經排隊的項目本來還是會照跑。
// 現在改成 harvester 一次只點一個按鈕、點完才點下一個，clickQueue 裡
// 正常情況下最多只有 1 筆，但保險起見，停止時還是明確呼叫
// clearClickQueue() 把它清空——「正在處理中的那一筆」沒辦法從中間中斷
// （capture-flow.js 目前只有影片下載才有做到中途可中止），但至少不會
// 再有第二筆、第三筆接著自動跑下去。
export function stopBatchDownload() {
    if (controller) controller.abort();
    clearClickQueue();
}

// options.onUpdate(progressObject)：每次狀態變化（換對話、harvest 進度）
// 都會呼叫一次，供 UI（tgdl-queue-ui.js 的批次面板）即時更新畫面。
export async function startBatchDownload({ onUpdate } = {}) {
    if (isBatchRunning()) return;
    controller = new AbortController();
    const signal = controller.signal;

    resetBatchProgress();
    setBatchStatus('running');

    // 【新增：起始勾選點】只在「使用者按下批次下載當下開著的那個對話」
    // （也就是接下來 while 迴圈第一輪）套用，之後切到的每個對話都是全新
    // 的對話，理應從頭（最新訊息）開始往上抓到底，不應該沿用同一個起始
    // 點限制。只讀取一次存進區域變數，不會因為使用者後續又去勾別的
    // 訊息而中途改變這次批次的行為。
    const initialCheckpointEl = getHarvestCheckpointEl();

    // 用「對話項目自己的 href 裡的 # 片段」當作識別碼（跟 location.hash
    // 是同一套格式，例如 "#-1234567890"），比對整個 href 字串更準確，
    // 因為 href 是完整網址（含 origin），只有 hash 片段才是真正代表
    // 「哪一個對話」的部分。
    const visitedChatKeys = new Set();
    // 把批次開始前「目前已經打開的這個對話」也算進已處理名單，避免
    // goToNextChat 一開始就把它自己當成「下一個」重複點一次。
    if (location.hash) visitedChatKeys.add(location.hash);

    let chatIndex = 0;
    let stopReason = null;

    while (!signal.aborted) {
        chatIndex++;
        const chatName = getCurrentChatName();
        setBatchProgress({ chatIndex, chatName, phase: 'harvesting', queued: 0, completed: 0 });
        if (onUpdate) onUpdate({ chatIndex, chatName, phase: 'harvesting' });

        const result = await harvestCurrentChat({
            signal,
            // 只有第一個對話（chatIndex === 1）套用起始勾選點，其餘對話
            // 一律傳 null，維持原本「整個對話都抓」的行為。
            checkpointEl: chatIndex === 1 ? initialCheckpointEl : null,
            onProgress: (p) => {
                setBatchProgress({ chatIndex, chatName, phase: 'harvesting', ...p });
                if (onUpdate) onUpdate({ chatIndex, chatName, phase: 'harvesting', ...p });
            }
        });

        if (result.error) {
            stopReason = result.error;
            break;
        }
        if (signal.aborted || result.aborted) {
            stopReason = '使用者手動停止';
            break;
        }

        setBatchProgress({ chatIndex, chatName, phase: 'switching', ...result });
        if (onUpdate) onUpdate({ chatIndex, chatName, phase: 'switching', ...result });

        const moved = await goToNextChat(visitedChatKeys, signal);
        if (!moved) {
            stopReason = '已經沒有下一個對話可以切換（或找不到對話列表）';
            break;
        }

        // 【新增防呆】切換完之後，如果 location.hash 是空的（代表目前沒有
        // 任何對話被選中，例如被踢回「所有對話」列表畫面），代表發生了
        // 非預期的狀況——可能是點錯東西、也可能是 Telegram 本身有什麼
        // 反應。這種未知狀態下繼續盲目跑下去風險很高（前一次測試就是在
        // 類似狀況下一路暴衝跑掉十幾個對話），改成直接停止整個批次，讓
        // 使用者確認畫面狀況後再手動重新開始，比「假裝沒事繼續跑」安全。
        if (!location.hash) {
            stopReason = '切換對話後偵測到目前沒有任何對話被選中（可能被意外導覽離開），已自動停止，請確認畫面狀態後手動重新開始';
            break;
        }
    }

    // 這次批次已經用過起始勾選點（不管有沒有真的傳進去、或根本沒勾選都
    // 一樣），清掉避免下次使用者忘記重新勾選、卻誤用上一次的舊起始點。
    clearHarvestCheckpointEl();

    setBatchStatus('idle');
    setBatchProgress({ phase: 'done', stopReason });
    controller = null;
    if (onUpdate) onUpdate({ phase: 'done', stopReason });
    return { stopReason };
}

// -----------------------------------------------------------------------------
// 以下三個函式的 selector 已透過 devtools 實測確認：
//   - 左側對話列表捲動容器：.folders-scrollable
//   - 單一對話項目：a.chatlist-chat
//   - 目前開啟中對話：location.hash 會即時反映目前對話（例如群組/頻道是
//     "#-2127408050" 這種數字型 id，有公開用戶名的對話則是 "#@xxx"），
//     切換對話後這個值一定會變，比任何 class 判斷都可靠，也不用擔心
//     Telegram 改版把 active/selected 這類 class 名稱換掉。
// -----------------------------------------------------------------------------

function getChatListContainer() {
    const candidates = ['.folders-scrollable', '.chatlist-container .scrollable', '.chatlist'];
    for (const sel of candidates) {
        const el = document.querySelector(sel);
        if (el) return el;
    }
    return null;
}

function getChatListItems() {
    const container = getChatListContainer();
    if (!container) return [];
    return Array.from(container.querySelectorAll('a.chatlist-chat'));
}

function getCurrentChatName() {
    // 目前沒有實測確認訊息標題的 selector，這裡純粹拿來給批次面板顯示
    // 用，抓不到就直接顯示 hash，不影響批次流程本身的正確性。
    const titleEl = document.querySelector('.sidebar-header .peer-title, .chat-info .peer-title, .sidebar-header .user-title');
    return (titleEl && titleEl.textContent.trim()) || location.hash || '未知對話';
}

// 點擊「下一個對話」項目後，等 location.hash 真的變化（代表 Telegram
// 已經切換過去），而不是寫死等固定秒數——固定秒數在網路慢或訊息很多
// 的對話時可能不夠，訊息還沒開始載入 harvestCurrentChat 就啟動了；
// 網路快的時候又白白多等。逾時保底 8 秒，避免點擊後 Telegram 沒反應
// 導致整個批次卡死。
function waitForHashChange(previousHash, timeoutMs = 8000) {
    return new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
            if (location.hash !== previousHash) { resolve(true); return; }
            if (Date.now() - start > timeoutMs) { resolve(false); return; }
            setTimeout(check, 150);
        };
        check();
    });
}

// 從一個對話項目 <a> 的 href 中取出 "#..." 片段，跟 location.hash 用
// 同一套格式比對。href 是完整網址（含 origin），只有 hash 片段才是真正
// 代表「哪一個對話」的部分，直接比對整串 href 容易因為 origin/path 的
// 些微差異而誤判成不同對話。
function keyOfChatItem(el) {
    const href = el.href || '';
    const hashIdx = href.indexOf('#');
    if (hashIdx !== -1) return href.slice(hashIdx);
    return (el.textContent || '').trim(); // 保底：抓不到 href 就退回文字本身
}

// 切到「下一個（較舊）」對話。
// 【方向再修正】上一版依照口頭描述改成「往上捲＝更舊」，但實測結果顯示
// 反了：從列表偏下方（倒數幾個）的對話開始批次，卻一路往列表上方（較新
// 的方向）跑。這裡改回最初、也是一般 Telegram 的直覺順序：清單第一筆
// （最上面）最新，越下面越舊；尋找順序改回「從陣列前面往後找」，需要
// 載入更多對話項目時往下捲（scrollTop = scrollHeight）。
// 一樣是靠 visitedChatKeys 判斷「這個對話有沒有處理過」，不追蹤位置，
// 所以就算列表順序中途變動也不會錯亂。
function findFirstUnvisited(items, visitedChatKeys) {
    for (let i = 0; i < items.length; i++) {
        if (!visitedChatKeys.has(keyOfChatItem(items[i]))) return items[i];
    }
    return null;
}

async function goToNextChat(visitedChatKeys, signal) {
    const listContainer = getChatListContainer();
    if (!listContainer) return false;

    let items = getChatListItems();
    let nextItem = findFirstUnvisited(items, visitedChatKeys);

    // 目前畫面上渲染出來的對話全部都處理過了：把對話列表往下捲，讓
    // Telegram 載入更多（更舊的）對話項目後再重新找一次（虛擬滾動列表，
    // 捲到底才會補渲染更舊的對話）。
    let scrollAttempts = 0;
    while (!nextItem && scrollAttempts < 20) {
        if (signal && signal.aborted) return false;
        const beforeHeight = listContainer.scrollHeight;
        listContainer.scrollTop = listContainer.scrollHeight;
        await sleep(600);
        scrollAttempts++;
        if (listContainer.scrollHeight === beforeHeight) break; // 捲不動了，列表已經到底（沒有更舊的了）
        items = getChatListItems();
        nextItem = findFirstUnvisited(items, visitedChatKeys);
    }

    if (!nextItem) return false; // 真的沒有下一個了

    visitedChatKeys.add(keyOfChatItem(nextItem));

    const hashBeforeClick = location.hash;
    nextItem.click();
    const changed = await waitForHashChange(hashBeforeClick);
    if (!changed) return false; // 點了但 Telegram 沒有反應（例如項目已經失效），視為批次結束

    // hash 變化只代表「開始切換」，畫面上訊息列表實際渲染出來還需要一點
    // 時間，這裡固定緩衝一下再讓 harvestCurrentChat 開始找 .bubbles-scrollable，
    // 避免切換瞬間容器還是空的、第一輪 scanAndQueue() 抓了個寂寞。
    await sleep(900);
    return true;
}
