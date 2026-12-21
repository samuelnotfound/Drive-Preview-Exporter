(() => {
    if (window.__PSD_VIDEO_CONTEXT__) return;
    window.__PSD_VIDEO_CONTEXT__ = true;

    const app = window.__PSD;
    const video = app.videoState;
    const utils = window.__PSD_CONTENT_UTILS;

    function sendRuntime(message) {
        return new Promise(resolve => {
            try {
                chrome.runtime.sendMessage(message, response => {
                    if (chrome.runtime.lastError) resolve({ success: false, error: chrome.runtime.lastError.message });
                    else resolve(response || { success: false, error: 'No response.' });
                });
            } catch (error) {
                resolve({ success: false, error: error?.message || String(error) });
            }
        });
    }

    function hasUsableFormats(formats) {
        return !!(formats && (
            formats.video?.some?.(item => item?.url || item?.labelOnly || Number(item?.height || item?.qualityHeight || 0) > 0) ||
            formats.audio?.some?.(item => item?.url) ||
            formats.progressive?.some?.(item => item?.url)
        ));
    }

    function cloneFormats(formats = {}) {
        return {
            video: Array.isArray(formats.video) ? formats.video.map(item => ({ ...item })) : [],
            audio: Array.isArray(formats.audio) ? formats.audio.map(item => ({ ...item })) : [],
            progressive: Array.isArray(formats.progressive) ? formats.progressive.map(item => ({ ...item })) : []
        };
    }

    /** Quality labels are cached; signed stream URLs are never cached as labels. */
    function normalizeQualityOptions(options = []) {
        return options.map(option => {
            const label = String(option?.text || option?.label || '').trim();
            return { height: Number(option?.height) || 0, label, text: label };
        }).filter(option => option.height > 0);
    }

    function makeLabelOnlyFormats(options = []) {
        return options.map(({ height, label, text }) => {
            const name = label || text || `${height}p`;
            return {
                id: `label:${height}`, height, qualityHeight: height,
                probeQuality: name, menuLabel: name, labelOnly: true, url: ''
            };
        });
    }

    async function saveQualitySnapshot() {
        const fileId = String(video.fileId || '').trim();
        const menuOptions = Array.isArray(video.qualityMenuOptions) ? video.qualityMenuOptions : [];
        // Persist labels even without stream URLs so Download can reopen the picker
        // after a finished job without re-scanning the player menu.
        if (!fileId || (!video.pickerFormats && !menuOptions.length)) return;

        const formats = video.pickerFormats
            ? cloneFormats(video.pickerFormats)
            : { video: makeLabelOnlyFormats(menuOptions), audio: [], progressive: [] };

        try {
            await sendRuntime({
                action: 'saveQualityPickerSnapshot',
                fileId,
                snapshot: {
                    fileId,
                    viewerSessionId: String(video.viewerSessionId || ''),
                    formats,
                    menuOptions: normalizeQualityOptions(menuOptions),
                    savedAt: Date.now()
                }
            });
        } catch (_) {}
    }

    async function restoreQualitySnapshot(fileId = video.fileId) {
        const id = String(fileId || '').trim();
        // Prefer in-memory labels from this page session.
        if (Array.isArray(video.qualityMenuOptions) && video.qualityMenuOptions.length) {
            if (!video.pickerFormats) {
                video.pickerFormats = {
                    video: makeLabelOnlyFormats(video.qualityMenuOptions),
                    audio: (video.formats?.audio || []).slice(0, 1),
                    progressive: []
                };
            }
            return true;
        }
        if (hasUsableFormats(video.pickerFormats)) return true;
        if (!id) return false;

        try {
            const response = await sendRuntime({ action: 'loadQualityPickerSnapshot', fileId: id });
            const snap = response?.snapshot;
            if (!snap) return false;
            // Only restore label rows (no signed URLs) — URLs must be re-captured on download.
            const menu = Array.isArray(snap.menuOptions) ? snap.menuOptions : [];
            if (menu.length) {
                video.qualityMenuOptions = normalizeQualityOptions(menu);
            }
            const labelFormats = {
                video: makeLabelOnlyFormats(video.qualityMenuOptions),
                audio: [], progressive: []
            };
            video.pickerFormats = labelFormats;
            return !!(video.qualityMenuOptions?.length);
        } catch (_) {
            return false;
        }
    }

    function isVideoViewerOpen() {
        const viewer = document.querySelector('div[role="dialog"][aria-label="Showing viewer."]');
        const player = document.querySelector('section[aria-label="Video Player"]');
        if (viewer?.getAttribute('aria-hidden') === 'true') return false;
        if (viewer && player) return true;
        if (!app.isDrivePage()) return false;
        const data = readActiveItemInfo();
        const mime = data?.mimeType || data?.mime_type || document.querySelector('meta[itemprop="encodingFormat"]')?.content;
        return /^video\//i.test(mime || '') || !!player ||
            !!document.querySelector('iframe[title="YouTube video player" i]') ||
            [...document.querySelectorAll('video')].some(isVisibleVideoElement) ||
            !!(video.streamActivityAt && video.fileId &&
                video.fileId === getCurrentDriveFileContext().fileId);
    }

    function readActiveItemInfo() {
        const json = document.querySelector('#drive-active-item-info');
        if (!json?.textContent) return null;
        try { return JSON.parse(json.textContent); } catch (_) { return null; }
    }

    function getCurrentDriveFileContext() {
        const data = readActiveItemInfo();
        const pathnameId = location.pathname.match(/\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})/i)?.[1] || '';
        const fileId = String(
            data?.id || data?.fileId || data?.file_id || data?.resourceId || pathnameId || ''
        ).trim();
        return { fileId, filename: getCurrentDriveFileName(data) };
    }

    function getCurrentDriveFileName(dataOverride = null) {
        const candidates = [];
        const data = dataOverride || readActiveItemInfo();
        if (data) candidates.push(data?.title, data?.name);
        candidates.push(document.querySelector('meta[itemprop="name"]')?.content || '');

        const selectors = [
            '[aria-label^="File name"]',
            '[data-tooltip^="File name"]',
            '[aria-label][role="heading"]',
            'h1[aria-label]',
            '[data-tooltip][role="heading"]'
        ];
        for (const selector of selectors) {
            for (const element of document.querySelectorAll(selector)) {
                candidates.push(
                    element.getAttribute('aria-label'),
                    element.getAttribute('data-tooltip'),
                    element.textContent
                );
            }
        }

        candidates.push(String(document.title || '').replace(/\s*-\s*Google Drive\s*$/i, ''));
        for (const value of candidates) {
            const name = String(value || '').replace(/^File name\s*[:\-]?\s*/i, '').trim();
            if (!name || /^Google Drive$/i.test(name) || /^(File name|Showing viewer|Video Player)$/i.test(name)) continue;
            return name;
        }
        return '';
    }

    function createViewerSessionId(fileId) {
        return `${fileId || 'unknown'}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    }

    function isVisibleVideoElement(element) {
        return !!element && utils.isVisible(element, false);
    }

    function collectVideoElements() {
        return utils.mediaElements('video');
    }

    function resetVideoContextForFileChange() {
        app.videoQuality?.stopWatch?.();
        video.playbackStarted = false;
        video.streamActivityAt = 0;
        video.playbackQualityHeights = [];
        video.playbackQualityLabels = [];
        video.playbackQualityFileId = '';
        video.qualityMenuOptions = [];
        video.restorePickerOnFileMenuOpen = false;
        video.formats = cloneFormats({});
        video.pickerFormats = null;
        video.scanCache = null;
    }

    function applyContextResponse(response, expectedFileId = '', expectedViewerSessionId = '') {
        if (!response?.success) return;
        // Drop stale responses from a previous file/session (out-of-order async).
        if (expectedFileId && video.fileId && String(expectedFileId) !== String(video.fileId)) return;
        if (expectedViewerSessionId && video.viewerSessionId
            && String(expectedViewerSessionId) !== String(video.viewerSessionId)) return;
        const sessionFormats = response.session?.formats;
        if (hasUsableFormats(sessionFormats) || !video.pickerFormats) {
            video.formats = sessionFormats || cloneFormats({});
        }
    }

    async function syncViewerContext(force = false) {
        const { fileId, filename } = getCurrentDriveFileContext();
        if (!fileId && !isVideoViewerOpen()) return null;

        const contextKey = String(fileId || video.fileId || '');
        if (!force && contextKey && contextKey === String(video.fileId || '') && video.viewerSessionId) {
            if (filename) video.lastFilenameSent = filename;
            return { fileId: video.fileId, filename, viewerSessionId: video.viewerSessionId };
        }

        const changed = !!fileId && !!video.fileId && String(fileId) !== String(video.fileId);
        if (changed || !video.viewerSessionId || !video.fileId) video.viewerSessionId = createViewerSessionId(fileId);
        if (fileId) video.fileId = fileId;
        if (changed) resetVideoContextForFileChange();

        const expectedFileId = fileId;
        const expectedViewerSessionId = video.viewerSessionId;
        video.lastFilenameSent = filename || video.lastFilenameSent || '';
        const response = await sendRuntime({
            action: 'setVideoContext',
            fileId,
            filename: filename || 'gdrive-video',
            viewerSessionId: expectedViewerSessionId,
            pageBridgeId: video.pageBridgeId
        });

        applyContextResponse(response, expectedFileId, expectedViewerSessionId);
        if (!video.pickerFormats && fileId
            && String(video.fileId || '') === String(fileId)) {
            await restoreQualitySnapshot(fileId);
        }
        app.video?.updateMenuState?.();
        return { fileId, filename, viewerSessionId: video.viewerSessionId };
    }

    function updateCapturedVideoFilename() {
        const name = getCurrentDriveFileName();
        if (!name || name === video.lastFilenameSent) return name;
        video.lastFilenameSent = name;
        app.sendAction('updateFilename', { filename: name });
        return name;
    }


    function setVideoPlaybackStarted(started = true) {
        if (!started || video.playbackStarted) return;
        video.playbackStarted = true;
        app.video?.updateMenuState?.();
        app.sendAction('videoPlaybackStarted');
    }

    function isCurrentVideoMessage(message) {
        const sameFile = !message?.fileId || !video.fileId || message.fileId === video.fileId;
        const sameViewer = !message?.viewerSessionId || !video.viewerSessionId ||
            message.viewerSessionId === video.viewerSessionId;
        return sameFile && sameViewer;
    }

    function isTrustedPageOrigin(origin) {
        const value = String(origin || '').toLowerCase();
        let hostname = '';
        try { hostname = new URL(value).hostname; } catch (_) {}
        return hostname === 'drive.google.com' ||
            hostname.endsWith('.drive.google.com') ||
            hostname === location.hostname ||
            hostname.endsWith('.googleusercontent.com');
    }

    function sendDownload(request) {
        return sendRuntime({
            action: 'downloadVideo',
            filename: getCurrentDriveFileName() || undefined,
            fileId: video.fileId || undefined,
            viewerSessionId: video.viewerSessionId || undefined,
            ...request
        });
    }

    app.videoCore = {
        sendRuntime,
        hasUsableFormats,
        cloneFormats,
        normalizeQualityOptions,
        makeLabelOnlyFormats,
        saveQualitySnapshot,
        restoreQualitySnapshot,
        isVideoViewerOpen,
        getCurrentDriveFileContext,
        getCurrentDriveFileName,
        createViewerSessionId,
        syncViewerContext,
        updateCapturedVideoFilename,
        isVisibleVideoElement,
        collectVideoElements,
        setVideoPlaybackStarted,
        isCurrentVideoMessage,
        isTrustedPageOrigin,
        sendDownload
    };
})();
