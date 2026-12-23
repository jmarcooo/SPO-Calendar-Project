const WP_LS_KEY = 'spo_winner_picker_local_v3';
const WP_IDB_NAME = 'spo_winner_picker_db';
const WP_IDB_STORE = 'session';
const WP_IDB_KEY = 'current_v3';

let wpState = createEmptyState();
let wpPage = 1;
let wpPerPage = 24;
let wpShowAll = false;
let wpMinStarThreshold = 4;
let wpTopN = 5;
const wpActiveHlsMap = new Map();
const wpCardMediaIndex = new Map();
const wpExpandedCreators = new Set();
const wpSelectedCreators = new Set();
let wpR2SortCol = '';
let wpR2SortDir = 'desc';
let wpR3EntriesOp = 'all';
let wpR3EntriesVal = '';
let wpLightboxGallery = [];
let wpLightboxIndex = 0;

function createEmptyState() {
    return {
        fileName: '',
        uploadedAt: '',
        currentRound: 1,
        hasEngagementMetrics: false,
        totalBudget: 0,
        creatorPrizes: {},
        posts: []
    };
}

// --- Local-only persistence (IndexedDB primary + localStorage mirror/fallback; NEVER synced to Firebase) ---
function openWPDB() {
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) {
            reject(new Error('IndexedDB unavailable'));
            return;
        }
        const req = indexedDB.open(WP_IDB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(WP_IDB_STORE)) {
                db.createObjectStore(WP_IDB_STORE);
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function loadLocalState() {
    const normalize = (data) => ({
        ...createEmptyState(),
        ...data,
        totalBudget: Number(data.totalBudget) || 0,
        creatorPrizes: (data.creatorPrizes && typeof data.creatorPrizes === 'object') ? data.creatorPrizes : {},
        posts: Array.isArray(data.posts) ? data.posts.map(p => ({ ...p, inRound2: Boolean(p.eligible) })) : []
    });

    try {
        const db = await openWPDB();
        const data = await new Promise((resolve, reject) => {
            const tx = db.transaction(WP_IDB_STORE, 'readonly');
            const store = tx.objectStore(WP_IDB_STORE);
            const getReq = store.get(WP_IDB_KEY);
            getReq.onsuccess = () => resolve(getReq.result || null);
            getReq.onerror = () => reject(getReq.error);
        });
        db.close();
        if (data && typeof data === 'object' && Array.isArray(data.posts)) {
            return normalize(data);
        }
    } catch (e) {
        // Fallback to localStorage below
    }

    try {
        const raw = localStorage.getItem(WP_LS_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.posts)) {
                return normalize(parsed);
            }
        }
    } catch (e) {
        console.warn('Failed to parse local winner picker state', e);
    }
    return createEmptyState();
}

async function saveLocalState() {
    try {
        const db = await openWPDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(WP_IDB_STORE, 'readwrite');
            tx.objectStore(WP_IDB_STORE).put(wpState, WP_IDB_KEY);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) {
        console.warn('IndexedDB save fallback to localStorage', e);
    }

    try {
        localStorage.setItem(WP_LS_KEY, JSON.stringify(wpState));
    } catch (e) {
        // Ignore QuotaExceededError — IndexedDB already stored the full dataset
    }
}

async function clearLocalState() {
    destroyAllHlsInstances();
    wpCardMediaIndex.clear();
    wpExpandedCreators.clear();
    wpSelectedCreators.clear();
    wpR2SortCol = '';
    wpR2SortDir = 'desc';
    wpR3EntriesOp = 'all';
    wpR3EntriesVal = '';
    wpState = createEmptyState();
    wpPage = 1;
    wpShowAll = false;
    try {
        localStorage.removeItem(WP_LS_KEY);
    } catch (e) {}
    try {
        const db = await openWPDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(WP_IDB_STORE, 'readwrite');
            tx.objectStore(WP_IDB_STORE).delete(WP_IDB_KEY);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) {}
}

// --- HLS Video Player Lifecycle ---
function destroyAllHlsInstances() {
    wpActiveHlsMap.forEach(hls => {
        try { hls.destroy(); } catch (e) {}
    });
    wpActiveHlsMap.clear();
}

function destroyHlsIn(rootEl) {
    if (!rootEl) return;
    rootEl.querySelectorAll('video[data-hls-src]').forEach(video => {
        const hls = wpActiveHlsMap.get(video);
        if (hls) {
            try { hls.destroy(); } catch (e) {}
            wpActiveHlsMap.delete(video);
        }
    });
}

