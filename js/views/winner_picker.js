const WP_LS_KEY = 'spo_winner_picker_local_v2';
const WP_IDB_NAME = 'spo_winner_picker_db';
const WP_IDB_STORE = 'session';
const WP_IDB_KEY = 'current';

let wpState = createEmptyState();
let wpPage = 1;
let wpPerPage = 24;
let wpShowAll = false;
let wpMinStarThreshold = 4;
let wpTopN = 5;

function createEmptyState() {
    return {
        selectedTaskId: '',
        customCampaignName: '',
        fileName: '',
        uploadedAt: '',
        currentRound: 1,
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
            return { ...createEmptyState(), ...data };
        }
    } catch (e) {
        // Fallback to localStorage below
    }

    try {
        const raw = localStorage.getItem(WP_LS_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.posts)) {
                return { ...createEmptyState(), ...parsed };
            }
        }
    } catch (e) {
        console.warn('Failed to parse local winner picker state', e);
    }
    return createEmptyState();
}

async function saveLocalState() {
    // Save to IndexedDB (handles large Excel files cleanly across refreshes)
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

    // Best-effort mirror to localStorage for quick synchronous reads
    try {
        localStorage.setItem(WP_LS_KEY, JSON.stringify(wpState));
    } catch (e) {
        // Ignore QuotaExceededError — IndexedDB already stored the full dataset
    }
}

async function clearLocalState() {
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

// --- Helpers ---
function esc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function toNum(v) {
    const n = parseFloat(String(v ?? '').replace(/,/g, ''));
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
            return p instanceof RegExp ? p.test(norm) : norm.includes(p);
        });
        if (idx !== -1) return idx;
    }
    return -1;
}

