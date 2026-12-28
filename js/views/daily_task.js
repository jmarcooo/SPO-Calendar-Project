window.renderDailyTasksTable = () => {
            const tbody = document.getElementById('daily-tasks-table-body');
            if (!tbody) return;

            // Build requestor dropdown
            const requestorFilter = document.getElementById('daily-requestor-filter');
            if (requestorFilter) {
                const currentVal = requestorFilter.value;
                let requestors = [...new Set(window.dailyTasks.map(t => t.requestor).filter(r => r))].sort();
                let opts = '<option value="All">All Requestors</option>';
                requestors.forEach(r => opts += `<option value="${r}">${r}</option>`);
                requestorFilter.innerHTML = opts;
                requestorFilter.value = currentVal || 'All';
            }

            let searchVal = document.getElementById('daily-search-input') ? document.getElementById('daily-search-input').value.toLowerCase() : '';
            let reqVal = requestorFilter ? requestorFilter.value : 'All';
            let statusVal = document.getElementById('daily-status-filter') ? document.getElementById('daily-status-filter').value : 'All';

            let filtered = window.dailyTasks.filter(t => {
                if (reqVal !== 'All' && t.requestor !== reqVal) return false;
                if (statusVal !== 'All' && t.status !== statusVal) return false;
                if (searchVal) {
                    const matchTitle = t.taskTitle && t.taskTitle.toLowerCase().includes(searchVal);
                    const matchEvent = t.eventTitle && t.eventTitle.toLowerCase().includes(searchVal);
                    const matchReq = t.requestor && t.requestor.toLowerCase().includes(searchVal);
                    const matchType = t.taskType && t.taskType.toLowerCase().includes(searchVal);
                    return matchTitle || matchEvent || matchReq || matchType;
                }
                return true;
            });

            if (window.dtSortBy) {
                filtered = window.sortTableData(filtered, window.dtSortBy, window.dtSortDesc);
            } else {
                const rank = { 'Ongoing': 1, 'Upcoming': 2, 'Past': 3 };
                filtered.sort((a, b) => {
                    let sA = window.calculateStatus(a.startDate, a.endDate || a.startDate, a.status);
                    let sB = window.calculateStatus(b.startDate, b.endDate || b.startDate, b.status);
                    if (sA === 'Past' && a.status !== 'Completed') sA = 'Ongoing';
                    if (sB === 'Past' && b.status !== 'Completed') sB = 'Ongoing';
                    if (rank[sA] !== rank[sB]) return rank[sA] - rank[sB];
                    return (b.createdTime || '').localeCompare(a.createdTime || '');
                });
            }
            if (filtered.length === 0) {
                tbody.innerHTML = '<tr><td colspan="9" class="px-6 py-8 text-center text-sm text-gray-500 dark:text-slate-400">No daily tasks found.</td></tr>';
                return;
            }

            let html = '';
            filtered.forEach(task => {
                let rowStatus = window.calculateStatus(task.startDate, task.endDate || task.startDate, null);

                // Only gray out if the date itself is past, ignoring request status override.
                // window.calculateStatus uses Philippine time. We can just use the status returned without status override for opacity.
                let dateStatus = window.calculateStatus(task.startDate, task.endDate || task.startDate, null);
                const isPastDate = dateStatus === 'Past';

                if (rowStatus === 'Past' && task.status !== 'Completed') rowStatus = 'Ongoing';
                const rowOpacityClass = isPastDate ? 'opacity-55 grayscale-[40%] bg-cream-100/60 dark:bg-slate-800/50' : 'hover:bg-cream-100/80 dark:hover:bg-slate-700/60 transition-colors group cursor-pointer';

                let statusClass = 'text-stone-600 bg-cream-200 border border-cream-300';
                if (task.status === 'Completed') statusClass = 'text-evergreen-700 bg-evergreen-100 border border-evergreen-200 dark:bg-evergreen-900/40 dark:text-evergreen-300 dark:border-evergreen-800';
                else if (task.status === 'Under Review') statusClass = 'text-amber-800 bg-amber-100 border border-amber-200 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-800';
                else if (task.status === 'Pending') statusClass = 'text-peppermint-700 bg-peppermint-50 border border-peppermint-200 dark:bg-peppermint-900/40 dark:text-peppermint-300 dark:border-peppermint-800';

                let statusBadge = `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold ${statusClass}">${task.status || 'Pending'}</span>`;

                let typeClass = 'text-gingerbread-700 bg-cream-200 dark:text-slate-200 dark:bg-slate-700';
                if (task.taskType === 'Daily Task') typeClass = 'text-sky-800 bg-sky-100 border border-sky-200 dark:text-sky-200 dark:bg-sky-900/50 dark:border-sky-800';
                else if (task.taskType === 'Time-Limited Task') typeClass = 'text-amber-800 bg-amber-100 border border-amber-200 dark:text-amber-200 dark:bg-amber-900/50 dark:border-amber-800';
                else if (task.taskType === 'Novice Task') typeClass = 'text-evergreen-800 bg-evergreen-100 border border-evergreen-200 dark:text-evergreen-200 dark:bg-evergreen-900/50 dark:border-evergreen-800';
                let taskTypeBadge = task.taskType
                    ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-semibold ${typeClass}">${task.taskType}</span>`
                    : `<span class="text-xs text-stone-400 dark:text-slate-500">-</span>`;

                let initial = task.requestor ? task.requestor.charAt(0).toUpperCase() : '?';

                const displayStart = task.startDate ? task.startDate.replace('T', ' ') : '';
                const displayEnd = task.endDate ? task.endDate.replace('T', ' ') : '-';

                html += `
                    <tr class="${rowOpacityClass}" onclick="if(!event.target.closest('button')) window.openDailyTaskDetails('${task.id}')">
                        <td class="px-6 py-4 whitespace-nowrap">
                            <div class="text-sm font-semibold text-stone-800 dark:text-white truncate max-w-[200px]">${task.taskTitle}</div>
                            <div class="text-xs text-stone-500 dark:text-slate-400 truncate max-w-[200px]">${task.eventTitle}</div>
                        </td>
                        <td class="px-6 py-4 whitespace-nowrap">${taskTypeBadge}</td>
                        <td class="px-6 py-4 whitespace-nowrap text-sm text-stone-500 dark:text-slate-400">${task.createdTime}</td>
                        <td class="px-6 py-4 whitespace-nowrap text-sm text-stone-500 dark:text-slate-400">${displayStart}</td>
                        <td class="px-6 py-4 whitespace-nowrap text-sm text-stone-500 dark:text-slate-400">${displayEnd}</td>
                        <td class="px-6 py-4 whitespace-nowrap">
                            <div class="flex items-center space-x-2">
                                <div class="w-6 h-6 rounded-full bg-peppermint-500 text-white font-fun flex items-center justify-center text-xs font-bold shadow-xs">${initial}</div>
                                <span class="text-sm font-medium text-gingerbread-700 dark:text-white">${task.requestor}</span>
                            </div>
                        </td>
                        <td class="px-6 py-4 whitespace-nowrap">${statusBadge}</td>
                        <td class="px-6 py-4 whitespace-nowrap">
                            <span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-cream-200/80 dark:bg-slate-700 text-gingerbread-700 dark:text-slate-200 border border-cream-300 dark:border-slate-600">${rowStatus}</span>
                        </td>
                        <td class="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                            ${(task.status === 'Under Review' && window.isCurrentUserPOC('daily_task')) ? `<button onclick="window.completeDailyTask('${task.id}')" title="Mark as Complete" class="text-evergreen-600 hover:text-evergreen-800 bg-evergreen-50 dark:bg-evergreen-900/30 border border-evergreen-200 dark:border-evergreen-800 px-2 py-1 rounded-lg transition-colors mr-1.5"><i class="fa-solid fa-check text-xs" style="pointer-events: none;"></i></button>` : ''}
                            <button onclick="window.openEditDailyTask('${task.id}')" title="Edit" class="text-gingerbread-600 hover:text-gingerbread-700 bg-cream-200/70 dark:bg-slate-700 border border-cream-300 dark:border-slate-600 px-2 py-1 rounded-lg transition-colors mr-1.5"><i class="fa-solid fa-pen text-xs" style="pointer-events: none;"></i></button>
                            <button onclick="window.deleteDailyTask('${task.id}')" title="Delete" class="text-peppermint-600 hover:text-peppermint-800 bg-peppermint-50 dark:bg-peppermint-900/30 border border-peppermint-200/70 dark:border-peppermint-800/50 px-2 py-1 rounded-lg transition-colors"><i class="fa-solid fa-trash text-xs" style="pointer-events: none;"></i></button>
                        </td>
                    </tr>
                `;
            });
            tbody.innerHTML = html;
            if (window.renderDailyTasksCalendar && document.getElementById('dt-calendar-container') && !document.getElementById('dt-calendar-container').classList.contains('hidden')) {
                window.renderDailyTasksCalendar();
            }
        };

