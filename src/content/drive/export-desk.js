// The toolbar addresses the top Drive viewer only. Other frames retain their normal menus.
(() => {
    if (window.top !== window || location.hostname !== 'drive.google.com') return;
    const app = window.__PSD;
    let receipt = null;
    let exporting = false;
    let serial = 0;

    function currentFile() {
        const pathId = location.pathname.match(/^\/file\/d\/([^/]+)/)?.[1];
        const dialog = [...document.querySelectorAll('[role="dialog"]')].find(el =>
            el.getAttribute('aria-hidden') !== 'true' && el.getBoundingClientRect().height > 0 &&
            (el.matches('[aria-label="Showing viewer."]') || el.querySelector('#drive-active-item-info')));
        if (!pathId && !dialog) return null;
        let info = {};
        try { info = JSON.parse(document.querySelector('#drive-active-item-info')?.textContent || '{}') || {}; }
        catch { /* Drive may still be populating the metadata. */ }
        const id = info.id || info.fileId || info.file_id;
        if (pathId && id && pathId !== id) return null;
        const name = String(info.title || info.name || app.videoCore?.getCurrentDriveFileName() || '');
        const mime = String(info.mimeType || info.mime_type || '').toLowerCase().split(';')[0];
        const viewer = dialog || document;
        let kind;
        if (mime.startsWith('video/') || app.video?.isVideoViewerOpen() ||
            [...viewer.querySelectorAll('video')].some(el => el.getBoundingClientRect().width)) kind = 'video';
        else if (mime === 'application/pdf') kind = 'pdf';
        else if (!mime || mime === 'application/octet-stream') {
            if (/\.pdf$/i.test(name) || viewer.querySelector('embed[type="application/pdf"]')) kind = 'pdf';
            else if (/\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(name)) kind = 'video';
        }
        return kind ? { kind, name, key: String(pathId || id || name), standalone: !!pathId, dialog } : null;
    }

    app.exportDesk = {
        progress(status, detail) {
            if (exporting && receipt) Object.assign(receipt, { status, detail });
        },
        page(image, jpeg, page, total) {
            if (!exporting || !receipt) return;
            Object.assign(receipt, { page, total });
            try {
                const scale = Math.min(240 / jpeg.width, 320 / jpeg.height, 1);
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(jpeg.width * scale));
                canvas.height = Math.max(1, Math.round(jpeg.height * scale));
                canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
                receipt.thumbnail = canvas.toDataURL('image/jpeg', 0.7);
            } catch { /* A thumbnail failure must never interrupt the PDF writer. */ }
        }
    };

    async function exportPDF(file) {
        if (exporting || ['capturing', 'processing', 'ready'].includes(app.pdfState.status)) return;
        exporting = true;
        const job = receipt = { key: file.key, serial: ++serial, status: 'Preparing export', detail: '' };
        try {
            if (file.standalone) {
                app.ui.showInPageOverlay(true);
                await app.pdf.start();
                if (app.pdfState.status === 'cancelled') job.status = 'Export cancelled';
                else if (job.status === 'Preparing export') job.status = 'PDF preview is still loading. Click the extension again when it is ready.';
            } else {
                const download = [...file.dialog.querySelectorAll('button, [role="button"], a[download]')].find(el =>
                    (el.matches('a[download]') || /^Download\b/i.test(el.getAttribute('aria-label') || el.title || '')) &&
                    !el.matches(':disabled, [aria-disabled="true"]') && el.getBoundingClientRect().width);
                if (download) {
                    download.click();
                    job.status = 'Download requested in Drive';
                } else job.status = 'Open the PDF in its own Drive tab, then click the extension icon.';
            }
        } catch {
            job.status = 'Could not export this PDF. Reopen the preview and try again.';
        } finally { exporting = false; }
    }

    chrome.runtime.onMessage.addListener((msg, sender, respond) => {
        if (msg.action !== 'exportDeskClick' && msg.action !== 'exportDeskRead') return;
        const file = currentFile();
        if (receipt && receipt.key !== file?.key) receipt = null;
        if (msg.action === 'exportDeskClick' && msg.url === location.href && file?.kind === 'pdf') void exportPDF(file);
        const snapshot = receipt ? { ...receipt } : {};
        const imageKey = [file?.key, snapshot.serial, snapshot.page].join(':');
        if (msg.imageKey === imageKey) delete snapshot.thumbnail;
        respond({ kind: file?.kind || '', name: file?.name || '', ...snapshot, imageKey, busy: exporting });
    });
})();
