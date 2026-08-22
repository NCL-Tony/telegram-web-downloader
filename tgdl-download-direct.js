// -----------------------------------------------------------------------------
// tgdl-download-direct.js — 下載核心：強制緩衝 + 分塊補完直接下載 + 組檔
// -----------------------------------------------------------------------------
// 這是「怎麼把影片位元組真正抓下來」的核心邏輯，目前有兩種互補的下載方式：
//
//   方式一【強制緩衝 forceFullBuffer】：
//     對還在用 MSE（MediaSource + SourceBuffer）播放的影片，透過程式逼
//     video 元素逐段跳轉播放進度，觸發瀏覽器自己不斷 appendBuffer，我們
//     就能在旁邊把每一塊都攔下來存好（實際攔截邏輯在 tgdl-intercept-mse.js，
//     這裡只負責「逼它動」）。
//
//   方式二【直接完整下載 fetchFullFileDirectByUrl / fetchFullFileDirect】：
//     Telegram 的串流端點其實是標準的 HTTP Range 端點，只要拿得到網址
//     （docId/dcId/size 或完整 URL），就可以完全不碰 video/MSE，直接對
//     端點發 Range 請求把整份檔案要下來，乾淨、不會有 MSE 清空重取的
//     副作用。這裡還處理了一個關鍵眉角：/stream/ 端點不管 Range 要多大，
//     伺服器固定只回一塊（實測 1MB 或 2MB），所以需要「分塊補完」——用
//     第一塊實際拿到的大小當作固定塊大小，開多條並行連線繼續要，直到
//     補滿整個檔案。
//
// buildBlobsFromCapture() 則是把 forceFullBuffer 攔到的切片（或方式二
// 直接下載到的完整 Blob）組成最終可下載的檔案，並處理「中途換過 codec」
// 時要切成好幾段輸出、不能硬串接的情況。
// -----------------------------------------------------------------------------

import { MIN_SIZE_THRESHOLD, formatBytes, sleep, MAX_CONCURRENT_CHUNKS, CHUNK_RETRY_LIMIT, CHUNK_RETRY_DELAY_MS, isAllowedTelegramHost } from './tgdl-state.js';
import { originalFetch } from './tgdl-intercept-network.js';

// ============================================================================
// 強制完整緩衝：逐段跳轉播放進度，逼迫播放器把整部影片的切片送出
// ============================================================================
function waitForSeeked(video, timeout = 2500) {
    return new Promise(resolve => {
        let done = false;
        const handler = () => {
            if (done) return;
            done = true;
            video.removeEventListener('seeked', handler);
            resolve();
        };
        video.addEventListener('seeked', handler);
        setTimeout(() => {
            if (done) return;
            done = true;
            video.removeEventListener('seeked', handler);
            resolve(); // 保底逾時，避免卡死
        }, timeout);
    });
}

export function isFullyBuffered(video) {
    if (!video || !video.duration || !isFinite(video.duration)) return false;
    if (!video.buffered || video.buffered.length === 0) return false;
    const bufferedEnd = video.buffered.end(video.buffered.length - 1);
    return bufferedEnd >= video.duration - 0.35;
}