function extractHashtagsAndCleanText(rawContent) {
    const text = String(rawContent || '');
    const hashtags = [];
    const seen = new Set();

    // Parse {hashtag:Name_123456}
    let cleaned = text.replace(/\{hashtag:([^}_]+)(?:_[^}]*)?\}/gi, (_, tag) => {
        const cleanTag = tag.trim();
        if (cleanTag && !seen.has(cleanTag.toLowerCase())) {
            seen.add(cleanTag.toLowerCase());
            hashtags.push(cleanTag);
        }
        return '';
    });

    // Strip inline #&https://...#& wrappers (URLs are extracted separately into media/links)
    cleaned = cleaned.replace(/#&https?:\/\/[^\s#&]+#&/gi, '');
    cleaned = cleaned.replace(/#&https?:\/\/[^\s]+/gi, '');

    // Also collect plain #Hashtags
    const plainMatches = cleaned.match(/#[A-Za-z0-9_\u4e00-\u9fa5]+/g) || [];
    plainMatches.forEach(m => {
        const t = m.slice(1);
        if (t && !seen.has(t.toLowerCase())) {
            seen.add(t.toLowerCase());
            hashtags.push(t);
        }
    });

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

    if (isVideoExt || (/video|视频/.test(lowerHeader) && !isImageExt)) {
        return 'video';
    }
    if (isImageExt || (/image|img|pic|photo|cover|thumbnail|图片|封面|素材链接|海报/.test(lowerHeader) && !isVideoExt)) {
        return 'image';
    }
    return 'link';
}

function extractMediaFromRow(headers, row) {
    const media = [];
    const seenUrls = new Set();

    row.forEach((cellVal, colIdx) => {
        const str = String(cellVal ?? '');
        if (!str || !str.includes('http')) return;
        const headerName = String(headers[colIdx] || '');

        // Extract all URLs from the cell (handles #&url#&, commas, quotes, brackets, spaces)
        const matches = str.match(/https?:\/\/[^\s"'<>|,\];)#]+/gi) || [];
        matches.forEach(rawUrl => {
            const url = rawUrl.replace(/#&$/, '').replace(/[.,;]+$/, '');
            if (!url || seenUrls.has(url)) return;
            seenUrls.add(url);
            media.push({
                type: classifyUrl(url, headerName),
                url,
                source: headerName
            });
        });
    });

    return media;
}

function parseSpreadsheetRows(rows) {
    if (!rows || rows.length < 2) return [];

    const headers = rows[0].map(h => String(h ?? '').trim());

    const idxDate = findColIdx(headers, ['统计日期', 'date']);
    const idxCardId = findColIdx(headers, ['贴子id', 'card id', 'post id', 'post_id', /^id$/]);
    const idxCreatorType = findColIdx(headers, ['创建类型', 'creator type']);
    const idxCreator = findColIdx(headers, ['创作者', 'creator', 'author', 'username', 'user', 'player']);
    const idxContentType = findColIdx(headers, ['素材类型', 'content type', 'media type']);
    const idxTitle = findColIdx(headers, ['标题', 'title']);
    const idxCreatedTime = findColIdx(headers, ['创建时间', 'created time', 'created_at', 'post time']);
    const idxContent = findColIdx(headers, ['内容', 'content', 'caption', 'description', 'body', 'text']);
    const idxReviewStatus = findColIdx(headers, ['审核状态', 'review status']);
    const idxGameName = findColIdx(headers, ['游戏名称', 'game name', 'game']);
    const idxSheetRating = findColIdx(headers, ['评分', 'rating', 'score']);

    const idxImpressions = findColIdx(headers, ['总曝光量', 'total impressions', 'impressions']);
    const idxReach = findColIdx(headers, ['总曝光人数', 'total reach', 'reach']);
    const idxClicks = findColIdx(headers, ['总点击量', 'total clicks', 'clicks']);
    const idxLikes = findColIdx(headers, ['总点赞量', 'total likes', 'likes']);
    const idxComments = findColIdx(headers, ['总评论量', 'total comments', 'comments']);
    const idxShares = findColIdx(headers, ['总分享量', 'total shares', 'shares']);
    const idxVotes = findColIdx(headers, ['总投票量', 'total votes', 'votes']);
    const idxEngagements = findColIdx(headers, ['总互动量', 'total engagements', 'engagements']);
    const idxV3Engagements = findColIdx(headers, ['v3+互动量', 'v3+ engagements']);
    const idxGameClicks = findColIdx(headers, ['游戏累计点击量', 'total game clicks', '当日游戏点击量']);

    const knownStandardIndices = new Set([
        idxDate, idxCardId, idxCreatorType, idxCreator, idxContentType, idxTitle,
        idxCreatedTime, idxContent, idxReviewStatus, idxGameName, idxSheetRating,
        idxImpressions, idxReach, idxClicks, idxLikes, idxComments, idxShares,
        idxVotes, idxEngagements, idxV3Engagements, idxGameClicks
    ]);

    const posts = [];
    for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row) || row.every(v => String(v ?? '').trim() === '')) continue;

        const getVal = (idx) => (idx >= 0 && idx < row.length) ? String(row[idx] ?? '').trim() : '';

        const cardId = getVal(idxCardId) || `ROW-${i}`;
        const rawTitle = getVal(idxTitle);
        const title = (rawTitle && rawTitle !== '-') ? rawTitle : '';
        const rawContent = getVal(idxContent);
        const { hashtags, cleanText } = extractHashtagsAndCleanText(rawContent);
        const rawGame = getVal(idxGameName);
        const gameName = (rawGame && rawGame !== '-') ? rawGame : '';
        const media = extractMediaFromRow(headers, row);

        // Collect any extra non-metric custom columns that have non-empty meaningful text (and aren't just redundant V3+/人数 counts or URLs already extracted)
        const extraFields = {};
        headers.forEach((h, colIdx) => {
            if (!h || knownStandardIndices.has(colIdx)) return;
            const norm = normalizeHeader(h);
            if (/v3\+|人数|用户数|点击量|曝光|点赞|评论|分享|投票|互动/.test(norm)) return;
            const val = String(row[colIdx] ?? '').trim();
            if (!val || val === '-' || val === '0') return;
            if (/^https?:\/\//i.test(val)) return; // Already rendered in media/links
            extraFields[h] = val;
        });

        posts.push({
            id: `post_${i}_${cardId}`,
            rowNum: i,
            date: getVal(idxDate),
            cardId,
            creatorType: getVal(idxCreatorType) || 'Unknown',
            creator: getVal(idxCreator) || 'Unknown',
            contentType: getVal(idxContentType) || 'Text',
            title,
            createdTime: getVal(idxCreatedTime),
            content: cleanText,
            rawContent,
            hashtags,
            reviewStatus: getVal(idxReviewStatus),
            gameName,
            sheetRating: toNum(getVal(idxSheetRating)),
            metrics: {
                impressions: toNum(getVal(idxImpressions)),
                reach: toNum(getVal(idxReach)),
                clicks: toNum(getVal(idxClicks)),
                likes: toNum(getVal(idxLikes)),
                comments: toNum(getVal(idxComments)),
                shares: toNum(getVal(idxShares)),
                votes: toNum(getVal(idxVotes)),
                engagements: toNum(getVal(idxEngagements)),
                v3Engagements: toNum(getVal(idxV3Engagements)),
                gameClicks: toNum(getVal(idxGameClicks))
            },
            media,
            extraFields,
            // 3-round workflow state
            eligible: false,
            inRound2: false,
            judgeRating: 0,
            judgeNote: '',
            inRound3: false,
            isWinner: false,
            winnerRank: null
        });
    }

    return posts;
}

// --- Calendar Task Selector ---
function populateTaskDropdown() {
    const select = document.getElementById('wp-task-select');
    if (!select) return;

    const events = Array.isArray(window.events) ? [...window.events] : [];
    events.sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''));

    let html = '<option value="">-- Select a Calendar Event / Task --</option>';
    events.forEach(evt => {
        const typeTag = evt.itemType === 'game'
            ? 'Game'
            : (evt.itemType === 'event' ? 'Offline Event' : (evt.itemType === 'livestream' ? 'Live Stream' : (evt.campaignType || 'Campaign')));
        const dateRange = evt.startDate
            ? (evt.endDate && evt.endDate !== evt.startDate ? `${evt.startDate} to ${evt.endDate}` : evt.startDate)
            : '';
        html += `<option value="${esc(evt.id)}">[${esc(typeTag)}] ${esc(evt.title)}${dateRange ? ` (${esc(dateRange)})` : ''}</option>`;
    });

    select.innerHTML = html;
    select.value = wpState.selectedTaskId || '';
    renderSelectedTaskCard();
}

window.wpRefreshTaskDropdown = populateTaskDropdown;

function getSelectedTaskObj() {
    if (!wpState.selectedTaskId || !Array.isArray(window.events)) return null;
    return window.events.find(e => String(e.id) === String(wpState.selectedTaskId)) || null;
}

function renderSelectedTaskCard() {
    const container = document.getElementById('wp-selected-task-card');
    if (!container) return;

    const evt = getSelectedTaskObj();
    if (!evt) {
        container.innerHTML = `
            <div class="px-4 py-3 rounded-xl bg-cream-100/70 dark:bg-slate-900/50 border border-dashed border-cream-300 dark:border-slate-700 text-xs text-stone-500 dark:text-slate-400 flex items-center gap-2">
                <i class="fa-solid fa-calendar-days text-gingerbread-400"></i>
                <span>Pick a task from the Calendar to display its campaign details and tag your winner export.</span>
            </div>
        `;
        return;
    }

    const cType = evt.itemType === 'game' ? 'Game' : (evt.itemType === 'event' ? 'Offline Event' : (evt.itemType === 'livestream' ? 'Live Stream' : (evt.campaignType || 'Campaign')));
    const assigns = (evt.assignees && evt.assignees.length > 0) ? evt.assignees.join(', ') : 'Unassigned';
    const dates = evt.startDate === evt.endDate ? (evt.startDate || '-') : `${evt.startDate || '-'} → ${evt.endDate || '-'}`;
    const docLinkHtml = evt.documentLink
        ? `<a href="${esc(evt.documentLink)}" target="_blank" class="inline-flex items-center gap-1 text-[11px] font-semibold text-peppermint-600 dark:text-peppermint-400 hover:underline"><i class="fa-solid fa-up-right-from-square"></i> Campaign Doc</a>`
        : '';

    container.innerHTML = `
        <div class="px-4 py-2.5 rounded-xl bg-white dark:bg-slate-800/90 border border-amber-200 dark:border-amber-800/60 shadow-xs flex flex-wrap items-center justify-between gap-2">
            <div class="min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                    <span class="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase bg-sky-100 dark:bg-sky-900/40 text-sky-800 dark:text-sky-200 border border-sky-200 dark:border-sky-800">${esc(cType)}</span>
                    <span class="font-fun font-bold text-sm text-gingerbread-700 dark:text-amber-100 truncate">${esc(evt.title)}</span>
                </div>
                <div class="flex flex-wrap items-center gap-3 mt-1 text-[11px] text-stone-500 dark:text-slate-400">
                    <span><i class="fa-regular fa-calendar text-peppermint-500 mr-1"></i>${esc(dates)}</span>
                    <span><i class="fa-solid fa-user text-amber-500 mr-1"></i>${esc(assigns)}</span>
                    ${evt.status ? `<span><i class="fa-solid fa-circle-info text-evergreen-500 mr-1"></i>${esc(evt.status)}</span>` : ''}
                </div>
            </div>
            ${docLinkHtml}
        </div>
    `;
}

window.wpSelectTask = async (taskId) => {
    wpState.selectedTaskId = taskId || '';
    renderSelectedTaskCard();
    await saveLocalState();
};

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
            const wb = XLSX.read(data, { type: 'array' });
            const firstSheet = wb.Sheets[wb.SheetNames[0]];
            const rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: '' });
            const parsedPosts = parseSpreadsheetRows(rows);

            if (parsedPosts.length === 0) {
                if (window.showToast) window.showToast('No post rows found in the uploaded file.', 'error');
                return;
            }

            wpState.fileName = file.name;
            wpState.uploadedAt = new Date().toLocaleString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
            wpState.currentRound = 1;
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
    const creatorTypes = [...new Set(wpState.posts.map(p => p.creatorType).filter(Boolean))].sort();
    const contentTypes = [...new Set(wpState.posts.map(p => p.contentType).filter(Boolean))].sort();
    const games = [...new Set(wpState.posts.map(p => p.gameName).filter(Boolean))].sort();

    const ctSelect = document.getElementById('wp-filter-creator-type');
    if (ctSelect) {
        const cur = ctSelect.value;
        ctSelect.innerHTML = '<option value="All">All Creator Types</option>' +
            creatorTypes.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
        ctSelect.value = creatorTypes.includes(cur) ? cur : 'All';
    }

    const mtSelect = document.getElementById('wp-filter-content-type');
    if (mtSelect) {
        const cur = mtSelect.value;
        mtSelect.innerHTML = '<option value="All">All Media Types</option>' +
            contentTypes.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
        mtSelect.value = contentTypes.includes(cur) ? cur : 'All';
    }

    const gSelect = document.getElementById('wp-filter-game');
    if (gSelect) {
        const cur = gSelect.value;
        gSelect.innerHTML = '<option value="All">All Games</option>' +
            games.map(g => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
        gSelect.value = games.includes(cur) ? cur : 'All';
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
            <option value="hasMedia">Has Media / Links</option>
        `;
    } else if (wpState.currentRound === 2) {
        statusSel.innerHTML = `
            <option value="All">All Round 2</option>
            <option value="unrated">Unrated Only</option>
            <option value="rated">Rated Only</option>
            <option value="inRound3">Advancing to R3</option>
        `;
    } else {
        statusSel.innerHTML = `
            <option value="All">All Finalists</option>
            <option value="winners">Selected Winners Only</option>
            <option value="nonwinners">Other Finalists</option>
        `;
    }
}

function getPostsForCurrentRound() {
    if (wpState.currentRound === 1) return wpState.posts;
    if (wpState.currentRound === 2) return wpState.posts.filter(p => p.inRound2);
    return wpState.posts.filter(p => p.inRound3);
}

function getFilteredSortedPosts() {
    let list = [...getPostsForCurrentRound()];

    const search = (document.getElementById('wp-search-input')?.value || '').trim().toLowerCase();
    const creatorType = document.getElementById('wp-filter-creator-type')?.value || 'All';
    const contentType = document.getElementById('wp-filter-content-type')?.value || 'All';
    const game = document.getElementById('wp-filter-game')?.value || 'All';
    const status = document.getElementById('wp-filter-status')?.value || 'All';
    const sortBy = document.getElementById('wp-sort-select')?.value || 'default';

    list = list.filter(p => {
        if (creatorType !== 'All' && p.creatorType !== creatorType) return false;
        if (contentType !== 'All' && p.contentType !== contentType) return false;
        if (game !== 'All' && p.gameName !== game) return false;

        if (wpState.currentRound === 1) {
            if (status === 'selected' && !p.eligible) return false;
            if (status === 'unselected' && p.eligible) return false;
            if (status === 'hasMedia' && (!p.media || p.media.length === 0)) return false;
        } else if (wpState.currentRound === 2) {
            if (status === 'unrated' && p.judgeRating > 0) return false;
            if (status === 'rated' && p.judgeRating === 0) return false;
            if (status === 'inRound3' && !p.inRound3) return false;
        } else {
            if (status === 'winners' && !p.isWinner) return false;
            if (status === 'nonwinners' && p.isWinner) return false;
        }

        if (search) {
            const hay = `${p.cardId} ${p.creator} ${p.title} ${p.content} ${p.hashtags.join(' ')} ${p.gameName} ${p.judgeNote}`.toLowerCase();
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
            if (b.metrics.engagements !== a.metrics.engagements) return b.metrics.engagements - a.metrics.engagements;
            return b.metrics.likes - a.metrics.likes;
        });
    } else if (sortBy === 'engagements') {
        list.sort((a, b) => b.metrics.engagements - a.metrics.engagements);
    } else if (sortBy === 'likes') {
        list.sort((a, b) => b.metrics.likes - a.metrics.likes);
    } else if (sortBy === 'impressions') {
        list.sort((a, b) => b.metrics.impressions - a.metrics.impressions);
    } else if (sortBy === 'sheetRating') {
        list.sort((a, b) => b.sheetRating - a.sheetRating);
    } else if (sortBy === 'newest') {
        list.sort((a, b) => (b.createdTime || '').localeCompare(a.createdTime || ''));
    }

    return list;
}

// --- Round Stepper & Round Action Bars ---
function renderStepper() {
    const total = wpState.posts.length;
    const eligibleCount = wpState.posts.filter(p => p.eligible).length;
    const r2Count = wpState.posts.filter(p => p.inRound2).length;
    const r3Count = wpState.posts.filter(p => p.inRound3).length;
    const winnerCount = wpState.posts.filter(p => p.inRound3 && p.isWinner).length;

    const r1Badge = document.getElementById('wp-r1-count');
    const r2Badge = document.getElementById('wp-r2-count');
    const r3Badge = document.getElementById('wp-r3-count');
    if (r1Badge) r1Badge.innerText = `${eligibleCount} / ${total}`;
    if (r2Badge) r2Badge.innerText = `${r2Count}`;
    if (r3Badge) r3Badge.innerText = winnerCount > 0 ? `${winnerCount} 🏆 / ${r3Count}` : `${r3Count}`;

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
            </div>
            <button type="button" onclick="window.wpMoveToRound2()" class="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-fun font-bold text-white bg-gradient-to-r from-peppermint-500 to-amber-500 hover:from-peppermint-600 hover:to-amber-600 shadow-md shadow-peppermint-500/20 transition-all transform active:scale-95">
                <span>Move Eligible to 2nd Round (${eligibleCount})</span>
                <i class="fa-solid fa-arrow-right"></i>
            </button>
        `;
    } else if (wpState.currentRound === 2) {
        const r2Posts = wpState.posts.filter(p => p.inRound2);
        const ratedCount = r2Posts.filter(p => p.judgeRating > 0).length;
        const r3Ready = r2Posts.filter(p => p.inRound3).length;
        bar.innerHTML = `
            <div class="flex flex-wrap items-center gap-3">
                ${fileMeta}
                <span class="text-xs font-semibold px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                    Rated: ${ratedCount} / ${r2Posts.length}
                </span>
            </div>
            <div class="flex flex-wrap items-center gap-2">
                <div class="flex items-center gap-1.5 text-xs bg-cream-100 dark:bg-slate-900 px-2.5 py-1 rounded-xl border border-cream-200 dark:border-slate-700">
                    <span class="font-semibold text-stone-600 dark:text-slate-300">Auto-advance:</span>
                    <select id="wp-min-star-select" onchange="window.wpSetMinStar(this.value)" class="text-xs bg-white dark:bg-slate-800 border border-cream-300 dark:border-slate-600 rounded-lg py-1 pl-2 pr-6 font-bold text-amber-700 dark:text-amber-300 cursor-pointer">
                        <option value="5" ${wpMinStarThreshold === 5 ? 'selected' : ''}>5 ★ Only</option>
                        <option value="4" ${wpMinStarThreshold === 4 ? 'selected' : ''}>≥ 4 ★</option>
                        <option value="3" ${wpMinStarThreshold === 3 ? 'selected' : ''}>≥ 3 ★</option>
                        <option value="1" ${wpMinStarThreshold === 1 ? 'selected' : ''}>All Rated (≥ 1 ★)</option>
                    </select>
                    <button type="button" onclick="window.wpSelectByMinRating()" class="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-fun font-bold text-xs transition-colors">
                        Apply
                    </button>
                </div>
                <button type="button" onclick="window.wpMoveToRound3()" class="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-fun font-bold text-white bg-gradient-to-r from-peppermint-500 to-amber-500 hover:from-peppermint-600 hover:to-amber-600 shadow-md shadow-peppermint-500/20 transition-all transform active:scale-95">
                    <span>Go to 3rd Round (${r3Ready})</span>
                    <i class="fa-solid fa-arrow-right"></i>
                </button>
            </div>
        `;
    } else {
        const r3Posts = wpState.posts.filter(p => p.inRound3);
        const winnersCount = r3Posts.filter(p => p.isWinner).length;
        bar.innerHTML = `
            <div class="flex flex-wrap items-center gap-2.5">
                ${fileMeta}
                <div class="flex items-center gap-1.5 text-xs bg-cream-100 dark:bg-slate-900 px-2.5 py-1 rounded-xl border border-cream-200 dark:border-slate-700">
                    <span class="font-semibold text-stone-600 dark:text-slate-300">Top</span>
                    <input type="number" id="wp-top-n-input" min="1" max="100" value="${wpTopN}" onchange="window.wpSetTopN(this.value)" class="w-14 py-0.5 px-2 text-xs font-bold font-fun text-center bg-white dark:bg-slate-800 border border-cream-300 dark:border-slate-600 rounded-lg text-gingerbread-700 dark:text-white">
                    <button type="button" onclick="window.wpPickTopNWinners()" class="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-fun font-bold text-xs transition-colors">
                        <i class="fa-solid fa-crown mr-1"></i>Pick Top ${wpTopN}
                    </button>
                    <button type="button" onclick="window.wpRandomPickFromFinalists()" class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-700 border border-cream-300 dark:border-slate-600 text-gingerbread-700 dark:text-amber-200 hover:bg-cream-200/60 font-semibold text-xs transition-colors" title="Randomly pick Top N from Round 3 finalists">
                        <i class="fa-solid fa-dice mr-1 text-peppermint-500"></i>Random Draw
                    </button>
                </div>
            </div>
            <button type="button" onclick="window.wpExportAndClear()" class="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-fun font-bold text-white bg-evergreen-600 hover:bg-evergreen-700 shadow-md shadow-evergreen-600/20 transition-all transform active:scale-95">
                <i class="fa-solid fa-file-excel"></i>
                <span>Export Winners (${winnersCount}) &amp; Clear Local Data</span>
            </button>
        `;
    }
}

