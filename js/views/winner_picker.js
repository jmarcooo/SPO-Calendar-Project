const WP_HISTORY_KEY = 'spo_winner_picker_history';

let wpHistory = [];
let wpCurrentWinners = [];
let wpIsDrawing = false;
let wpRollTimer = null;

function loadHistory() {
    try {
        wpHistory = JSON.parse(localStorage.getItem(WP_HISTORY_KEY) || '[]');
        if (!Array.isArray(wpHistory)) wpHistory = [];
    } catch (e) {
        wpHistory = [];
    }
}

function saveHistory() {
    try {
        localStorage.setItem(WP_HISTORY_KEY, JSON.stringify(wpHistory.slice(0, 50)));
    } catch (e) {
        console.error('Failed to save winner picker history', e);
    }
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function getPreviousWinnersSet() {
    const set = new Set();
    wpHistory.forEach(draw => {
        (draw.winners || []).forEach(w => set.add(w.toLowerCase()));
    });
    return set;
}

function parseEntries() {
    const input = document.getElementById('wp-entries-input');
    if (!input) return [];
    const dedupe = document.getElementById('wp-dedupe')?.checked ?? true;
    const excludePast = document.getElementById('wp-exclude-past')?.checked ?? false;

    const rawLines = input.value
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);

    const pastSet = excludePast ? getPreviousWinnersSet() : new Set();
    const seen = new Set();
    const eligible = [];

    for (const entry of rawLines) {
        const key = entry.toLowerCase();
        if (excludePast && pastSet.has(key)) continue;
        if (dedupe) {
            if (seen.has(key)) continue;
            seen.add(key);
        }
        eligible.push(entry);
    }
    return eligible;
}

function cryptoRandomInt(max) {
    if (window.crypto && window.crypto.getRandomValues) {
        const arr = new Uint32Array(1);
        const limit = Math.floor(0x100000000 / max) * max;
        let rand = 0;
        do {
            window.crypto.getRandomValues(arr);
            rand = arr[0];
        } while (rand >= limit);
        return rand % max;
    }
    return Math.floor(Math.random() * max);
}

window.wpUpdateEntryCount = () => {
    const badge = document.getElementById('wp-entry-count');
    if (!badge) return;
    const eligible = parseEntries();
    badge.innerText = `${eligible.length} ${eligible.length === 1 ? 'entry' : 'entries'}`;
};

window.wpShuffleEntries = () => {
    const input = document.getElementById('wp-entries-input');
    if (!input) return;
    const lines = input.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return;
    for (let i = lines.length - 1; i > 0; i--) {
        const j = cryptoRandomInt(i + 1);
        [lines[i], lines[j]] = [lines[j], lines[i]];
    }
    input.value = lines.join('\n');
    window.wpUpdateEntryCount();
    if (window.showToast) window.showToast('Participant list shuffled!', 'success');
};

window.wpClearEntries = () => {
    const input = document.getElementById('wp-entries-input');
    if (input) input.value = '';
    window.wpUpdateEntryCount();
};

window.wpHandleFileUpload = (event) => {
    const file = event.target?.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    const ext = file.name.split('.').pop().toLowerCase();

    if (ext === 'txt' || ext === 'csv') {
        reader.onload = (e) => {
            const text = String(e.target.result || '');
            const lines = text
                .split(/\r?\n/)
                .map(row => row.split(',')[0].replace(/^"|"$/g, '').trim())
                .filter(Boolean);
            const input = document.getElementById('wp-entries-input');
            if (input) {
                input.value = lines.join('\n');
                window.wpUpdateEntryCount();
            }
            if (window.showToast) window.showToast(`Imported ${lines.length} entries from ${file.name}`, 'success');
        };
        reader.readAsText(file);
    } else if (typeof XLSX !== 'undefined') {
        reader.onload = (e) => {
            try {
                const data = new Uint8Array(e.target.result);
                const wb = XLSX.read(data, { type: 'array' });
                const firstSheet = wb.Sheets[wb.SheetNames[0]];
                const rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1 });
                const lines = rows
                    .map(r => (Array.isArray(r) && r.length > 0 ? String(r[0] ?? '').trim() : ''))
                    .filter(Boolean);
                const input = document.getElementById('wp-entries-input');
                if (input) {
                    input.value = lines.join('\n');
                    window.wpUpdateEntryCount();
                }
                if (window.showToast) window.showToast(`Imported ${lines.length} entries from ${file.name}`, 'success');
            } catch (err) {
                console.error(err);
                if (window.showToast) window.showToast('Failed to read spreadsheet file.', 'error');
            }
        };
        reader.readAsArrayBuffer(file);
    } else {
        if (window.showToast) window.showToast('Spreadsheet parser unavailable. Please paste entries directly.', 'error');
    }

    event.target.value = '';
};