const dtGetManilaToday = () => {
    const p = typeof window.getPHParts === 'function' ? window.getPHParts() : (() => {
        const now = new Date();
        return { year: now.getFullYear(), month: now.getMonth(), date: now.getDate() };
    })();
    const pad = (n) => String(n).padStart(2, '0');
    return {
        year: p.year,
        month: p.month,
        date: p.date,
        dateStr: `${p.year}-${pad(p.month + 1)}-${pad(p.date)}`
    };
};

const dtEscapeHtml = (str) => String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const dtFilterForCalendar = () => {
    const typeVal = document.getElementById('dt-cal-type-filter') ? document.getElementById('dt-cal-type-filter').value : 'All';
    const statusVal = document.getElementById('dt-cal-status-filter') ? document.getElementById('dt-cal-status-filter').value : 'Active';
    const all = Array.isArray(window.dailyTasks) ? window.dailyTasks : [];
    return all.filter(t => {
        if (!t) return false;
        if (typeVal !== 'All' && t.taskType !== typeVal) return false;
        if (statusVal === 'Active') {
            if (t.status === 'Rejected') return false;
        } else if (t.status !== statusVal) {
            return false;
        }
        return !!(t.startDate && String(t.startDate).trim());
    });
};

const dtGetActiveForDate = (tasks, dateStr) => {
    return tasks.filter(t => {
        const startDay = (t.startDate || '').slice(0, 10);
        const endDay = (t.endDate || t.startDate || '').slice(0, 10);
        return startDay && startDay <= dateStr && endDay >= dateStr;
    });
};

