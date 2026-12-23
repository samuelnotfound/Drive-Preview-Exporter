const pdf = document.querySelector('#pdf');
const video = document.querySelector('#video');
const paper = document.querySelector('.paper');
const thumbnail = document.querySelector('#page-image');
const subtitle = document.querySelector('.sub');
const print = document.querySelector('#print');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let windowId;
let activeTabId;
let imageKey = '';
let revision = 0;
let printing;

function clearPanel(text) {
    pdf.hidden = video.hidden = true;
    imageKey = '';
    thumbnail.hidden = true;
    thumbnail.removeAttribute('src');
    subtitle.textContent = text;
    printing?.cancel();
}

function render(state) {
    pdf.hidden = state.kind !== 'pdf';
    video.hidden = state.kind !== 'video';
    if (pdf.hidden && video.hidden) {
        clearPanel('Open a Google Drive PDF or video preview.');
        return;
    }
    subtitle.textContent = state.name || (pdf.hidden ? 'Drive video' : 'Drive PDF');
    if (state.kind === 'video') { imageKey = ''; return; }
    document.querySelector('#document-name').textContent = state.name || 'Drive PDF';
    document.querySelector('#page-count').textContent = state.page ? state.page + ' / ' + state.total : 'PDF';
    document.querySelector('#print-status').textContent = [state.status, state.detail].filter(Boolean).join(' · ') ||
        'Click the extension icon to download this PDF.';
    print.disabled = !!state.busy;
    if (state.imageKey !== imageKey) {
        imageKey = state.imageKey;
        thumbnail.hidden = !state.thumbnail;
        if (state.thumbnail) {
            thumbnail.src = state.thumbnail;
            printing?.cancel();
            printing = paper.animate([{transform:'translateY(-85%)'}, {transform:'translateY(0)'}],
                {duration: reduced.matches ? 0 : 500, easing:'ease-out'});
        } else thumbnail.removeAttribute('src');
    }
}

async function readTab(action = 'exportDeskRead') {
    const token = ++revision;
    try {
        const [tab] = await chrome.tabs.query({active:true, windowId});
        if (token !== revision) return;
        if (tab?.id !== activeTabId) {
            clearPanel('Checking the current preview…');
            activeTabId = tab?.id;
            if (action === 'exportDeskClick') return;
        }
        if (!tab?.url?.startsWith('https://drive.google.com/')) {
            clearPanel('Open a Google Drive PDF or video preview.');
            return;
        }
        const state = await chrome.tabs.sendMessage(tab.id, {action, url:tab.url, imageKey}, {frameId:0});
        if (token === revision) render(state || {});
    } catch {
        if (token === revision) clearPanel('Waiting for the Drive viewer. Refresh the tab if it is already open.');
    }
}

async function init() {
    if (!globalThis.chrome?.tabs) {
        clearPanel('Open Export desk from the extension icon in a Google Drive tab.');
        return;
    }
    windowId = (await chrome.windows.getCurrent()).id;
    chrome.tabs.onActivated.addListener(info => {
        if (info.windowId !== windowId) return;
        clearPanel('Checking the current preview…');
        void readTab();
    });
    chrome.tabs.onUpdated.addListener((id, change) => {
        if (id !== activeTabId || (!change.url && change.status !== 'loading')) return;
        clearPanel('Checking the current preview…');
        void readTab();
    });
    print.addEventListener('click', () => void readTab('exportDeskClick'));
    async function poll() {
        if (!document.hidden) await readTab();
        setTimeout(poll, 650);
    }
    void poll();
}
void init();