function renderCurrentWinners(draw) {
    const container = document.getElementById('wp-results-container');
    const copyBtn = document.getElementById('wp-copy-btn');
    if (!container) return;

    if (!draw || !draw.winners || draw.winners.length === 0) {
        if (copyBtn) copyBtn.classList.add('hidden');
        return;
    }

    if (copyBtn) copyBtn.classList.remove('hidden');

    const titleHtml = draw.label
        ? `<p class="text-xs font-bold uppercase tracking-wider text-peppermint-600 dark:text-peppermint-400 font-fun mb-3">${escapeHtml(draw.label)} · ${draw.timestamp}</p>`
        : `<p class="text-xs font-semibold text-stone-400 dark:text-slate-400 mb-3">Drawn on ${draw.timestamp} from ${draw.poolSize} eligible entries</p>`;

    const itemsHtml = draw.winners.map((winner, idx) => `
        <div class="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-white dark:bg-slate-800/90 border border-amber-200/80 dark:border-amber-700/50 shadow-xs">
            <div class="flex items-center gap-3 min-w-0">
                <span class="w-8 h-8 rounded-xl bg-gradient-to-tr from-peppermint-500 to-amber-500 text-white font-fun font-bold text-xs flex items-center justify-center shadow-sm shrink-0">
                    #${idx + 1}
                </span>
                <span class="font-fun font-bold text-base text-gingerbread-700 dark:text-amber-100 truncate">${escapeHtml(winner)}</span>
            </div>
            <span class="text-amber-500 text-sm shrink-0" title="Winner">
                <i class="fa-solid fa-crown"></i>
            </span>
        </div>
    `).join('');

    container.innerHTML = `
        <div>
            ${titleHtml}
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 max-h-96 overflow-y-auto pr-1">
                ${itemsHtml}
            </div>
        </div>
    `;
}

function renderHistory() {
    const listEl = document.getElementById('wp-history-list');
    const countEl = document.getElementById('wp-history-count');
    if (countEl) countEl.innerText = wpHistory.length;
    if (!listEl) return;

    if (wpHistory.length === 0) {
        listEl.innerHTML = `<div class="py-6 text-center text-xs text-stone-400 dark:text-slate-500">No draws recorded yet.</div>`;
        return;
    }

    listEl.innerHTML = wpHistory.map((draw, idx) => `
        <div class="p-3.5 rounded-xl bg-white dark:bg-slate-800/80 border border-cream-200 dark:border-slate-700 flex flex-col gap-2">
            <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                    <span class="text-xs font-bold font-fun text-gingerbread-700 dark:text-amber-100 truncate block">${escapeHtml(draw.label || 'Raffle Draw')}</span>
                    <span class="text-[11px] text-stone-400 dark:text-slate-400">${draw.timestamp} · ${draw.winners.length} winner${draw.winners.length === 1 ? '' : 's'} (pool: ${draw.poolSize})</span>
                </div>
                <button type="button" onclick="window.wpCopyHistoryDraw(${idx})" class="text-xs font-semibold text-gingerbread-600 dark:text-amber-300 hover:text-peppermint-600 px-2.5 py-1 rounded-lg bg-cream-100 dark:bg-slate-700 border border-cream-200 dark:border-slate-600 transition-colors shrink-0" title="Copy winners">
                    <i class="fa-regular fa-copy mr-1"></i>Copy
                </button>
            </div>
            <div class="flex flex-wrap gap-1.5">
                ${draw.winners.map(w => `<span class="px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 border border-amber-200/80 dark:border-amber-800/60">${escapeHtml(w)}</span>`).join('')}
            </div>
        </div>
    `).join('');
}

