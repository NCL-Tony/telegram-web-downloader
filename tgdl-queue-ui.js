// -----------------------------------------------------------------------------
// tgdl-queue-ui.js — 右側下載排程面板 + 佇列處理（實際存檔到磁碟）
// -----------------------------------------------------------------------------
// 這裡負責使用者看得到的部分：右側可拖曳調寬的排程面板，以及把記憶體裡的
// Blob 實際轉成檔案存到磁碟（用 <a download> 觸發瀏覽器下載，不需要額外
// 的 chrome.downloads 權限）。
//
// addDownloadTask() / addDownloadTaskMulti() 是外部（擷取流程）用來「排入
// 一筆待下載任務」的入口，其餘 processQueue()/updateQueueUI() 都是內部
// 自動運作的佇列引擎，一次只處理一筆，避免大量並行下載卡住瀏覽器。
// -----------------------------------------------------------------------------

import { MAX_QUEUE, MIN_SIZE_THRESHOLD, downloadQueue, getIsDownloading, setIsDownloading, formatBytes, abortTaskController, onBatchStateChange, batchState, namingConfig, setNamingPrefix, buildDownloadFilename } from './tgdl-state.js';

// ========================================================================
// UI 構建：右側下載排程面板
// ========================================================================
export function buildSidebar() {
    if (document.getElementById('tg-dl-sidebar')) return;

    const sidebar = document.createElement('div');
    sidebar.id = 'tg-dl-sidebar';
    sidebar.innerHTML = `
        <div id="tg-dl-resizer"></div>
        <div id="tg-dl-naming-panel">
            <label for="tg-dl-naming-input">檔名前綴（留空預設 Download）</label>
            <input id="tg-dl-naming-input" type="text" placeholder="Download" maxlength="40" />
        </div>
        <div id="tg-dl-batch-panel">
            <div id="tg-dl-batch-status">批次下載：尚未開始</div>
            <div id="tg-dl-batch-controls">
                <button id="tg-dl-batch-start-btn" onclick="tgdlStartBatch()">▶️ 從目前對話開始批次下載</button>
                <button id="tg-dl-batch-stop-btn" onclick="tgdlStopBatch()" style="display:none;">⏹️ 停止批次</button>
            </div>
        </div>
        <div id="tg-dl-notice">
            <div id="tg-dl-notice-title">Before batch download:</div>
            <ul>
                <li>✓ Check the small box next to the message you want to start from — download goes from there upward to older messages.</li>
                <li>✓ Only one checkpoint at a time — checking a new one clears the previous.</li>
                <li>✗ Don't click or scroll manually once download starts.</li>
                <li>✗ Don't switch tabs or cover this window.</li>
                <li>✗ Keep the browser in the foreground, not minimized.</li>
                <li>✗ Turn off sound / mute this tab.</li>
                <li>✗ Don't let your computer sleep or lock the screen.</li>
                <li>✗ Keep your network connection stable.</li>
                <li>Wait for the "done" status above before closing or touching anything.</li>
            </ul>
            <div id="tg-dl-notice-scroll-hint">▾ scroll to see more ▾</div>
        </div>
        <div id="tg-dl-sidebar-header">
            <span>⬇️ TG Web Fetcher 排程 (上限 ${MAX_QUEUE})</span>
            <span id="tg-dl-count">0 / ${MAX_QUEUE}</span>
        </div>
        <div id="tg-dl-queue-container"></div>
    `;
    document.body.appendChild(sidebar);

    // 檔名前綴輸入框：即時同步進 namingConfig，不需要按什麼「確定」，
    // 下一個新排入的下載任務就會用上最新輸入的值。故意不做任何持久化
    // （不寫 localStorage/chrome.storage）——重新整理頁面後前綴會重置為
    // 空字串（→ 用預設值 Download），維持這個檔案「不碰瀏覽器儲存」的
    // 一貫原則，避免在使用者的 Telegram 分頁裡留下額外的儲存痕跡。
    const namingInput = sidebar.querySelector('#tg-dl-naming-input');
    namingInput.value = namingConfig.prefix;
    namingInput.addEventListener('input', () => setNamingPrefix(namingInput.value));

    // 訂閱批次狀態變化，即時更新面板文字/按鈕顯示。真正的 start/stop 邏輯
    // 由 tgdl-main.js 透過 window.tgdlStartBatch/tgdlStopBatch 注入（見該
    // 檔說明），這裡只負責畫面，避免 queue-ui ↔ batch-controller ↔
    // chat-harvester ↔ capture-flow ↔ queue-ui 這種不必要的模組互相 import。
    onBatchStateChange(renderBatchPanel);
    renderBatchPanel(batchState);

    const initialWidth = 350;
    document.body.style.marginRight = initialWidth + 'px';
    document.body.style.boxSizing = 'border-box';

    const resizer = sidebar.querySelector('#tg-dl-resizer');
    let isResizing = false;
    let startX = 0;
    let startWidth = 0;

    resizer.addEventListener('mousedown', (e) => {
        isResizing = true;
        startX = e.clientX;
        startWidth = sidebar.offsetWidth;
        resizer.classList.add('resizing');
        document.body.style.userSelect = 'none';
    });

    document.addEventListener('mousemove', (e) => {
        if (!isResizing) return;
        const newWidth = Math.max(220, Math.min(750, startWidth + (startX - e.clientX)));
        sidebar.style.width = newWidth + 'px';
        document.body.style.marginRight = newWidth + 'px';
    });

    document.addEventListener('mouseup', () => {
        if (isResizing) {
            isResizing = false;
            resizer.classList.remove('resizing');
            document.body.style.userSelect = '';
        }
    });
}

