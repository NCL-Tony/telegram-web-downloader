// -----------------------------------------------------------------------------
// content.js — 內容腳本：把下載器主程式注入到頁面的 JS 情境裡
// -----------------------------------------------------------------------------
// 下載器本體（tgdl-main.js 以及它 import 的一整組 tgdl-*.js 模組）必須跑
// 在「頁面自己的」JS 情境（page context），而不是 content script 的隔離
// 情境（isolated world），才能攔截到 Telegram Web K 頁面自己呼叫的
// fetch / XMLHttpRequest / MediaSource 等原生 API。做法是動態建立一個
// <script> 標籤指到擴充功能內的檔案，插入頁面 <head>，讓瀏覽器在頁面
// 情境下執行它。
//
// 【重要】現在 inject.js 已經拆成多個 tgdl-*.js 模組、彼此用 ES Module
// 的 import/export 互相依賴，所以這裡改成注入 type="module" 的
// tgdl-main.js（唯一進入點，其餘模組由它自己 import 進來），不能再用
// 舊版那種普通 <script src="inject.js"> 的載入方式。
// -----------------------------------------------------------------------------
(function injectScript() {
    const script = document.createElement('script');
    script.type = 'module';
    script.src = chrome.runtime.getURL('tgdl-main.js');
    script.onload = function() {
        this.remove();
    };
    (document.head || document.documentElement).appendChild(script);
})();