// 【新增 signal 參數】使用者按下停止時，abortTask() 會呼叫這個 signal
// 對應的 controller.abort()，這裡每輪迴圈開頭都檢查一次 signal.aborted，
// 一旦被中止就立刻跳出迴圈（不再繼續跳轉、不再等 waitForSeeked/sleep），
// 讓「停止」的反應時間縮短到最多一輪（最壞情況約 2.5 秒逾時 + 200ms）。
export async function forceFullBuffer(video, onProgress, signal) {
    if (!video || !video.duration || !isFinite(video.duration)) return false;
    if (isFullyBuffered(video)) return true;
    if (signal && signal.aborted) return false;

    const duration = video.duration;
    const originalTime = video.currentTime;
    const wasMuted = video.muted;
    video.muted = true;

    const segments = Math.min(60, Math.max(8, Math.ceil(duration / 5)));
    let aborted = false;

    for (let i = 1; i <= segments; i++) {
        if (signal && signal.aborted) { aborted = true; break; }
        if (isFullyBuffered(video)) break;
        if (video.isConnected === false) break; // 影片元素已被移除（例如彈窗被關），中止避免拋錯
        const t = Math.min((duration * i) / segments, duration - 0.2);
        video.currentTime = t;
        // 【改動】改傳數字百分比（0~100），不再是中文字串，呼叫端可以
        // 直接拿去更新任務進度條，不用自己 parseInt 字串。
        if (onProgress) onProgress(Math.round((i / segments) * 100));
        await waitForSeeked(video);
        await sleep(200);
    }

    if (!aborted && video.isConnected !== false) {
        video.currentTime = Math.max(duration - 0.2, 0);
        await waitForSeeked(video);
        await sleep(300);
        video.currentTime = originalTime;
        video.muted = wasMuted;
    }

    if (aborted) return false;
    return isFullyBuffered(video);
}

// 保留自原版：目前流程用不到，但留著以防之後要改用「等 updateend」的方式
// 取代逐段 seek（原版就是定義了但沒呼叫，這裡原樣保留，不刪除既有邏輯）。
function waitForUpdateEnd(sb, timeout = 4000) {
    return new Promise(resolve => {
        if (!sb.updating) { resolve(); return; }
        let done = false;
        const handler = () => {
            if (done) return;
            done = true;
            sb.removeEventListener('updateend', handler);
            sb.removeEventListener('error', handler);
            resolve();
        };
        sb.addEventListener('updateend', handler);
        sb.addEventListener('error', handler);
        setTimeout(() => {
            if (done) return;
            done = true;
            sb.removeEventListener('updateend', handler);
            sb.removeEventListener('error', handler);
            resolve(); // 保底逾時，避免卡死
        }, timeout);
    });
}

// 從 mime 字串裡挑出主要 codec 標籤（例如 avc1、av01、hev1、mp4a），
// 純粹用來幫輸出的檔名做標記，方便使用者辨認哪一段是哪種編碼。
function shortCodecLabel(mime) {
    if (!mime) return 'unknown';
    const m = mime.match(/codecs="?([^";]+)"?/i);
    if (!m) return 'unknown';
    const codecs = m[1].split(',').map(s => s.trim());
    const primary = codecs.find(c => /^(avc1|av01|hev1|hvc1|vp09|vp8|vp9)/i.test(c)) || codecs[0];
    return (primary || 'unknown').split('.')[0];
}

// ============================================================================
// 直接完整下載：對已知端點網址發 Range 請求，繞過 MSE / video 播放器
// ============================================================================

