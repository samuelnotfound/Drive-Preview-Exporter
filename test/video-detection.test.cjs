const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = file => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
const video = 'https://media.googlevideo.com/videoplayback?id=opaque&itag=137&mime=video%2Fmp4';
const audio = 'https://media.googlevideo.com/videoplayback?id=opaque&itag=140&mime=audio%2Fmp4';

function background() {
    const event = { addListener() {} };
    const data = {};
    const local = {
        async get() { return structuredClone(data); },
        async set(update) { Object.assign(data, structuredClone(update)); },
        async remove(key) { delete data[key]; }
    };
    const chrome = {
        storage: { local, session: local },
        webRequest: { onBeforeRequest: event, onResponseStarted: event },
        runtime: { onMessage: event, getURL: file => file, getContexts: async () => [{}] },
        tabs: { onUpdated: event, onRemoved: event, sendMessage: async () => {} },
        downloads: { onChanged: event },
        webNavigation: { onCommitted: event }
    };
    const ctx = vm.createContext({ chrome, URL, setTimeout, clearTimeout });
    ctx.importScripts = (...files) => files.forEach(file => vm.runInContext(source(file), ctx, { filename: file }));
    vm.runInContext(source('background.js'), ctx);
    ctx.bindViewer = (tabId = 1, fileId = 'drive-file-id') => ctx.handleRuntimeMessage({
        action: 'setVideoContext', fileId, viewerSessionId: 'viewer-' + fileId
    }, { tab: { id: tabId }, frameId: 0 });
    return ctx;
}

test('media IDs do not override the Drive file ID of the playing tab', async () => {
    const ctx = background();
    await ctx.bindViewer();
    await Promise.all([ctx.recordNetworkStream(1, video), ctx.recordNetworkStream(1, audio)]);
    const session = await ctx.getStoredSession(1);
    assert.equal(session.video, video);
    assert.equal(session.audio, audio);
    assert.equal(session.formats.video[0].height, 1080);
});

test('early playback survives the first viewer bind and starts an adaptive job', async () => {
    const ctx = background();
    await Promise.all([ctx.recordNetworkStream(1, video), ctx.recordNetworkStream(1, audio)]);
    await ctx.bindViewer();
    const reply = await ctx.startVideoDownload(1, { qualityHeight: 1080 });
    assert.equal(reply.success, true, reply.error);
    const job = (await ctx.getStoredJobs())[reply.jobId];
    assert.equal(job.videoUrl, video);
    assert.equal(job.audioUrl, audio);
});

test('unrelated tracks cannot enter the picker via recent streams or another tab', async () => {
    const ctx = background();
    await ctx.bindViewer();
    await ctx.bindViewer(2, 'other-file');
    await ctx.recordNetworkStream(1, video + '&driveid=another-file');
    await ctx.recordNetworkStream(2, audio + '&driveid=other-file');
    const result = await ctx.handleRuntimeMessage({ action: 'getStreams' }, { tab: { id: 1 } });
    assert.ok(!result.streams.video);
    assert.ok(!result.streams.audio);
    assert.equal(ctx.streamCaptureState(1).recentStreams.length, 0);
});

test('loading a player frame does not reset the tab', () => {
    const sent = [];
    const window = {
        top: {}, __PSD_LOADED: true, GDriveVideoOverlay: {},
        __PSD: { ids: {}, videoState: {}, videoCore: {}, videoQuality: {}, videoBridge: {} }
    };
    vm.runInNewContext(source('content/drive/video.js'), {
        window, chrome: { runtime: { sendMessage: message => sent.push(message.action) } }
    });
    assert.ok(!sent.includes('clearTabCaptureState'));
});

test('the picker can start the detected quality without opening Settings', async () => {
    const ctx = background();
    await ctx.bindViewer();
    await ctx.recordNetworkStream(1, video);
    await ctx.recordNetworkStream(1, audio);
    ctx.selectQualityVerified = () => assert.fail('Unnecessary player interaction');
    const send = request => ctx.handleRuntimeMessage(request, { tab: { id: 1 } });
    const request = { qualityHeight: 1080, fileId: 'drive-file-id' };
    const tracks = await send({ action: 'captureQualityForDownload', ...request });
    assert.equal(tracks.success, true);
    const job = await send({
        action: 'downloadVideo', ...request, videoUrl: tracks.video.url, audioUrl: tracks.audio.url
    });
    assert.equal(job.success, true);
    const messages = [];
    ctx.chrome.runtime.sendMessage = async message => {
        messages.push(message);
        return { accepted: true };
    };
    const activation = await send({ action: 'activateVideoStage', jobId: job.jobId });
    assert.equal(activation.success, true);
    assert.equal(messages[0].type, 'videoStageStart');
    assert.equal(messages[0].jobId, job.jobId);
    await ctx.bindViewer(1, 'different-file');
    assert.equal(ctx.streamCaptureState(1).recentStreams.length, 0);
    assert.ok(!(await ctx.getStoredSession(1)).video);
});