window.switchDTView = (view) => {
    const btnTable = document.getElementById('btn-dt-view-table');
    const btnCal = document.getElementById('btn-dt-view-calendar');
    const tableCont = document.getElementById('dt-table-container');
    const calCont = document.getElementById('dt-calendar-container');
    if (!btnTable || !btnCal || !tableCont || !calCont) return;

    const mode = view === 'calendar' ? 'calendar' : 'table';
    try { localStorage.setItem('spo_dt_view_mode', mode); } catch (e) {}

    const activeCls = ['bg-white', 'dark:bg-slate-800', 'text-peppermint-600', 'dark:text-peppermint-300', 'shadow-xs'];
    const inactiveCls = ['text-stone-500', 'dark:text-slate-400', 'hover:text-gingerbread-700', 'dark:hover:text-white'];

    if (mode === 'table') {
        btnTable.classList.add(...activeCls);
        btnTable.classList.remove(...inactiveCls);
        btnCal.classList.remove(...activeCls);
        btnCal.classList.add(...inactiveCls);
        tableCont.classList.remove('hidden');
        calCont.classList.add('hidden');
        if (window.renderDailyTasksTable) window.renderDailyTasksTable();
    } else {
        btnCal.classList.add(...activeCls);
        btnCal.classList.remove(...inactiveCls);
        btnTable.classList.remove(...activeCls);
        btnTable.classList.add(...inactiveCls);
        tableCont.classList.add('hidden');
        calCont.classList.remove('hidden');
        if (window.renderDailyTasksCalendar) window.renderDailyTasksCalendar();
    }
};