window.wpPickWinners = () => {
    if (wpIsDrawing) return;

    const eligible = parseEntries();
    const countInput = document.getElementById('wp-winner-count');
    const desiredCount = Math.max(1, parseInt(countInput?.value || '1', 10) || 1);

    if (eligible.length === 0) {
        if (window.showToast) window.showToast('Please add at least one eligible participant first.', 'error');
        return;
    }

    const pickCount = Math.min(desiredCount, eligible.length);
    if (desiredCount > eligible.length && window.showToast) {
        window.showToast(`Only ${eligible.length} eligible entries available — picking ${pickCount}.`, 'info');
    }

    // Fisher-Yates unbiased draw
    const pool = [...eligible];
    const winners = [];
    for (let i = 0; i < pickCount; i++) {
        const idx = cryptoRandomInt(pool.length);
        winners.push(pool.splice(idx, 1)[0]);
    }

    wpIsDrawing = true;
    const pickBtn = document.getElementById('wp-pick-btn');
    const rollingStage = document.getElementById('wp-rolling-stage');
    const rollingName = document.getElementById('wp-rolling-name');
    const resultsContainer = document.getElementById('wp-results-container');

    if (pickBtn) pickBtn.disabled = true;
    if (resultsContainer) resultsContainer.classList.add('hidden');
    if (rollingStage) rollingStage.classList.remove('hidden');

    let ticks = 0;
    const totalTicks = 18;
    wpRollTimer = setInterval(() => {
        ticks++;
        if (rollingName) {
            rollingName.innerText = eligible[cryptoRandomInt(eligible.length)];
        }
        if (ticks >= totalTicks) {
            clearInterval(wpRollTimer);
            wpRollTimer = null;
            wpIsDrawing = false;

            const label = document.getElementById('wp-campaign-label')?.value.trim() || '';
            const now = new Date();
            const timestamp = now.toLocaleString('en-PH', {
                month: 'short',
                day: 'numeric',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });

            const drawRecord = {
                label,
                timestamp,
                poolSize: eligible.length,
                winners
            };

            wpCurrentWinners = winners;
            wpHistory.unshift(drawRecord);
            saveHistory();

            if (rollingStage) rollingStage.classList.add('hidden');
            if (resultsContainer) resultsContainer.classList.remove('hidden');
            if (pickBtn) pickBtn.disabled = false;

            renderCurrentWinners(drawRecord);
            renderHistory();
            window.wpUpdateEntryCount();

            if (window.showToast) {
                window.showToast(`Picked ${winners.length} winner${winners.length === 1 ? '' : 's'}!`, 'success');
            }
        }
    }, 65);
};

window.wpCopyCurrentWinners = () => {
    if (!wpCurrentWinners.length) return;
    navigator.clipboard.writeText(wpCurrentWinners.join('\n')).then(() => {
        if (window.showToast) window.showToast('Winners copied to clipboard!', 'success');
    }).catch(() => {
        if (window.showToast) window.showToast('Failed to copy winners.', 'error');
    });
};

window.wpCopyHistoryDraw = (idx) => {
    const draw = wpHistory[idx];
    if (!draw || !draw.winners) return;
    navigator.clipboard.writeText(draw.winners.join('\n')).then(() => {
        if (window.showToast) window.showToast('Winners copied to clipboard!', 'success');
    }).catch(() => {
        if (window.showToast) window.showToast('Failed to copy winners.', 'error');
    });
};

window.wpExportWinners = () => {
    if (wpHistory.length === 0) {
        if (window.showToast) window.showToast('No drawn winners to export yet.', 'error');
        return;
    }
    if (typeof XLSX === 'undefined') {
        if (window.showToast) window.showToast('Excel exporter unavailable.', 'error');
        return;
    }

    const rows = [];
    wpHistory.forEach((draw, drawIdx) => {
        draw.winners.forEach((w, rankIdx) => {
            rows.push({
                'Draw #': wpHistory.length - drawIdx,
                'Campaign / Raffle': draw.label || 'Raffle Draw',
                'Drawn At': draw.timestamp,
                'Rank': rankIdx + 1,
                'Winner': w,
                'Pool Size': draw.poolSize
            });
        });
    });

    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Winners');
    XLSX.writeFile(wb, 'SPO_Winner_Picker_Results.xlsx');
};

window.wpClearHistory = () => {
    wpHistory = [];
    wpCurrentWinners = [];
    saveHistory();
    renderHistory();
    window.wpUpdateEntryCount();
    const copyBtn = document.getElementById('wp-copy-btn');
    if (copyBtn) copyBtn.classList.add('hidden');
    if (window.showToast) window.showToast('Draw history cleared.', 'success');
};

export function init(container) {
    loadHistory();
    renderHistory();
    if (wpHistory.length > 0) {
        wpCurrentWinners = wpHistory[0].winners || [];
        renderCurrentWinners(wpHistory[0]);
    }
    window.wpUpdateEntryCount();

    return function cleanup() {
        if (wpRollTimer) {
            clearInterval(wpRollTimer);
            wpRollTimer = null;
            wpIsDrawing = false;
        }
    };
}