// 對單一個 byte range 發一次乾淨的 fetch（用 originalFetch，不觸發我們自己
// 掛的 fetch 攔截，避免重複記錄/污染記憶體快取）。回傳統一格式方便上層判斷。
//
// 【安全性：這是實際發出網路請求的最底層函式，hostname 白名單檢查放在這裡】
// 不管未來有多少個上層函式呼叫這裡，只要是透過這個函式發請求，就一定會
// 經過這道檢查，不依賴呼叫端有沒有自己先驗證過。
async function fetchOneRange(url, start, end, signal) {
    if (!isAllowedTelegramHost(url)) {
        console.warn(`🚫 [安全性] 拒絕對非白名單網域發送請求: ${url}`);
        return { ok: false, status: 'blocked_host' };
    }
    const headers = { 'Range': `bytes=${start}-${end}` };
    const resp = await originalFetch(url, { headers, signal });
    // 【redirect 防護】fetch 預設會自動跟隨 redirect；resp.url 是實際
    // 「最終落地」的網址（跟隨完所有 redirect 之後）。如果最終網址的
    // hostname 不在白名單裡（例如伺服器用 3xx 把請求導去攻擊者網域，且該
    // 網域主動開放 CORS 讓瀏覽器願意把回應內容交出來），這裡會攔下來、
    // 直接丟棄回應內容，不繼續讀取 body，避免資料被送到/取自非 Telegram
    // 網域。resp.redirected 為 true 時額外記錄一次 log，方便之後排查。
    if (resp.redirected) {
        console.warn(`⚠️ [安全性] 偵測到 redirect: ${url} → ${resp.url}`);
    }
    if (!isAllowedTelegramHost(resp.url || url)) {
        console.warn(`🚫 [安全性] 回應的最終網址不在白名單內，拒絕讀取內容: ${resp.url}`);
        return { ok: false, status: 'blocked_redirect' };
    }
    if (!resp.ok && resp.status !== 206) {
        return { ok: false, status: resp.status };
    }
    const buf = await resp.arrayBuffer();
    return {
        ok: true,
        status: resp.status,
        buf,
        contentRange: resp.headers.get('content-range'),
        contentLength: resp.headers.get('content-length'),
        contentType: resp.headers.get('content-type')
    };
}

// 對單一個 range 做「有重試」的請求：失敗（含 408 逾時）時，等一下再試，
// 最多試 CHUNK_RETRY_LIMIT 次，避免單次網路波動就讓整個大檔案下載失敗。
async function fetchOneRangeWithRetry(url, start, end, tag, idxLabel, signal) {
    let lastErr = null;
    for (let attempt = 1; attempt <= CHUNK_RETRY_LIMIT; attempt++) {
        try {
            const r = await fetchOneRange(url, start, end, signal);
            if (r.ok) return r;
            lastErr = `status=${r.status}`;
        } catch (err) {
            // 【新增】使用者按停止觸發的是 AbortError，這不是網路波動，
            // 重試也沒有意義（signal 已經永久 aborted），直接放棄、不再
            // 等待重試延遲，讓「停止」能立刻反應，不用多等
            // CHUNK_RETRY_LIMIT 次 x 延遲時間。
            if (err && err.name === 'AbortError') {
                return { ok: false, status: 'aborted' };
            }
            lastErr = err && err.message ? err.message : String(err);
        }
        if (signal && signal.aborted) {
            return { ok: false, status: 'aborted' };
        }
        if (attempt < CHUNK_RETRY_LIMIT) {
            console.warn(`🧪 [直接完整下載${tag ? '/' + tag : ''}] ${idxLabel} 第${attempt}次嘗試失敗（${lastErr}），${CHUNK_RETRY_DELAY_MS * attempt}ms 後重試...`);
            await sleep(CHUNK_RETRY_DELAY_MS * attempt);
        }
    }
    return { ok: false, status: lastErr };
}

