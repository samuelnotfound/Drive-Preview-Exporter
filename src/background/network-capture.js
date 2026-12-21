// ============================================================================
// FILE: src/background/network-capture.js
// PURPOSE: Low-level network traffic interception via chrome.webRequest.
//          Sniffs all Google Drive and YouTube media segment URLs containing 'videoplayback',
//          classifies them as audio or video, correlates them with ongoing quality probes,
//          deduplicates dual webRequest events, and saves formats to session storage.
// ============================================================================

/** Maximum number of recent streams kept in the tab's in-memory ring buffer */
const RECENT_STREAM_LIMIT = 96;

/** Maximum number of probe candidates retained in memory for an active quality probe */
const PROBE_BUFFER_LIMIT = 48;

/**
 * Deduplication map for chrome.webRequest events.
 * Key: requestId (string), Value: expiration timestamp (number)
 *
 * WHY THIS IS CRITICAL:
 * The extension listens to both `onBeforeRequest` and `onResponseStarted`.
 * Both events fire for the exact same network request ID.
 * To avoid duplicate processing and duplicate candidate notifications,
 * request IDs are remembered for 15 seconds.
 */
const RECENT_REQUEST_IDS = new Map();
const REQUEST_ID_TTL_MS = 15000;

/**
 * Clears the in-memory stream capture ring buffer for a given tab.
 *
 * @param {number} tabId - Browser tab ID
 */
function clearStreamCaptureState(tabId) {
    STREAM_CAPTURE_TABS.delete(Number(tabId));
}

/**
 * Retrieves (or initializes) the in-memory capture state structure for a tab.
 *
 * @param {number} tabId - Browser tab ID
 * @returns {{activeProbe: Object|null, probeBuffer: Array<Object>, recentStreams: Array<Object>}}
 */
function streamCaptureState(tabId) {
    const key = Number(tabId);
    let state = STREAM_CAPTURE_TABS.get(key);
    if (!state) {
        state = { activeProbe: null, probeBuffer: [], recentStreams: [] };
        STREAM_CAPTURE_TABS.set(key, state);
    }
    return state;
}

/**
 * Lightweight classification of media streams (audio vs video).
 *
 * @param {string} url - Stream URL
 * @param {Object} candidate - Parsed candidate object
 * @returns {'audio'|'video'}
 */
function classifySimple(url, candidate) {
    const raw = String(url || '');
    if (raw.includes('mime=audio') || /audio/i.test(String(candidate?.mime || ''))) return 'audio';
    // Guard in case format-catalog.js has not finished executing yet
    if (typeof AUDIO_ITAG_PATTERN !== 'undefined' && AUDIO_ITAG_PATTERN.test(String(candidate?.itag || ''))) return 'audio';
    // Google's query param ot=a stands for output_type=audio
    if (/[?&]ot=a(?:&|$)/i.test(raw)) return 'audio';
    if (typeof isAudioStream === 'function' && isAudioStream(candidate)) return 'audio';
    return 'video';
}

/**
 * Inserts a candidate into the tab's recent streams ring buffer.
 *
 * @param {number} tabId - Browser tab ID
 * @param {Object} candidate - Stream descriptor
 * @returns {Object|null}
 */
function pushRecentStream(tabId, candidate) {
    if (!Number.isInteger(tabId) || tabId < 0 || !candidate?.url) return null;
    const state = streamCaptureState(tabId);
    const list = Array.isArray(state.recentStreams) ? state.recentStreams : [];
    const kind = classifySimple(candidate.originalUrl || candidate.url, candidate);

    // Formulate deduplication key
    const key = candidate?.itag
        ? `${kind}|itag:${candidate.itag}`
        : `${kind}|${candidate?.mime || ''}|${candidate?.url || ''}`;

    const item = { ...candidate, _dedupeKey: key, observedAt: Date.now() };

    // Evict previous entry with identical key
    const existingIndex = list.findIndex(entry => entry._dedupeKey === key);
    if (existingIndex >= 0) list.splice(existingIndex, 1);

    // Prepend newest capture
    list.unshift(item);
    state.recentStreams = list.slice(0, RECENT_STREAM_LIMIT);
    return item;
}

