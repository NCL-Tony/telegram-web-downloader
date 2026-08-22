// -----------------------------------------------------------------------------
// tgdl-intercept-mse.js — 攔截器【方法五：SourceBuffer 分軌】+【換軌偵測】
// -----------------------------------------------------------------------------
// 這是攔截邏輯裡最關鍵的一塊：MSE（Media Source Extensions）串流的影片
// 音軌/視訊軌，實際的位元組是透過 SourceBuffer.appendBuffer() 一塊一塊
// 送進瀏覽器解碼器的，我們攔截這個方法，把每一塊都額外備份一份到
// mediaSourceInfo 對應的 entry.chunks 裡，事後才能自己重新組成完整檔案。
//
//   - addSourceBuffer：每新增一條軌道就記錄它的 mime type（藉此分辨
//     影片軌/音訊軌）。
//   - appendBuffer：真正攔截切片位元組的地方，同時把「最近一次看到的
//     hls_stream 請求」（來自 tgdl-url-parser.js 的 window.__tgLastHlsStreamInfo）
//     關聯到這條軌道上，這是之後「直接完整下載」路徑要用的關鍵資訊。
//   - changeType：偵測 TG 播放中途切換 codec（例如從低碼率預覽切到正式
//     串流）。因為兩種 codec 的原始位元組不能硬串接成一個檔案，這裡记录
//     切換當下的時間點，讓後續組檔邏輯（buildBlobsFromCapture）能正確地
//     切成好幾個各自獨立、可播放的段落，而不是把資料弄壞或整段丟棄。
// -----------------------------------------------------------------------------

import { mediaSourceInfo, urlToMediaSource } from './tgdl-state.js';

// 【方法五：追蹤每條 SourceBuffer 屬於哪個 mime（判斷影片軌 / 音訊軌）】
if (window.MediaSource) {
    const originalAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function(mime) {
        const sb = originalAddSourceBuffer.call(this, mime);
        const info = mediaSourceInfo.get(this);
        if (info) {
            info.sourceBuffers.set(sb, { mime, chunks: [], sourceBuffer: sb });
            console.log(`[SourceBuffer] 新增軌道: ${mime}`);
        }
        return sb;
    };
}

// 【終極武器：攔截 MSE 串流切片，依 SourceBuffer 分軌儲存】
if (window.SourceBuffer) {
    const originalAppendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function(chunk) {
        for (const info of mediaSourceInfo.values()) {
            const entry = info.sourceBuffers.get(this);
            if (entry) {
                entry.chunks.push(new Uint8Array(chunk));
                console.log(`[appendBuffer] t=${performance.now().toFixed(1)}ms mime=${entry.mime} 第${entry.chunks.length}塊, 本塊大小=${chunk.byteLength || (chunk.buffer && chunk.buffer.byteLength)}, 累計筆數=${entry.chunks.length}`);

                // 把「最近一次看到的 hls_stream 請求」關聯到這條軌道上，
                // 隨著播放/換軌不斷更新，等到 codec 穩定下來時，這裡存的
                // 就會是「最終、正確畫質」的 docId/dcId/size —— 這是之後
                // 「直接完整下載」路徑要用的關鍵資訊。
                if (window.__tgLastHlsStreamInfo && entry.mime && !entry.mime.toLowerCase().includes('audio')) {
                    entry.sourceDocId = window.__tgLastHlsStreamInfo.docId;
                    entry.sourceDcId = window.__tgLastHlsStreamInfo.dcId;
                    entry.sourceFileSize = window.__tgLastHlsStreamInfo.size;
                }
                break;
            }
        }
        return originalAppendBuffer.apply(this, arguments);
    };
}

function summarizeBuffered(video) {
    if (!video || !video.buffered) return 'N/A';
    const parts = [];
    for (let i = 0; i < video.buffered.length; i++) {
        parts.push(`[${video.buffered.start(i).toFixed(2)}s ~ ${video.buffered.end(i).toFixed(2)}s]`);
    }
    return `共${video.buffered.length}段 ${parts.join(' ')}`;
}

// 【驗證用攔截：偵測 MSE 動態換軌 changeType】
// 如果 TG 在播放中途從「起播用低碼率/預覽串流」切換到「正式串流」，
// 瀏覽器內部解碼器能無縫接軌，但我們硬串接原始 bytes 存檔時，
// 中途混入的新 init segment 會讓一般解析器從那個時間點開始無法正確解碼影像。
if (window.SourceBuffer && SourceBuffer.prototype.changeType) {
    const originalChangeType = SourceBuffer.prototype.changeType;
    SourceBuffer.prototype.changeType = function(newMime) {
        let oldMime = null;
        let ownerVideo = null;
        for (const info of mediaSourceInfo.values()) {
            const entry = info.sourceBuffers.get(this);
            if (entry) {
                oldMime = entry.mime;
                entry.mime = newMime; // 更新，之後的切片會依新 mime 分類
                entry.changeLog = entry.changeLog || [];
                // 找出目前正在播放這個 MediaSource 的 video 元素，記錄切換當下的播放時間
                const videos = document.querySelectorAll('video');
                for (const v of videos) {
                    if (urlToMediaSource.get(v.src) && info === mediaSourceInfo.get(urlToMediaSource.get(v.src))) {
                        ownerVideo = v;
                        break;
                    }
                }
                entry.changeLog.push({
                    at: performance.now(),
                    videoCurrentTime: ownerVideo ? ownerVideo.currentTime : null,
                    from: oldMime,
                    to: newMime,
                    chunkCountAtSwitch: entry.chunks.length
                });
                break;
            }
        }
        console.warn(
            `🔄 [changeType 偵測] t=${performance.now().toFixed(1)}ms SourceBuffer 換軌！\n` +
            `  舊 mime: ${oldMime}\n` +
            `  新 mime: ${newMime}\n` +
            `  觸發時 video.currentTime: ${ownerVideo ? ownerVideo.currentTime.toFixed(2) : '找不到對應 video'} 秒\n` +
            `  觸發時 video.buffered: ${ownerVideo ? summarizeBuffered(ownerVideo) : 'N/A'}`
        );
        return originalChangeType.apply(this, arguments);
    };
} else {
    console.log('[TG-DL Debug] 此瀏覽器的 SourceBuffer 不支援 changeType（或尚未定義），若真的發生換軌，TG 必須用別的方式處理（例如整個換一個新的 MediaSource），可觀察 log 裡是否短時間內出現第二個「發現新的 MSE MediaSource 綁定」。');
}
