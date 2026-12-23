const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.resolve(__dirname, '../src/content/drive/export-desk.js'), 'utf8');

function viewer(mimeType, name) {
    const location = { hostname: 'drive.google.com', pathname: '/file/d/example/view', href: 'https://drive.google.com/file/d/example/view' };
    const info = { id: 'example', mimeType, name };
    let listener;
    let starts = 0;
    let complete;
    const app = {
        pdfState: { status: 'idle' },
        pdf: { start: () => { starts++; return new Promise(resolve => { complete = resolve; }); } },
        ui: { showInPageOverlay() {} }
    };
    const window = { __PSD: app };
    window.top = window;
    const document = {
        querySelectorAll: () => [],
        querySelector: selector => selector === '#drive-active-item-info' ? {textContent: JSON.stringify(info)} : null
    };
    vm.runInNewContext(source, { window, location, document, chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } } });
    return {
        info,
        read(action = 'exportDeskRead', url = location.href) {
            let state;
            listener({ action, url }, {}, result => { state = result; });
            return state;
        },
        starts: () => starts,
        finish: () => complete()
    };
}

test('opening or polling the panel does not export, and rapid toolbar clicks coalesce', async () => {
    const desk = viewer('application/pdf', 'My notes');
    assert.equal(desk.read().kind, 'pdf');
    assert.equal(desk.starts(), 0);
    assert.equal(desk.read('exportDeskClick').busy, true);
    desk.read('exportDeskClick');
    assert.equal(desk.starts(), 1);
    desk.finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(desk.read().busy, false);
});

test('video and unsupported MIME types never dispatch a PDF export', () => {
    for (const [mime, kind] of [['video/mp4', 'video'], ['image/jpeg', ''], ['audio/mp4', '']]) {
        const desk = viewer(mime, 'Old title.pdf');
        assert.equal(desk.read('exportDeskClick').kind, kind);
        assert.equal(desk.starts(), 0);
    }
});

test('a navigation or stale Drive item cannot apply a click to a different PDF', () => {
    const desk = viewer('application/pdf', 'Report');
    desk.read('exportDeskClick', 'https://drive.google.com/file/d/previous/view');
    desk.info.id = 'previous';
    assert.equal(desk.read('exportDeskClick').kind, '');
    assert.equal(desk.starts(), 0);
});

test('filename fallback detects PDF and video when Drive has no MIME type', () => {
    assert.equal(viewer('', 'Report.PDF').read().kind, 'pdf');
    assert.equal(viewer('', 'Clip.webm').read().kind, 'video');
});