// 【關鍵修正，對應 C/D 頻道的 /stream/ 端點】
// 從實測 log 發現：/hls_stream/ 端點（B 頻道，多畫質）你要求 Range 多大它
// 就乖乖一次吐多大；但 /stream/ 端點（C/D 頻道，單一畫質原生 <video>
// 播放用）不管 Range 標頭寫多少，**伺服器固定只回一塊、最多 1~2MB**，
// 多要沒用。
//
// 新做法：先照舊的方式要一次全部，如果一次就拿滿（像 hls_stream 那樣），
// 直接完工；如果只拿到一部分，就用「這次伺服器實際願意給的大小」當作
// 固定塊大小，帶有限並行度（同時最多 MAX_CONCURRENT_CHUNKS 條連線，見
// tgdl-state.js，預設降到 2 條以避免長片被 TG 判定異常回 408）繼續發
// 後續的 Range 請求，每塊失敗會重試幾次（CHUNK_RETRY_LIMIT），直到補滿
// 整個檔案，再依原始順序把所有分塊接成一個完整 Blob。
export async function fetchFullFileDirectByUrl(url, expectedSize, label, onProgress, signal) {
    const tag = label ? '/' + label : '';

    // 【安全性：hostname 白名單檢查，放在這個 export 的最開頭】
    // 這裡是所有外部呼叫端（目前是 tgdl-capture-flow.js，未來不管哪個
    // 模組）進來的共同入口，不管 url 最終是誰傳進來的，一律先檢查
    // hostname，不在白名單內直接拒絕、完全不發出任何請求。
    // 下面 fetchOneRange() 內部還有第二層一樣的檢查（見該函式註解），
    // 兩層檢查用的是同一個 isAllowedTelegramHost()/ALLOWED_TELEGRAM_HOSTS
    // （定義在 tgdl-state.js，全專案唯一來源），不會有規則不一致的問題，
    // 純粹是「入口先擋一次 + 最底層再擋一次」的縱深防禦。
    if (!isAllowedTelegramHost(url)) {
        console.warn(`🚫 [安全性] 拒絕對非白名單網域發送請求: ${url}`);
        return null;
    }

    console.log(`🧪 [直接完整下載${tag}] 嘗試繞過原生播放器攔截，直接完整抓取: ${url}，預期大小=${expectedSize}`);

    // 【新增】呼叫進來的當下就已經被中止（例如使用者在下載開始前一瞬間
    // 就按了停止），直接放棄，不要再發任何請求。
    if (signal && signal.aborted) return null;

    if (!expectedSize) {
        // 沒有已知總大小，無法做分塊補完，退回單次嘗試（維持舊行為）
        try {
            const resp = await originalFetch(url, { signal });
            // 【redirect 防護】同 fetchOneRange 的說明：resp.url 是跟隨
            // 完所有 redirect 之後的最終網址，不在白名單內就拒絕繼續讀取。
            if (resp.redirected) {
                console.warn(`⚠️ [安全性] 偵測到 redirect: ${url} → ${resp.url}`);
            }
            if (!isAllowedTelegramHost(resp.url || url)) {
                console.warn(`🚫 [安全性] 回應的最終網址不在白名單內，拒絕讀取內容: ${resp.url}`);
                return null;
            }
            console.log(`🧪 [直接完整下載${tag}] （無預期大小）回應 status=${resp.status} content-length=${resp.headers.get('content-length')}`);
            if (!resp.ok && resp.status !== 206) return null;
            const blob = await resp.blob();
            if (blob.size > MIN_SIZE_THRESHOLD && onProgress) onProgress(blob.size, blob.size);
            return blob.size > MIN_SIZE_THRESHOLD ? blob : null;
        } catch (err) {
            if (err && err.name === 'AbortError') {
                console.log(`🧪 [直接完整下載${tag}] 使用者已中止下載`);
            } else {
                console.warn(`🧪 [直接完整下載${tag}] fetch 失敗:`, err);
            }
            return null;
        }
    }

    try {
        const first = await fetchOneRange(url, 0, expectedSize - 1, signal);
        console.log(`🧪 [直接完整下載${tag}] 第1塊 回應 status=${first.status} content-length=${first.contentLength} content-range=${first.contentRange}`);
        if (!first.ok) {
            console.warn(`🧪 [直接完整下載${tag}] 回應狀態非 200/206，放棄，改用保底方式`);
            return null;
        }

        const chunks = [new Uint8Array(first.buf)];
        let received = first.buf.byteLength;
        if (onProgress) onProgress(received, expectedSize);

        if (received >= expectedSize) {
            console.log(`🧪 [直接完整下載${tag}] 一次到位，取得 blob 大小=${received}，✅ 完全吻合`);
            return new Blob(chunks, { type: first.contentType || 'video/mp4' });
        }

        // 伺服器實際願意給的單塊大小（例如 /stream/ 端點固定回 1048576），
        // 之後每一塊都照這個大小繼續要。
        const serverChunkSize = received;
        const remainingRanges = [];
        for (let start = received; start < expectedSize; start += serverChunkSize) {
            const end = Math.min(start + serverChunkSize - 1, expectedSize - 1);
            remainingRanges.push([start, end]);
        }

        console.log(`🧪 [直接完整下載${tag}] 偵測到伺服器把單次回應限制在 ${formatBytes(serverChunkSize)}（/stream/ 端點常見限制），改用逐塊補完模式，剩餘 ${remainingRanges.length} 塊，同時最多 ${MAX_CONCURRENT_CHUNKS} 條連線...`);

        const results = new Array(remainingRanges.length);
        let nextIdx = 0;
        let completedCount = 0;
        let receivedExtra = 0;
        let failed = false;
        let failReason = '';

        async function worker() {
            while (!failed) {
                // 【新增】每次要開始要下一塊之前先檢查是否已被中止，
                // 避免使用者按停止後，還有一整批 worker 各自繼續發出新的
                // Range 請求才慢慢被 AbortError 收掉。
                if (signal && signal.aborted) {
                    failed = true;
                    failReason = '使用者已中止下載';
                    return;
                }
                const myIdx = nextIdx++;
                if (myIdx >= remainingRanges.length) return;
                const [start, end] = remainingRanges[myIdx];
                const expectedLen = end - start + 1;
                const idxLabel = `第${myIdx + 2}塊 (bytes ${start}-${end})`;
                const r = await fetchOneRangeWithRetry(url, start, end, label, idxLabel, signal);
                if (!r.ok) {
                    failed = true;
                    failReason = r.status === 'aborted'
                        ? '使用者已中止下載'
                        : `${idxLabel} 重試 ${CHUNK_RETRY_LIMIT} 次後仍失敗，status=${r.status}`;
                    return;
                }
                // 若不是最後一塊，長度卻對不上預期的固定塊大小，代表伺服器行為
                // 跟第一塊測出來的不一樣，資料可能不連續，直接判定失敗比較安全，
                // 不要冒險拼出一支毀損的檔案。
                const isLastChunk = end === expectedSize - 1;
                if (!isLastChunk && r.buf.byteLength !== expectedLen) {
                    failed = true;
                    failReason = `${idxLabel} 實際拿到 ${r.buf.byteLength} bytes，跟預期的 ${expectedLen} bytes 不符`;
                    return;
                }
                results[myIdx] = new Uint8Array(r.buf);
                completedCount++;
                receivedExtra += r.buf.byteLength;
                if (onProgress) onProgress(received + receivedExtra, expectedSize);
                if (completedCount % 5 === 0 || completedCount === remainingRanges.length) {
                    console.log(`🧪 [直接完整下載${tag}] 補完進度 ${completedCount}/${remainingRanges.length} 塊 (${formatBytes(received + receivedExtra)}/${formatBytes(expectedSize)})`);
                }
            }
        }

        const workerCount = Math.min(MAX_CONCURRENT_CHUNKS, remainingRanges.length);
        await Promise.all(Array.from({ length: workerCount }, worker));

        if (failed) {
            console.warn(`🧪 [直接完整下載${tag}] 分塊補完中止：${failReason}，放棄，改用保底方式`);
            return null;
        }

        for (const r of results) {
            chunks.push(r);
            received += r.byteLength;
        }

        if (received !== expectedSize) {
            console.warn(`🧪 [直接完整下載${tag}] 分塊補完後大小仍不符（實際=${received}，預期=${expectedSize}），視為失敗，改用保底方式`);
            return null;
        }

        const blob = new Blob(chunks, { type: first.contentType || 'video/mp4' });
        console.log(`🧪 [直接完整下載${tag}] 分塊補完成功，共 ${remainingRanges.length + 1} 塊，取得 blob 大小=${blob.size}，✅ 完全吻合`);
        return blob;
    } catch (err) {
        if (err && err.name === 'AbortError') {
            console.log(`🧪 [直接完整下載${tag}] 使用者已中止下載`);
        } else {
            console.warn(`🧪 [直接完整下載${tag}] fetch 失敗:`, err);
        }
        return null;
    }
}