/**
 * Converts a raw webRequest into a structured network stream candidate.
 *
 * @param {string} url - Request URL
 * @param {Object} meta - Details from webRequest event
 * @returns {Object|null}
 */
function buildNetworkCandidate(url, meta) {
    // Parse using format-catalog's parseStreamCandidate
    const candidate = parseStreamCandidate(url, url);
    if (!candidate) return null;

    // Attach webRequest context metadata
    candidate.source = meta.source || 'webRequest';
    candidate.frameId = Number(meta.frameId ?? -1);
    candidate.requestId = String(meta.requestId || '');
    candidate.type = meta.resourceType || 'Media';
    candidate.capturedAt = Date.now();
    if (Number.isInteger(meta.tabId)) candidate.tabId = meta.tabId;

    // Infer fallback mime type if missing
    const raw = String(url || '');
    if (!candidate.mime) {
        if (raw.includes('mime=audio')) candidate.mime = 'audio/mp4';
        else if (raw.includes('mime=video')) candidate.mime = 'video/mp4';
    }
    return candidate;
}

// A videoplayback id identifies media, not necessarily a Drive file. Only the
// explicit Drive identifiers extracted by parseStreamCandidate can link tabs.
function streamBelongsToSession(candidate, session, { forFanOut = false } = {}) {
    if (!session) return false;
    const fileId = String(candidate?.fileId || '').trim();
    if (fileId && session.fileId) return fileId === session.fileId;
    return !forFanOut;
}

function isPlaybackURL(url) {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' &&
            !parsed.searchParams.has('sabr') &&
            /(?:^|\.)(?:drive\.google\.com|googlevideo\.com|googleusercontent\.com)$/.test(parsed.hostname) &&
            /\/videoplayback(?:\/|$)/.test(parsed.pathname);
    } catch (_) { return false; }
}
/**
 * Stamped quality probe metadata onto a stream candidate.
 *
 * PURPOSE:
 * When testing qualities, this stamps the candidate with `probeToken`, `probeQuality`,
 * and `probeHeight` so subsequent code knows this stream was generated in response
 * to selecting that specific quality option.
 *
 * @param {Object} candidate - Stream descriptor to mutate
 * @param {Object} probe - Active probe metadata { label, token, startedAt }
 */
function tagCandidateWithProbe(candidate, probe) {
    // Extract numeric height from label (e.g. "1080p" -> 1080)
    const labelHeight = Number(String(probe.label || '').match(/(\d{3,4})p/i)?.[1] || 0);
    candidate.probeHeight = labelHeight;
    candidate.probeQuality = probe.label || '';
    candidate.probeToken = probe.token || '';

    // Only stamp qualityHeight from the probe label when the candidate has no
    // independent height — never overwrite a real itag-derived height!
    if (labelHeight && classifySimple(candidate.originalUrl || candidate.url, candidate) !== 'audio') {
        if (!Number(candidate.height || 0)) {
            candidate.height = labelHeight;
            candidate.heightSource = 'probe';
        }
        if (!Number(candidate.qualityHeight || 0)) {
            candidate.qualityHeight = Number(candidate.height || labelHeight);
        }
    }
}

/** Helper generating a unique key for the probe buffer */
const probeBufferKey = stream => stream.itag
    ? `${stream.itag}|${classifySimple(stream.originalUrl || stream.url, stream)}`
    : `${stream.mime || ''}|${stream.url}`;

/**
 * Adds a stream candidate to the tab's in-memory probe buffer.
 *
 * @param {Object} state - Tab in-memory capture state
 * @param {Object} candidate - Captured stream descriptor
 */