function initInlineHlsVideos(rootEl = null) {
    if (!rootEl) {
        destroyAllHlsInstances();
    } else {
        destroyHlsIn(rootEl);
    }
    const scope = rootEl || document.getElementById('wp-posts-grid');
    if (!scope) return;

    const videos = scope.querySelectorAll('video[data-hls-src]');
    videos.forEach(video => {
        const src = video.getAttribute('data-hls-src');
        if (!src) return;
        const isHls = /\.m3u8(\?|#|$)/i.test(src);

        if (isHls && typeof window.Hls !== 'undefined' && window.Hls.isSupported()) {
            const hls = new window.Hls({ autoStartLoad: false, capLevelToPlayerSize: true });
            hls.loadSource(src);
            hls.attachMedia(video);
            // Load stream chunks on first play or hover so 20+ cards stay super lightweight
            let loaded = false;
            const triggerLoad = () => {
                if (!loaded) {
                    loaded = true;
                    hls.startLoad();
                }
            };
            video.addEventListener('play', triggerLoad, { once: true });
            video.addEventListener('mouseenter', triggerLoad, { once: true });
            wpActiveHlsMap.set(video, hls);
        } else if (video.canPlayType('application/vnd.apple.mpegurl') || !isHls) {
            video.src = src;
        }
    });
}

// --- Helpers ---
function esc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function cleanVal(v) {
    const s = String(v ?? '').trim();
    if (!s || s === 'NULL' || s === 'null' || s === 'None' || s === '-') return '';
    return s;
}

function toNum(v) {
    const s = cleanVal(v);
    if (!s) return 0;
    const n = parseFloat(s.replace(/,/g, ''));
    return Number.isFinite(n) ? n : 0;
}

function formatNumber(n) {
    return (Number(n) || 0).toLocaleString();
}

function normalizeHeader(h) {
    return String(h || '').trim().toLowerCase();
}

function findColIdx(headers, patterns) {
    for (const p of patterns) {
        const idx = headers.findIndex(h => {
            const norm = normalizeHeader(h);
            return p instanceof RegExp ? p.test(norm) : (norm === p || norm.includes(p));
        });
        if (idx !== -1) return idx;
    }
    return -1;
}

function extractHashtagsAndCleanText(rawContent, rawTitle = '') {
    const text = String(rawContent || '');
    const hashtags = [];
    const seen = new Set();

    const addTag = (tag) => {
        const cleanTag = tag.trim();
        if (cleanTag && !seen.has(cleanTag.toLowerCase())) {
            seen.add(cleanTag.toLowerCase());
            hashtags.push(cleanTag);
        }
    };

    // Parse {hashtag:Name_123456} -> keep inline as plain #Name text
    let cleaned = text.replace(/\{hashtag:([^}_]+)(?:_[^}]*)?\}/gi, (_, tag) => {
        const cleanTag = tag.trim();
        addTag(cleanTag);
        return cleanTag ? `#${cleanTag}` : '';
    });

    // Strip inline #&https://...#& share link wrappers (extracted into links separately)
    cleaned = cleaned.replace(/#&https?:\/\/[^\s#&]+#&/gi, '');
    cleaned = cleaned.replace(/#&https?:\/\/[^\s]+/gi, '');

    // Collect plain #Hashtags from content & title for search/export
    const plainMatches = (`${cleaned} ${rawTitle}`).match(/#[A-Za-z0-9_\u4e00-\u9fa5]+/g) || [];
    plainMatches.forEach(m => addTag(m.slice(1)));

    return {
        hashtags,
        cleanText: cleaned.replace(/\n{3,}/g, '\n\n').trim()
    };
}

function classifyUrl(url, headerHint = '') {
    const lowerUrl = url.toLowerCase();
    const lowerHeader = headerHint.toLowerCase();

    const isVideoExt = /\.(mp4|webm|mov|m4v|ogg|m3u8)(\?|#|$)/i.test(lowerUrl);
    const isImageExt = /\.(jpg|jpeg|png|gif|webp|avif|bmp|svg)(\?|#|$)/i.test(lowerUrl);

    if (isVideoExt || (/video|视频|shortvideo/.test(lowerUrl) && !isImageExt) || (/video|视频/.test(lowerHeader) && !isImageExt)) {
        return 'video';
    }
    if (isImageExt || (/image|img|pic|photo|cover|thumbnail|图片|封面|海报/.test(lowerHeader) && !isVideoExt)) {
        return 'image';
    }
    return 'link';
}

function extractMediaFromRow(headers, row, idxMediaUrl) {
    const media = [];
    const seenUrls = new Set();

    const processCell = (cellVal, headerName, isPrimaryMediaCol) => {
        const str = cleanVal(cellVal);
        if (!str || !str.includes('http')) return;

        // Supports comma-separated URLs (like media_url with 2-3 .webp files), whitespace, #&url#&, etc.
        const matches = str.match(/https?:\/\/[^\s"'<>|,\];)#]+/gi) || [];
        matches.forEach(rawUrl => {
            const url = rawUrl.replace(/#&$/, '').replace(/[.,;]+$/, '');
            if (!url || seenUrls.has(url)) return;
            seenUrls.add(url);
            media.push({
                type: classifyUrl(url, isPrimaryMediaCol ? 'media_url' : headerName),
                url,
                source: isPrimaryMediaCol ? 'media_url' : headerName
            });
        });
    };

    // Prioritize dedicated media_url column first so images/videos appear before embedded share links
    if (idxMediaUrl >= 0 && idxMediaUrl < row.length) {
        processCell(row[idxMediaUrl], headers[idxMediaUrl] || 'media_url', true);
    }

    row.forEach((cellVal, colIdx) => {
        if (colIdx === idxMediaUrl) return;
        processCell(cellVal, String(headers[colIdx] || ''), false);
    });

    return media;
}

function parseSpreadsheetRows(rows) {
    if (!rows || rows.length < 2) return { posts: [], hasEngagementMetrics: false };

    const headers = rows[0].map(h => String(h ?? '').trim());

    // Primary new query schema columns + backwards-compatible fallbacks
    const idxId = findColIdx(headers, [/^id$/, '贴子id', 'card id', 'post id', 'post_id']);
    const idxTitle = findColIdx(headers, [/^title$/, '标题']);
    const idxContent = findColIdx(headers, [/^content$/, '内容', 'caption', 'description', 'body', 'text']);
    const idxMediaCount = findColIdx(headers, [/^media_count$/, 'media count', '素材数量']);
    const idxMediaUrl = findColIdx(headers, [/^media_url$/, 'media url', 'image url', 'video url', '图片链接', '视频链接']);
    const idxContentLevel = findColIdx(headers, [/^content_level$/, 'content level', '评分', 'rating']);
    const idxCreatedTime = findColIdx(headers, [/^created_time$/, '创建时间', 'created time', 'created_at', 'post time']);
    const idxCreatedBy = findColIdx(headers, [/^created_by$/, '创作者', 'creator', 'author', 'username', 'player']);
    const idxUserType = findColIdx(headers, [/^user_type$/, '创建类型', 'creator type']);
    const idxAuditor = findColIdx(headers, [/^content_level_auditor$/, 'auditor', '审核人']);
    const idxAuditTime = findColIdx(headers, [/^content_level_audit_time$/, 'audit time', '审核时间']);
    const idxRemarks = findColIdx(headers, [/^remarks$/, 'remark', '备注']);

    // Optional older schema columns (kept backwards-compatible)
    const idxContentType = findColIdx(headers, ['素材类型', 'content type', 'media type']);
    const idxGameName = findColIdx(headers, ['游戏名称', 'game name', 'game']);
    const idxImpressions = findColIdx(headers, ['总曝光量', 'total impressions', 'impressions']);
    const idxReach = findColIdx(headers, ['总曝光人数', 'total reach', 'reach']);
    const idxLikes = findColIdx(headers, ['总点赞量', 'total likes', 'likes']);
    const idxComments = findColIdx(headers, ['总评论量', 'total comments', 'comments']);
    const idxShares = findColIdx(headers, ['总分享量', 'total shares', 'shares']);
    const idxEngagements = findColIdx(headers, ['总互动量', 'total engagements', 'engagements']);
    const idxV3Engagements = findColIdx(headers, ['v3+互动量', 'v3+ engagements']);

    const hasEngagementMetrics = idxImpressions !== -1 || idxLikes !== -1 || idxEngagements !== -1;

    const knownIndices = new Set([
        idxId, idxTitle, idxContent, idxMediaCount, idxMediaUrl, idxContentLevel,
        idxCreatedTime, idxCreatedBy, idxUserType, idxAuditor, idxAuditTime, idxRemarks,
        idxContentType, idxGameName, idxImpressions, idxReach, idxLikes, idxComments,
        idxShares, idxEngagements, idxV3Engagements
    ]);

    const posts = [];
    for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row) || row.every(v => !cleanVal(v))) continue;

        const getRaw = (idx) => (idx >= 0 && idx < row.length) ? cleanVal(row[idx]) : '';

        const cardId = getRaw(idxId) || `ROW-${i}`;
        const title = getRaw(idxTitle);
        const rawContent = (idxContent >= 0 && idxContent < row.length) ? String(row[idxContent] ?? '') : '';
        const { hashtags, cleanText } = extractHashtagsAndCleanText(rawContent, title);
        const media = extractMediaFromRow(headers, row, idxMediaUrl);

        const imageItems = media.filter(m => m.type === 'image');
        const videoItems = media.filter(m => m.type === 'video');
        const parsedMediaCount = idxMediaCount >= 0
            ? Math.round(toNum(getRaw(idxMediaCount)))
            : (imageItems.length + videoItems.length);

        let contentType = getRaw(idxContentType);
        if (!contentType) {
            if (videoItems.length > 0) contentType = 'Video';
            else if (imageItems.length > 0 || parsedMediaCount > 0) contentType = 'Image';
            else contentType = 'Text Only';
        } else {
            if (contentType === '图片') contentType = 'Image';
            else if (contentType === '视频') contentType = 'Video';
            else if (contentType === '文本') contentType = 'Text Only';
        }

        const contentLevelRaw = getRaw(idxContentLevel);
        const contentLevel = contentLevelRaw !== '' ? Math.round(toNum(contentLevelRaw)) : null;

        const extraFields = {};
        headers.forEach((h, colIdx) => {
            if (!h || knownIndices.has(colIdx)) return;
            const norm = normalizeHeader(h);
            if (/v3\+|人数|用户数|点击量|曝光|点赞|评论|分享|投票|互动/.test(norm)) return;
            const val = cleanVal(row[colIdx]);
            if (!val || val === '0' || /^https?:\/\//i.test(val)) return;
            extraFields[h] = val;
        });

        posts.push({
            id: `post_${i}_${cardId}`,
            rowNum: i,
            cardId,
            title,
            content: cleanText,
            hashtags,
            mediaCount: parsedMediaCount,
            media,
            contentType,
            contentLevel,
            createdTime: getRaw(idxCreatedTime),
            creator: getRaw(idxCreatedBy) || 'Unknown',
            creatorType: getRaw(idxUserType) || 'UGC',
            auditor: getRaw(idxAuditor),
            auditTime: getRaw(idxAuditTime),
            remarks: getRaw(idxRemarks),
            gameName: getRaw(idxGameName),
            metrics: {
                impressions: toNum(getRaw(idxImpressions)),
                reach: toNum(getRaw(idxReach)),
                likes: toNum(getRaw(idxLikes)),
                comments: toNum(getRaw(idxComments)),
                shares: toNum(getRaw(idxShares)),
                engagements: toNum(getRaw(idxEngagements)),
                v3Engagements: toNum(getRaw(idxV3Engagements))
            },
            extraFields,
            // 3-round judging state
            eligible: false,
            inRound2: false,
            judgeRating: 0,
            judgeNote: '',
            inRound3: false,
            isWinner: false,
            winnerRank: null
        });
    }

    return { posts, hasEngagementMetrics };
}

// --- File Upload ---
window.wpHandleFileUpload = (event) => {
    const file = event.target?.files?.[0];
    if (!file) return;

    if (typeof XLSX === 'undefined') {
        if (window.showToast) window.showToast('Spreadsheet parser (SheetJS) is not loaded.', 'error');
        return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
        try {
            const data = new Uint8Array(e.target.result);
            const wb = XLSX.read(data, { type: 'array', raw: false });
            const firstSheet = wb.Sheets[wb.SheetNames[0]];
            const rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: '', raw: false });
            const { posts: parsedPosts, hasEngagementMetrics } = parseSpreadsheetRows(rows);

            if (parsedPosts.length === 0) {
                if (window.showToast) window.showToast('No post rows found in the uploaded file.', 'error');
                return;
            }

            wpCardMediaIndex.clear();
            wpExpandedCreators.clear();
            wpSelectedCreators.clear();
            wpR2SortCol = '';
            wpR2SortDir = 'desc';
            wpState.fileName = file.name;
            wpState.uploadedAt = new Date().toLocaleString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
            wpState.currentRound = 1;
            wpState.hasEngagementMetrics = hasEngagementMetrics;
            wpState.totalBudget = 0;
            wpState.creatorPrizes = {};
            wpState.posts = parsedPosts;
            wpPage = 1;
            wpShowAll = false;

            await saveLocalState();
            populateFilterDropdowns();
            renderWorkspace();
            if (window.showToast) window.showToast(`Loaded ${parsedPosts.length} campaign posts locally!`, 'success');
        } catch (err) {
            console.error('Winner Picker upload error:', err);
            if (window.showToast) window.showToast('Failed to parse file. Please upload a valid Excel or CSV export.', 'error');
        }
    };
    reader.readAsArrayBuffer(file);
    event.target.value = '';
};

// --- Dynamic Filter Dropdowns ---
function populateFilterDropdowns() {
    const levels = [...new Set(wpState.posts.map(p => p.contentLevel).filter(l => l !== null && l !== undefined))].sort((a, b) => b - a);
    const contentTypes = [...new Set(wpState.posts.map(p => p.contentType).filter(Boolean))].sort();
    const presetUserTypes = ['PGC', 'UGC', 'Content Writer'];
    const userTypesMap = new Map();
    presetUserTypes.forEach(u => userTypesMap.set(u.toLowerCase(), u));
    wpState.posts.forEach(p => {
        const val = String(p.creatorType || '').trim();
        if (val && !userTypesMap.has(val.toLowerCase())) {
            userTypesMap.set(val.toLowerCase(), val);
        }
    });
    const userTypes = [...userTypesMap.values()];
    const remarksList = [...new Set(wpState.posts.map(p => p.remarks).filter(Boolean))].sort();
    const auditors = [...new Set(wpState.posts.map(p => p.auditor).filter(Boolean))].sort();

    const lvlSel = document.getElementById('wp-filter-level');
    if (lvlSel) {
        const cur = lvlSel.value;
        let html = '<option value="All">All Levels</option>';
        if (levels.some(l => l >= 3)) {
            html += '<option value="gte3">Level ≥ 3</option>';
        }
        if (levels.some(l => l >= 2)) {
            html += '<option value="gte2">Level ≥ 2</option>';
        }
        levels.forEach(l => {
            html += `<option value="${l}">Level ${l}</option>`;
        });
        lvlSel.innerHTML = html;
        lvlSel.value = cur && [...lvlSel.options].some(o => o.value === cur) ? cur : 'All';
    }

    const mtSel = document.getElementById('wp-filter-content-type');
    if (mtSel) {
        const cur = mtSel.value;
        let html = '<option value="All">All Media Types</option><option value="hasMedia">Has Media (≥ 1)</option>';
        contentTypes.forEach(t => {
            html += `<option value="${esc(t)}">${esc(t)}</option>`;
        });
        mtSel.innerHTML = html;
        mtSel.value = cur && [...mtSel.options].some(o => o.value === cur) ? cur : 'All';
    }

    const utSel = document.getElementById('wp-filter-user-type');
    if (utSel) {
        const cur = utSel.value;
        utSel.innerHTML = '<option value="All">All User Types</option>' +
            userTypes.map(u => `<option value="${esc(u)}">${esc(u)}</option>`).join('');
        utSel.classList.remove('hidden');
        utSel.value = userTypes.includes(cur) ? cur : 'All';
    }

    const remSel = document.getElementById('wp-filter-remarks');
    if (remSel) {
        const cur = remSel.value;
        remSel.innerHTML = '<option value="All">All Remarks</option>' +
            remarksList.map(r => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
        remSel.classList.toggle('hidden', remarksList.length === 0);
        remSel.value = remarksList.includes(cur) ? cur : 'All';
    }

    const audSel = document.getElementById('wp-filter-auditor');
    if (audSel) {
        const cur = audSel.value;
        audSel.innerHTML = '<option value="All">All Auditors</option>' +
            auditors.map(a => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
        audSel.classList.toggle('hidden', auditors.length === 0);
        audSel.value = auditors.includes(cur) ? cur : 'All';
    }

    // Add engagement sort options if the uploaded file includes engagement metrics
    const sortSel = document.getElementById('wp-sort-select');
    if (sortSel) {
        const cur = sortSel.value;
        let opts = `
            <option value="default">Sort: Default</option>
            <option value="contentLevel">Sort: Highest Content Level</option>
            <option value="judgeRating">Sort: Highest Judge Rating</option>
            <option value="prizeAmount">Sort: Highest Prize</option>
            <option value="mediaCount">Sort: Most Media</option>
            <option value="newest">Sort: Newest Created</option>
            <option value="oldest">Sort: Oldest Created</option>
        `;
        if (wpState.hasEngagementMetrics) {
            opts += `
                <option value="engagements">Sort: Most Engagements</option>
                <option value="likes">Sort: Most Likes</option>
            `;
        }
        sortSel.innerHTML = opts;
        sortSel.value = [...sortSel.options].some(o => o.value === cur) ? cur : 'default';
    }

    updateStatusFilterOptions();
}

function updateStatusFilterOptions() {
    const statusSel = document.getElementById('wp-filter-status');
    if (!statusSel) return;

    if (wpState.currentRound === 1) {
        statusSel.innerHTML = `
            <option value="All">All Posts</option>
            <option value="selected">Eligible Only</option>
            <option value="unselected">Not Selected</option>
        `;
    } else if (wpState.currentRound === 2) {
        statusSel.innerHTML = `
            <option value="All">All Round 2</option>
            <option value="allocated">Winners (Prize &gt; ₱0)</option>
            <option value="unallocated">No Prize (₱0)</option>
            <option value="unrated">Unrated Only</option>
            <option value="rated">Rated Only</option>
        `;
    } else {
        statusSel.innerHTML = `
            <option value="All">All Winners</option>
        `;
    }
}

function getPostsForCurrentRound() {
    if (wpState.currentRound === 1) return wpState.posts;
    if (wpState.currentRound === 2) return wpState.posts.filter(p => p.eligible);
    return wpState.posts.filter(p => p.eligible && getCreatorPrize(p.creator) > 0);
}

function getFilteredSortedPosts() {
    let list = [...getPostsForCurrentRound()];

    const search = (document.getElementById('wp-search-input')?.value || '').trim().toLowerCase();
    const levelVal = document.getElementById('wp-filter-level')?.value || 'All';
    const contentType = document.getElementById('wp-filter-content-type')?.value || 'All';
    const userType = document.getElementById('wp-filter-user-type')?.value || 'All';
    const remarks = document.getElementById('wp-filter-remarks')?.value || 'All';
    const auditor = document.getElementById('wp-filter-auditor')?.value || 'All';
    const status = document.getElementById('wp-filter-status')?.value || 'All';
    const sortBy = document.getElementById('wp-sort-select')?.value || 'default';

    list = list.filter(p => {
        if (levelVal === 'gte3') {
            if ((p.contentLevel ?? -1) < 3) return false;
        } else if (levelVal === 'gte2') {
            if ((p.contentLevel ?? -1) < 2) return false;
        } else if (levelVal !== 'All') {
            if (String(p.contentLevel) !== levelVal) return false;
        }

        if (contentType === 'hasMedia') {
            const hasMedia = p.mediaCount > 0 || (p.media && p.media.some(m => m.type === 'image' || m.type === 'video'));
            if (!hasMedia) return false;
        } else if (contentType !== 'All' && p.contentType !== contentType) {
            return false;
        }

        if (userType !== 'All' && (p.creatorType || '').toLowerCase() !== userType.toLowerCase()) return false;
        if (remarks !== 'All' && p.remarks !== remarks) return false;
        if (auditor !== 'All' && p.auditor !== auditor) return false;

        if (wpState.currentRound === 1) {
            if (status === 'selected' && !p.eligible) return false;
            if (status === 'unselected' && p.eligible) return false;
        } else if (wpState.currentRound === 2) {
            const cPrize = getCreatorPrize(p.creator);
            if (status === 'allocated' && cPrize <= 0) return false;
            if (status === 'unallocated' && cPrize > 0) return false;
            if (status === 'unrated' && p.judgeRating > 0) return false;
            if (status === 'rated' && p.judgeRating === 0) return false;
            if (status === 'inRound3' && !p.inRound3) return false;
        } else {
            if (status === 'winners' && !p.isWinner) return false;
            if (status === 'nonwinners' && p.isWinner) return false;
        }

        if (search) {
            const hay = `${p.cardId} ${p.creator} ${p.creatorType} ${p.title} ${p.content} ${p.hashtags.join(' ')} ${p.auditor} ${p.remarks} ${p.gameName} ${p.judgeNote}`.toLowerCase();
            if (!hay.includes(search)) return false;
        }
        return true;
    });

    if (sortBy === 'judgeRating' || (sortBy === 'default' && wpState.currentRound === 3)) {
        list.sort((a, b) => {
            if (wpState.currentRound === 3 && a.isWinner !== b.isWinner) return a.isWinner ? -1 : 1;
            if (wpState.currentRound === 3 && a.isWinner && b.isWinner && (a.winnerRank || 999) !== (b.winnerRank || 999)) {
                return (a.winnerRank || 999) - (b.winnerRank || 999);
            }
            if (b.judgeRating !== a.judgeRating) return b.judgeRating - a.judgeRating;
            if (getCreatorPrize(b.creator) !== getCreatorPrize(a.creator)) return getCreatorPrize(b.creator) - getCreatorPrize(a.creator);
            if ((b.contentLevel ?? -1) !== (a.contentLevel ?? -1)) return (b.contentLevel ?? -1) - (a.contentLevel ?? -1);
            return (b.mediaCount || 0) - (a.mediaCount || 0);
        });
    } else if (sortBy === 'prizeAmount') {
        list.sort((a, b) => (getCreatorPrize(b.creator) - getCreatorPrize(a.creator)) || (b.judgeRating - a.judgeRating));
    } else if (sortBy === 'contentLevel') {
        list.sort((a, b) => ((b.contentLevel ?? -1) - (a.contentLevel ?? -1)) || ((b.mediaCount || 0) - (a.mediaCount || 0)));
    } else if (sortBy === 'mediaCount') {
        list.sort((a, b) => (b.mediaCount || 0) - (a.mediaCount || 0));
    } else if (sortBy === 'newest') {
        list.sort((a, b) => (b.createdTime || '').localeCompare(a.createdTime || ''));
    } else if (sortBy === 'oldest') {
        list.sort((a, b) => (a.createdTime || '').localeCompare(b.createdTime || ''));
    } else if (sortBy === 'engagements') {
        list.sort((a, b) => b.metrics.engagements - a.metrics.engagements);
    } else if (sortBy === 'likes') {
        list.sort((a, b) => b.metrics.likes - a.metrics.likes);
    }

    return list;
}

// --- Round Stepper & Action Bars ---
function getActiveR3EntriesFilter() {
    const num = parseInt(wpR3EntriesVal, 10);
    if (wpR3EntriesOp === 'all' || !Number.isFinite(num) || num < 1) {
        return { active: false, op: 'all', val: null, label: '' };
    }
    const opSymbol = wpR3EntriesOp === 'gte' ? '≥' : (wpR3EntriesOp === 'lte' ? '≤' : '=');
    return {
        active: true,
        op: wpR3EntriesOp,
        val: num,
        label: `${opSymbol} ${num} eligible ${num === 1 ? 'post' : 'posts'}`
    };
}

function matchesR3EntriesFilter(entriesCount) {
    const f = getActiveR3EntriesFilter();
    if (!f.active) return true;
    if (f.op === 'gte') return entriesCount >= f.val;
    if (f.op === 'lte') return entriesCount <= f.val;
    if (f.op === 'eq') return entriesCount === f.val;
    return true;
}

function getRound3WinnersSummary(applyFilter = false) {
    const eligiblePosts = wpState.posts.filter(p => p.eligible);
    let groups = groupPostsByCreator(eligiblePosts)
        .filter(g => g.prize > 0)
        .sort((a, b) => (b.prize - a.prize) || (b.entriesCount - a.entriesCount) || a.creator.localeCompare(b.creator, undefined, { sensitivity: 'base' }));

    const totalWinnersAll = groups.length;
    const filter = getActiveR3EntriesFilter();
    if (applyFilter && filter.active) {
        groups = groups.filter(g => matchesR3EntriesFilter(g.entriesCount));
    }

    const totalPayout = round2(groups.reduce((sum, g) => sum + g.prize, 0));
    const totalEntries = groups.reduce((sum, g) => sum + g.entriesCount, 0);
    return { winners: groups, totalWinnersAll, totalPayout, totalEntries, filter };
}

function renderStepper() {
    const total = wpState.posts.length;
    const eligibleCount = wpState.posts.filter(p => p.eligible).length;
    const { winners } = getRound3WinnersSummary();

    const r1Badge = document.getElementById('wp-r1-count');
    const r2Badge = document.getElementById('wp-r2-count');
    const r3Badge = document.getElementById('wp-r3-count');
    if (r1Badge) r1Badge.innerText = `${eligibleCount} / ${total}`;
    if (r2Badge) r2Badge.innerText = `${eligibleCount}`;
    if (r3Badge) r3Badge.innerText = winners.length > 0 ? `${winners.length} 🏆` : '0';

    const configs = [
        { id: 'wp-tab-1', round: 1, activeBorder: 'border-peppermint-500 shadow-festive', idleBorder: 'border-cream-200 dark:border-slate-700 hover:border-peppermint-300' },
        { id: 'wp-tab-2', round: 2, activeBorder: 'border-amber-500 shadow-festive', idleBorder: 'border-cream-200 dark:border-slate-700 hover:border-amber-300' },
        { id: 'wp-tab-3', round: 3, activeBorder: 'border-evergreen-500 shadow-festive', idleBorder: 'border-cream-200 dark:border-slate-700 hover:border-evergreen-300' }
    ];

    configs.forEach(c => {
        const el = document.getElementById(c.id);
        if (!el) return;
        const isActive = wpState.currentRound === c.round;
        el.className = `text-left p-4 rounded-2xl border-2 transition-all flex items-center justify-between gap-3 bg-cream-50 dark:bg-slate-800 ${isActive ? c.activeBorder : c.idleBorder}`;
    });
}

// --- Round 2 Prize Budget & Creator Allocation Helpers ---
let wpBudgetSaveTimer = null;

function formatPHP(amount) {
    const num = Number(amount) || 0;
    const abs = Math.abs(num);
    const hasCents = Math.abs(abs - Math.round(abs)) > 0.001;
    const formatted = abs.toLocaleString('en-PH', {
        minimumFractionDigits: hasCents ? 2 : 0,
        maximumFractionDigits: 2
    });
    return num < 0 ? `-₱${formatted}` : `₱${formatted}`;
}

function getCreatorPrize(creator) {
    const key = creator || 'Unknown';
    const val = wpState.creatorPrizes ? wpState.creatorPrizes[key] : 0;
    return Number(val) > 0 ? Number(val) : 0;
}

function getRound2BudgetSummary() {
    const r2Creators = new Set(wpState.posts.filter(p => p.eligible).map(p => p.creator || 'Unknown'));
    let allocated = 0;
    let allocatedUsers = 0;
    r2Creators.forEach(c => {
        const amt = getCreatorPrize(c);
        if (amt > 0) {
            allocated += amt;
            allocatedUsers++;
        }
    });
    allocated = round2(allocated);
    const total = Math.max(0, Number(wpState.totalBudget) || 0);
    const remaining = round2(total - allocated);
    const pct = total > 0 ? Math.round((allocated / total) * 100) : (allocated > 0 ? 100 : 0);
    return { total, allocated, remaining, allocatedUsers, totalCreators: r2Creators.size, pct };
}

function renderRound2BudgetBar() {
    const bar = document.getElementById('wp-r2-budget-bar');
    if (!bar) return;

    const show = wpState.currentRound === 2 && wpState.posts.length > 0;
    bar.classList.toggle('hidden', !show);
    if (!show) return;

    const { total, allocated, remaining, allocatedUsers, pct } = getRound2BudgetSummary();

    const budgetInput = document.getElementById('wp-budget-input');
    if (budgetInput && document.activeElement !== budgetInput) {
        budgetInput.value = total > 0 ? String(total) : '';
    }

    const allocEl = document.getElementById('wp-budget-allocated');
    const usersEl = document.getElementById('wp-budget-allocated-users');
    const remEl = document.getElementById('wp-budget-remaining');
    const remBox = document.getElementById('wp-budget-remaining-box');
    const progEl = document.getElementById('wp-budget-progress');
    const pctEl = document.getElementById('wp-budget-pct');

    if (allocEl) allocEl.innerText = formatPHP(allocated);
    if (usersEl) usersEl.innerText = `(${allocatedUsers} ${allocatedUsers === 1 ? 'user' : 'users'})`;
    if (remEl) remEl.innerText = formatPHP(remaining);

    const isOver = remaining < 0;
    if (remBox) {
        remBox.className = isOver
            ? 'flex items-center gap-2 px-3 py-1.5 rounded-xl bg-peppermint-50 dark:bg-peppermint-900/40 border border-peppermint-300 dark:border-peppermint-700 text-peppermint-700 dark:text-peppermint-300'
            : 'flex items-center gap-2 px-3 py-1.5 rounded-xl bg-evergreen-50 dark:bg-evergreen-900/30 border border-evergreen-200 dark:border-evergreen-800 text-evergreen-700 dark:text-evergreen-300';
    }
    if (progEl) {
        progEl.style.width = `${Math.min(100, Math.max(0, pct))}%`;
        progEl.className = isOver
            ? 'h-full bg-gradient-to-r from-peppermint-500 to-rose-600 rounded-full transition-all duration-200'
            : 'h-full bg-gradient-to-r from-evergreen-500 to-amber-500 rounded-full transition-all duration-200';
    }
    if (pctEl) {
        pctEl.innerText = isOver ? `${pct}% (Over!)` : `${pct}%`;
        pctEl.className = isOver
            ? 'text-[11px] font-fun font-bold text-peppermint-600 dark:text-peppermint-400 shrink-0'
            : 'text-[11px] font-fun font-bold text-gingerbread-600 dark:text-amber-200 shrink-0';
    }
}

function scheduleBudgetSave(immediate = false) {
    if (wpBudgetSaveTimer) clearTimeout(wpBudgetSaveTimer);
    if (immediate) {
        saveLocalState();
    } else {
        wpBudgetSaveTimer = setTimeout(() => saveLocalState(), 250);
    }
}

window.wpSetTotalBudget = (val) => {
    const num = parseFloat(val);
    wpState.totalBudget = Number.isFinite(num) && num > 0 ? num : 0;
    renderRound2BudgetBar();
    scheduleBudgetSave(false);
};

window.wpResetBudget = async () => {
    wpState.totalBudget = 0;
    wpState.creatorPrizes = {};
    const budgetInput = document.getElementById('wp-budget-input');
    const bulkAmount = document.getElementById('wp-bulk-prize-amount');
    if (budgetInput) budgetInput.value = '';
    if (bulkAmount) bulkAmount.value = '';
    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderRound2BudgetBar();
    renderPostsGrid();
    if (window.showToast) window.showToast('Budget and prize allocations reset!', 'success');
};

window.wpUpdateCreatorPrize = (inputEl, immediateSave = false) => {
    const creatorKey = inputEl?.dataset?.wpCreatorPrize;
    if (!creatorKey) return;
    const num = parseFloat(inputEl.value);
    if (!wpState.creatorPrizes || typeof wpState.creatorPrizes !== 'object') {
        wpState.creatorPrizes = {};
    }
    if (Number.isFinite(num) && num > 0) {
        wpState.creatorPrizes[creatorKey] = num;
    } else {
        delete wpState.creatorPrizes[creatorKey];
    }

    const hasPrize = getCreatorPrize(creatorKey) > 0;
    const wrap = inputEl.closest('[data-wp-prize-wrap]');
    if (wrap) {
        wrap.classList.toggle('border-evergreen-400', hasPrize);
        wrap.classList.toggle('bg-evergreen-50/80', hasPrize);
        wrap.classList.toggle('dark:bg-evergreen-900/30', hasPrize);
        wrap.classList.toggle('border-cream-300', !hasPrize);
        wrap.classList.toggle('bg-white', !hasPrize);
    }

    const row = inputEl.closest('tr[data-wp-creator-row]');
    const statusCell = row ? row.querySelector('[data-wp-winner-cell]') : null;
    if (statusCell) {
        statusCell.innerHTML = hasPrize
            ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-evergreen-600 text-white"><i class="fa-solid fa-trophy mr-1 text-[9px]"></i>Winner</span>'
            : '<span class="text-[11px] text-stone-400 dark:text-slate-500">&mdash;</span>';
    }

    renderRound2BudgetBar();
    renderStepper();
    renderRoundActionBar();
    scheduleBudgetSave(immediateSave);
};

function renderRoundActionBar() {
    const bar = document.getElementById('wp-round-action-bar');
    if (!bar) return;

    const fileMeta = `<span class="text-xs text-stone-500 dark:text-slate-400 flex items-center gap-1.5"><i class="fa-solid fa-file-excel text-evergreen-600"></i><strong class="text-gingerbread-700 dark:text-amber-200">${esc(wpState.fileName)}</strong> <span>(${wpState.posts.length} posts)</span></span>`;

    if (wpState.currentRound === 1) {
        const eligibleCount = wpState.posts.filter(p => p.eligible).length;
        bar.innerHTML = `
            <div class="flex flex-wrap items-center gap-3">
                ${fileMeta}
                <div class="flex items-center gap-1.5">
                    <button type="button" onclick="window.wpBulkSelectFiltered(true)" class="px-2.5 py-1 rounded-lg text-xs font-semibold bg-evergreen-50 dark:bg-evergreen-900/30 text-evergreen-700 dark:text-evergreen-300 border border-evergreen-200 dark:border-evergreen-800 hover:bg-evergreen-100 transition-colors">
                        <i class="fa-solid fa-check-double mr-1"></i>Select All Filtered
                    </button>
                    <button type="button" onclick="window.wpBulkSelectFiltered(false)" class="px-2.5 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-700 text-stone-600 dark:text-slate-300 border border-cream-300 dark:border-slate-600 hover:bg-cream-200/50 transition-colors">
                        Unselect Filtered
                    </button>
                </div>
                <span class="hidden xl:inline-flex items-center gap-1 text-[11px] text-stone-500 dark:text-slate-400">
                    <i class="fa-solid fa-bolt text-amber-500"></i>
                    <span>Tip: Click a card's text to toggle Eligible (auto-syncs to Round 2)</span>
                </span>
            </div>
            <button type="button" onclick="window.wpSwitchRound(2)" class="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-fun font-bold text-white bg-gradient-to-r from-peppermint-500 to-amber-500 hover:from-peppermint-600 hover:to-amber-600 shadow-md shadow-peppermint-500/20 transition-all transform active:scale-95">
                <span>Prize Distribution (${eligibleCount})</span>
                <i class="fa-solid fa-arrow-right"></i>
            </button>
        `;
    } else if (wpState.currentRound === 2) {
        const r2Posts = wpState.posts.filter(p => p.eligible);
        const uniqueCreatorsCount = new Set(r2Posts.map(p => p.creator || 'Unknown')).size;
        const { winners } = getRound3WinnersSummary();
        bar.innerHTML = `
            <div class="flex flex-wrap items-center gap-2.5">
                ${fileMeta}
                <span class="text-xs font-semibold px-2.5 py-1 rounded-full bg-cream-200/80 dark:bg-slate-700 text-gingerbread-700 dark:text-amber-200 border border-cream-300 dark:border-slate-600">
                    <i class="fa-solid fa-users mr-1 text-[10px]"></i>${uniqueCreatorsCount} Creator${uniqueCreatorsCount === 1 ? '' : 's'}
                </span>
                <div class="flex items-center gap-1">
                    <button type="button" onclick="window.wpSetAllCreatorGroups(true)" class="px-2.5 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-700 text-gingerbread-700 dark:text-slate-200 border border-cream-300 dark:border-slate-600 hover:bg-cream-200/60 transition-colors">
                        <i class="fa-solid fa-angles-down mr-1 text-[10px]"></i>Expand All
                    </button>
                    <button type="button" onclick="window.wpSetAllCreatorGroups(false)" class="px-2.5 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-700 text-stone-600 dark:text-slate-300 border border-cream-300 dark:border-slate-600 hover:bg-cream-200/60 transition-colors">
                        <i class="fa-solid fa-angles-up mr-1 text-[10px]"></i>Collapse All
                    </button>
                </div>
            </div>
            <button type="button" onclick="window.wpSwitchRound(3)" class="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-fun font-bold text-white bg-gradient-to-r from-peppermint-500 to-amber-500 hover:from-peppermint-600 hover:to-amber-600 shadow-md shadow-peppermint-500/20 transition-all transform active:scale-95">
                <span>Winners Summary (${winners.length})</span>
                <i class="fa-solid fa-arrow-right"></i>
            </button>
        `;
    } else {
        const { winners, totalWinnersAll, totalPayout, filter } = getRound3WinnersSummary(true);
        bar.innerHTML = `
            <div class="flex flex-wrap items-center gap-2.5">
                ${fileMeta}
                <span class="text-xs font-bold font-fun px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                    <i class="fa-solid fa-trophy text-amber-500 mr-1 text-[10px]"></i>${winners.length}${filter.active ? ` / ${totalWinnersAll}` : ''} Winner${winners.length === 1 ? '' : 's'}
                </span>
                <span class="text-xs font-bold font-fun px-2.5 py-1 rounded-full bg-evergreen-100 dark:bg-evergreen-900/40 text-evergreen-800 dark:text-evergreen-300 border border-evergreen-200 dark:border-evergreen-800">
                    <i class="fa-solid fa-coins mr-1 text-[10px]"></i>Total Payout: ${formatPHP(totalPayout)}
                </span>
                ${filter.active ? `
                    <span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800">
                        <i class="fa-solid fa-filter mr-1 text-[9px]"></i>${esc(filter.label)}
                    </span>
                ` : ''}
            </div>
            <button type="button" onclick="window.wpExportAndClear()" class="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-fun font-bold text-white bg-evergreen-600 hover:bg-evergreen-700 shadow-md shadow-evergreen-600/20 transition-all transform active:scale-95">
                <i class="fa-solid fa-file-excel"></i>
                <span>Export Winners Summary (${winners.length}) &amp; Clear Local Data</span>
            </button>
        `;
    }
}

// --- Inline Media & Metadata Renderers ---
function domSafeId(id) {
    return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function renderLinksBlock(post) {
    const links = (post.media || []).filter(m => m.type === 'link');
    if (links.length === 0) return '';
    return `
        <div class="mt-2.5 flex flex-wrap gap-1.5">
            ${links.map((lnk, i) => `
                <a href="${esc(lnk.url)}" target="_blank" rel="noopener" class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-sky-50 dark:bg-sky-900/30 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800 hover:bg-sky-100 transition-colors max-w-full truncate">
                    <i class="fa-solid fa-link text-[10px] shrink-0"></i>
                    <span class="truncate">Shared Post Link${links.length > 1 ? ` #${i + 1}` : ''}</span>
                    <i class="fa-solid fa-up-right-from-square text-[9px] shrink-0"></i>
                </a>
            `).join('')}
        </div>
    `;
}

function renderMediaPanel(post, activeIdx = 0) {
    const visualMedia = (post.media || []).filter(m => m.type === 'image' || m.type === 'video');
    const images = visualMedia.filter(m => m.type === 'image');

    if (visualMedia.length === 0) {
        return `
            <div class="w-full h-full min-h-[180px] rounded-xl border-2 border-dashed border-cream-300/80 dark:border-slate-700 bg-cream-50/70 dark:bg-slate-900/50 flex flex-col items-center justify-center p-4 text-center text-stone-400 dark:text-slate-500">
                <div class="w-9 h-9 rounded-xl bg-cream-200/70 dark:bg-slate-800 flex items-center justify-center text-gingerbread-400 dark:text-slate-500 mb-1.5">
                    <i class="fa-solid fa-align-left text-sm"></i>
                </div>
                <p class="font-fun font-bold text-xs text-gingerbread-600/80 dark:text-slate-400">Text Only</p>
                <p class="text-[10px] mt-0.5">No attached media</p>
            </div>
        `;
    }

    const safeIdx = Math.max(0, Math.min(activeIdx, visualMedia.length - 1));
    const current = visualMedia[safeIdx];
    const hasMultiple = visualMedia.length > 1;
    const prevIdx = (safeIdx - 1 + visualMedia.length) % visualMedia.length;
    const nextIdx = (safeIdx + 1) % visualMedia.length;

    let mainStageHtml = '';
    if (current.type === 'video') {
        const isM3u8 = /\.m3u8(\?|#|$)/i.test(current.url);
        mainStageHtml = `
            <div class="w-full h-[270px] sm:h-[290px] rounded-xl overflow-hidden border border-purple-200 dark:border-purple-800/60 bg-stone-950 flex flex-col relative">
                <div class="flex-1 min-h-0 flex items-center justify-center bg-black relative">
                    <video controls playsinline preload="metadata" data-hls-src="${esc(current.url)}" class="w-full h-full object-contain bg-black"></video>
                    ${hasMultiple ? `
                        <span class="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-full bg-stone-900/75 text-white text-[9px] font-bold pointer-events-none">${safeIdx + 1}/${visualMedia.length}</span>
                    ` : ''}
                </div>
                <div class="px-2.5 py-1 bg-purple-50 dark:bg-slate-900 flex items-center justify-between text-[10px] border-t border-purple-100 dark:border-slate-700 shrink-0">
                    <span class="text-purple-700 dark:text-purple-300 font-semibold truncate">
                        <i class="fa-solid fa-video mr-1"></i>Video${isM3u8 ? ' (HLS)' : ''}
                    </span>
                    <a href="${esc(current.url)}" target="_blank" rel="noopener" class="text-peppermint-600 dark:text-peppermint-400 hover:underline font-semibold shrink-0 ml-1.5">
                        Open <i class="fa-solid fa-up-right-from-square text-[8px]"></i>
                    </a>
                </div>
            </div>
        `;
    } else {
        const imgGalleryIdx = Math.max(0, images.indexOf(current));
        mainStageHtml = `
            <div class="w-full h-[270px] sm:h-[290px] rounded-xl overflow-hidden border border-cream-200 dark:border-slate-700 bg-white dark:bg-slate-950 flex items-center justify-center relative group">
                <img src="${esc(current.url)}" alt="Post media ${safeIdx + 1}" loading="lazy" referrerpolicy="no-referrer" onclick="window.wpOpenPostGallery('${esc(post.id)}', ${imgGalleryIdx})" class="w-full h-full object-contain p-1 select-none cursor-zoom-in" title="Click to open image viewer" onerror="this.style.display='none'; this.nextElementSibling.classList.remove('hidden');">
                <a href="${esc(current.url)}" target="_blank" rel="noopener" class="hidden p-3 text-[11px] text-peppermint-600 dark:text-peppermint-400 hover:underline flex flex-col items-center justify-center gap-1 text-center">
                    <i class="fa-regular fa-image text-xl opacity-70"></i>
                    <span class="font-semibold">Open Image ${safeIdx + 1} <i class="fa-solid fa-up-right-from-square text-[9px]"></i></span>
                </a>
                ${hasMultiple ? `
                    <span class="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-full bg-stone-900/75 text-white text-[9px] font-bold pointer-events-none shadow-xs">${safeIdx + 1}/${visualMedia.length}</span>
                    <button type="button" onclick="window.wpSelectCardMedia('${esc(post.id)}', ${prevIdx})" class="absolute left-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-cream-50/90 dark:bg-slate-800/90 text-gingerbread-700 dark:text-amber-200 hover:bg-white shadow-md border border-cream-200 dark:border-slate-600 flex items-center justify-center transition-opacity" title="Previous media">
                        <i class="fa-solid fa-chevron-left text-[10px]"></i>
                    </button>
                    <button type="button" onclick="window.wpSelectCardMedia('${esc(post.id)}', ${nextIdx})" class="absolute right-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-cream-50/90 dark:bg-slate-800/90 text-gingerbread-700 dark:text-amber-200 hover:bg-white shadow-md border border-cream-200 dark:border-slate-600 flex items-center justify-center transition-opacity" title="Next media">
                        <i class="fa-solid fa-chevron-right text-[10px]"></i>
                    </button>
                ` : ''}
            </div>
        `;
    }

    if (!hasMultiple) {
        return `<div class="w-full">${mainStageHtml}</div>`;
    }

    // Facebook-style side media thumbnails strip
    const sideThumbsHtml = visualMedia.map((item, idx) => {
        const isActive = idx === safeIdx;
        const activeRing = isActive
            ? 'border-peppermint-500 ring-2 ring-peppermint-400/70 opacity-100 shadow-sm'
            : 'border-cream-300 dark:border-slate-600 opacity-75 hover:opacity-100 hover:border-peppermint-300';

        if (item.type === 'video') {
            return `
                <button type="button" data-wp-thumb-idx="${idx}" onclick="window.wpSelectCardMedia('${esc(post.id)}', ${idx})" class="relative shrink-0 w-full flex-1 min-h-[60px] max-h-[92px] rounded-lg overflow-hidden border-2 bg-stone-900 text-white flex flex-col items-center justify-center gap-0.5 transition-all ${activeRing}" title="Show video #${idx + 1}">
                    <i class="fa-solid fa-circle-play text-sm text-purple-300"></i>
                    <span class="text-[9px] font-bold">V${idx + 1}</span>
                </button>
            `;
        }

        return `
            <button type="button" data-wp-thumb-idx="${idx}" onclick="window.wpSelectCardMedia('${esc(post.id)}', ${idx})" class="relative shrink-0 w-full flex-1 min-h-[60px] max-h-[92px] rounded-lg overflow-hidden border-2 bg-white dark:bg-slate-950 flex items-center justify-center transition-all ${activeRing}" title="Show image #${idx + 1}">
                <img src="${esc(item.url)}" alt="Thumb ${idx + 1}" loading="lazy" referrerpolicy="no-referrer" class="w-full h-full object-cover" onerror="this.style.display='none'; this.nextElementSibling.classList.remove('hidden');">
                <span class="hidden text-[9px] font-bold text-gingerbread-600 dark:text-slate-300 flex flex-col items-center gap-0.5 px-0.5">
                    <i class="fa-regular fa-image text-xs"></i>
                    <span>${idx + 1}</span>
                </span>
                <span class="absolute bottom-0.5 right-0.5 px-1 rounded bg-stone-900/75 text-white text-[8px] font-bold pointer-events-none">${idx + 1}</span>
            </button>
        `;
    }).join('');

    return `
        <div class="flex flex-row gap-1.5 items-stretch w-full">
            <div class="flex-1 min-w-0">
                ${mainStageHtml}
            </div>
            <div class="w-14 shrink-0 flex flex-col gap-1.5 overflow-y-auto h-[270px] sm:h-[290px]" data-wp-side-strip="true">
                ${sideThumbsHtml}
            </div>
        </div>
    `;
}

function buildPostUrl(cardId) {
    return `https://bingoplus.com/community/Detail?id=${String(cardId ?? '').trim()}&type=Feed`;
}

window.wpCopyText = async (text, label = 'Copied', btnEl = null) => {
    const value = String(text ?? '');
    if (!value) return;

    let copied = false;
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(value);
            copied = true;
        }
    } catch (e) {}

    if (!copied) {
        try {
            const ta = document.createElement('textarea');
            ta.value = value;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            copied = document.execCommand('copy');
            ta.remove();
        } catch (e) {}
    }

    if (btnEl) {
        const icon = btnEl.querySelector('i');
        if (icon) {
            const origClass = icon.className;
            icon.className = 'fa-solid fa-check text-evergreen-600';
            setTimeout(() => { icon.className = origClass; }, 1400);
        }
    }

    if (window.showToast) {
        window.showToast(copied ? `${label} copied!` : `Could not copy ${label}`, copied ? 'success' : 'error');
    }
};

window.wpCopyPostUrl = (cardId, btnEl = null) => {
    window.wpCopyText(buildPostUrl(cardId), 'Post URL', btnEl);
};

window.wpSelectCardMedia = (postId, idx) => {
    const post = wpState.posts.find(p => p.id === postId);
    if (!post) return;
    const visualMedia = (post.media || []).filter(m => m.type === 'image' || m.type === 'video');
    if (visualMedia.length === 0) return;
    const safeIdx = Math.max(0, Math.min(Number(idx) || 0, visualMedia.length - 1));
    wpCardMediaIndex.set(postId, safeIdx);

    const pane = document.getElementById(`wp-media-pane-${domSafeId(postId)}`);
    if (!pane) return;
    destroyHlsIn(pane);
    pane.innerHTML = renderMediaPanel(post, safeIdx);
    initInlineHlsVideos(pane);
};

function renderMetadataOrMetricsBlock(post) {
    if (wpState.hasEngagementMetrics) {
        return `
            <div class="mt-2.5 grid grid-cols-3 gap-1 text-center">
                <div class="px-1.5 py-1 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                    <div class="text-[8px] uppercase font-bold text-stone-400">Impr.</div>
                    <div class="text-[11px] font-bold font-fun text-gingerbread-700 dark:text-amber-100">${formatNumber(post.metrics.impressions)}</div>
                </div>
                <div class="px-1.5 py-1 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                    <div class="text-[8px] uppercase font-bold text-stone-400">Likes</div>
                    <div class="text-[11px] font-bold font-fun text-peppermint-600 dark:text-peppermint-400">${formatNumber(post.metrics.likes)}</div>
                </div>
                <div class="px-1.5 py-1 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                    <div class="text-[8px] uppercase font-bold text-stone-400">Comments</div>
                    <div class="text-[11px] font-bold font-fun text-sky-700 dark:text-sky-300">${formatNumber(post.metrics.comments)}</div>
                </div>
                <div class="px-1.5 py-1 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                    <div class="text-[8px] uppercase font-bold text-stone-400">Shares</div>
                    <div class="text-[11px] font-bold font-fun text-evergreen-600 dark:text-evergreen-400">${formatNumber(post.metrics.shares)}</div>
                </div>
                <div class="px-1.5 py-1 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                    <div class="text-[8px] uppercase font-bold text-stone-400">Engage</div>
                    <div class="text-[11px] font-bold font-fun text-amber-700 dark:text-amber-300">${formatNumber(post.metrics.engagements)}</div>
                </div>
                <div class="px-1.5 py-1 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                    <div class="text-[8px] uppercase font-bold text-stone-400">V3+ Eng.</div>
                    <div class="text-[11px] font-bold font-fun text-purple-700 dark:text-purple-300">${formatNumber(post.metrics.v3Engagements)}</div>
                </div>
            </div>
        `;
    }

    // New query schema: Audit & Media Metadata Strip (compact 2x2 for 50% details pane)
    const remarkLower = (post.remarks || '').toLowerCase();
    const remarkTone = remarkLower.includes('reject')
        ? 'bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
        : (remarkLower.includes('moderator')
            ? 'bg-evergreen-50 dark:bg-evergreen-900/30 text-evergreen-700 dark:text-evergreen-300 border-evergreen-200 dark:border-evergreen-800'
            : 'bg-sky-50 dark:bg-sky-900/30 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800');

    return `
        <div class="mt-2.5 grid grid-cols-2 gap-1.5 text-[10px]">
            <div class="px-2 py-1 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                <div class="text-[8px] uppercase font-bold text-stone-400">Media Files</div>
                <div class="font-bold font-fun text-gingerbread-700 dark:text-amber-100">${post.mediaCount} ${post.mediaCount === 1 ? 'file' : 'files'}</div>
            </div>
            <div class="px-2 py-1 rounded-lg border ${post.remarks ? remarkTone : 'bg-white dark:bg-slate-900/50 border-cream-200/80 dark:border-slate-700 text-stone-500'}">
                <div class="text-[8px] uppercase font-bold opacity-70">Remarks</div>
                <div class="font-bold truncate" title="${esc(post.remarks)}">${esc(post.remarks || '-')}</div>
            </div>
            <div class="px-2 py-1 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                <div class="text-[8px] uppercase font-bold text-stone-400">Auditor</div>
                <div class="font-semibold text-stone-700 dark:text-slate-200 truncate" title="${esc(post.auditor)}">${esc(post.auditor || '-')}</div>
            </div>
            <div class="px-2 py-1 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                <div class="text-[8px] uppercase font-bold text-stone-400">Audit Time</div>
                <div class="font-medium text-stone-600 dark:text-slate-300 truncate" title="${esc(post.auditTime)}">${esc(post.auditTime || '-')}</div>
            </div>
        </div>
    `;
}

function renderLevelBadge(level) {
    if (level === null || level === undefined) return '';
    let tone = 'bg-cream-200/80 text-stone-600 border-cream-300 dark:bg-slate-700 dark:text-slate-300 dark:border-slate-600';
    if (level >= 4) {
        tone = 'bg-evergreen-100 text-evergreen-800 border-evergreen-300 dark:bg-evergreen-900/40 dark:text-evergreen-300 dark:border-evergreen-700';
    } else if (level === 3) {
        tone = 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/40 dark:text-amber-200 dark:border-amber-700';
    } else if (level === 2) {
        tone = 'bg-sky-100 text-sky-800 border-sky-200 dark:bg-sky-900/40 dark:text-sky-200 dark:border-sky-800';
    } else if (level === 0) {
        tone = 'bg-rose-100 text-rose-700 border-rose-200 dark:bg-rose-900/40 dark:text-rose-300 dark:border-rose-800';
    }
    return `<span class="px-2 py-0.5 rounded-lg text-[10px] font-bold font-fun border ${tone} shrink-0" title="Content Level">Level ${level}</span>`;
}

function renderExtraFieldsBlock(post) {
    const entries = Object.entries(post.extraFields || {});
    if (entries.length === 0) return '';
    return `
        <div class="mt-2 pt-2 border-t border-cream-200/70 dark:border-slate-700 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-stone-500 dark:text-slate-400">
            ${entries.map(([k, v]) => `<span><strong class="text-gingerbread-600 dark:text-amber-300">${esc(k)}:</strong> ${esc(v)}</span>`).join('')}
        </div>
    `;
}

function renderPostTypeIcon(post) {
    if (post.contentType === 'Video') {
        return `<div class="w-8 h-8 rounded-xl bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800 flex items-center justify-center shrink-0 shadow-xs" title="Video Post"><i class="fa-solid fa-video text-xs"></i></div>`;
    }
    if (post.contentType === 'Image') {
        return `<div class="w-8 h-8 rounded-xl bg-sky-100 dark:bg-sky-900/50 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800 flex items-center justify-center shrink-0 shadow-xs" title="Image Post"><i class="fa-solid fa-image text-xs"></i></div>`;
    }
    return `<div class="w-8 h-8 rounded-xl bg-cream-200 dark:bg-slate-700 text-gingerbread-700 dark:text-slate-200 border border-cream-300 dark:border-slate-600 flex items-center justify-center shrink-0 shadow-xs" title="Text Post"><i class="fa-solid fa-file-lines text-xs"></i></div>`;
}

function renderCopyPostUrlButton(post) {
    const postUrl = buildPostUrl(post.cardId);
    return `
        <button type="button" data-wp-copy-url="true" onclick="window.wpCopyPostUrl('${esc(post.cardId)}', this)" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-900/30 hover:bg-sky-100 dark:hover:bg-sky-900/50 text-sky-700 dark:text-sky-300 text-[11px] font-fun font-bold transition-all" title="${esc(postUrl)}">
            <i class="fa-solid fa-link text-[10px]"></i>
            <span>Copy Post URL</span>
        </button>
    `;
}

function renderRoundFooterControls(post) {
    const copyUrlBtn = renderCopyPostUrlButton(post);

    if (wpState.currentRound === 1) {
        const btnClass = post.eligible
            ? 'bg-evergreen-600 hover:bg-evergreen-700 text-white border-evergreen-600 shadow-sm'
            : 'bg-white dark:bg-slate-700 hover:bg-evergreen-50 dark:hover:bg-evergreen-900/30 text-gingerbread-700 dark:text-slate-200 border-cream-300 dark:border-slate-600';
        return `
            <div class="mt-2.5 pt-2.5 border-t border-cream-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-1.5">
                <div class="flex items-center gap-1.5">
                    ${copyUrlBtn}
                    ${post.inRound2 ? '<span class="text-[10px] text-evergreen-600 dark:text-evergreen-400 font-semibold" title="Already in Round 2"><i class="fa-solid fa-circle-check"></i> R2</span>' : ''}
                </div>
                <button type="button" onclick="window.wpToggleEligible('${esc(post.id)}')" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-fun font-bold transition-all ${btnClass}">
                    <i class="fa-solid ${post.eligible ? 'fa-check-circle' : 'fa-circle-plus'}"></i>
                    <span>${post.eligible ? 'Eligible Selected' : 'Mark Eligible'}</span>
                </button>
            </div>
        `;
    }

    if (wpState.currentRound === 2) {
        let starsHtml = '';
        for (let s = 1; s <= 5; s++) {
            const active = s <= (post.judgeRating || 0);
            starsHtml += `
                <button type="button" onclick="window.wpRatePost('${esc(post.id)}', ${s})" class="w-6 h-6 rounded-md flex items-center justify-center transition-all ${active ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-500 scale-105' : 'bg-cream-100 dark:bg-slate-700 text-stone-300 dark:text-slate-500 hover:text-amber-400'}" title="Rate ${s} star${s > 1 ? 's' : ''}">
                    <i class="fa-solid fa-star text-xs"></i>
                </button>
            `;
        }

        return `
            <div class="mt-2.5 pt-2.5 border-t border-cream-200 dark:border-slate-700 space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-1.5">
                    <div class="flex items-center gap-0.5">
                        ${starsHtml}
                        <span class="ml-1 text-[11px] font-bold font-fun text-amber-700 dark:text-amber-300">${post.judgeRating ? `${post.judgeRating}/5` : 'Unrated'}</span>
                    </div>
                    ${copyUrlBtn}
                </div>
                <div>
                    <input type="text" value="${esc(post.judgeNote || '')}" onchange="window.wpSetNote('${esc(post.id)}', this.value)" placeholder="Optional judge note..." class="block w-full px-2.5 py-1 text-[11px] bg-cream-100/70 dark:bg-slate-900/60 border border-cream-200 dark:border-slate-700 rounded-lg text-stone-700 dark:text-slate-200 placeholder-stone-400 focus:outline-none focus:ring-2 focus:ring-peppermint-400">
                </div>
            </div>
        `;
    }

    return '';
}

window.wpCardTextClick = (event, postId) => {
    if (wpState.currentRound !== 1) return;
    const selectedText = window.getSelection ? window.getSelection().toString().trim() : '';
    if (selectedText) return;
    if (event && event.target && event.target.closest('button, a, input, select, textarea, label')) return;
    window.wpToggleEligible(postId);
};

function renderPostCard(post) {
    const isRound1 = wpState.currentRound === 1;
    const isHighlighted = (isRound1 && post.eligible)
        || (wpState.currentRound === 2 && getCreatorPrize(post.creator) > 0);

    const cardBorder = isHighlighted
        ? 'border-evergreen-400 ring-1 ring-evergreen-200 dark:ring-evergreen-800/60'
        : 'border-cream-200 dark:border-slate-700';

    // Show hashtags as plain text inline (no badge/pill containers); include any missing tags for sessions loaded before inline-hashtag update
    const combinedLower = `${post.title || ''} ${post.content || ''}`.toLowerCase();
    const missingPlainTags = (post.hashtags || []).filter(h => !combinedLower.includes(`#${h.toLowerCase()}`)).map(h => `#${h}`);
    const displayContent = [post.content || '', missingPlainTags.join(' ')].filter(Boolean).join(post.content ? '\n' : '');

    const activeMediaIdx = wpCardMediaIndex.get(post.id) || 0;
    const textShortcutAttrs = isRound1
        ? `data-wp-text-shortcut="true" onclick="window.wpCardTextClick(event, '${esc(post.id)}')" title="Click anywhere on the text to toggle Eligible"`
        : '';
    const textShortcutClasses = isRound1
        ? 'cursor-pointer rounded-xl -m-1.5 p-1.5 hover:bg-cream-100/80 dark:hover:bg-slate-700/40 transition-colors'
        : '';

    return `
        <article data-wp-post-card="${esc(post.id)}" class="bg-cream-50 dark:bg-slate-800 rounded-2xl shadow-festive border ${cardBorder} overflow-hidden transition-all">
            <div class="grid grid-cols-1 sm:grid-cols-2 h-full">
                <!-- LEFT 50%: Post Details Only -->
                <div class="p-3 flex flex-col justify-between min-w-0 border-b sm:border-b-0 sm:border-r border-cream-200 dark:border-slate-700">
                    <div ${textShortcutAttrs} class="${textShortcutClasses}">
                        <!-- Card Header: Post Type Icon + Content ID (quick copy) + Date Created | Content Level -->
                        <div class="flex items-start justify-between gap-1.5 pb-2 border-b border-cream-200/80 dark:border-slate-700">
                            <div class="flex items-center gap-2 min-w-0">
                                ${renderPostTypeIcon(post)}
                                <div class="min-w-0">
                                    <div class="flex items-center gap-1">
                                        <span class="font-mono font-bold text-[11px] text-gingerbread-700 dark:text-amber-100 truncate" title="${esc(post.cardId)}">${esc(post.cardId)}</span>
                                        <button type="button" data-wp-copy-id="true" onclick="window.wpCopyText('${esc(post.cardId)}', 'Content ID', this)" class="w-5 h-5 rounded-md bg-cream-200/80 dark:bg-slate-700 hover:bg-peppermint-100 dark:hover:bg-peppermint-900/40 text-gingerbread-600 dark:text-amber-200 hover:text-peppermint-600 flex items-center justify-center shrink-0 transition-colors" title="Copy Content ID">
                                            <i class="fa-regular fa-copy text-[10px]"></i>
                                        </button>
                                    </div>
                                    <div class="text-[9px] text-stone-400 dark:text-slate-400 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 mt-0.5">
                                        <span><i class="fa-regular fa-clock mr-0.5"></i>${esc(post.createdTime || '-')}</span>
                                        ${post.gameName ? `<span class="text-peppermint-600 dark:text-peppermint-400 font-semibold"><i class="fa-solid fa-gamepad mr-0.5"></i>${esc(post.gameName)}</span>` : ''}
                                    </div>
                                </div>
                            </div>
                            ${renderLevelBadge(post.contentLevel)}
                        </div>

                        <!-- Post Title, Creator (User Type) under Title, and Full Caption (plain hashtags) -->
                        <div class="mt-2 space-y-1">
                            ${post.title ? `<h5 class="text-xs font-bold text-stone-800 dark:text-white leading-snug whitespace-pre-line break-words">${esc(post.title)}</h5>` : ''}
                            <div class="flex items-center gap-1.5 flex-wrap text-[11px]">
                                <span class="font-semibold text-gingerbread-700 dark:text-amber-200 truncate max-w-[165px]" title="${esc(post.creator)}">${esc(post.creator)}</span>
                                <span class="px-1.5 py-0.2 rounded text-[9px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200">${esc(post.creatorType)}</span>
                            </div>
                            ${displayContent ? `<p class="text-[11px] text-stone-700 dark:text-slate-300 whitespace-pre-line break-words leading-relaxed bg-white/80 dark:bg-slate-900/50 rounded-xl p-2.5 border border-cream-200/70 dark:border-slate-700/80 max-h-40 overflow-y-auto mt-1.5">${esc(displayContent)}</p>` : ''}
                        </div>

                        <!-- Embedded Shared Post Links -->
                        ${renderLinksBlock(post)}

                        <!-- Audit Metadata or Engagement Metrics Strip -->
                        ${renderMetadataOrMetricsBlock(post)}

                        ${renderExtraFieldsBlock(post)}
                    </div>

                    ${renderRoundFooterControls(post)}
                </div>

                <!-- RIGHT 50%: Media Viewer Container (1 Main + Facebook-style Side Strip) -->
                <div id="wp-media-pane-${domSafeId(post.id)}" class="p-2.5 bg-cream-100/60 dark:bg-slate-900/40 flex items-center justify-center min-w-0">
                    ${renderMediaPanel(post, activeMediaIdx)}
                </div>
            </div>
        </article>
    `;
}

function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
}

function groupPostsByCreator(posts) {
    const map = new Map();
    posts.forEach(p => {
        const key = p.creator || 'Unknown';
        if (!map.has(key)) {
            map.set(key, { key, creator: key, userTypes: new Set(), posts: [] });
        }
        const g = map.get(key);
        if (p.creatorType) g.userTypes.add(p.creatorType);
        g.posts.push(p);
    });
    return [...map.values()].map(g => {
        const ratedCount = g.posts.filter(p => p.judgeRating > 0).length;
        const r3Count = g.posts.filter(p => p.inRound3).length;
        const maxRating = Math.max(0, ...g.posts.map(p => p.judgeRating || 0));
        const levels = g.posts.map(p => p.contentLevel).filter(l => l !== null && l !== undefined);
        const topLevel = levels.length > 0 ? Math.max(...levels) : -1;
        return {
            ...g,
            userTypes: [...g.userTypes],
            userTypeText: [...g.userTypes].join(', '),
            entriesCount: g.posts.length,
            ratedCount,
            r3Count,
            maxRating,
            topLevel,
            prize: getCreatorPrize(g.key)
        };
    });
}

function getSortedRound2Groups(filteredPosts) {
    const groups = groupPostsByCreator(filteredPosts);
    if (!wpR2SortCol) return groups;

    const dir = wpR2SortDir === 'asc' ? 1 : -1;
    groups.sort((a, b) => {
        let cmp = 0;
        if (wpR2SortCol === 'creator') {
            cmp = a.creator.localeCompare(b.creator, undefined, { sensitivity: 'base' });
        } else if (wpR2SortCol === 'userType') {
            cmp = a.userTypeText.localeCompare(b.userTypeText, undefined, { sensitivity: 'base' });
        } else if (wpR2SortCol === 'entries') {
            cmp = a.entriesCount - b.entriesCount;
        } else if (wpR2SortCol === 'topLevel') {
            cmp = a.topLevel - b.topLevel;
        } else if (wpR2SortCol === 'rating') {
            cmp = (a.maxRating - b.maxRating) || (a.ratedCount - b.ratedCount);
        } else if (wpR2SortCol === 'prize') {
            cmp = a.prize - b.prize;
        } else if (wpR2SortCol === 'winner') {
            cmp = ((a.prize > 0 ? 1 : 0) - (b.prize > 0 ? 1 : 0)) || (a.prize - b.prize);
        }
        if (cmp !== 0) return cmp * dir;
        return a.creator.localeCompare(b.creator, undefined, { sensitivity: 'base' });
    });
    return groups;
}

window.wpSortR2Table = (col) => {
    if (wpR2SortCol === col) {
        wpR2SortDir = wpR2SortDir === 'asc' ? 'desc' : 'asc';
    } else {
        wpR2SortCol = col;
        wpR2SortDir = (col === 'creator' || col === 'userType') ? 'asc' : 'desc';
    }
    renderPostsGrid();
};

window.wpToggleCreatorGroup = (el) => {
    const creatorKey = el?.dataset?.creatorKey;
    if (!creatorKey) return;
    if (wpExpandedCreators.has(creatorKey)) {
        wpExpandedCreators.delete(creatorKey);
    } else {
        wpExpandedCreators.add(creatorKey);
    }
    renderPostsGrid();
};

window.wpSetAllCreatorGroups = (expand) => {
    const filtered = getFilteredSortedPosts();
    if (expand) {
        groupPostsByCreator(filtered).forEach(g => wpExpandedCreators.add(g.key));
    } else {
        wpExpandedCreators.clear();
    }
    renderPostsGrid();
};

window.wpToggleSelectCreator = (checkboxEl) => {
    const key = checkboxEl?.dataset?.selectCreator;
    if (!key) return;
    if (checkboxEl.checked) {
        wpSelectedCreators.add(key);
    } else {
        wpSelectedCreators.delete(key);
    }
    renderPostsGrid();
};

window.wpToggleSelectAllCreators = (checkboxEl) => {
    const groups = groupPostsByCreator(getFilteredSortedPosts());
    if (checkboxEl.checked) {
        groups.forEach(g => wpSelectedCreators.add(g.key));
    } else {
        groups.forEach(g => wpSelectedCreators.delete(g.key));
    }
    renderPostsGrid();
};

window.wpClearSelectedCreators = () => {
    wpSelectedCreators.clear();
    renderPostsGrid();
};

function getTargetGroupsForBulkAction() {
    const allGroups = groupPostsByCreator(getFilteredSortedPosts());
    const selectedVisible = allGroups.filter(g => wpSelectedCreators.has(g.key));
    return {
        allGroups,
        selectedVisible,
        targets: selectedVisible.length > 0 ? selectedVisible : allGroups,
        isSelectedScope: selectedVisible.length > 0
    };
}

window.wpUpdateBulkPrizePreview = () => {
    if (wpState.currentRound !== 2) return;
    const mode = document.getElementById('wp-bulk-prize-mode')?.value || 'fixed_per_user';
    const amountWrap = document.getElementById('wp-bulk-amount-wrap');
    const amountInput = document.getElementById('wp-bulk-prize-amount');
    const badgeEl = document.getElementById('wp-bulk-target-badge');
    const previewEl = document.getElementById('wp-bulk-prize-preview');

    if (amountWrap) amountWrap.classList.toggle('hidden', mode === 'clear');

    const { targets, isSelectedScope } = getTargetGroupsForBulkAction();
    const userCount = targets.length;
    const totalEntries = targets.reduce((sum, g) => sum + g.entriesCount, 0);

    if (badgeEl) {
        if (isSelectedScope) {
            badgeEl.innerHTML = `<span>${userCount} selected</span><button type="button" onclick="window.wpClearSelectedCreators()" class="ml-0.5 hover:text-peppermint-600" title="Clear selection"><i class="fa-solid fa-xmark"></i></button>`;
        } else {
            badgeEl.innerText = `All ${userCount} filtered`;
        }
    }

    if (!previewEl) return;
    if (userCount === 0) {
        previewEl.innerText = 'No matching creators';
        return;
    }

    const amount = Math.max(0, parseFloat(amountInput?.value || '') || 0);
    if (mode === 'clear') {
        previewEl.innerText = `Clears prizes for ${userCount} user${userCount === 1 ? '' : 's'}`;
        return;
    }
    if (amount <= 0) {
        previewEl.innerText = `Enter ₱ amount (${userCount} users · ${totalEntries} entries)`;
        return;
    }

    if (mode === 'fixed_per_user') {
        previewEl.innerText = `${formatPHP(amount)} × ${userCount} users = ${formatPHP(round2(amount * userCount))}`;
    } else if (mode === 'per_entry') {
        previewEl.innerText = `${formatPHP(amount)} × ${totalEntries} entries = ${formatPHP(round2(amount * totalEntries))}`;
    } else if (mode === 'split_evenly_users') {
        const each = round2(amount / userCount);
        previewEl.innerText = `${formatPHP(amount)} ÷ ${userCount} users = ${formatPHP(each)} / user`;
    } else if (mode === 'split_by_entries') {
        const perEntry = totalEntries > 0 ? round2(amount / totalEntries) : 0;
        previewEl.innerText = `${formatPHP(amount)} ÷ ${totalEntries} entries = ${formatPHP(perEntry)} / entry`;
    } else if (mode === 'add_per_user') {
        previewEl.innerText = `+${formatPHP(amount)} × ${userCount} users = +${formatPHP(round2(amount * userCount))}`;
    } else if (mode === 'add_per_entry') {
        previewEl.innerText = `+${formatPHP(amount)} × ${totalEntries} entries = +${formatPHP(round2(amount * totalEntries))}`;
    }
};

window.wpFillRemainingBudget = () => {
    const { remaining } = getRound2BudgetSummary();
    const input = document.getElementById('wp-bulk-prize-amount');
    if (input) {
        input.value = String(Math.max(0, round2(remaining)));
    }
    window.wpUpdateBulkPrizePreview();
};

window.wpApplyBulkPrizeAction = async () => {
    const mode = document.getElementById('wp-bulk-prize-mode')?.value || 'fixed_per_user';
    const amountInput = document.getElementById('wp-bulk-prize-amount');
    const amount = Math.max(0, parseFloat(amountInput?.value || '') || 0);
    const { targets } = getTargetGroupsForBulkAction();

    if (targets.length === 0) {
        if (window.showToast) window.showToast('No creators available for this action.', 'error');
        return;
    }
    if (mode !== 'clear' && amount <= 0) {
        if (window.showToast) window.showToast('Please enter a valid PHP amount greater than 0.', 'error');
        if (amountInput) amountInput.focus();
        return;
    }

    if (!wpState.creatorPrizes || typeof wpState.creatorPrizes !== 'object') {
        wpState.creatorPrizes = {};
    }

    const totalEntries = targets.reduce((sum, g) => sum + g.entriesCount, 0);
    let summaryText = '';

    if (mode === 'clear') {
        targets.forEach(g => { delete wpState.creatorPrizes[g.key]; });
        summaryText = `Cleared prizes for ${targets.length} user${targets.length === 1 ? '' : 's'}.`;
    } else if (mode === 'fixed_per_user') {
        const val = round2(amount);
        targets.forEach(g => { wpState.creatorPrizes[g.key] = val; });
        summaryText = `Set ${formatPHP(val)} each for ${targets.length} user${targets.length === 1 ? '' : 's'}!`;
    } else if (mode === 'per_entry') {
        targets.forEach(g => { wpState.creatorPrizes[g.key] = round2(amount * g.entriesCount); });
        summaryText = `Set ${formatPHP(amount)} per entry across ${targets.length} user${targets.length === 1 ? '' : 's'} (${totalEntries} entries)!`;
    } else if (mode === 'split_evenly_users') {
        const each = round2(amount / targets.length);
        targets.forEach(g => { wpState.creatorPrizes[g.key] = each; });
        summaryText = `Split ${formatPHP(amount)} evenly: ${formatPHP(each)} each for ${targets.length} user${targets.length === 1 ? '' : 's'}!`;
    } else if (mode === 'split_by_entries') {
        const rate = totalEntries > 0 ? (amount / totalEntries) : 0;
        targets.forEach(g => { wpState.creatorPrizes[g.key] = round2(rate * g.entriesCount); });
        summaryText = `Split ${formatPHP(amount)} by entries (${formatPHP(round2(rate))} / entry) across ${targets.length} users!`;
    } else if (mode === 'add_per_user') {
        targets.forEach(g => { wpState.creatorPrizes[g.key] = round2(getCreatorPrize(g.key) + amount); });
        summaryText = `Added +${formatPHP(amount)} bonus to ${targets.length} user${targets.length === 1 ? '' : 's'}!`;
    } else if (mode === 'add_per_entry') {
        targets.forEach(g => { wpState.creatorPrizes[g.key] = round2(getCreatorPrize(g.key) + (amount * g.entriesCount)); });
        summaryText = `Added +${formatPHP(amount)} per entry bonus across ${targets.length} user${targets.length === 1 ? '' : 's'}!`;
    }

    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderRound2BudgetBar();
    renderPostsGrid();
    window.wpUpdateBulkPrizePreview();
    if (window.showToast) window.showToast(summaryText, 'success');
};

function renderR2SortHeader(col, label, alignRight = false) {
    const isActive = wpR2SortCol === col;
    const icon = !isActive
        ? 'fa-sort opacity-40'
        : (wpR2SortDir === 'asc' ? 'fa-sort-up text-peppermint-500' : 'fa-sort-down text-peppermint-500');
    return `
        <th class="px-3 py-3 select-none cursor-pointer hover:bg-cream-200/70 dark:hover:bg-slate-800/80 transition-colors ${alignRight ? 'text-right' : 'text-left'}" data-wp-sort-col="${col}" onclick="window.wpSortR2Table('${col}')">
            <span class="inline-flex items-center gap-1.5 ${alignRight ? 'justify-end' : ''} ${isActive ? 'text-peppermint-600 dark:text-peppermint-400' : ''}">
                <span>${label}</span>
                <i class="fa-solid ${icon} text-[10px]"></i>
            </span>
        </th>
    `;
}

function renderRound2CreatorList(filtered, grid, showingEl, paginationEl) {
    const groups = getSortedRound2Groups(filtered);
    grid.className = 'w-full';
    if (paginationEl) paginationEl.classList.add('hidden');
    if (showingEl) {
        showingEl.innerText = `Showing all ${groups.length} creator${groups.length === 1 ? '' : 's'} (${filtered.length} ${filtered.length === 1 ? 'entry' : 'entries'})`;
    }

    const allChecked = groups.length > 0 && groups.every(g => wpSelectedCreators.has(g.key));

    const rowsHtml = groups.map(group => {
        const isOpen = wpExpandedCreators.has(group.key);
        const isSelected = wpSelectedCreators.has(group.key);
        const allRated = group.ratedCount === group.entriesCount;
        const creatorPrize = group.prize;
        const hasPrize = creatorPrize > 0;

        const userTypeBadges = group.userTypes.map(ut =>
            `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200">${esc(ut)}</span>`
        ).join(' ');

        const rowBg = isSelected
            ? 'bg-amber-50/70 dark:bg-amber-900/20'
            : (isOpen ? 'bg-peppermint-50/40 dark:bg-slate-700/40' : 'bg-cream-50 dark:bg-slate-800 hover:bg-cream-100/80 dark:hover:bg-slate-700/40');

        const prizeWrapTone = hasPrize
            ? 'border-evergreen-400 bg-evergreen-50/80 dark:bg-evergreen-900/30 dark:border-evergreen-700'
            : 'border-cream-300 bg-white dark:bg-slate-900 dark:border-slate-600';

        return `
            <tr data-wp-creator-row="true" data-creator-name="${esc(group.creator)}" data-creator-key="${esc(group.key)}" onclick="window.wpToggleCreatorGroup(this)" class="cursor-pointer transition-colors ${rowBg}">
                <td class="px-3 py-2.5 w-10 text-center" onclick="event.stopPropagation()">
                    <input type="checkbox" data-select-creator="${esc(group.key)}" ${isSelected ? 'checked' : ''} onchange="window.wpToggleSelectCreator(this)" class="w-4 h-4 rounded border-cream-300 dark:border-slate-600 text-peppermint-600 focus:ring-peppermint-400 cursor-pointer">
                </td>
                <td class="px-3 py-2.5">
                    <div class="flex items-center gap-2.5 min-w-0">
                        <div class="w-7 h-7 rounded-lg bg-gradient-to-tr from-amber-500 to-gingerbread-500 text-white font-fun font-bold text-xs flex items-center justify-center shrink-0 shadow-2xs">
                            ${esc(group.creator.charAt(0).toUpperCase())}
                        </div>
                        <span class="font-fun font-bold text-sm text-gingerbread-700 dark:text-amber-100 truncate max-w-[200px]" title="${esc(group.creator)}">${esc(group.creator)}</span>
                    </div>
                </td>
                <td class="px-3 py-2.5 whitespace-nowrap">
                    ${userTypeBadges || '<span class="text-xs text-stone-400">-</span>'}
                </td>
                <td class="px-3 py-2.5 whitespace-nowrap text-right">
                    <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300 border border-sky-200/80 dark:border-sky-800">
                        ${group.entriesCount} ${group.entriesCount === 1 ? 'entry' : 'entries'}
                    </span>
                </td>
                <td class="px-3 py-2.5 whitespace-nowrap text-right">
                    ${group.topLevel >= 0 ? renderLevelBadge(group.topLevel) : '<span class="text-xs text-stone-400">-</span>'}
                </td>
                <td class="px-3 py-2.5 whitespace-nowrap text-right">
                    <div class="inline-flex items-center gap-1.5">
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold border ${allRated ? 'bg-evergreen-50 dark:bg-evergreen-900/30 text-evergreen-700 dark:text-evergreen-300 border-evergreen-200 dark:border-evergreen-800' : 'bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 border-amber-200 dark:border-amber-800'}">
                            ${group.ratedCount}/${group.entriesCount}
                        </span>
                        ${group.maxRating > 0 ? `<span class="text-[11px] font-bold text-amber-600 dark:text-amber-300"><i class="fa-solid fa-star text-amber-500 mr-0.5 text-[10px]"></i>${group.maxRating}</span>` : ''}
                    </div>
                </td>
                <td class="px-3 py-2.5 whitespace-nowrap text-right" onclick="event.stopPropagation()">
                    <div data-wp-prize-wrap="true" class="inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 shadow-2xs transition-colors ${prizeWrapTone}" title="Set how much ${esc(group.creator)} will win (PHP)">
                        <span class="text-[11px] font-fun font-bold text-evergreen-700 dark:text-evergreen-300">₱</span>
                        <input type="number" min="0" step="any" data-wp-creator-prize="${esc(group.key)}" value="${hasPrize ? creatorPrize : ''}" placeholder="0" oninput="window.wpUpdateCreatorPrize(this, false)" onchange="window.wpUpdateCreatorPrize(this, true)" class="w-24 py-0.5 px-1 text-xs font-fun font-extrabold text-right bg-transparent border-0 focus:ring-0 text-gingerbread-700 dark:text-white placeholder-stone-300 dark:placeholder-slate-500">
                    </div>
                </td>
                <td data-wp-winner-cell="true" class="px-3 py-2.5 whitespace-nowrap text-right">
                    ${hasPrize
                        ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-evergreen-600 text-white"><i class="fa-solid fa-trophy mr-1 text-[9px]"></i>Winner</span>'
                        : '<span class="text-[11px] text-stone-400 dark:text-slate-500">&mdash;</span>'}
                </td>
                <td class="px-3 py-2.5 w-10 text-center">
                    <span class="inline-flex w-6 h-6 rounded-md bg-cream-200/80 dark:bg-slate-700 text-gingerbread-700 dark:text-amber-200 items-center justify-center transition-transform duration-200 ${isOpen ? 'rotate-180 bg-peppermint-100 dark:bg-peppermint-900/40 text-peppermint-600' : ''}">
                        <i class="fa-solid fa-chevron-down text-[10px]"></i>
                    </span>
                </td>
            </tr>
            ${isOpen ? `
                <tr data-wp-creator-panel="true" data-panel-for="${esc(group.creator)}">
                    <td colspan="9" class="p-3 sm:p-4 bg-cream-100/70 dark:bg-slate-900/40 border-b border-cream-200 dark:border-slate-700">
                        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
                            ${group.posts.map(renderPostCard).join('')}
                        </div>
                    </td>
                </tr>
            ` : ''}
        `;
    }).join('');

    grid.innerHTML = `
        <div class="bg-cream-50 dark:bg-slate-800 rounded-2xl shadow-festive border border-cream-200 dark:border-slate-700 overflow-hidden">
            <div class="overflow-x-auto">
                <table id="wp-r2-table" class="w-full text-left border-collapse">
                    <thead class="bg-cream-100/90 dark:bg-slate-900/80 border-b border-cream-200 dark:border-slate-700 text-[11px] font-fun font-bold uppercase tracking-wider text-gingerbread-600 dark:text-amber-300/90">
                        <tr>
                            <th class="px-3 py-3 w-10 text-center">
                                <input type="checkbox" id="wp-select-all-creators" ${allChecked ? 'checked' : ''} onchange="window.wpToggleSelectAllCreators(this)" class="w-4 h-4 rounded border-cream-300 dark:border-slate-600 text-peppermint-600 focus:ring-peppermint-400 cursor-pointer" title="Select all visible creators">
                            </th>
                            ${renderR2SortHeader('creator', 'Creator')}
                            ${renderR2SortHeader('userType', 'User Type')}
                            ${renderR2SortHeader('entries', 'Entries', true)}
                            ${renderR2SortHeader('topLevel', 'Top Level', true)}
                            ${renderR2SortHeader('rating', 'Rated', true)}
                            ${renderR2SortHeader('prize', 'Prize (₱)', true)}
                            ${renderR2SortHeader('winner', 'Status', true)}
                            <th class="px-3 py-3 w-10 text-center" title="Expand entries">
                                <i class="fa-solid fa-layer-group text-[10px] opacity-60"></i>
                            </th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-cream-200/80 dark:divide-slate-700/80 text-xs">
                        ${rowsHtml}
                    </tbody>
                </table>
            </div>
        </div>
    `;

    window.wpUpdateBulkPrizePreview();
    initInlineHlsVideos();
}

window.wpCopyWinnerUrls = (btnEl) => {
    const creatorKey = btnEl?.dataset?.winnerKey;
    if (!creatorKey) return;
    const { winners } = getRound3WinnersSummary();
    const w = winners.find(x => x.key === creatorKey);
    if (!w) return;
    const urls = w.posts.map(p => buildPostUrl(p.cardId)).filter(Boolean);
    if (urls.length === 0) return;
    window.wpCopyText(urls.join('\n'), urls.length === 1 ? 'Post URL' : `${urls.length} Post URLs`, btnEl);
};

window.wpUpdateR3EntriesFilter = (fromInput = false) => {
    const opEl = document.getElementById('wp-r3-entries-op');
    const valEl = document.getElementById('wp-r3-entries-val');
    if (!opEl || !valEl) return;

    let op = opEl.value || 'all';
    let val = valEl.value.trim();

    if (fromInput) {
        const parsed = parseInt(val, 10);
        if (Number.isFinite(parsed) && parsed >= 1 && op === 'all') {
            op = 'gte';
            opEl.value = 'gte';
        }
    } else {
        if (op === 'all') {
            val = '';
            valEl.value = '';
        } else if (!val) {
            val = op === 'gte' ? '2' : '1';
            valEl.value = val;
        }
    }

    wpR3EntriesOp = op;
    wpR3EntriesVal = val;
    renderRound3ResultsOnly();
    renderRoundActionBar();
};

window.wpSetR3EntriesPreset = (op, val) => {
    wpR3EntriesOp = op || 'all';
    wpR3EntriesVal = (op === 'all' || !val) ? '' : String(val);
    const opEl = document.getElementById('wp-r3-entries-op');
    const valEl = document.getElementById('wp-r3-entries-val');
    if (opEl) opEl.value = wpR3EntriesOp;
    if (valEl) valEl.value = wpR3EntriesVal;
    renderRound3ResultsOnly();
    renderRoundActionBar();
};

window.wpClearR3EntriesFilter = () => {
    window.wpSetR3EntriesPreset('all', '');
};

function renderRound3ResultsMarkup() {
    const { winners, totalWinnersAll, totalPayout, totalEntries, filter } = getRound3WinnersSummary(true);
    const { total: totalBudget } = getRound2BudgetSummary();
    const remaining = round2(totalBudget - totalPayout);
    const isOverBudget = totalBudget > 0 && remaining < 0;

    const avgPayout = winners.length > 0 ? round2(totalPayout / winners.length) : 0;

    const budgetStatusCard = totalBudget > 0
        ? `
            <div class="bg-cream-50 dark:bg-slate-800 rounded-2xl p-4 border ${isOverBudget ? 'border-peppermint-300 dark:border-peppermint-700' : 'border-cream-200 dark:border-slate-700'} shadow-festive">
                <p class="text-[11px] font-fun font-bold uppercase tracking-wider text-stone-500 dark:text-slate-400">${isOverBudget ? 'Over Budget' : 'Budget Remaining'}</p>
                <p class="text-2xl font-fun font-extrabold mt-1 ${isOverBudget ? 'text-peppermint-600 dark:text-peppermint-400' : 'text-sky-700 dark:text-sky-300'}">${isOverBudget ? `-${formatPHP(Math.abs(remaining))}` : formatPHP(remaining)}</p>
                <p class="text-[11px] text-stone-500 dark:text-slate-400 mt-1">Limit: ${formatPHP(totalBudget)}</p>
            </div>
        `
        : `
            <div class="bg-cream-50 dark:bg-slate-800 rounded-2xl p-4 border border-cream-200 dark:border-slate-700 shadow-festive">
                <p class="text-[11px] font-fun font-bold uppercase tracking-wider text-stone-500 dark:text-slate-400">Budget Cap</p>
                <p class="text-lg font-fun font-extrabold mt-1.5 text-gingerbread-600 dark:text-amber-200">No Limit Set</p>
                <p class="text-[11px] text-stone-500 dark:text-slate-400 mt-1">Optional in Round 2</p>
            </div>
        `;

    const rowsHtml = winners.length > 0
        ? winners.map((w, idx) => {
            const rank = idx + 1;
            const rankBadge = rank === 1
                ? '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-fun font-bold bg-amber-100 text-amber-800 border border-amber-300"><i class="fa-solid fa-crown text-amber-500 text-[10px]"></i>#1</span>'
                : (rank === 2
                    ? '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-fun font-bold bg-stone-200 text-stone-700 border border-stone-300"><i class="fa-solid fa-medal text-stone-500 text-[10px]"></i>#2</span>'
                    : (rank === 3
                        ? '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-fun font-bold bg-orange-100 text-orange-800 border border-orange-300"><i class="fa-solid fa-medal text-orange-500 text-[10px]"></i>#3</span>'
                        : `<span class="font-fun font-bold text-xs text-stone-500 dark:text-slate-400">#${rank}</span>`));

            const userTypeBadges = w.userTypes.map(ut =>
                `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200">${esc(ut)}</span>`
            ).join(' ');

            return `
                <tr data-wp-winner-summary-row="true" data-entries-count="${w.entriesCount}" class="bg-cream-50 dark:bg-slate-800 hover:bg-cream-100/70 dark:hover:bg-slate-700/40 transition-colors">
                    <td class="px-3.5 py-3 whitespace-nowrap">${rankBadge}</td>
                    <td class="px-3.5 py-3">
                        <div class="flex items-center gap-2.5 min-w-0">
                            <div class="w-7 h-7 rounded-lg bg-gradient-to-tr from-peppermint-500 to-amber-500 text-white font-fun font-bold text-xs flex items-center justify-center shrink-0 shadow-2xs">
                                ${esc(w.creator.charAt(0).toUpperCase())}
                            </div>
                            <span class="font-fun font-bold text-sm text-gingerbread-700 dark:text-amber-100 truncate max-w-[240px]" title="${esc(w.creator)}">${esc(w.creator)}</span>
                        </div>
                    </td>
                    <td class="px-3.5 py-3 whitespace-nowrap">${userTypeBadges || '<span class="text-xs text-stone-400">-</span>'}</td>
                    <td class="px-3.5 py-3 whitespace-nowrap text-right">
                        <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300 border border-sky-200/80 dark:border-sky-800">
                            ${w.entriesCount} ${w.entriesCount === 1 ? 'entry' : 'entries'}
                        </span>
                    </td>
                    <td class="px-3.5 py-3 whitespace-nowrap text-right">
                        ${w.topLevel >= 0 ? renderLevelBadge(w.topLevel) : '<span class="text-xs text-stone-400">-</span>'}
                    </td>
                    <td class="px-3.5 py-3 whitespace-nowrap text-right">
                        <span class="font-fun font-extrabold text-sm text-evergreen-700 dark:text-evergreen-300">${formatPHP(w.prize)}</span>
                    </td>
                    <td class="px-3.5 py-3 whitespace-nowrap text-right">
                        <button type="button" data-winner-key="${esc(w.key)}" onclick="window.wpCopyWinnerUrls(this)" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-slate-700 hover:bg-peppermint-50 dark:hover:bg-peppermint-900/30 text-gingerbread-700 dark:text-amber-200 hover:text-peppermint-600 border border-cream-300 dark:border-slate-600 text-[11px] font-semibold transition-colors" title="Copy Post URL${w.entriesCount > 1 ? 's' : ''}">
                            <i class="fa-solid fa-link text-[10px]"></i>
                            <span>${w.entriesCount === 1 ? 'Copy URL' : `Copy ${w.entriesCount} URLs`}</span>
                        </button>
                    </td>
                </tr>
            `;
        }).join('')
        : `
            <tr>
                <td colspan="7" class="px-4 py-10 text-center bg-cream-50 dark:bg-slate-800">
                    <i class="fa-solid fa-filter-circle-xmark text-2xl text-gingerbread-300 dark:text-slate-600 mb-2"></i>
                    <p class="font-fun font-bold text-sm text-gingerbread-700 dark:text-slate-300">No winners match "${esc(filter.label)}"</p>
                    <p class="text-xs text-stone-500 dark:text-slate-400 mt-1">Try adjusting the eligible posts count or clear the filter to view all ${totalWinnersAll} winner${totalWinnersAll === 1 ? '' : 's'}.</p>
                    <button type="button" onclick="window.wpClearR3EntriesFilter()" class="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-fun font-bold bg-peppermint-50 dark:bg-peppermint-900/30 text-peppermint-700 dark:text-peppermint-300 border border-peppermint-200 dark:border-peppermint-800 hover:bg-peppermint-100 transition-colors">
                        <i class="fa-solid fa-rotate-left text-[10px]"></i>
                        <span>Clear Eligible Posts Filter</span>
                    </button>
                </td>
            </tr>
        `;

    return `
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div class="bg-cream-50 dark:bg-slate-800 rounded-2xl p-4 border border-cream-200 dark:border-slate-700 shadow-festive">
                <p class="text-[11px] font-fun font-bold uppercase tracking-wider text-stone-500 dark:text-slate-400">Total Winners</p>
                <p id="wp-r3-kpi-winners" class="text-2xl font-fun font-extrabold mt-1 text-gingerbread-700 dark:text-amber-100">${winners.length}</p>
                <p class="text-[11px] text-stone-500 dark:text-slate-400 mt-1">${filter.active ? `Filtered from ${totalWinnersAll} total winner${totalWinnersAll === 1 ? '' : 's'}` : 'Creators with allocated prizes'}</p>
            </div>
            <div class="bg-cream-50 dark:bg-slate-800 rounded-2xl p-4 border border-cream-200 dark:border-slate-700 shadow-festive">
                <p class="text-[11px] font-fun font-bold uppercase tracking-wider text-stone-500 dark:text-slate-400">Winning Entries</p>
                <p id="wp-r3-kpi-entries" class="text-2xl font-fun font-extrabold mt-1 text-gingerbread-700 dark:text-amber-100">${totalEntries}</p>
                <p class="text-[11px] text-stone-500 dark:text-slate-400 mt-1">Eligible posts by ${filter.active ? 'matching' : ''} winners</p>
            </div>
            <div class="bg-gradient-to-br from-evergreen-50 to-cream-50 dark:from-evergreen-900/30 dark:to-slate-800 rounded-2xl p-4 border border-evergreen-200 dark:border-evergreen-800 shadow-festive">
                <p class="text-[11px] font-fun font-bold uppercase tracking-wider text-evergreen-700 dark:text-evergreen-300">Total Prize Payout</p>
                <p id="wp-r3-kpi-payout" class="text-2xl font-fun font-extrabold mt-1 text-evergreen-700 dark:text-evergreen-300">${formatPHP(totalPayout)}</p>
                <p class="text-[11px] text-evergreen-700/80 dark:text-evergreen-300/80 mt-1">${winners.length > 0 ? `Avg ${formatPHP(avgPayout)} / winner` : 'No matching payout'}</p>
            </div>
            ${budgetStatusCard}
        </div>

        <div class="bg-cream-50 dark:bg-slate-800 rounded-2xl shadow-festive border border-cream-200 dark:border-slate-700 overflow-hidden">
            <div class="px-4 py-3 bg-cream-100/80 dark:bg-slate-900/60 border-b border-cream-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                    <i class="fa-solid fa-trophy text-amber-500"></i>
                    <h4 class="font-fun font-bold text-sm text-gingerbread-700 dark:text-amber-100">Winners Payout Summary</h4>
                    ${filter.active ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800">${esc(filter.label)}</span>` : ''}
                </div>
                <span class="text-[11px] text-stone-500 dark:text-slate-400">Sorted by highest prize amount</span>
            </div>
            <div class="overflow-x-auto">
                <table id="wp-r3-summary-table" class="w-full text-left border-collapse">
                    <thead class="bg-cream-100/90 dark:bg-slate-900/80 border-b border-cream-200 dark:border-slate-700 text-[11px] font-fun font-bold uppercase tracking-wider text-gingerbread-600 dark:text-amber-300/90">
                        <tr>
                            <th class="px-3.5 py-3">Rank</th>
                            <th class="px-3.5 py-3">Winner (Creator)</th>
                            <th class="px-3.5 py-3">User Type</th>
                            <th class="px-3.5 py-3 text-right">Eligible Entries</th>
                            <th class="px-3.5 py-3 text-right">Top Level</th>
                            <th class="px-3.5 py-3 text-right">Prize Amount (₱)</th>
                            <th class="px-3.5 py-3 text-right">Post URL</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-cream-200/80 dark:divide-slate-700/80 text-xs">
                        ${rowsHtml}
                    </tbody>
                    <tfoot class="bg-evergreen-50/70 dark:bg-evergreen-900/20 border-t-2 border-evergreen-200 dark:border-evergreen-800">
                        <tr>
                            <td colspan="3" class="px-3.5 py-3 font-fun font-bold text-sm text-gingerbread-700 dark:text-amber-100">
                                Total Payout (${winners.length} Winner${winners.length === 1 ? '' : 's'})
                            </td>
                            <td class="px-3.5 py-3 text-right font-fun font-bold text-xs text-stone-600 dark:text-slate-300">
                                ${totalEntries} ${totalEntries === 1 ? 'entry' : 'entries'}
                            </td>
                            <td class="px-3.5 py-3"></td>
                            <td id="wp-r3-table-total" class="px-3.5 py-3 text-right font-fun font-extrabold text-base text-evergreen-700 dark:text-evergreen-300">
                                ${formatPHP(totalPayout)}
                            </td>
                            <td class="px-3.5 py-3"></td>
                        </tr>
                    </tfoot>
                </table>
            </div>
        </div>

        <div class="bg-cream-50 dark:bg-slate-800 rounded-2xl border border-cream-200 dark:border-slate-700 shadow-festive p-4 flex flex-wrap items-center justify-between gap-3">
            <div class="text-xs text-stone-600 dark:text-slate-300">
                <i class="fa-solid fa-circle-info text-peppermint-500 mr-1.5"></i>
                Exporting downloads the Excel summary (${filter.active ? `${winners.length} filtered winner${winners.length === 1 ? '' : 's'}` : 'Winners Summary + Entry Details'}) and clears this browser's local Winner Picker session.
            </div>
            <div class="flex flex-wrap items-center gap-2">
                <button type="button" onclick="window.wpSwitchRound(2)" class="px-3.5 py-2 rounded-xl text-xs font-fun font-bold bg-white dark:bg-slate-700 text-gingerbread-700 dark:text-slate-200 border border-cream-300 dark:border-slate-600 hover:bg-cream-200/60 transition-colors">
                    <i class="fa-solid fa-arrow-left mr-1"></i>Edit Prizes
                </button>
                <button type="button" onclick="window.wpExportAndClear()" class="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-fun font-bold text-white bg-evergreen-600 hover:bg-evergreen-700 shadow-md shadow-evergreen-600/20 transition-all transform active:scale-95">
                    <i class="fa-solid fa-file-excel"></i>
                    <span>Export Winners Summary (${winners.length}) &amp; Clear Local Data</span>
                </button>
            </div>
        </div>
    `;
}

function syncRound3FilterBarUI() {
    const { winners, totalWinnersAll, filter } = getRound3WinnersSummary(true);
    const countEl = document.getElementById('wp-r3-filter-count');
    const clearBtn = document.getElementById('wp-r3-clear-filter-btn');
    if (countEl) {
        countEl.innerText = filter.active
            ? `Showing ${winners.length} of ${totalWinnersAll} winner${totalWinnersAll === 1 ? '' : 's'}`
            : `Showing all ${totalWinnersAll} winner${totalWinnersAll === 1 ? '' : 's'}`;
    }
    if (clearBtn) {
        clearBtn.classList.toggle('hidden', !filter.active);
    }

    document.querySelectorAll('[data-wp-r3-preset]').forEach(btn => {
        const pOp = btn.dataset.presetOp || 'all';
        const pVal = btn.dataset.presetVal || '';
        const isCurrent = (pOp === 'all' && !filter.active)
            || (filter.active && filter.op === pOp && String(filter.val) === pVal);
        btn.className = isCurrent
            ? 'px-2.5 py-1 rounded-lg text-[11px] font-fun font-bold bg-peppermint-500 text-white border border-peppermint-500 shadow-2xs transition-colors'
            : 'px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white dark:bg-slate-700 text-stone-600 dark:text-slate-300 border border-cream-300 dark:border-slate-600 hover:bg-cream-200/60 transition-colors';
    });
}

function renderRound3ResultsOnly() {
    const resultsEl = document.getElementById('wp-r3-results');
    if (!resultsEl) {
        renderPostsGrid();
        return;
    }
    resultsEl.innerHTML = renderRound3ResultsMarkup();
    syncRound3FilterBarUI();
}

function renderRound3Summary(grid, showingEl, paginationEl) {
    const { winners: allWinners } = getRound3WinnersSummary(false);

    grid.className = 'w-full space-y-4';
    if (paginationEl) paginationEl.classList.add('hidden');
    if (showingEl) showingEl.innerText = `${allWinners.length} winner${allWinners.length === 1 ? '' : 's'}`;

    if (allWinners.length === 0) {
        grid.innerHTML = `
            <div class="bg-cream-50 dark:bg-slate-800 rounded-2xl border border-cream-200 dark:border-slate-700 shadow-festive p-10 text-center space-y-3">
                <div class="w-14 h-14 mx-auto rounded-2xl bg-amber-100 dark:bg-amber-900/40 text-amber-500 flex items-center justify-center text-2xl">
                    <i class="fa-solid fa-trophy"></i>
                </div>
                <h4 class="font-fun font-bold text-base text-gingerbread-700 dark:text-amber-100">No Winners Yet</h4>
                <p class="text-xs text-stone-500 dark:text-slate-400 max-w-md mx-auto">
                    Assign prize amounts in <strong>Round 2: Prize Distribution</strong> and winners will appear here automatically with their total payout ready to export.
                </p>
                <div>
                    <button type="button" onclick="window.wpSwitchRound(2)" class="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-fun font-bold text-white bg-gradient-to-r from-peppermint-500 to-amber-500 hover:from-peppermint-600 hover:to-amber-600 shadow-md transition-all">
                        <i class="fa-solid fa-coins"></i>
                        <span>Go to Prize Distribution</span>
                    </button>
                </div>
            </div>
        `;
        return;
    }

    grid.innerHTML = `
        <div id="wp-r3-filter-bar" class="bg-cream-50 dark:bg-slate-800 rounded-2xl border border-cream-200 dark:border-slate-700 shadow-festive px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2">
                <span class="text-xs font-fun font-bold text-gingerbread-700 dark:text-amber-200 flex items-center gap-1.5">
                    <i class="fa-solid fa-filter text-peppermint-500 text-[11px]"></i>
                    <span>Eligible Posts Filter:</span>
                </span>

                <select id="wp-r3-entries-op" onchange="window.wpUpdateR3EntriesFilter(false)" class="text-xs bg-white dark:bg-slate-900 border border-cream-300 dark:border-slate-600 rounded-xl py-1.5 pl-2.5 pr-7 text-stone-700 dark:text-slate-200 font-semibold focus:ring-peppermint-400 cursor-pointer">
                    <option value="all" ${wpR3EntriesOp === 'all' ? 'selected' : ''}>All Counts</option>
                    <option value="gte" ${wpR3EntriesOp === 'gte' ? 'selected' : ''}>At least (≥)</option>
                    <option value="eq" ${wpR3EntriesOp === 'eq' ? 'selected' : ''}>Exactly (=)</option>
                    <option value="lte" ${wpR3EntriesOp === 'lte' ? 'selected' : ''}>At most (≤)</option>
                </select>

                <div class="inline-flex items-center gap-1.5 bg-white dark:bg-slate-900 border border-cream-300 dark:border-slate-600 rounded-xl px-2.5 py-1">
                    <input type="number" id="wp-r3-entries-val" min="1" step="1" value="${esc(wpR3EntriesVal)}" placeholder="Any" oninput="window.wpUpdateR3EntriesFilter(true)" class="w-14 py-0.5 px-1 text-xs font-fun font-bold text-center bg-transparent border-0 focus:ring-0 text-gingerbread-700 dark:text-white placeholder-stone-400" title="Number of eligible posts">
                    <span class="text-[11px] text-stone-400 dark:text-slate-400 font-medium">posts</span>
                </div>

                <div class="flex items-center gap-1 pl-1 border-l border-cream-200 dark:border-slate-700">
                    <button type="button" data-wp-r3-preset="true" data-preset-op="all" data-preset-val="" onclick="window.wpSetR3EntriesPreset('all', '')">All</button>
                    <button type="button" data-wp-r3-preset="true" data-preset-op="eq" data-preset-val="1" onclick="window.wpSetR3EntriesPreset('eq', 1)">1</button>
                    <button type="button" data-wp-r3-preset="true" data-preset-op="gte" data-preset-val="2" onclick="window.wpSetR3EntriesPreset('gte', 2)">2+</button>
                    <button type="button" data-wp-r3-preset="true" data-preset-op="gte" data-preset-val="3" onclick="window.wpSetR3EntriesPreset('gte', 3)">3+</button>
                    <button type="button" data-wp-r3-preset="true" data-preset-op="gte" data-preset-val="5" onclick="window.wpSetR3EntriesPreset('gte', 5)">5+</button>
                </div>

                <button type="button" id="wp-r3-clear-filter-btn" onclick="window.wpClearR3EntriesFilter()" class="hidden inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-peppermint-50 dark:bg-peppermint-900/30 text-peppermint-700 dark:text-peppermint-300 border border-peppermint-200 dark:border-peppermint-800 hover:bg-peppermint-100 transition-colors">
                    <i class="fa-solid fa-xmark text-[10px]"></i>
                    <span>Clear</span>
                </button>
            </div>

            <span id="wp-r3-filter-count" class="text-xs font-semibold text-stone-500 dark:text-slate-400"></span>
        </div>

        <div id="wp-r3-results" class="space-y-4">
            ${renderRound3ResultsMarkup()}
        </div>
    `;

    syncRound3FilterBarUI();
}

function renderPostsGrid() {
    const grid = document.getElementById('wp-posts-grid');
    const showingEl = document.getElementById('wp-showing-count');
    const paginationEl = document.getElementById('wp-pagination');
    if (!grid) return;

    destroyAllHlsInstances();

    // Round 3: Winners Summary ONLY (list of all winners, prize amounts & export)
    if (wpState.currentRound === 3) {
        renderRound3Summary(grid, showingEl, paginationEl);
        return;
    }

    const filtered = getFilteredSortedPosts();
    const totalFiltered = filtered.length;

    if (totalFiltered === 0) {
        grid.className = 'grid grid-cols-1 lg:grid-cols-2 gap-4';
        if (showingEl) showingEl.innerText = '0 posts';
        if (paginationEl) paginationEl.classList.add('hidden');
        if (wpState.currentRound === 2 && window.wpUpdateBulkPrizePreview) window.wpUpdateBulkPrizePreview();
        const emptyMsg = wpState.currentRound === 1
            ? 'No posts match your current filters.'
            : 'No eligible posts yet. Click any post card in Round 1 to mark it eligible — it will appear here automatically.';
        grid.innerHTML = `
            <div class="col-span-full bg-cream-50 dark:bg-slate-800 rounded-2xl border border-cream-200 dark:border-slate-700 p-10 text-center text-stone-500 dark:text-slate-400">
                <i class="fa-solid fa-snowflake text-3xl text-gingerbread-200 dark:text-slate-600 mb-2"></i>
                <p class="font-fun font-semibold text-sm text-gingerbread-600 dark:text-slate-300">${emptyMsg}</p>
            </div>
        `;
        return;
    }

    // Round 2: Prize Distribution sortable table with collapsible dropdowns for each user's eligible entries
    if (wpState.currentRound === 2) {
        renderRound2CreatorList(filtered, grid, showingEl, paginationEl);
        return;
    }

    grid.className = 'grid grid-cols-1 lg:grid-cols-2 gap-4';

    const totalPages = wpShowAll ? 1 : Math.max(1, Math.ceil(totalFiltered / wpPerPage));
    if (wpPage > totalPages) wpPage = totalPages;
    if (wpPage < 1) wpPage = 1;

    const startIdx = wpShowAll ? 0 : (wpPage - 1) * wpPerPage;
    const endIdx = wpShowAll ? totalFiltered : Math.min(totalFiltered, startIdx + wpPerPage);
    const pageItems = filtered.slice(startIdx, endIdx);

    if (showingEl) showingEl.innerText = `Showing ${startIdx + 1}–${endIdx} of ${totalFiltered}`;

    grid.innerHTML = pageItems.map(renderPostCard).join('');

    // Initialize HLS.js on rendered .m3u8 video players
    initInlineHlsVideos();

    // Pagination bar
    if (paginationEl) {
        if (totalFiltered > wpPerPage) {
            paginationEl.classList.remove('hidden');
            const infoEl = document.getElementById('wp-page-info');
            const prevBtn = document.getElementById('wp-prev-page');
            const nextBtn = document.getElementById('wp-next-page');
            const showAllBtn = document.getElementById('wp-toggle-show-all');
            if (infoEl) infoEl.innerText = wpShowAll ? `Showing all ${totalFiltered} posts` : `Page ${wpPage} of ${totalPages} (${totalFiltered} posts)`;
            if (prevBtn) prevBtn.disabled = wpShowAll || wpPage <= 1;
            if (nextBtn) nextBtn.disabled = wpShowAll || wpPage >= totalPages;
            if (showAllBtn) showAllBtn.innerText = wpShowAll ? `Paginate (${wpPerPage}/page)` : `Show All (${totalFiltered})`;
        } else {
            paginationEl.classList.add('hidden');
        }
    }
}

function renderWorkspace() {
    const hasPosts = wpState.posts.length > 0;
    const emptyEl = document.getElementById('wp-empty-state');
    const wsEl = document.getElementById('wp-workspace');
    const clearBtn = document.getElementById('wp-clear-session-btn');
    const stickyBar = document.getElementById('wp-sticky-toolbar');

    if (emptyEl) emptyEl.classList.toggle('hidden', hasPosts);
    if (wsEl) wsEl.classList.toggle('hidden', !hasPosts);
    if (clearBtn) clearBtn.classList.toggle('hidden', !hasPosts);
    if (stickyBar) stickyBar.classList.toggle('hidden', wpState.currentRound === 3);

    renderStepper();
    if (hasPosts) {
        renderRoundActionBar();
        renderRound2BudgetBar();
        renderPostsGrid();
    } else {
        renderRound2BudgetBar();
    }
}

// --- Round Actions ---
window.wpSwitchRound = async (roundNum) => {
    wpState.currentRound = roundNum;
    wpPage = 1;
    updateStatusFilterOptions();
    renderWorkspace();
    await saveLocalState();
};

window.wpApplyFilters = () => {
    if (document.activeElement && document.activeElement.id === 'wp-sort-select') {
        wpR2SortCol = '';
    }
    wpPage = 1;
    renderPostsGrid();
};

window.wpClearFilters = () => {
    const searchEl = document.getElementById('wp-search-input');
    const levelEl = document.getElementById('wp-filter-level');
    const typeEl = document.getElementById('wp-filter-content-type');
    const userTypeEl = document.getElementById('wp-filter-user-type');
    const remarksEl = document.getElementById('wp-filter-remarks');
    const auditorEl = document.getElementById('wp-filter-auditor');
    const statusEl = document.getElementById('wp-filter-status');
    const sortEl = document.getElementById('wp-sort-select');

    if (searchEl) searchEl.value = '';
    if (levelEl) levelEl.value = 'All';
    if (typeEl) typeEl.value = 'All';
    if (userTypeEl) userTypeEl.value = 'All';
    if (remarksEl) remarksEl.value = 'All';
    if (auditorEl) auditorEl.value = 'All';
    if (statusEl) statusEl.value = 'All';
    if (sortEl) sortEl.value = 'default';

    wpR2SortCol = '';
    wpR2SortDir = 'desc';
    wpPage = 1;
    renderPostsGrid();
    if (window.showToast) window.showToast('Filters cleared!', 'success');
};

window.wpChangePage = (delta) => {
    wpPage += delta;
    renderPostsGrid();
    const ws = document.getElementById('wp-workspace');
    if (ws) ws.scrollIntoView({ behavior: 'smooth', block: 'start' });
};

window.wpToggleShowAll = () => {
    wpShowAll = !wpShowAll;
    wpPage = 1;
    renderPostsGrid();
};

window.wpToggleEligible = async (postId) => {
    const post = wpState.posts.find(p => p.id === postId);
    if (!post) return;
    post.eligible = !post.eligible;
    // Instant auto-sync with Round 2 (Prize Distribution)
    post.inRound2 = Boolean(post.eligible);
    if (!post.eligible) {
        post.inRound3 = false;
        post.isWinner = false;
        post.winnerRank = null;
    }
    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderPostsGrid();
};

window.wpBulkSelectFiltered = async (markEligible) => {
    const filtered = getFilteredSortedPosts();
    filtered.forEach(p => {
        p.eligible = markEligible;
        p.inRound2 = Boolean(markEligible);
        if (!markEligible) {
            p.inRound3 = false;
            p.isWinner = false;
            p.winnerRank = null;
        }
    });
    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderPostsGrid();
    if (window.showToast) window.showToast(`${markEligible ? 'Added' : 'Removed'} ${filtered.length} filtered post${filtered.length === 1 ? '' : 's'} ${markEligible ? 'to' : 'from'} Prize Distribution.`, 'success');
};

window.wpMoveToRound2 = async () => {
    const eligiblePosts = wpState.posts.filter(p => p.eligible);
    if (eligiblePosts.length === 0) {
        if (window.showToast) window.showToast('Please select at least one eligible post first.', 'error');
        return;
    }
    wpState.posts.forEach(p => {
        p.inRound2 = Boolean(p.eligible);
        if (!p.inRound2) {
            p.inRound3 = false;
            p.isWinner = false;
            p.winnerRank = null;
        }
    });
    wpState.currentRound = 2;
    wpPage = 1;
    await saveLocalState();
    updateStatusFilterOptions();
    renderWorkspace();
    if (window.showToast) window.showToast(`Moved ${eligiblePosts.length} eligible post${eligiblePosts.length === 1 ? '' : 's'} to Round 2!`, 'success');
};

window.wpRatePost = async (postId, stars) => {
    const post = wpState.posts.find(p => p.id === postId);
    if (!post) return;
    post.judgeRating = post.judgeRating === stars ? 0 : stars;
    await saveLocalState();
    renderRoundActionBar();
    renderPostsGrid();
};

window.wpSetNote = async (postId, note) => {
    const post = wpState.posts.find(p => p.id === postId);
    if (!post) return;
    post.judgeNote = note.trim();
    await saveLocalState();
};

window.wpToggleRound3 = async (postId) => {
    const post = wpState.posts.find(p => p.id === postId);
    if (!post) return;
    post.inRound3 = !post.inRound3;
    if (!post.inRound3) {
        post.isWinner = false;
        post.winnerRank = null;
    }
    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderPostsGrid();
};

window.wpSetMinStar = (val) => {
    wpMinStarThreshold = val === 'prize' ? 'prize' : (parseInt(val, 10) || 4);
};

window.wpSelectByMinRating = async () => {
    const r2Posts = wpState.posts.filter(p => p.inRound2);
    let advanced = 0;
    r2Posts.forEach(p => {
        const qualifies = wpMinStarThreshold === 'prize'
            ? getCreatorPrize(p.creator) > 0
            : (p.judgeRating || 0) >= wpMinStarThreshold;
        if (qualifies) {
            p.inRound3 = true;
            advanced++;
        } else {
            p.inRound3 = false;
            p.isWinner = false;
            p.winnerRank = null;
        }
    });
    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderPostsGrid();
    if (window.showToast) {
        const msg = wpMinStarThreshold === 'prize'
            ? `${advanced} post${advanced === 1 ? '' : 's'} with allocated prize > ₱0 marked for Round 3!`
            : `${advanced} post${advanced === 1 ? '' : 's'} rated ≥ ${wpMinStarThreshold} ★ marked for Round 3!`;
        window.showToast(msg, 'success');
    }
};

window.wpMoveToRound3 = async () => {
    let r3Posts = wpState.posts.filter(p => p.inRound3);
    if (r3Posts.length === 0) {
        const r2Prize = wpState.posts.filter(p => p.inRound2 && getCreatorPrize(p.creator) > 0);
        const r2Rated = wpState.posts.filter(p => p.inRound2 && (p.judgeRating || 0) >= (typeof wpMinStarThreshold === 'number' ? wpMinStarThreshold : 4));
        const autoPool = wpMinStarThreshold === 'prize'
            ? (r2Prize.length > 0 ? r2Prize : r2Rated)
            : (r2Rated.length > 0 ? r2Rated : r2Prize);
        if (autoPool.length > 0) {
            autoPool.forEach(p => { p.inRound3 = true; });
            r3Posts = autoPool;
        } else {
            if (window.showToast) window.showToast('Please allocate a prize, rate, or advance at least one post to Round 3 first.', 'error');
            return;
        }
    }
    wpState.currentRound = 3;
    wpPage = 1;
    await saveLocalState();
    updateStatusFilterOptions();
    renderWorkspace();
    if (window.showToast) window.showToast(`Entered Round 3 with ${r3Posts.length} finalist${r3Posts.length === 1 ? '' : 's'}!`, 'success');
};

window.wpSetTopN = (val) => {
    wpTopN = Math.max(1, parseInt(val, 10) || 1);
    renderRoundActionBar();
};

function renumberWinnerRanks() {
    const winners = wpState.posts
        .filter(p => p.inRound3 && p.isWinner)
        .sort((a, b) => (a.winnerRank || 999) - (b.winnerRank || 999) || b.judgeRating - a.judgeRating || (b.contentLevel ?? -1) - (a.contentLevel ?? -1));
    winners.forEach((p, idx) => { p.winnerRank = idx + 1; });
}

window.wpToggleWinner = async (postId) => {
    const post = wpState.posts.find(p => p.id === postId);
    if (!post) return;
    post.isWinner = !post.isWinner;
    if (post.isWinner) {
        const currentMax = wpState.posts.reduce((m, p) => p.isWinner && p.winnerRank ? Math.max(m, p.winnerRank) : m, 0);
        post.winnerRank = currentMax + 1;
    } else {
        post.winnerRank = null;
        renumberWinnerRanks();
    }
    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderPostsGrid();
};

window.wpSetWinnerRank = async (postId, rankVal) => {
    const post = wpState.posts.find(p => p.id === postId);
    if (!post) return;
    post.winnerRank = Math.max(1, parseInt(rankVal, 10) || 1);
    await saveLocalState();
    renderPostsGrid();
};

window.wpPickTopNWinners = async () => {
    const finalists = wpState.posts.filter(p => p.inRound3);
    if (finalists.length === 0) {
        if (window.showToast) window.showToast('No Round 3 finalists available.', 'error');
        return;
    }
    const ranked = [...finalists].sort((a, b) => {
        if (b.judgeRating !== a.judgeRating) return b.judgeRating - a.judgeRating;
        if ((b.contentLevel ?? -1) !== (a.contentLevel ?? -1)) return (b.contentLevel ?? -1) - (a.contentLevel ?? -1);
        if (b.metrics.engagements !== a.metrics.engagements) return b.metrics.engagements - a.metrics.engagements;
        return (b.mediaCount || 0) - (a.mediaCount || 0);
    });

    const n = Math.min(wpTopN, ranked.length);
    finalists.forEach(p => { p.isWinner = false; p.winnerRank = null; });
    for (let i = 0; i < n; i++) {
        ranked[i].isWinner = true;
        ranked[i].winnerRank = i + 1;
    }

    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderPostsGrid();
    if (window.showToast) window.showToast(`Selected Top ${n} winner${n === 1 ? '' : 's'} by rating & content level!`, 'success');
};

window.wpRandomPickFromFinalists = async () => {
    const finalists = wpState.posts.filter(p => p.inRound3);
    if (finalists.length === 0) {
        if (window.showToast) window.showToast('No Round 3 finalists available.', 'error');
        return;
    }
    const pool = [...finalists];
    const n = Math.min(wpTopN, pool.length);
    finalists.forEach(p => { p.isWinner = false; p.winnerRank = null; });

    for (let i = 0; i < n; i++) {
        const idx = Math.floor(Math.random() * pool.length);
        const picked = pool.splice(idx, 1)[0];
        picked.isWinner = true;
        picked.winnerRank = i + 1;
    }

    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderPostsGrid();
    if (window.showToast) window.showToast(`Randomly picked ${n} winner${n === 1 ? '' : 's'} from Round 3 finalists!`, 'success');
};

// --- Export & Clear Local Data ---
function postToExportRow(p, campaignLabel, extra = {}) {
    const row = {
        ...extra,
        'Campaign / Event': campaignLabel,
        'Post ID': p.cardId,
        'Post URL': buildPostUrl(p.cardId),
        'Created By': p.creator,
        'User Type': p.creatorType,
        'Prize Amount (PHP)': getCreatorPrize(p.creator) || '',
        'Title': p.title,
        'Content': p.content,
        'Hashtags': p.hashtags.map(h => `#${h}`).join(' '),
        'Media Count': p.mediaCount,
        'Media Type': p.contentType,
        'Media URLs': (p.media || []).filter(m => m.type !== 'link').map(m => m.url).join(', '),
        'Post Links': (p.media || []).filter(m => m.type === 'link').map(m => m.url).join(', '),
        'Content Level': p.contentLevel ?? '',
        'Remarks': p.remarks || '',
        'Auditor': p.auditor || '',
        'Audit Time': p.auditTime || '',
        'Created Time': p.createdTime || '',
        'Judge Rating (1-5)': p.judgeRating || '',
        'Judge Note': p.judgeNote || ''
    };
    if (wpState.hasEngagementMetrics) {
        row['Total Impressions'] = p.metrics.impressions;
        row['Total Likes'] = p.metrics.likes;
        row['Total Comments'] = p.metrics.comments;
        row['Total Shares'] = p.metrics.shares;
        row['Total Engagements'] = p.metrics.engagements;
    }
    return row;
}

window.wpExportAndClear = async () => {
    const { winners, totalWinnersAll, totalPayout, totalEntries, filter } = getRound3WinnersSummary(true);

    if (winners.length === 0) {
        const msg = filter.active && totalWinnersAll > 0
            ? `No winners match the active filter (${filter.label}). Adjust or clear the filter before exporting.`
            : 'No winners with allocated prizes yet. Set prize amounts in Round 2 (Prize Distribution) first.';
        if (window.showToast) window.showToast(msg, 'error');
        return;
    }

    const filterNote = filter.active ? `\nFilter applied: ${filter.label} (${winners.length} of ${totalWinnersAll} total winners)` : '';
    const confirmed = window.confirm(
        `Export ${winners.length} winner${winners.length === 1 ? '' : 's'} (Total Payout: ${formatPHP(totalPayout)}) to Excel?${filterNote}\n\nNote: Exporting will automatically clear the local Winner Picker data so it stays clean and does not sync to the database.`
    );
    if (!confirmed) return;

    if (typeof XLSX === 'undefined') {
        if (window.showToast) window.showToast('Excel exporter unavailable.', 'error');
        return;
    }

    const campaignLabel = wpState.fileName.replace(/\.[^.]+$/, '') || 'Campaign';
    const wb = XLSX.utils.book_new();

    // Sheet 1: Winners Summary (list of all winners & how much they will get)
    const summaryRows = winners.map((w, idx) => ({
        'Rank': idx + 1,
        'Campaign / Event': campaignLabel,
        'Winner (Creator)': w.creator,
        'User Type': w.userTypeText,
        'Eligible Entries': w.entriesCount,
        'Top Content Level': w.topLevel >= 0 ? w.topLevel : '',
        'Prize Amount (PHP)': w.prize,
        'Post IDs': w.posts.map(p => p.cardId).join(', '),
        'Post URLs': w.posts.map(p => buildPostUrl(p.cardId)).join('\n')
    }));
    summaryRows.push({
        'Rank': '',
        'Campaign / Event': campaignLabel,
        'Winner (Creator)': `TOTAL (${winners.length} Winner${winners.length === 1 ? '' : 's'})`,
        'User Type': '',
        'Eligible Entries': totalEntries,
        'Top Content Level': '',
        'Prize Amount (PHP)': totalPayout,
        'Post IDs': '',
        'Post URLs': ''
    });
    const summarySheet = XLSX.utils.json_to_sheet(summaryRows);
    XLSX.utils.book_append_sheet(wb, summarySheet, 'Winners Summary');

    // Sheet 2: Winner Entries Detail (all eligible posts belonging to winning creators)
    const winnerDetailRows = [];
    winners.forEach((w, idx) => {
        w.posts.forEach(p => {
            winnerDetailRows.push(postToExportRow(p, campaignLabel, { 'Winner Rank': idx + 1 }));
        });
    });
    if (winnerDetailRows.length > 0) {
        const detailSheet = XLSX.utils.json_to_sheet(winnerDetailRows);
        XLSX.utils.book_append_sheet(wb, detailSheet, 'Winner Entries Detail');
    }

    // Sheet 3: All Eligible Posts
    const eligiblePosts = wpState.posts
        .filter(p => p.eligible)
        .sort((a, b) => getCreatorPrize(b.creator) - getCreatorPrize(a.creator) || b.judgeRating - a.judgeRating || (b.contentLevel ?? -1) - (a.contentLevel ?? -1));
    if (eligiblePosts.length > 0) {
        const eligibleSheet = XLSX.utils.json_to_sheet(
            eligiblePosts.map(p => postToExportRow(p, campaignLabel, { 'Winner': getCreatorPrize(p.creator) > 0 ? 'Yes' : 'No' }))
        );
        XLSX.utils.book_append_sheet(wb, eligibleSheet, 'All Eligible Posts');
    }

    const safeName = campaignLabel.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'Campaign';
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    XLSX.writeFile(wb, `Winners_${safeName}_${stamp}.xlsx`);

    await clearLocalState();
    renderWorkspace();
    if (window.showToast) window.showToast('Winners summary exported and local data cleared!', 'success');
};

window.wpConfirmClearLocalData = async () => {
    if (!window.confirm('Clear all locally uploaded campaign posts and judging progress?')) return;
    await clearLocalState();
    renderWorkspace();
    if (window.showToast) window.showToast('Local Winner Picker data cleared.', 'success');
};

// --- Multi-Image Lightbox ---
function renderLightboxFrame() {
    const lb = document.getElementById('wp-lightbox');
    const img = document.getElementById('wp-lightbox-img');
    const prevBtn = document.getElementById('wp-lb-prev');
    const nextBtn = document.getElementById('wp-lb-next');
    const cap = document.getElementById('wp-lb-caption');
    if (!lb || !img || wpLightboxGallery.length === 0) return;

    // Portal to document.body so fixed overlay sits cleanly above sidebar & sticky header
    if (lb.parentElement !== document.body) {
        document.body.appendChild(lb);
    }

    const current = wpLightboxGallery[wpLightboxIndex];
    img.src = current.url;
    lb.classList.remove('hidden');

    const isMulti = wpLightboxGallery.length > 1;
    if (prevBtn) prevBtn.classList.toggle('hidden', !isMulti);
    if (nextBtn) nextBtn.classList.toggle('hidden', !isMulti);
    if (cap) {
        cap.innerHTML = `
            ${isMulti ? `<span>Image ${wpLightboxIndex + 1} of ${wpLightboxGallery.length}</span>` : ''}
            <a href="${esc(current.url)}" target="_blank" rel="noopener" class="text-amber-300 hover:underline">Open Original <i class="fa-solid fa-up-right-from-square text-[10px]"></i></a>
        `;
    }
}

window.wpOpenPostGallery = (postId, startIdx = 0) => {
    const post = wpState.posts.find(p => p.id === postId);
    if (!post) return;
    const imgs = (post.media || []).filter(m => m.type === 'image');
    if (imgs.length === 0) return;
    wpLightboxGallery = imgs;
    wpLightboxIndex = Math.max(0, Math.min(startIdx, imgs.length - 1));
    renderLightboxFrame();
};

window.wpLightboxStep = (delta) => {
    if (wpLightboxGallery.length <= 1) return;
    wpLightboxIndex = (wpLightboxIndex + delta + wpLightboxGallery.length) % wpLightboxGallery.length;
    renderLightboxFrame();
};

window.wpCloseLightbox = () => {
    const lb = document.getElementById('wp-lightbox');
    const img = document.getElementById('wp-lightbox-img');
    if (lb) lb.classList.add('hidden');
    if (img) img.src = '';
    wpLightboxGallery = [];
    wpLightboxIndex = 0;
};

// --- Init ---
export function init(container) {
    // Remove any previously portaled lightbox before initializing fresh view DOM
    document.querySelectorAll('body > #wp-lightbox').forEach(el => el.remove());

    const onKeyDown = (e) => {
        const lb = document.getElementById('wp-lightbox');
        if (!lb || lb.classList.contains('hidden')) return;
        if (e.key === 'Escape') window.wpCloseLightbox();
        else if (e.key === 'ArrowRight') window.wpLightboxStep(1);
        else if (e.key === 'ArrowLeft') window.wpLightboxStep(-1);
    };
    document.addEventListener('keydown', onKeyDown);

    (async () => {
        wpState = await loadLocalState();
        if (wpState.posts.length > 0) {
            populateFilterDropdowns();
        }
        renderWorkspace();
    })();

    return function cleanup() {
        document.removeEventListener('keydown', onKeyDown);
        destroyAllHlsInstances();
        document.querySelectorAll('body > #wp-lightbox').forEach(el => el.remove());
    };
}