// ========================================================================
// 【新增：跨對話批次下載面板】
// ========================================================================
function renderBatchPanel(state) {
    const statusEl = document.getElementById('tg-dl-batch-status');
    const startBtn = document.getElementById('tg-dl-batch-start-btn');
    const stopBtn = document.getElementById('tg-dl-batch-stop-btn');
    if (!statusEl || !startBtn || !stopBtn) return;

    if (state.status === 'running') {
        startBtn.style.display = 'none';
        stopBtn.style.display = '';
        const phaseLabel = state.phase === 'switching' ? '切換對話中' : '擷取中';
        statusEl.innerText =
            `第 ${state.chatIndex} 個對話：${state.chatName || ''}\n` +
            `${phaseLabel}｜已排入 ${state.queued}，完成 ${state.completed}`;
    } else {
        startBtn.style.display = '';
        stopBtn.style.display = 'none';
        if (state.phase === 'done') {
            statusEl.innerText = `批次已結束：${state.stopReason || '完成'}（共處理 ${state.chatIndex} 個對話）`;
        } else {
            statusEl.innerText = '批次下載：尚未開始';
        }
    }
}

// ========================================================================
// 排程器邏輯與更新
// ========================================================================
export function updateQueueUI() {
    const container = document.getElementById('tg-dl-queue-container');
    if (!container) return;

    document.getElementById('tg-dl-count').innerText = `${downloadQueue.length} / ${MAX_QUEUE}`;
    container.innerHTML = '';

    downloadQueue.forEach(task => {
        const item = document.createElement('div');
        item.className = `dl-item ${task.status}`;
        item.id = `task-${task.id}`;

        let stopBtnHtml = (task.status === 'active' || task.status === 'pending' || task.status === 'downloading')
            ? `<button class="dl-stop-btn" onclick="abortTask('${task.id}')">停止</button>`
            : '';

        // 「下載中」（進度中任務）跟「記憶體直出」（Blob 已完整、只是還沒
        // 觸發瀏覽器存檔）是兩種不同階段，文字分開顯示，使用者才看得出來
        // 目前卡在哪一步。
        const stageLabel = task.status === 'downloading' ? '下載中' : '記憶體直出';

        item.innerHTML = `
            <div class="dl-info">
                <span class="dl-title" title="${task.filename}">${task.filename}</span>
                ${stopBtnHtml}
            </div>
            <div class="dl-progress-bg">
                <div class="dl-progress-bar" style="width: ${task.progress}%"></div>
            </div>
            <div class="dl-stats">
                <span>${task.progress.toFixed(1)}% | ${stageLabel}</span>
                <span>${task.loadedSize} / ${task.totalSize}</span>
            </div>
            ${task.status === 'error' ? `<div class="dl-error-text">${task.errorMsg || '處理失敗'}</div>` : ''}
        `;
        container.appendChild(item);
    });
}

window.abortTask = function(taskId) {
    const task = downloadQueue.find(t => t.id === taskId);
    if (!task) return;
    const wasActive = task.status === 'active';
    task.status = 'error';
    task.errorMsg = '使用者手動停止';
    updateQueueUI();

    abortTaskController(taskId);

    if (wasActive) {
        setIsDownloading(false);
        processQueue();
    }
};

export function processQueue() {
    if (getIsDownloading()) return;

    const nextTask = downloadQueue.find(t => t.status === 'pending');
    if (!nextTask) return;

    setIsDownloading(true);
    nextTask.status = 'active';
    updateQueueUI();

    setTimeout(() => {
        try {
            if (nextTask.blob) {
                if (nextTask.blob.size < MIN_SIZE_THRESHOLD) {
                    nextTask.status = 'error';
                    nextTask.errorMsg = `檔案過小 (${formatBytes(nextTask.blob.size)})，疑似抓到頭像`;
                } else {
                    const a = document.createElement('a');
                    a.href = window.URL.createObjectURL(nextTask.blob);
                    a.download = nextTask.filename;
                    a.click();

                    nextTask.status = 'done';
                    nextTask.progress = 100;
                    nextTask.loadedSize = formatBytes(nextTask.blob.size);
                    nextTask.totalSize = formatBytes(nextTask.blob.size);
                }
            } else {
                nextTask.status = 'error';
                nextTask.errorMsg = nextTask.errorMsg || '記憶體數據異常，無法轉存檔案。';
            }
        } catch (err) {
            nextTask.status = 'error';
            nextTask.errorMsg = '存檔時發生例外: ' + (err && err.message ? err.message : String(err));
            console.error('[TG-DL] processQueue 例外:', err);
        } finally {
            setIsDownloading(false);
            updateQueueUI();
            processQueue();
        }
    }, 300);
}