function addToProbeBuffer(state, candidate) {
    const incomingKey = probeBufferKey(candidate);
    const previous = Array.isArray(state.probeBuffer) ? state.probeBuffer : [];
    // Prepend new candidate, filter out older items matching incomingKey, limit size
    state.probeBuffer = [candidate, ...previous]
        .filter((stream, index) => probeBufferKey(stream) !== incomingKey || index === 0)
        .slice(0, PROBE_BUFFER_LIMIT);
}

/**
 * Atomically stores a newly captured stream into the persisted tab session.
 *
 * @param {number} tabId - Browser tab ID
 * @param {Object} session - Current session snapshot
 * @param {Object} candidate - Captured stream descriptor
 * @returns {Promise<Object>}
 */
async function storeCandidateInSession(tabId, candidate, forFanOut = false) {
    let stored = null;
    await queueSessionMutation(tabId, current => {
        if (!streamBelongsToSession(candidate, current, { forFanOut })) return false;
        const state = streamCaptureState(tabId);
        const probe = state.activeProbe;
        if (probe && candidate.capturedAt >= probe.startedAt) {
            tagCandidateWithProbe(candidate, probe);
            addToProbeBuffer(state, candidate);
        }
        pushRecentStream(tabId, candidate);
        stored = current;
        const activeProbe = current.activeQualityProbe;
        if (activeProbe && Number(candidate.capturedAt) >= Number(activeProbe.startedAt || 0)) {
            tagCandidateWithProbe(candidate, activeProbe);
            current.probeCandidates = addUniqueCandidate(current.probeCandidates, candidate, PROBE_BUFFER_LIMIT);
        }

        const kind = classifySimple(candidate.originalUrl || candidate.url, candidate);
        if (kind === 'audio') {
            current.audio = candidate.url;
            current.audioOriginal = candidate.originalUrl;
            current.audioCandidates = addUniqueCandidate(current.audioCandidates, candidate, 8);
            current.formats = current.formats || { video: [], audio: [], progressive: [] };
            current.formats.audio = [{
                ...candidate,
                url: current.audio,
                originalUrl: current.audioOriginal,
                id: candidate.id || `audio:${candidate.itag || formatHash(current.audio)}`
            }];
        } else {
            current.video = candidate.url;
            current.videoOriginal = candidate.originalUrl;
            current.videoCandidates = addUniqueCandidate(current.videoCandidates, candidate, 24);
            current.formats = current.formats || { video: [], audio: [], progressive: [] };

            // Segregate muxed progressive formats from separate adaptive video streams
            if (typeof isMuxedStream === 'function' && isMuxedStream(candidate)) {
                current.formats.progressive = mergeFormatLists(
                    current.formats.progressive,
                    [{ ...candidate, progressive: true }],
                    byHeightWidthThenSize,
                    24
                );
            } else {
                current.formats.video = mergeFormatLists(
                    current.formats.video,
                    [candidate],
                    byHeightWidthThenSize,
                    48
                );
            }
        }
        current.playbackStarted = true;
        current.streamCaptureEnabled = true;
        return current;
    });
    if (stored) notifyTabOfStream(tabId, stored, candidate);
    return !!stored;
}
/**
 * Notifies content script in the browser tab that a new media stream has been intercepted.
 *
 * @param {number} tabId - Target tab ID
 * @param {Object} session - Session snapshot
 * @param {Object} candidate - Captured stream descriptor
 */
function notifyTabOfStream(tabId, session, candidate) {
    if (!Number.isInteger(tabId) || tabId < 0) return;
    getStoredSession(Number(tabId))
        .then(latest => sendTab(Number(tabId), {
            type: 'videoStreamDetected',
            stream: candidate,
            fileId: latest?.fileId || session?.fileId || candidate.fileId || '',
            viewerSessionId: latest?.viewerSessionId || session?.viewerSessionId || '',
            formats: {
                video: latest?.formats?.video || latest?.videoCandidates || [],
                audio: latest?.formats?.audio || latest?.audioCandidates || [],
                progressive: latest?.formats?.progressive || []
            }
        }))
        .catch(() => {});
}