window.changeDTCalendarMonth = (delta) => {
    const today = dtGetManilaToday();
    if (typeof window.dtCalYear !== 'number') window.dtCalYear = today.year;
    if (typeof window.dtCalMonth !== 'number') window.dtCalMonth = today.month;

    window.dtCalMonth += delta;
    if (window.dtCalMonth < 0) {
        window.dtCalMonth = 11;
        window.dtCalYear -= 1;
    } else if (window.dtCalMonth > 11) {
        window.dtCalMonth = 0;
        window.dtCalYear += 1;
    }
    const pad = (n) => String(n).padStart(2, '0');
    window.dtCalSelectedDate = (window.dtCalYear === today.year && window.dtCalMonth === today.month)
        ? today.dateStr
        : `${window.dtCalYear}-${pad(window.dtCalMonth + 1)}-01`;
    window.renderDailyTasksCalendar();
};

window.resetDTCalendarToday = () => {
    const today = dtGetManilaToday();
    window.dtCalYear = today.year;
    window.dtCalMonth = today.month;
    window.dtCalSelectedDate = today.dateStr;
    window.renderDailyTasksCalendar();
};

window.selectDTCalendarDay = (dateStr) => {
    window.dtCalSelectedDate = dateStr;
    window.renderDailyTasksCalendar();
};