// ========================================================================
// 【新增：進度中任務】
// ========================================================================

export function createPendingTask(label) {
    const taskId = Date.now().toString() + '_' + Math.random().toString(36).slice(2, 6);
    downloadQueue.push({
        id: taskId,
        blob: null,
        filename: `TG_${taskId}${label ? '_' + label : ''} (下載中...)`,
        status: 'downloading',
        progress: 0,
        loadedSize: '0 B',
        totalSize: '計算中'
    });
    updateQueueUI();
    return taskId;
}

export function updateTaskProgress(taskId, percent, loadedLabel, totalLabel) {
    const task = downloadQueue.find(t => t.id === taskId);
    if (!task || task.status !== 'downloading') return;
    if (typeof percent === 'number' && isFinite(percent)) {
        task.progress = Math.max(0, Math.min(99, percent));
    }
    if (loadedLabel !== undefined) task.loadedSize = loadedLabel;
    if (totalLabel !== undefined) task.totalSize = totalLabel;
    updateQueueUI();
}

export function finalizeTaskSuccess(taskId, blob, ext) {
    const task = downloadQueue.find(t => t.id === taskId);
    if (!task) {
        addDownloadTask(blob, ext, true);
        return;
    }
    if (task.status === 'error') return;
    task.blob = blob;
    task.filename = buildDownloadFilename(ext);
    task.status = 'pending';
    task.progress = 100;
    task.loadedSize = formatBytes(blob.size);
    task.totalSize = formatBytes(blob.size);
    updateQueueUI();
    processQueue();
}

export function finalizeTaskError(taskId, errorMsg) {
    const task = downloadQueue.find(t => t.id === taskId);
    if (!task) {
        addDownloadTask(null, 'mp4', false, errorMsg);
        return;
    }
    if (task.status === 'error') return;
    task.status = 'error';
    task.errorMsg = errorMsg || '下載失敗';
    updateQueueUI();
    processQueue();
}

export function discardPendingTask(taskId) {
    const idx = downloadQueue.findIndex(t => t.id === taskId);
    if (idx === -1) return;
    if (downloadQueue[idx].status !== 'downloading') return;
    downloadQueue.splice(idx, 1);
    updateQueueUI();
}

export function addDownloadTask(blob, ext, isSuccess, errorMsg, extraBlob, extraExt) {
    const taskId = Date.now().toString() + '_' + Math.random().toString(36).slice(2, 6);
    if (isSuccess && blob) {
        downloadQueue.push({
            id: taskId,
            blob: blob,
            filename: buildDownloadFilename(ext),
            status: 'pending',
            progress: 0,
            loadedSize: '處理中',
            totalSize: '計算中'
        });
        if (extraBlob) {
            downloadQueue.push({
                id: taskId + '_a',
                blob: extraBlob,
                filename: buildDownloadFilename(extraExt || 'm4a', 'audio'),
                status: 'pending',
                progress: 0,
                loadedSize: '處理中',
                totalSize: '計算中'
            });
        }
    } else {
        downloadQueue.push({
            id: taskId,
            blob: null,
            filename: `TG_${taskId}_失敗.${ext}`,
            status: 'error',
            progress: 0,
            loadedSize: '0 B',
            totalSize: '0 B',
            errorMsg: errorMsg || '等待超時 (15秒)，檔案過大未載入完畢或無法解密。'
        });
    }
    updateQueueUI();
    processQueue();
}

export function addDownloadTaskMulti(parts, fallbackErrorMsg) {
    const validParts = (parts || []).filter(p => p.blob && p.blob.size > 0);
    const groupId = Date.now().toString() + '_' + Math.random().toString(36).slice(2, 6);

    if (validParts.length === 0) {
        downloadQueue.push({
            id: groupId,
            blob: null,
            filename: `TG_${groupId}_失敗.mp4`,
            status: 'error',
            progress: 0,
            loadedSize: '0 B',
            totalSize: '0 B',
            errorMsg: fallbackErrorMsg || '強制緩衝後仍找不到對應的媒體資料'
        });
    } else {
        validParts.forEach((p, idx) => {
            downloadQueue.push({
                id: `${groupId}_${idx}`,
                blob: p.blob,
                filename: buildDownloadFilename(p.ext, p.label),
                status: 'pending',
                progress: 0,
                loadedSize: '處理中',
                totalSize: '計算中'
            });
        });
    }

    updateQueueUI();
    processQueue();
}