test('a progressive MP4 starts without a separate audio request', async () => {
    const ctx = background();
    const url = video.replace('itag=137', 'itag=18');
    await ctx.bindViewer();
    await ctx.recordNetworkStream(1, url);
    const result = await ctx.startVideoDownload(1, { videoUrl: url, qualityHeight: 360 });
    assert.equal(result.success, true, result.error);
    const job = (await ctx.getStoredJobs())[result.jobId];
    assert.equal(job.mode, 'single');
    assert.equal(job.mediaUrl, url);
});

test('early playback requests replay once to the late content listener', () => {
    const messages = [];
    const location = new URL('https://drive.google.com/file/d/drive-file-id/view');
    const window = {
        postMessage: m => messages.push(m),
        addEventListener(type, listener) { this[type] = listener; }
    };
    window.top = window;
    const performance = { getEntriesByType: () => [{ name: video }, { name: audio }] };
    vm.runInNewContext(source('content/media/network-bridge.js'), {
        window, location, URL, performance, setTimeout() {}
    });
    messages.length = 0;
    const event = { source: window, origin: location.origin, data: { type: 'PSD_GDRIVE_STREAM_REPLAY' } };
    window.message(event);
    window.message(event);
    assert.deepEqual(messages.map(m => m.url), [video, audio]);
});

test('a Drive video can be recognized without English viewer labels', () => {
    const location = new URL('https://drive.google.com/file/u/1/d/drive-file-id/view');
    const window = { __PSD: { isDrivePage: () => true, videoState: {} } };
    const metadata = { textContent: '{"mimeType":"video/mp4"}' };
    const document = {
        querySelector: selector => selector === '#drive-active-item-info' ? metadata : null,
        querySelectorAll: () => []
    };
    vm.runInNewContext(source('content/drive/video/context.js'), { window, location, document });
    const core = window.__PSD.videoCore;
    assert.equal(core.getCurrentDriveFileContext().fileId, 'drive-file-id');
    assert.equal(core.isVideoViewerOpen(), true);
    metadata.textContent = '{"mimeType":"application/pdf"}';
    assert.equal(core.isVideoViewerOpen(), false);
});

test('SABR transport is ignored and Drive playback tracks supply a complete MP4', async () => {
    const ctx = background();
    await ctx.bindViewer();
    await ctx.recordNetworkStream(1, 'https://drive.google.com/videoplayback?id=media&sabr=1');
    assert.equal(ctx.streamCaptureState(1).recentStreams.length, 0);
    const url = video.replace('itag=137', 'itag=22');
    const request = {
        action: 'drivePlaybackTracks', fileId: 'drive-file-id', viewerSessionId: 'viewer-drive-file-id',
        tracks: [
            { url, itag: 22, mime: 'video/mp4', height: 720 },
            { url: audio, itag: 140, mime: 'audio/mp4' },
            { url: video + '&fileid=unrelated', itag: 137, mime: 'video/mp4' },
            { url: 'https://example.com/videoplayback?itag=22', itag: 22, mime: 'video/mp4' }
        ]
    };
    const send = message => ctx.handleRuntimeMessage(message, { tab: { id: 1 }, frameId: 0 });
    assert.equal((await send({ ...request, viewerSessionId: 'stale' })).success, false);
    assert.equal((await send(request)).accepted, 2);
    const choice = await send({ action: 'captureQualityForDownload', qualityHeight: 720 });
    assert.equal(choice.video.url, url);
    assert.equal(choice.audio, null);
});

test('Chrome receives an MP4 blob even when the temporary file has no MIME type', async () => {
    const window = { GDriveVideoStreamDownloader: { throwIfCancelled() {}, postStageMessage() {} } };
    let saved;
    const chrome = {runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({success: true}) }};
    vm.runInNewContext(source('offscreen/video-stage-processor.js'), {
        chrome, window, URL: {createObjectURL(blob) { saved = blob; return 'blob:test'; }}
    });
    const file = new Blob(['example bytes']);
    await window.GDriveVideoProcessor.processSingle({jobId: 'test', filename: 'movie.mp4'}, file);
    assert.equal(saved.type, 'video/mp4');
    assert.equal(await saved.text(), await file.text());
});