/**
 * Matches an orphaned stream against all open Drive tab sessions.
 *
 * PURPOSE:
 * Some network requests have `tabId = -1` (e.g. requests made from sandboxed workers,
 * iframes, or detached contexts). When this happens, `fanOutToActiveSessions` searches
 * all open sessions and attaches the stream to the session with matching fileId.
 *
 * @param {Object} candidate - Stream descriptor
 */
async function fanOutToActiveSessions(candidate) {
    if (!candidate.fileId) return;
    const sessions = await loadSessions();
    for (const [key, session] of Object.entries(sessions)) {
        if (streamBelongsToSession(candidate, session, { forFanOut: true })) {
            await storeCandidateInSession(Number(key), candidate, true);
        }
    }
}
/**
 * Remembers a request ID to prevent duplicate processing within 15 seconds.
 *
 * @param {string} requestId - Chrome webRequest ID
 * @returns {boolean} True if request was already processed
 */
function rememberRequestId(requestId) {
    const id = String(requestId || '');
    if (!id) return false;
    const now = Date.now();

    // Garbage collect expired IDs when Map gets large
    if (RECENT_REQUEST_IDS.size > 200) {
        for (const [k, exp] of RECENT_REQUEST_IDS) {
            if (exp <= now) RECENT_REQUEST_IDS.delete(k);
        }
    }

    if (RECENT_REQUEST_IDS.has(id)) return true; // Already processed
    RECENT_REQUEST_IDS.set(id, now + REQUEST_ID_TTL_MS);
    return false;
}

/**
 * Core stream processor: parses, tags, stores, and notifies on intercepted videoplayback URLs.
 *
 * @param {number} tabId - Originating tab ID
 * @param {string} url - Request URL
 * @param {Object} meta - WebRequest event metadata
 */
async function recordNetworkStream(tabId, url, meta = {}) {
    if (!isPlaybackURL(url)) return;
    if (meta.requestId && rememberRequestId(meta.requestId)) return;
    const candidate = buildNetworkCandidate(url, { ...meta, tabId });
    if (!candidate) return;
    if (classifySimple(url, candidate) === 'audio' && !/audio/i.test(candidate.mime)) {
        candidate.mime = 'audio/mp4';
    }

    try {
        if (Number.isInteger(tabId) && tabId >= 0) {
            if (await storeCandidateInSession(tabId, candidate)) return;
        }
        await fanOutToActiveSessions(candidate);
    } catch (error) {
        console.warn('Could not store playback track:', error?.name);
    }
}
/**
 * Event Listener: chrome.webRequest.onBeforeRequest
 *
 * PURPOSE:
 * Catches HTTP media requests at the earliest possible stage, before the browser
 * transmits bytes over the network wire.
 */
chrome.webRequest.onBeforeRequest.addListener(details => {
    const url = String(details.url || '');
    if (!url.includes('videoplayback')) return;
    recordNetworkStream(Number(details.tabId), url, {
        source: 'webRequest',
        requestId: details.requestId,
        frameId: details.frameId,
        resourceType: details.type,
        tabId: details.tabId
    });
}, { urls: ['<all_urls>'] });

/**
 * Event Listener: chrome.webRequest.onResponseStarted
 *
 * PURPOSE:
 * Catches HTTP media responses as soon as headers are received from the server.
 * Provides a reliable second opportunity to capture streams if onBeforeRequest
 * fired before extension initialization.
 */
try {
    chrome.webRequest.onResponseStarted.addListener(details => {
        const url = String(details.url || '');
        if (!url.includes('videoplayback')) return;
        recordNetworkStream(Number(details.tabId), url, {
            source: 'webRequest-response',
            requestId: details.requestId,
            frameId: details.frameId,
            resourceType: details.type,
            tabId: details.tabId
        });
    }, { urls: ['<all_urls>'] });
} catch (_) {}