// --- Inline Media & Post Card Renderer ---
function renderMediaBlock(post) {
    if (!post.media || post.media.length === 0) return '';

    const images = post.media.filter(m => m.type === 'image');
    const videos = post.media.filter(m => m.type === 'video');
    const links = post.media.filter(m => m.type === 'link');

    let html = '<div class="space-y-2 mt-2">';

    if (images.length > 0) {
        html += `<div class="grid ${images.length === 1 ? 'grid-cols-1' : 'grid-cols-2 sm:grid-cols-3'} gap-2">`;
        images.forEach(img => {
            html += `
                <div class="relative rounded-xl overflow-hidden border border-cream-200 dark:border-slate-700 bg-cream-100 dark:bg-slate-900 group">
                    <img src="${esc(img.url)}" alt="Post image" loading="lazy" onclick="window.wpOpenLightbox('${esc(img.url)}')" class="w-full h-44 object-cover cursor-zoom-in hover:scale-[1.02] transition-transform" onerror="this.style.display='none'; this.nextElementSibling.classList.remove('hidden');">
                    <a href="${esc(img.url)}" target="_blank" rel="noopener" class="hidden p-3 text-xs text-peppermint-600 hover:underline flex items-center gap-1.5">
                        <i class="fa-regular fa-image"></i> Open Image URL <i class="fa-solid fa-up-right-from-square text-[10px]"></i>
                    </a>
                </div>
            `;
        });
        html += '</div>';
    }

    if (videos.length > 0) {
        html += '<div class="space-y-2">';
        videos.forEach(vid => {
            html += `
                <div class="rounded-xl overflow-hidden border border-cream-200 dark:border-slate-700 bg-black">
                    <video controls preload="metadata" class="w-full max-h-60 object-contain" src="${esc(vid.url)}"></video>
                    <div class="px-2.5 py-1 bg-cream-100 dark:bg-slate-900 flex items-center justify-between text-[11px]">
                        <span class="text-stone-500 dark:text-slate-400 truncate"><i class="fa-solid fa-video text-purple-500 mr-1"></i>${esc(vid.source || 'Video')}</span>
                        <a href="${esc(vid.url)}" target="_blank" rel="noopener" class="text-peppermint-600 hover:underline font-semibold shrink-0 ml-2">Open Video <i class="fa-solid fa-up-right-from-square text-[9px]"></i></a>
                    </div>
                </div>
            `;
        });
        html += '</div>';
    }

    if (links.length > 0) {
        html += '<div class="flex flex-wrap gap-1.5">';
        links.forEach((lnk, i) => {
            html += `
                <a href="${esc(lnk.url)}" target="_blank" rel="noopener" class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-sky-50 dark:bg-sky-900/30 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800 hover:bg-sky-100 transition-colors max-w-full truncate">
                    <i class="fa-solid fa-link text-[10px] shrink-0"></i>
                    <span class="truncate">${esc(lnk.source ? `${lnk.source} #${i + 1}` : `Post Link ${i + 1}`)}</span>
                    <i class="fa-solid fa-up-right-from-square text-[9px] shrink-0"></i>
                </a>
            `;
        });
        html += '</div>';
    }

    html += '</div>';
    return html;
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

function renderRoundFooterControls(post) {
    if (wpState.currentRound === 1) {
        const btnClass = post.eligible
            ? 'bg-evergreen-600 hover:bg-evergreen-700 text-white border-evergreen-600 shadow-sm'
            : 'bg-white dark:bg-slate-700 hover:bg-evergreen-50 dark:hover:bg-evergreen-900/30 text-gingerbread-700 dark:text-slate-200 border-cream-300 dark:border-slate-600';
        return `
            <div class="mt-3 pt-3 border-t border-cream-200 dark:border-slate-700 flex items-center justify-between gap-2">
                <span class="text-[11px] text-stone-400 dark:text-slate-400">
                    ${post.inRound2 ? '<span class="text-evergreen-600 dark:text-evergreen-400 font-semibold"><i class="fa-solid fa-circle-check mr-1"></i>In Round 2</span>' : 'Round 1 Screening'}
                </span>
                <button type="button" onclick="window.wpToggleEligible('${esc(post.id)}')" class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl border text-xs font-fun font-bold transition-all ${btnClass}">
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
                <button type="button" onclick="window.wpRatePost('${esc(post.id)}', ${s})" class="w-7 h-7 rounded-lg flex items-center justify-center transition-all ${active ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-500 scale-105' : 'bg-cream-100 dark:bg-slate-700 text-stone-300 dark:text-slate-500 hover:text-amber-400'}" title="Rate ${s} star${s > 1 ? 's' : ''}">
                    <i class="fa-solid fa-star text-sm"></i>
                </button>
            `;
        }
        const r3BtnClass = post.inRound3
            ? 'bg-evergreen-600 hover:bg-evergreen-700 text-white border-evergreen-600'
            : 'bg-white dark:bg-slate-700 hover:bg-amber-50 text-gingerbread-700 dark:text-slate-200 border-cream-300 dark:border-slate-600';

        return `
            <div class="mt-3 pt-3 border-t border-cream-200 dark:border-slate-700 space-y-2.5">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex items-center gap-1">
                        <span class="text-[11px] font-bold font-fun text-gingerbread-600 dark:text-amber-300 mr-1">Rate:</span>
                        ${starsHtml}
                        <span class="ml-1.5 text-xs font-bold font-fun text-amber-700 dark:text-amber-300">${post.judgeRating ? `${post.judgeRating}/5` : 'Unrated'}</span>
                    </div>
                    <button type="button" onclick="window.wpToggleRound3('${esc(post.id)}')" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-fun font-bold transition-all ${r3BtnClass}">
                        <i class="fa-solid ${post.inRound3 ? 'fa-check' : 'fa-arrow-right'}"></i>
                        <span>${post.inRound3 ? 'Advancing to R3' : 'Advance to R3'}</span>
                    </button>
                </div>
                <input type="text" value="${esc(post.judgeNote || '')}" onchange="window.wpSetNote('${esc(post.id)}', this.value)" placeholder="Optional judge note..." class="block w-full px-3 py-1.5 text-xs bg-cream-100/70 dark:bg-slate-900/60 border border-cream-200 dark:border-slate-700 rounded-lg text-stone-700 dark:text-slate-200 placeholder-stone-400 focus:outline-none focus:ring-2 focus:ring-peppermint-400">
            </div>
        `;
    }

    // Round 3 Controls
    const winBtnClass = post.isWinner
        ? 'bg-gradient-to-r from-peppermint-500 to-amber-500 text-white border-transparent shadow-md shadow-peppermint-500/20'
        : 'bg-white dark:bg-slate-700 hover:bg-amber-50 text-gingerbread-700 dark:text-slate-200 border-cream-300 dark:border-slate-600';

    return `
        <div class="mt-3 pt-3 border-t border-cream-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2 text-xs">
                <span class="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 font-bold border border-amber-200 dark:border-amber-800">
                    <i class="fa-solid fa-star text-amber-500 mr-1"></i>${post.judgeRating || 0} / 5
                </span>
                ${post.judgeNote ? `<span class="text-stone-500 dark:text-slate-400 italic truncate max-w-[200px]" title="${esc(post.judgeNote)}">"${esc(post.judgeNote)}"</span>` : ''}
            </div>
            <div class="flex items-center gap-2">
                ${post.isWinner ? `
                    <label class="inline-flex items-center gap-1 text-xs font-bold text-gingerbread-700 dark:text-amber-200">
                        <span>Rank #</span>
                        <input type="number" min="1" max="999" value="${post.winnerRank || 1}" onchange="window.wpSetWinnerRank('${esc(post.id)}', this.value)" class="w-12 py-1 px-1.5 text-xs font-bold font-fun text-center bg-white dark:bg-slate-800 border border-amber-300 rounded-lg">
                    </label>
                ` : ''}
                <button type="button" onclick="window.wpToggleWinner('${esc(post.id)}')" class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl border text-xs font-fun font-bold transition-all ${winBtnClass}">
                    <i class="fa-solid fa-crown"></i>
                    <span>${post.isWinner ? 'Top Winner' : 'Select Winner'}</span>
                </button>
            </div>
        </div>
    `;
}

function renderPostsGrid() {
    const grid = document.getElementById('wp-posts-grid');
    const showingEl = document.getElementById('wp-showing-count');
    const paginationEl = document.getElementById('wp-pagination');
    if (!grid) return;

    const filtered = getFilteredSortedPosts();
    const totalFiltered = filtered.length;

    if (totalFiltered === 0) {
        if (showingEl) showingEl.innerText = '0 posts';
        if (paginationEl) paginationEl.classList.add('hidden');
        const emptyMsg = wpState.currentRound === 1
            ? 'No posts match your current filters.'
            : (wpState.currentRound === 2
                ? 'No posts in Round 2 yet. Select eligible posts in Round 1 and click "Move Eligible to 2nd Round".'
                : 'No finalists in Round 3 yet. Rate posts in Round 2 and advance them to Round 3.');
        grid.innerHTML = `
            <div class="col-span-full bg-cream-50 dark:bg-slate-800 rounded-2xl border border-cream-200 dark:border-slate-700 p-10 text-center text-stone-500 dark:text-slate-400">
                <i class="fa-solid fa-snowflake text-3xl text-gingerbread-200 dark:text-slate-600 mb-2"></i>
                <p class="font-fun font-semibold text-sm text-gingerbread-600 dark:text-slate-300">${emptyMsg}</p>
            </div>
        `;
        return;
    }

    const totalPages = wpShowAll ? 1 : Math.max(1, Math.ceil(totalFiltered / wpPerPage));
    if (wpPage > totalPages) wpPage = totalPages;
    if (wpPage < 1) wpPage = 1;

    const startIdx = wpShowAll ? 0 : (wpPage - 1) * wpPerPage;
    const endIdx = wpShowAll ? totalFiltered : Math.min(totalFiltered, startIdx + wpPerPage);
    const pageItems = filtered.slice(startIdx, endIdx);

    if (showingEl) showingEl.innerText = `Showing ${startIdx + 1}–${endIdx} of ${totalFiltered}`;

    grid.innerHTML = pageItems.map(post => {
        const isHighlighted = (wpState.currentRound === 1 && post.eligible)
            || (wpState.currentRound === 2 && post.inRound3)
            || (wpState.currentRound === 3 && post.isWinner);

        const cardBorder = isHighlighted
            ? (wpState.currentRound === 3 ? 'border-amber-400 ring-2 ring-amber-200 dark:ring-amber-700/60' : 'border-evergreen-400 ring-1 ring-evergreen-200 dark:ring-evergreen-800/60')
            : 'border-cream-200 dark:border-slate-700';

        const contentTypeBadge = post.contentType === '视频'
            ? '<span class="px-2 py-0.5 rounded-md text-[10px] font-bold bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300"><i class="fa-solid fa-video mr-1"></i>Video</span>'
            : (post.contentType === '图片'
                ? '<span class="px-2 py-0.5 rounded-md text-[10px] font-bold bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300"><i class="fa-regular fa-image mr-1"></i>Image</span>'
                : `<span class="px-2 py-0.5 rounded-md text-[10px] font-bold bg-cream-200 dark:bg-slate-700 text-gingerbread-700 dark:text-slate-300"><i class="fa-solid fa-align-left mr-1"></i>${esc(post.contentType)}</span>`);

        const rankRibbon = (wpState.currentRound === 3 && post.isWinner)
            ? `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-fun font-bold bg-gradient-to-r from-peppermint-500 to-amber-500 text-white shadow-xs"><i class="fa-solid fa-trophy mr-1"></i>Winner #${post.winnerRank || 1}</span>`
            : '';

        const hashtagsHtml = post.hashtags.length > 0
            ? `<div class="flex flex-wrap gap-1 mt-1.5">${post.hashtags.map(h => `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-peppermint-50 dark:bg-peppermint-900/30 text-peppermint-700 dark:text-peppermint-300 border border-peppermint-200/70 dark:border-peppermint-800/50">#${esc(h)}</span>`).join('')}</div>`
            : '';

        return `
            <article class="bg-cream-50 dark:bg-slate-800 rounded-2xl shadow-festive border ${cardBorder} p-4 flex flex-col justify-between transition-all">
                <div>
                    <!-- Card Header: Creator + Badges -->
                    <div class="flex items-start justify-between gap-2 pb-2.5 border-b border-cream-200/80 dark:border-slate-700">
                        <div class="flex items-center gap-2.5 min-w-0">
                            <div class="w-8 h-8 rounded-full bg-gradient-to-tr from-amber-500 to-gingerbread-500 text-white font-fun font-bold text-xs flex items-center justify-center shrink-0 shadow-xs">
                                ${esc(post.creator.charAt(0).toUpperCase())}
                            </div>
                            <div class="min-w-0">
                                <div class="flex items-center gap-1.5 flex-wrap">
                                    <span class="font-fun font-bold text-sm text-gingerbread-700 dark:text-amber-100 truncate">${esc(post.creator)}</span>
                                    <span class="px-1.5 py-0.2 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200">${esc(post.creatorType)}</span>
                                    ${contentTypeBadge}
                                    ${rankRibbon}
                                </div>
                                <div class="text-[10px] text-stone-400 dark:text-slate-400 flex flex-wrap items-center gap-2 mt-0.5">
                                    <span>ID: <span class="font-mono">${esc(post.cardId)}</span></span>
                                    ${post.createdTime ? `<span><i class="fa-regular fa-clock mr-0.5"></i>${esc(post.createdTime)}</span>` : ''}
                                    ${post.gameName ? `<span class="text-peppermint-600 dark:text-peppermint-400 font-semibold"><i class="fa-solid fa-gamepad mr-0.5"></i>${esc(post.gameName)}</span>` : ''}
                                </div>
                            </div>
                        </div>
                        ${post.sheetRating ? `<span class="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-cream-200/80 dark:bg-slate-700 text-gingerbread-700 dark:text-amber-200 shrink-0" title="Sheet Rating">Sheet ★ ${post.sheetRating}</span>` : ''}
                    </div>

                    <!-- Inline Full Title & Content -->
                    <div class="mt-2.5 space-y-1.5">
                        ${post.title ? `<h5 class="text-sm font-bold text-stone-800 dark:text-white leading-snug">${esc(post.title)}</h5>` : ''}
                        ${post.content ? `<p class="text-xs text-stone-700 dark:text-slate-300 whitespace-pre-line leading-relaxed bg-white/80 dark:bg-slate-900/50 rounded-xl p-3 border border-cream-200/70 dark:border-slate-700/80 max-h-48 overflow-y-auto">${esc(post.content)}</p>` : '<p class="text-xs text-stone-400 italic">No text caption.</p>'}
                        ${hashtagsHtml}
                    </div>

                    <!-- Inline Media Previews (Images, Videos, Links) -->
                    ${renderMediaBlock(post)}

                    <!-- Inline Metrics Strip -->
                    <div class="mt-3 grid grid-cols-3 sm:grid-cols-6 gap-1.5 text-center">
                        <div class="px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                            <div class="text-[9px] uppercase font-bold text-stone-400">Impr.</div>
                            <div class="text-xs font-bold font-fun text-gingerbread-700 dark:text-amber-100">${formatNumber(post.metrics.impressions)}</div>
                        </div>
                        <div class="px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                            <div class="text-[9px] uppercase font-bold text-stone-400">Likes</div>
                            <div class="text-xs font-bold font-fun text-peppermint-600 dark:text-peppermint-400">${formatNumber(post.metrics.likes)}</div>
                        </div>
                        <div class="px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                            <div class="text-[9px] uppercase font-bold text-stone-400">Comments</div>
                            <div class="text-xs font-bold font-fun text-sky-700 dark:text-sky-300">${formatNumber(post.metrics.comments)}</div>
                        </div>
                        <div class="px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                            <div class="text-[9px] uppercase font-bold text-stone-400">Shares</div>
                            <div class="text-xs font-bold font-fun text-evergreen-600 dark:text-evergreen-400">${formatNumber(post.metrics.shares)}</div>
                        </div>
                        <div class="px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                            <div class="text-[9px] uppercase font-bold text-stone-400">Engage</div>
                            <div class="text-xs font-bold font-fun text-amber-700 dark:text-amber-300">${formatNumber(post.metrics.engagements)}</div>
                        </div>
                        <div class="px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900/50 border border-cream-200/80 dark:border-slate-700">
                            <div class="text-[9px] uppercase font-bold text-stone-400">V3+ Eng.</div>
                            <div class="text-xs font-bold font-fun text-purple-700 dark:text-purple-300">${formatNumber(post.metrics.v3Engagements)}</div>
                        </div>
                    </div>

                    ${renderExtraFieldsBlock(post)}
                </div>

                ${renderRoundFooterControls(post)}
            </article>
        `;
    }).join('');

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

    if (emptyEl) emptyEl.classList.toggle('hidden', hasPosts);
    if (wsEl) wsEl.classList.toggle('hidden', !hasPosts);
    if (clearBtn) clearBtn.classList.toggle('hidden', !hasPosts);

    renderStepper();
    if (hasPosts) {
        renderRoundActionBar();
        renderPostsGrid();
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
    wpPage = 1;
    renderPostsGrid();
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
    if (!post.eligible) {
        post.inRound2 = false;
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
        if (!markEligible) {
            p.inRound2 = false;
            p.inRound3 = false;
            p.isWinner = false;
            p.winnerRank = null;
        }
    });
    await saveLocalState();
    renderStepper();
    renderRoundActionBar();
    renderPostsGrid();
    if (window.showToast) window.showToast(`${markEligible ? 'Selected' : 'Unselected'} ${filtered.length} filtered posts.`, 'success');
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
    wpMinStarThreshold = parseInt(val, 10) || 4;
};

window.wpSelectByMinRating = async () => {
    const r2Posts = wpState.posts.filter(p => p.inRound2);
    let advanced = 0;
    r2Posts.forEach(p => {
        if ((p.judgeRating || 0) >= wpMinStarThreshold) {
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
    if (window.showToast) window.showToast(`${advanced} post${advanced === 1 ? '' : 's'} rated ≥ ${wpMinStarThreshold} ★ marked for Round 3!`, 'success');
};

window.wpMoveToRound3 = async () => {
    let r3Posts = wpState.posts.filter(p => p.inRound3);
    // If none explicitly toggled yet, auto-advance posts meeting the current rating threshold
    if (r3Posts.length === 0) {
        const r2Rated = wpState.posts.filter(p => p.inRound2 && (p.judgeRating || 0) >= wpMinStarThreshold);
        if (r2Rated.length > 0) {
            r2Rated.forEach(p => { p.inRound3 = true; });
            r3Posts = r2Rated;
        } else {
            if (window.showToast) window.showToast('Please rate or advance at least one post to Round 3 first.', 'error');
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
        .sort((a, b) => (a.winnerRank || 999) - (b.winnerRank || 999) || b.judgeRating - a.judgeRating || b.metrics.engagements - a.metrics.engagements);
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
        if (b.metrics.engagements !== a.metrics.engagements) return b.metrics.engagements - a.metrics.engagements;
        return b.metrics.likes - a.metrics.likes;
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
    if (window.showToast) window.showToast(`Selected Top ${n} winner${n === 1 ? '' : 's'} by rating & engagement!`, 'success');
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
    return {
        ...extra,
        'Campaign / Event': campaignLabel,
        'Card ID': p.cardId,
        'Creator': p.creator,
        'Creator Type': p.creatorType,
        'Content Type': p.contentType,
        'Title': p.title,
        'Content': p.content,
        'Hashtags': p.hashtags.map(h => `#${h}`).join(' '),
        'Game Name': p.gameName,
        'Created Time': p.createdTime,
        'Sheet Rating': p.sheetRating || '',
        'Judge Rating (1-5)': p.judgeRating || '',
        'Judge Note': p.judgeNote || '',
        'Total Impressions': p.metrics.impressions,
        'Total Reach': p.metrics.reach,
        'Total Likes': p.metrics.likes,
        'Total Comments': p.metrics.comments,
        'Total Shares': p.metrics.shares,
        'Total Engagements': p.metrics.engagements,
        'V3+ Engagements': p.metrics.v3Engagements,
        'Media / Post URLs': (p.media || []).map(m => m.url).join(' | ')
    };
}

window.wpExportAndClear = async () => {
    const winners = wpState.posts
        .filter(p => p.inRound3 && p.isWinner)
        .sort((a, b) => (a.winnerRank || 999) - (b.winnerRank || 999));

    if (winners.length === 0) {
        if (window.showToast) window.showToast('Please select at least one Top Winner before exporting.', 'error');
        return;
    }

    const confirmed = window.confirm(
        `Export ${winners.length} top winner${winners.length === 1 ? '' : 's'} to Excel?\n\nNote: Exporting will automatically clear the local Winner Picker data so it stays clean and does not sync to the database.`
    );
    if (!confirmed) return;

    if (typeof XLSX === 'undefined') {
        if (window.showToast) window.showToast('Excel exporter unavailable.', 'error');
        return;
    }

    const taskObj = getSelectedTaskObj();
    const campaignLabel = taskObj ? taskObj.title : (wpState.fileName.replace(/\.[^.]+$/, '') || 'Campaign');

    const r2Posts = wpState.posts
        .filter(p => p.inRound2)
        .sort((a, b) => b.judgeRating - a.judgeRating || b.metrics.engagements - a.metrics.engagements);
    const r1Posts = wpState.posts.filter(p => p.eligible);

    const wb = XLSX.utils.book_new();

    const winnersSheet = XLSX.utils.json_to_sheet(
        winners.map(p => postToExportRow(p, campaignLabel, { 'Winner Rank': p.winnerRank || '' }))
    );
    XLSX.utils.book_append_sheet(wb, winnersSheet, 'Top Winners');

    if (r2Posts.length > 0) {
        const r2Sheet = XLSX.utils.json_to_sheet(
            r2Posts.map(p => postToExportRow(p, campaignLabel, { 'Round 3 Finalist': p.inRound3 ? 'Yes' : 'No', 'Winner': p.isWinner ? `Yes (#${p.winnerRank})` : 'No' }))
        );
        XLSX.utils.book_append_sheet(wb, r2Sheet, 'Round 2 Rated');
    }

    if (r1Posts.length > 0) {
        const r1Sheet = XLSX.utils.json_to_sheet(
            r1Posts.map(p => postToExportRow(p, campaignLabel, { 'Moved to R2': p.inRound2 ? 'Yes' : 'No' }))
        );
        XLSX.utils.book_append_sheet(wb, r1Sheet, 'Round 1 Eligible');
    }

    const safeName = campaignLabel.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'Campaign';
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    XLSX.writeFile(wb, `Winners_${safeName}_${stamp}.xlsx`);

    // Clear local data right after exporting
    await clearLocalState();
    populateTaskDropdown();
    renderWorkspace();
    if (window.showToast) window.showToast('Winners exported and local data cleared!', 'success');
};

window.wpConfirmClearLocalData = async () => {
    if (!window.confirm('Clear all locally uploaded campaign posts and judging progress?')) return;
    await clearLocalState();
    populateTaskDropdown();
    renderWorkspace();
    if (window.showToast) window.showToast('Local Winner Picker data cleared.', 'success');
};

// --- Lightbox ---
window.wpOpenLightbox = (url) => {
    const lb = document.getElementById('wp-lightbox');
    const img = document.getElementById('wp-lightbox-img');
    if (lb && img) {
        img.src = url;
        lb.classList.remove('hidden');
    }
};

window.wpCloseLightbox = () => {
    const lb = document.getElementById('wp-lightbox');
    const img = document.getElementById('wp-lightbox-img');
    if (lb) lb.classList.add('hidden');
    if (img) img.src = '';
};

// --- Init ---
export function init(container) {
    (async () => {
        wpState = await loadLocalState();
        populateTaskDropdown();
        if (wpState.posts.length > 0) {
            populateFilterDropdowns();
        }
        renderWorkspace();
    })();

    return function cleanup() {};
}