export async function fetchFullFileDirect(docId, dcId, expectedSize, onProgress, signal) {
    if (!docId) return null;
    const payload = { docId, dcId, size: expectedSize, mimeType: 'video/mp4' };
    const url = `https://web.telegram.org/hls_stream/${encodeURIComponent(JSON.stringify(payload))}`;
    return fetchFullFileDirectByUrl(url, expectedSize, 'hls_stream', onProgress, signal);
}

// ============================================================================
// 綜合流程：先強制緩衝，若偵測到中途換過 codec 的軌道，再嘗試直接完整下載
// ============================================================================
export async function captureVideoFully(video, matchedInfo, onProgress, signal) {
    await forceFullBuffer(video, onProgress, signal);

    if (signal && signal.aborted) return;
    if (!matchedInfo) return;

    const switchedEntries = [];
    for (const entry of matchedInfo.sourceBuffers.values()) {
        if (entry.changeLog && entry.changeLog.length > 0 && entry.sourceBuffer) {
            switchedEntries.push(entry);
        }
    }

    if (switchedEntries.length === 0) {
        return; // 全程都是同一種 codec，不需要特別處理，維持原本輸出即可
    }

    console.log(
        `[TG-DL] 偵測到 ${switchedEntries.length} 條軌道中途切換過 codec，` +
        `嘗試直接對來源端點完整下載一次，避免輸出被切成好幾段檔案...`
    );

    for (const entry of switchedEntries) {
        if (signal && signal.aborted) break;
        if (!entry.sourceDocId) {
            console.warn('[TG-DL] 這條軌道沒有關聯到 docId，無法直接完整下載，將保留舊的分段輸出方式。');
            continue;
        }
        const blob = await fetchFullFileDirect(entry.sourceDocId, entry.sourceDcId, entry.sourceFileSize, undefined, signal);
        if (blob) {
            entry.directFetchBlob = blob;
            console.log(`[TG-DL] ✅ 直接完整下載成功，這條軌道將改用直接下載的完整檔案，不再依賴 MSE 拼接。`);
        } else {
            console.warn('[TG-DL] 直接完整下載失敗，這條軌道退回保底的分段輸出方式（不會遺失資料，但可能仍是多檔）。');
        }
    }
}

