// Service-worker dependencies load in order, sharing one worker scope.
importScripts(
    'shared/stream-url.js',
    'background/config.js',
    'background/runtime.js',
    'background/network-capture.js',
    'background/quality-dom.js',
    'background/format-catalog.js',
    'background/video-state.js',
    'background/video-jobs.js',
    'background/quality-state.js',
    'background/quality-automation.js',
    'background/quality-scan.js',
    'background/docs-export.js',
    'background/classroom-export.js',
    'background/message-router.js',
    'background/lifecycle.js'
);

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: false })
    .catch(error => console.warn('Could not configure the exporter side panel.', error));

async function openExportDesk(tab) {
    // open() needs the original toolbar gesture, before any asynchronous work.
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(console.warn);
    if (!tab.id || !tab.url?.startsWith('https://drive.google.com/')) return;
    const message = { action: 'exportDeskClick', url: tab.url };
    // A newly opened Drive file may still be mounting its document_idle scripts.
    for (let attempt = 0; attempt < 9; attempt++) {
        try {
            const state = await chrome.tabs.sendMessage(tab.id, message, { frameId: 0 });
            if (state?.kind || !tab.url.includes('/file/d/')) return;
        } catch (error) {
            if (!String(error.message).includes('Receiving end does not exist')) return;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
        const current = await chrome.tabs.get(tab.id).catch(() => null);
        if (!current?.active || current.url !== tab.url) return;
    }
}
chrome.action.onClicked.addListener(openExportDesk);