window.renderDailyTasksCalendar = () => {
    const grid = document.getElementById('dt-cal-grid');
    if (!grid) return;

    const today = dtGetManilaToday();
    if (typeof window.dtCalYear !== 'number') window.dtCalYear = today.year;
    if (typeof window.dtCalMonth !== 'number') window.dtCalMonth = today.month;
    if (!window.dtCalSelectedDate) window.dtCalSelectedDate = today.dateStr;

    const year = window.dtCalYear;
    const month = window.dtCalMonth;
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const pad = (n) => String(n).padStart(2, '0');

    const monthLabel = document.getElementById('dt-cal-month-label');
    if (monthLabel) monthLabel.innerText = `${monthNames[month]} ${year}`;

    const tasks = dtFilterForCalendar();

    // Update Today's count badge (always Manila today)
    const todayTasks = dtGetActiveForDate(tasks, today.dateStr);
    const todayCountEl = document.getElementById('dt-cal-today-count');
    if (todayCountEl) todayCountEl.innerText = todayTasks.length;

    const firstDayOfWeek = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const prevMonthLastDay = new Date(year, month, 0).getDate();

    let peakCount = 0;
    let peakDayLabel = '';
    let totalDayCounts = 0;

    const dayMap = {};
    for (let d = 1; d <= daysInMonth; d++) {
        const ds = `${year}-${pad(month + 1)}-${pad(d)}`;
        const active = dtGetActiveForDate(tasks, ds);
        dayMap[ds] = active;
        totalDayCounts += active.length;
        if (active.length > peakCount) {
            peakCount = active.length;
            peakDayLabel = `${shortMonths[month]} ${d}`;
        }
    }

    const peakEl = document.getElementById('dt-cal-peak-label');
    if (peakEl) peakEl.innerText = peakCount > 0 ? `${peakCount} (${peakDayLabel})` : '0';

    const avgEl = document.getElementById('dt-cal-avg-label');
    if (avgEl) avgEl.innerText = `${(totalDayCounts / daysInMonth).toFixed(1)}/day`;

    const getLoadStyle = (count) => {
        if (count === 0) {
            return {
                badge: 'bg-cream-200/80 dark:bg-slate-800 text-stone-400 dark:text-slate-500 border border-cream-300/70 dark:border-slate-700',
                cellBg: ''
            };
        }
        if (count <= 2) {
            return {
                badge: 'bg-evergreen-100 dark:bg-evergreen-900/50 text-evergreen-800 dark:text-evergreen-200 border border-evergreen-200 dark:border-evergreen-700',
                cellBg: 'bg-evergreen-50/35 dark:bg-evergreen-950/20'
            };
        }
        if (count <= 4) {
            return {
                badge: 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 border border-amber-300/80 dark:border-amber-700',
                cellBg: 'bg-amber-50/45 dark:bg-amber-950/20'
            };
        }
        return {
            badge: 'bg-peppermint-500 text-white border border-peppermint-600 shadow-2xs',
            cellBg: 'bg-peppermint-50/55 dark:bg-peppermint-950/25'
        };
    };

    let gridHtml = '';

    // Leading days from previous month
    for (let i = firstDayOfWeek - 1; i >= 0; i--) {
        const prevDateNum = prevMonthLastDay - i;
        gridHtml += `<div class="min-h-[92px] p-2 bg-cream-100/50 dark:bg-slate-900/70 text-stone-300 dark:text-slate-600 select-none">
            <span class="text-xs font-semibold">${prevDateNum}</span>
        </div>`;
    }

    // Days in current month
    for (let d = 1; d <= daysInMonth; d++) {
        const ds = `${year}-${pad(month + 1)}-${pad(d)}`;
        const active = dayMap[ds] || [];
        const count = active.length;
        const isToday = ds === today.dateStr;
        const isSelected = ds === window.dtCalSelectedDate;
        const style = getLoadStyle(count);

        const ringCls = isSelected
            ? 'ring-2 ring-inset ring-peppermint-500 bg-peppermint-50/60 dark:bg-peppermint-950/35'
            : (isToday ? 'ring-1 ring-inset ring-peppermint-400/80 ' + style.cellBg : style.cellBg);

        const previews = active.slice(0, 2).map(t => {
            const title = dtEscapeHtml(t.taskTitle || t.eventTitle || 'Untitled');
            return `<div class="truncate text-[10px] leading-tight px-1.5 py-0.5 rounded bg-white/90 dark:bg-slate-800/90 border border-cream-200/90 dark:border-slate-700 text-stone-700 dark:text-slate-200 font-medium">${title}</div>`;
        }).join('');
        const extra = count > 2 ? `<div class="text-[10px] font-bold text-peppermint-600 dark:text-peppermint-300 pl-1">+${count - 2} more</div>` : '';

        gridHtml += `<button type="button" onclick="window.selectDTCalendarDay('${ds}')" data-dt-date="${ds}" data-dt-count="${count}" class="text-left min-h-[96px] p-2 flex flex-col justify-between gap-1.5 hover:bg-cream-100/80 dark:hover:bg-slate-800/80 transition-colors cursor-pointer ${ringCls}">
            <div class="w-full flex items-center justify-between gap-1">
                <span class="text-xs font-extrabold ${isToday ? 'text-peppermint-600 dark:text-peppermint-400' : 'text-stone-700 dark:text-slate-200'}">${d}</span>
                ${isToday ? '<span class="text-[9px] font-extrabold uppercase px-1.5 py-0.5 rounded-full bg-peppermint-500 text-white leading-none">Today</span>' : ''}
            </div>
            <div class="w-full flex items-center justify-center my-0.5">
                <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-extrabold ${style.badge}">
                    <span>${count}</span>
                    <span class="text-[10px] font-semibold opacity-90">${count === 1 ? 'task' : 'tasks'}</span>
                </span>
            </div>
            <div class="w-full space-y-1 min-h-[20px]">
                ${previews}${extra}
            </div>
        </button>`;
    }

    // Trailing days to finish the last week row cleanly
    const totalCells = firstDayOfWeek + daysInMonth;
    const trailing = (7 - (totalCells % 7)) % 7;
    for (let t = 1; t <= trailing; t++) {
        gridHtml += `<div class="min-h-[92px] p-2 bg-cream-100/50 dark:bg-slate-900/70 text-stone-300 dark:text-slate-600 select-none">
            <span class="text-xs font-semibold">${t}</span>
        </div>`;
    }

    grid.innerHTML = gridHtml;

    // Render Selected Day Breakdown Panel
    const selStr = window.dtCalSelectedDate;
    const selTasks = dtGetActiveForDate(tasks, selStr);
    const selParts = selStr.split('-').map(Number);
    const selDateObj = new Date(selParts[0], (selParts[1] || 1) - 1, selParts[2] || 1);
    const selHeading = `${weekdayNames[selDateObj.getDay()]}, ${shortMonths[selDateObj.getMonth()]} ${selDateObj.getDate()}, ${selDateObj.getFullYear()}`;

    const detailTitle = document.getElementById('dt-day-detail-title');
    if (detailTitle) detailTitle.innerText = selStr === today.dateStr ? `${selHeading} (Today)` : selHeading;

    const detailCount = document.getElementById('dt-day-detail-count');
    if (detailCount) detailCount.innerText = `${selTasks.length} active`;

    const breakdownEl = document.getElementById('dt-day-detail-breakdown');
    if (breakdownEl) {
        if (selTasks.length === 0) {
            breakdownEl.innerHTML = '<span class="text-stone-400 dark:text-slate-500">No active daily tasks scheduled on this date.</span>';
        } else {
            const typeCounts = {};
            selTasks.forEach(t => {
                const key = t.taskType || 'Other';
                typeCounts[key] = (typeCounts[key] || 0) + 1;
            });
            breakdownEl.innerHTML = Object.entries(typeCounts).map(([k, v]) => {
                let chipCls = 'bg-cream-200 text-gingerbread-700 border-cream-300';
                if (k === 'Daily Task') chipCls = 'bg-sky-100 text-sky-800 border-sky-200 dark:bg-sky-900/50 dark:text-sky-200 dark:border-sky-800';
                else if (k === 'Time-Limited Task') chipCls = 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-900/50 dark:text-amber-200 dark:border-amber-800';
                else if (k === 'Novice Task') chipCls = 'bg-evergreen-100 text-evergreen-800 border-evergreen-200 dark:bg-evergreen-900/50 dark:text-evergreen-200 dark:border-evergreen-800';
                return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold border ${chipCls}">${dtEscapeHtml(k)}: <strong>${v}</strong></span>`;
            }).join('');
        }
    }

    const listEl = document.getElementById('dt-day-detail-list');
    if (listEl) {
        if (selTasks.length === 0) {
            listEl.innerHTML = `<div class="py-10 text-center text-stone-400 dark:text-slate-500">
                <i class="fa-regular fa-calendar-check text-2xl mb-2 opacity-60"></i>
                <p class="text-xs font-medium">No active daily tasks on this day.</p>
            </div>`;
        } else {
            listEl.innerHTML = selTasks.map(task => {
                let statusCls = 'bg-cream-200 text-stone-700 border-cream-300';
                if (task.status === 'Completed') statusCls = 'bg-evergreen-100 text-evergreen-700 border-evergreen-200 dark:bg-evergreen-900/40 dark:text-evergreen-300 dark:border-evergreen-800';
                else if (task.status === 'Under Review') statusCls = 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-800';
                else if (task.status === 'Pending') statusCls = 'bg-peppermint-50 text-peppermint-700 border-peppermint-200 dark:bg-peppermint-900/40 dark:text-peppermint-300 dark:border-peppermint-800';

                const sShort = (task.startDate || '').slice(0, 10);
                const eShort = (task.endDate || task.startDate || '').slice(0, 10);
                const rangeText = sShort === eShort ? sShort : `${sShort} → ${eShort}`;

                return `<div onclick="window.openDailyTaskDetails('${task.id}')" class="p-3 rounded-xl bg-cream-50/80 dark:bg-slate-800/80 border border-cream-200 dark:border-slate-700 hover:border-peppermint-300 dark:hover:border-peppermint-600 cursor-pointer transition-all space-y-1.5">
                    <div class="flex items-start justify-between gap-2">
                        <h6 class="text-xs font-bold text-stone-800 dark:text-white leading-snug">${dtEscapeHtml(task.taskTitle || 'Untitled Task')}</h6>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold border shrink-0 ${statusCls}">${dtEscapeHtml(task.status || 'Pending')}</span>
                    </div>
                    ${task.eventTitle ? `<p class="text-[11px] text-stone-500 dark:text-slate-400 truncate">${dtEscapeHtml(task.eventTitle)}</p>` : ''}
                    <div class="flex items-center justify-between gap-2 text-[10px] text-stone-500 dark:text-slate-400 pt-1 border-t border-cream-200/70 dark:border-slate-700/70">
                        <span class="font-medium flex items-center gap-1"><i class="fa-regular fa-calendar text-peppermint-500"></i> ${rangeText}</span>
                        <span class="font-semibold text-gingerbread-600 dark:text-amber-200 truncate">${dtEscapeHtml(task.requestor || 'Unknown')}</span>
                    </div>
                </div>`;
            }).join('');
        }
    }
};

export function init(container) {
    const savedMode = localStorage.getItem('spo_dt_view_mode') || 'table';
    if (window.renderDailyTasksTable) window.renderDailyTasksTable();
    if (window.switchDTView) window.switchDTView(savedMode);
    return function cleanup() {};
}