// 把「本次擷取到的分軌切片」組成可下載的檔案。
//
// 【修正說明，取代舊版「捨棄換軌前資料」的做法】
// 舊版邏輯認為 changeType 發生前的資料是「起播用低畫質預覽」，整段捨棄、
// 只留換軌後的部分。但從 log 可以看到：換軌當下 video.currentTime 只有
// 0.02 秒，而換軌前那段（chunk 1~2）early buffered 到了 4.99 秒 —— 代表
// 那並不是可丟棄的預覽片段，而是影片「開頭 0~5 秒」的正式內容，只是 TG
// 剛好在這裡把 codec 從 av01 切到 avc1。整段捨棄掉，下載出來的檔案自然
// 就變成「從第 4~5 秒才開始」，這正是目前回報的 bug 的成因。
//
// 正確做法：兩種 codec 的原始位元組本來就不能硬串接成一個檔案（容器結構
// 會壞掉），但也不能因此丟資料。所以這裡改成依每次 changeType 的時間點，
// 把同一條 SourceBuffer 的切片切成好幾「段」，每一段內都是同一種 codec、
// 自成一體、開頭都有自己的 init segment，可以個別組成獨立可播放的檔案。
// 全部段落都保留、都輸出，不再捨棄任何一段。
// 如果切出來不只一段（代表這支影片中途換過 codec），會在下載清單裡看到
// video_part1、video_part2...，需要另外用 ffmpeg 重新編碼銜接成一支完整
// 影片（因為 codec 不同，無法用 -c copy 直接串接，必須 concat filter 重新編碼）。
// 若同時又偵測到獨立的音訊軌，也會分開輸出，一樣需要 ffmpeg 合併。
export function buildBlobsFromCapture(info, snapshotLengths) {
    const videoSegments = [];
    const audioSegments = [];
    const otherSegments = [];

    for (const [sb, entry] of info.sourceBuffers.entries()) {
        // 【優先路徑】如果這條軌道已經有「直接完整下載」拿到的乾淨檔案，
        // 直接用它當唯一段落輸出，完全跳過底下的 MSE chunk 拼接邏輯——
        // 這樣保證檔頭完整、位元組連續，不會有清空重取造成的遺失問題。
        if (entry.directFetchBlob) {
            const mime = (entry.mime || '').toLowerCase();
            const seg = { blob: entry.directFetchBlob, mime, codecTag: shortCodecLabel(mime) };
            console.log(`  └ [直接完整下載結果] mime=${mime || '未知'}, 大小=${formatBytes(entry.directFetchBlob.size)}`);
            if (mime.includes('audio')) {
                audioSegments.push(seg);
            } else {
                videoSegments.push(seg);
            }
            continue;
        }

        const startIdx = snapshotLengths.get(sb) || 0;
        const totalChunks = entry.chunks.length;
        if (totalChunks <= startIdx) continue;

        // 只採計「這次擷取範圍內」發生的換軌，範圍外（例如上一支影片留下的）不算
        const relevantSwitches = (entry.changeLog || []).filter(
            ev => ev.chunkCountAtSwitch > startIdx && ev.chunkCountAtSwitch < totalChunks
        );

        const boundaries = [startIdx, ...relevantSwitches.map(ev => ev.chunkCountAtSwitch), totalChunks];
        const segmentMimes = [];
        if (relevantSwitches.length === 0) {
            segmentMimes.push(entry.mime);
        } else {
            segmentMimes.push(relevantSwitches[0].from);
            relevantSwitches.forEach(ev => segmentMimes.push(ev.to));
        }

        if (relevantSwitches.length > 0) {
            console.log(
                `🔀 [換軌保留] 此軌在擷取範圍內偵測到 ${relevantSwitches.length} 次 changeType，` +
                `已切成 ${boundaries.length - 1} 段各自輸出，換軌前的資料不再捨棄。`
            );
        }

        for (let i = 0; i < boundaries.length - 1; i++) {
            const segStart = boundaries[i];
            const segEnd = boundaries[i + 1];
            if (segEnd <= segStart) continue;

            const segChunks = entry.chunks.slice(segStart, segEnd);
            const segBytes = segChunks.reduce((sum, c) => sum + c.byteLength, 0);
            const mime = (segmentMimes[i] || entry.mime || '').toLowerCase();
            const blob = new Blob(segChunks, { type: mime.includes('audio') ? 'audio/mp4' : 'video/mp4' });
            const seg = { blob, mime, codecTag: shortCodecLabel(mime) };

            console.log(
                `  └ 段落 ${i + 1}/${boundaries.length - 1}: mime=${mime || '未知'}, ` +
                `chunks ${segStart}~${segEnd - 1}, 大小=${formatBytes(segBytes)}`
            );

            if (mime.includes('audio')) {
                audioSegments.push(seg);
            } else if (mime.includes('video')) {
                videoSegments.push(seg);
            } else {
                otherSegments.push(seg);
            }
        }
    }

    // 完全辨識不出軌道類型（部分瀏覽器 SourceBuffer 沒暴露 mimeType）時，
    // 視為單一混封裝軌，直接當成影片段落處理
    if (videoSegments.length === 0 && audioSegments.length === 0 && otherSegments.length > 0) {
        return { videoSegments: otherSegments, audioSegments: [] };
    }

    return { videoSegments, audioSegments };
}
