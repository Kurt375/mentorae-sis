document.addEventListener('DOMContentLoaded', () => {
    const { token } = requireSession('login.html');

    function updateDateTime() {
        const liveDateElement = document.getElementById('liveDate');
        const liveTimeElement = document.getElementById('liveTime');
        if (!liveDateElement || !liveTimeElement) return;
        const now = new Date();
        liveDateElement.textContent = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
        liveTimeElement.textContent = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
    }
    updateDateTime();
    setInterval(updateDateTime, 1000);

    const teacherSelect = document.getElementById('teacherSelect');
    const subjectSelect = document.getElementById('subjectSelect');
    const strandSelect = document.getElementById('strandSelect');
    const sectionSelect = document.getElementById('sectionSelect');
    const daysDropdownBtn = document.getElementById('daysDropdownBtn');
    const daysDropdownLabel = document.getElementById('daysDropdownLabel');
    const dayCheckboxes = document.querySelectorAll('.day-checkbox');
    const daySelectError = document.getElementById('daySelectError');
    const presetAllWeekdaysBtn = document.getElementById('presetAllWeekdaysBtn');
    const presetMwfBtn = document.getElementById('presetMwfBtn');
    const presetTthBtn = document.getElementById('presetTthBtn');
    const clearDaysBtn = document.getElementById('clearDaysBtn');
    const quarterSelect = document.getElementById('quarterSelect');
    const startTime = document.getElementById('startTime');
    const endTime = document.getElementById('endTime');
    const startTimeError = document.getElementById('startTimeError');
    const endTimeError = document.getElementById('endTimeError');
    const form = document.getElementById('createScheduleForm');
    const searchInput = document.getElementById('scheduleSearch');
    const tbody = document.getElementById('scheduleTableBody');

    let allTeachers = [];
    let allSections = [];
    let allSchedules = [];
    let allSubjects = [];
    let allStrands = [];

    // --- Populate dropdowns ---
    async function loadTeachers() {
        try {
            const data = await authedFetch('/api/users?role=teacher&limit=200', token);
            if (data && data.success && Array.isArray(data.users) && data.users.length > 0) {
                allTeachers = data.users;
                teacherSelect.innerHTML = '<option value="" disabled selected>Select Teacher</option>' +
                    data.users.map(t =>
                        `<option value="${t.id}">${t.first_name} ${t.last_name}</option>`
                    ).join('');
            } else {
                teacherSelect.innerHTML = '<option value="" disabled selected>No teachers available</option>';
            }
        } catch (err) {
            console.error('loadTeachers error:', err);
            teacherSelect.innerHTML = '<option value="" disabled selected>Failed to load teachers</option>';
        }
    }

    async function loadStrands() {
        try {
            const data = await authedFetch('/api/reference/strands', token);
            if (data && data.success && Array.isArray(data.strands) && data.strands.length > 0) {
                allStrands = data.strands;
                strandSelect.innerHTML = '<option value="" selected>All Clusters / Select Cluster</option>' +
                    data.strands.map(s => `<option value="${s.id}">${s.code} - ${s.title || s.name || ''}</option>`).join('');
            } else {
                strandSelect.innerHTML = '<option value="" disabled selected>No clusters available</option>';
            }
        } catch (err) {
            console.error('loadStrands error:', err);
            strandSelect.innerHTML = '<option value="" disabled selected>Failed to load clusters</option>';
        }
    }

    async function loadSections() {
        try {
            sectionSelect.innerHTML = '<option value="" disabled selected>Loading sections…</option>';
            const data = await authedFetch('/api/reference/sections', token);
            if (data && data.success && Array.isArray(data.sections) && data.sections.length > 0) {
                allSections = data.sections;
                renderSections();
            } else {
                sectionSelect.innerHTML = '<option value="" disabled selected>No sections found</option>';
            }
        } catch (err) {
            console.error('loadSections error:', err);
            sectionSelect.innerHTML = '<option value="" disabled selected>Failed to load sections</option>';
        }
    }

    function renderSections() {
        const selectedStrandId = strandSelect.value;
        const filtered = selectedStrandId
            ? allSections.filter(s => String(s.strand_id) === String(selectedStrandId))
            : allSections;

        if (!filtered.length) {
            sectionSelect.innerHTML = '<option value="" disabled selected>No sections found for this cluster</option>';
            return;
        }

        const currentVal = sectionSelect.value;
        sectionSelect.innerHTML = '<option value="" disabled selected>Select Section</option>' +
            filtered.map(s => `<option value="${s.id}">${s.grade_level ? 'Grade ' + s.grade_level + ' - ' : ''}${s.name} (${s.strandCode || ''})</option>`).join('');

        if (currentVal && filtered.some(s => String(s.id) === String(currentVal))) {
            sectionSelect.value = currentVal;
        }
    }

    strandSelect.addEventListener('change', () => {
        renderSections();
        renderSubjects();
    });

    sectionSelect.addEventListener('change', () => {
        const selectedSec = allSections.find(s => String(s.id) === String(sectionSelect.value));
        if (selectedSec && !strandSelect.value) {
            strandSelect.value = String(selectedSec.strand_id);
            renderSections();
            sectionSelect.value = String(selectedSec.id);
        }
        renderSubjects();
    });

    if (quarterSelect) {
        quarterSelect.addEventListener('change', () => {
            renderSubjects();
        });
    }

    async function loadSubjects() {
        try {
            subjectSelect.innerHTML = '<option value="" disabled selected>Loading subjects…</option>';
            const data = await authedFetch('/api/reference/subjects', token);
            if (data && data.success && Array.isArray(data.subjects) && data.subjects.length > 0) {
                allSubjects = data.subjects;
                renderSubjects();
            } else {
                console.warn('loadSubjects returned no subjects:', data);
                subjectSelect.innerHTML = '<option value="" disabled selected>No subjects available</option>';
            }
        } catch (err) {
            console.error('loadSubjects error:', err);
            subjectSelect.innerHTML = '<option value="" disabled selected>Failed to load subjects</option>';
        }
    }

    function matchesTerm(s, termStr) {
        if (!termStr || termStr === 'All Terms') return true;
        const termNum = termStr === '1st Term' ? 1 : (termStr === '2nd Term' ? 2 : (termStr === '3rd Term' ? 3 : 0));
        const sQtr = s.quarter != null ? Number(s.quarter) : null;
        const sTerm = (s.term || s.termLabel || '').toLowerCase();

        // quarter 0 means year-round / all terms
        if (sQtr === 0 || sTerm === 'all terms' || sTerm === 'all') return true;
        if (sQtr !== null && sQtr === termNum) return true;
        if (sTerm.includes(termStr.toLowerCase())) return true;
        return false;
    }

    function matchesGrade(s, grade) {
        if (!grade) return true;
        const sGrade = s.gradeLevel != null ? Number(s.gradeLevel) : (s.grade_level != null ? Number(s.grade_level) : null);
        if (!sGrade) return true;
        return sGrade === grade;
    }

    function renderSubjects() {
        if (!allSubjects.length) {
            subjectSelect.innerHTML = '<option value="" disabled selected>No subjects available</option>';
            return;
        }

        const selectedTerm = quarterSelect ? quarterSelect.value : 'All Terms';
        const selectedStrand = strandSelect.value ? allStrands.find(st => String(st.id) === String(strandSelect.value)) : null;
        const selectedSec = sectionSelect.value ? allSections.find(sc => String(sc.id) === String(sectionSelect.value)) : null;
        const strandCode = selectedStrand ? selectedStrand.code.toUpperCase() : (selectedSec ? (selectedSec.strandCode || '').toUpperCase() : '');
        const gradeLevel = selectedSec ? Number(selectedSec.grade_level) : null;

        const currentVal = subjectSelect.value;

        // Filter subjects by selected Academic Term
        const termFiltered = allSubjects.filter(s => matchesTerm(s, selectedTerm));
        const candidateSubjects = termFiltered.length > 0 ? termFiltered : allSubjects;

        // If no strand or section selected yet, show all subjects for that term
        if (!strandCode && !gradeLevel) {
            subjectSelect.innerHTML = '<option value="" disabled selected>Select Subject</option>' +
                candidateSubjects.map(s => `<option value="${s.id}">${s.name} (${s.strand || 'Core'}${s.term && s.term !== 'All Terms' ? ' - ' + s.term : ''})</option>`).join('');
            if (currentVal && candidateSubjects.some(s => String(s.id) === String(currentVal))) {
                subjectSelect.value = currentVal;
            }
            return;
        }

        const relevant = [];
        const commonCore = [];

        for (const s of candidateSubjects) {
            const gradeMatches = matchesGrade(s, gradeLevel);
            // If section specifies a grade level, only include subjects for that grade level
            if (gradeLevel && !gradeMatches) continue;

            const sStrand = (s.strand || '').toUpperCase();
            const isCommon = sStrand === 'COMMON' || sStrand === 'ALL' || sStrand === '' || (s.strandSection && s.strandSection.includes('All Sections'));

            if (strandCode && sStrand === strandCode) {
                relevant.push(s);
            } else if (isCommon) {
                commonCore.push(s);
            }
            // "Other Track Subjects" are completely excluded to keep the list clean and avoid cross-strand mistakes
        }

        let html = '<option value="" disabled selected>Select Subject</option>';
        if (relevant.length) {
            html += `<optgroup label="${strandCode} Track Subjects (${gradeLevel ? 'Grade ' + gradeLevel : 'Specialized'}${selectedTerm !== 'All Terms' ? ' - ' + selectedTerm : ''})">` +
                relevant.map(s => `<option value="${s.id}">${s.name}</option>`).join('') +
                '</optgroup>';
        }
        if (commonCore.length) {
            html += `<optgroup label="Core & Applied Subjects (${gradeLevel ? 'Grade ' + gradeLevel + ' - ' : ''}${selectedTerm !== 'All Terms' ? selectedTerm : 'All Terms'})">` +
                commonCore.map(s => `<option value="${s.id}">${s.name}</option>`).join('') +
                '</optgroup>';
        }

        if (!relevant.length && !commonCore.length) {
            html += `<optgroup label="${strandCode || 'Selected Track'}"><option value="" disabled>No subjects found for this term</option></optgroup>`;
        }

        subjectSelect.innerHTML = html;
        if (currentVal && (relevant.some(s => String(s.id) === String(currentVal)) || commonCore.some(s => String(s.id) === String(currentVal)))) {
            subjectSelect.value = currentVal;
        }
    }

    // --- Time validation helper functions ---
    function clearTimeError(inputEl, errorEl) {
        inputEl.classList.remove('is-invalid');
        errorEl.textContent = '';
        errorEl.style.display = 'none';
    }

    function setTimeError(inputEl, errorEl, message) {
        inputEl.classList.add('is-invalid');
        inputEl.classList.remove('is-valid');
        errorEl.innerHTML = `<i class="bi bi-exclamation-circle-fill me-1"></i>${message}`;
        errorEl.style.display = 'block';
    }

    function setTimeValid(inputEl, errorEl) {
        inputEl.classList.remove('is-invalid');
        inputEl.classList.add('is-valid');
        errorEl.textContent = '';
        errorEl.style.display = 'none';
    }

    // --- Real-time Time validation ---
    function validateTimeInputs(isSubmitting = false) {
        const SCHOOL_OPEN = '07:00';
        const SCHOOL_CLOSE = '15:30';
        const toMinutes = (t) => {
            if (!t) return 0;
            const [h, m] = t.split(':').map(Number);
            return (h || 0) * 60 + (m || 0);
        };

        const startVal = (startTime.value || '').trim();
        const endVal = (endTime.value || '').trim();

        let startValid = true;
        let endValid = true;

        clearTimeError(startTime, startTimeError);
        clearTimeError(endTime, endTimeError);

        if (isSubmitting) {
            if (!startVal) {
                setTimeError(startTime, startTimeError, 'Please select a start time.');
                startValid = false;
            }
            if (!endVal) {
                setTimeError(endTime, endTimeError, 'Please select an end time.');
                endValid = false;
            }
            if (!startValid || !endValid) return false;
        }

        if (startVal) {
            if (startVal < SCHOOL_OPEN) {
                setTimeError(startTime, startTimeError, 'Cannot start before 7:00 AM.');
                startValid = false;
            } else if (startVal > SCHOOL_CLOSE) {
                setTimeError(startTime, startTimeError, 'Cannot start after 3:30 PM.');
                startValid = false;
            } else {
                startTime.classList.remove('is-invalid');
            }
        }

        if (endVal) {
            if (endVal > SCHOOL_CLOSE) {
                setTimeError(endTime, endTimeError, 'Cannot end after 3:30 PM.');
                endValid = false;
            } else if (endVal < SCHOOL_OPEN) {
                setTimeError(endTime, endTimeError, 'Cannot end before 7:00 AM.');
                endValid = false;
            } else {
                endTime.classList.remove('is-invalid');
            }
        }

        if (startVal && endVal && startValid && endValid) {
            const startMins = toMinutes(startVal);
            const endMins = toMinutes(endVal);
            const duration = endMins - startMins;

            if (startMins >= endMins) {
                setTimeError(endTime, endTimeError, 'End time must be after start time.');
                endValid = false;
            } else if (duration < 30) {
                setTimeError(endTime, endTimeError, 'Duration must be at least 30 minutes.');
                endValid = false;
            } else if (duration > 120) {
                setTimeError(endTime, endTimeError, 'Duration cannot exceed 2 hours.');
                endValid = false;
            } else {
                setTimeValid(startTime, startTimeError);
                setTimeValid(endTime, endTimeError);
            }
        } else if (startVal && !endVal && startValid) {
            startTime.classList.remove('is-invalid');
            startTime.classList.add('is-valid');
        } else if (!startVal && endVal && endValid) {
            endTime.classList.remove('is-invalid');
            endTime.classList.add('is-valid');
        }

        return startValid && endValid && Boolean(startVal && endVal);
    }

    ['input', 'change'].forEach(evt => {
        startTime.addEventListener(evt, () => validateTimeInputs(false));
        endTime.addEventListener(evt, () => validateTimeInputs(false));
    });

    // --- Multi-day selection logic & presets ---
    const dayOrder = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
    const shortDayMap = { Monday: 'Mon', Tuesday: 'Tue', Wednesday: 'Wed', Thursday: 'Thu', Friday: 'Fri' };

    function getSelectedDays() {
        return Array.from(document.querySelectorAll('.day-checkbox:checked'))
            .map(cb => cb.value)
            .sort((a, b) => dayOrder.indexOf(a) - dayOrder.indexOf(b));
    }

    function updateDaysDropdownLabel() {
        const selected = getSelectedDays();
        if (selected.length === 0) {
            daysDropdownLabel.innerHTML = '<span class="text-muted">Select Days</span>';
        } else if (selected.length === 5) {
            daysDropdownLabel.textContent = 'All Weekdays (Mon-Fri)';
        } else if (selected.length === 3 && selected.includes('Monday') && selected.includes('Wednesday') && selected.includes('Friday')) {
            daysDropdownLabel.textContent = 'MWF (Mon, Wed, Fri)';
        } else if (selected.length === 2 && selected.includes('Tuesday') && selected.includes('Thursday')) {
            daysDropdownLabel.textContent = 'TTH (Tue, Thu)';
        } else if (selected.length <= 2) {
            daysDropdownLabel.textContent = selected.join(', ');
        } else {
            daysDropdownLabel.textContent = selected.map(d => shortDayMap[d] || d).join(', ');
        }

        if (selected.length > 0) {
            daysDropdownBtn.classList.remove('is-invalid');
            daySelectError.style.display = 'none';
        }
    }

    dayCheckboxes.forEach(cb => {
        cb.addEventListener('change', updateDaysDropdownLabel);
    });

    if (presetAllWeekdaysBtn) {
        presetAllWeekdaysBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            dayCheckboxes.forEach(cb => { cb.checked = true; });
            updateDaysDropdownLabel();
        });
    }

    if (presetMwfBtn) {
        presetMwfBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            dayCheckboxes.forEach(cb => {
                cb.checked = (cb.value === 'Monday' || cb.value === 'Wednesday' || cb.value === 'Friday');
            });
            updateDaysDropdownLabel();
        });
    }

    if (presetTthBtn) {
        presetTthBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            dayCheckboxes.forEach(cb => {
                cb.checked = (cb.value === 'Tuesday' || cb.value === 'Thursday');
            });
            updateDaysDropdownLabel();
        });
    }

    if (clearDaysBtn) {
        clearDaysBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            dayCheckboxes.forEach(cb => { cb.checked = false; });
            updateDaysDropdownLabel();
        });
    }

    // --- Create schedule ---
    let isCreatingSchedule = false;
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (isCreatingSchedule) return;

        if (!teacherSelect.value) {
            alert('Please select a Teacher.');
            teacherSelect.focus();
            return;
        }
        if (!subjectSelect.value) {
            alert('Please select a Subject.');
            subjectSelect.focus();
            return;
        }
        if (!sectionSelect.value) {
            alert('Please select a Section.');
            sectionSelect.focus();
            return;
        }

        const days = getSelectedDays();
        if (!days.length) {
            daysDropdownBtn.classList.add('is-invalid');
            daySelectError.style.display = 'block';
            daysDropdownBtn.focus();
            return;
        } else {
            daysDropdownBtn.classList.remove('is-invalid');
            daySelectError.style.display = 'none';
        }

        if (!validateTimeInputs(true)) {
            if (startTime.classList.contains('is-invalid')) {
                startTime.focus();
            } else if (endTime.classList.contains('is-invalid')) {
                endTime.focus();
            }
            return;
        }

        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn && submitBtn.disabled) return;

        isCreatingSchedule = true;
        const origSubmitHtml = submitBtn ? submitBtn.innerHTML : 'Create Schedule';
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status"></span>Creating...';
        }

        try {
            const data = await authedFetch('/api/schedules', token, {
                method: 'POST',
                body: JSON.stringify({
                    teacherId: teacherSelect.value,
                    subjectId: subjectSelect.value,
                    sectionId: sectionSelect.value,
                    quarter: quarterSelect.value,
                    days,
                    startTime: startTime.value,
                    endTime: endTime.value,
                }),
            });

            if (!data.success) {
                alert(data.message);
                return;
            }
            alert(data.message);
            form.reset();
            teacherSelect.value = '';
            strandSelect.value = '';
            renderSections();
            subjectSelect.value = '';
            renderSubjects();
            dayCheckboxes.forEach(cb => { cb.checked = false; });
            updateDaysDropdownLabel();
            daysDropdownBtn.classList.remove('is-invalid');
            daySelectError.style.display = 'none';
            clearTimeError(startTime, startTimeError);
            clearTimeError(endTime, endTimeError);
            startTime.classList.remove('is-valid');
            endTime.classList.remove('is-valid');
            loadSchedules();
        } catch (err) {
            console.error('Error creating schedule:', err);
            alert('Could not create schedule. Please check your network connection.');
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = origSubmitHtml;
            }
            isCreatingSchedule = false;
        }
    });

    // --- Master schedule table ---

    function formatTime(t) {
        if (!t) return '';
        const [h, m] = t.split(':');
        const d = new Date();
        d.setHours(Number(h), Number(m));
        return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
    }

    function formatDisplayDays(days) {
        if (!days || !days.length) return '—';
        const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
        const isAllWeekdays = weekdays.every(d => days.includes(d)) && days.length === 5;
        if (isAllWeekdays) return 'Weekdays';

        const isMWF = days.length === 3 && days.includes('Monday') && days.includes('Wednesday') && days.includes('Friday');
        if (isMWF) return 'MWF';

        const isTTH = days.length === 2 && days.includes('Tuesday') && days.includes('Thursday');
        if (isTTH) return 'TTH';

        const isMW = days.length === 2 && days.includes('Monday') && days.includes('Wednesday');
        if (isMW) return 'Mon, Wed';

        const isTF = days.length === 2 && days.includes('Tuesday') && days.includes('Friday');
        if (isTF) return 'Tue, Fri';

        if (days.length === 1) return days[0];

        const shortMap = { Monday: 'Mon', Tuesday: 'Tue', Wednesday: 'Wed', Thursday: 'Thu', Friday: 'Fri' };
        return days.map(d => shortMap[d] || d).join(', ');
    }

    function getDayBadgeClass(dayLabel) {
        if (dayLabel === 'Weekdays') return 'bg-success-subtle text-success border border-success-subtle';
        if (dayLabel === 'MWF') return 'bg-primary-subtle text-primary border border-primary-subtle';
        if (dayLabel === 'TTH') return 'bg-info-subtle text-info border border-info-subtle';
        return 'bg-secondary-subtle text-secondary border border-secondary-subtle';
    }

    function groupSchedules(schedules) {
        const groups = [];
        const dayOrder = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

        for (const s of schedules) {
            const key = `${s.teacher}|||${s.subject}|||${s.strand}|||${s.section}|||${s.quarter || ''}|||${s.startTime}|||${s.endTime}`;
            let existing = groups.find(g => g.key === key);
            if (!existing) {
                existing = {
                    key,
                    teacherId: s.teacherId,
                    subjectId: s.subjectId,
                    sectionId: s.sectionId,
                    strandId: s.strandId,
                    teacher: s.teacher,
                    subject: s.subject,
                    strand: s.strand,
                    section: s.section,
                    quarter: s.quarter,
                    startTime: s.startTime,
                    endTime: s.endTime,
                    ids: [s.id],
                    days: [s.day]
                };
                groups.push(existing);
            } else {
                existing.ids.push(s.id);
                if (!existing.days.includes(s.day)) {
                    existing.days.push(s.day);
                }
            }
        }

        for (const g of groups) {
            g.days.sort((a, b) => dayOrder.indexOf(a) - dayOrder.indexOf(b));
            g.displayDay = formatDisplayDays(g.days);
        }

        return groups;
    }

    function renderGroupedSchedules(grouped) {
        tbody.innerHTML = '';
        if (!grouped.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4">No schedules found.</td></tr>';
            return;
        }

        for (let idx = 0; idx < grouped.length; idx++) {
            const s = grouped[idx];
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td class="px-3 py-2 fw-medium text-dark">${s.teacher}</td>
                <td class="px-3 py-2">${s.subject}</td>
                <td class="px-3 py-2">${s.strand} - ${s.section}</td>
                <td class="px-3 py-2">${s.quarter || '—'}</td>
                <td class="px-3 py-2">
                    <span class="badge ${getDayBadgeClass(s.displayDay)} px-2.5 py-1 text-xs fw-semibold">${s.displayDay}</span>
                </td>
                <td class="px-3 py-2">${formatTime(s.startTime)} - ${formatTime(s.endTime)}</td>
                <td class="px-3 py-2 text-center text-nowrap">
                    <button class="btn btn-link p-0 text-primary fs-5 me-2 btn-edit-schedule" title="Edit Schedule" data-index="${idx}">
                        <i class="bi bi-pencil-square"></i>
                    </button>
                    <button class="btn btn-link p-0 text-danger fs-5 btn-delete-schedule" title="Delete Schedule" data-ids="${s.ids.join(',')}">
                        <i class="bi bi-trash3-fill"></i>
                    </button>
                </td>
            `;
            tbody.appendChild(tr);
        }

        tbody.querySelectorAll('.btn-edit-schedule').forEach(btn => {
            btn.addEventListener('click', () => {
                const idx = Number(btn.dataset.index);
                const s = grouped[idx];
                if (!s) return;
                openEditScheduleModal(s);
            });
        });

        tbody.querySelectorAll('.btn-delete-schedule').forEach(btn => {
            btn.addEventListener('click', async () => {
                const ids = (btn.dataset.ids || '').split(',').filter(Boolean);
                if (!ids.length) return;
                const confirmMsg = ids.length > 1
                    ? `Delete this schedule for all ${ids.length} days?`
                    : 'Delete this schedule entry?';
                if (!confirm(confirmMsg)) return;

                btn.disabled = true;
                const results = await Promise.all(
                    ids.map(id => authedFetch(`/api/schedules/${id}`, token, { method: 'DELETE' }))
                );
                if (results.some(r => r && r.success)) {
                    loadSchedules();
                }
            });
        });
    }

    // --- Edit Schedule Modal Logic ---
    const editModalEl = document.getElementById('editScheduleModal');
    const editModal = editModalEl ? new bootstrap.Modal(editModalEl) : null;
    const editForm = document.getElementById('editScheduleForm');
    const editPrimaryId = document.getElementById('editSchedulePrimaryId');
    const editRelatedIds = document.getElementById('editScheduleRelatedIds');
    const editAlert = document.getElementById('editScheduleAlert');
    const editTeacherSelect = document.getElementById('editTeacherSelect');
    const editStrandSelect = document.getElementById('editStrandSelect');
    const editSectionSelect = document.getElementById('editSectionSelect');
    const editQuarterSelect = document.getElementById('editQuarterSelect');
    const editSubjectSelect = document.getElementById('editSubjectSelect');
    const editDaysDropdownBtn = document.getElementById('editDaysDropdownBtn');
    const editDaysDropdownLabel = document.getElementById('editDaysDropdownLabel');
    const editDayCheckboxes = document.querySelectorAll('.edit-day-checkbox');
    const editDaySelectError = document.getElementById('editDaySelectError');
    const editPresetAllWeekdaysBtn = document.getElementById('editPresetAllWeekdaysBtn');
    const editPresetMwfBtn = document.getElementById('editPresetMwfBtn');
    const editPresetTthBtn = document.getElementById('editPresetTthBtn');
    const editClearDaysBtn = document.getElementById('editClearDaysBtn');
    const editStartTime = document.getElementById('editStartTime');
    const editEndTime = document.getElementById('editEndTime');
    const editStartTimeError = document.getElementById('editStartTimeError');
    const editEndTimeError = document.getElementById('editEndTimeError');
    const btnSaveScheduleEdit = document.getElementById('btnSaveScheduleEdit');

    function populateEditTeachers(selectedTeacherId) {
        if (!editTeacherSelect) return;
        if (allTeachers && allTeachers.length) {
            editTeacherSelect.innerHTML = '<option value="" disabled>Select Teacher</option>' +
                allTeachers.map(t => `<option value="${t.id}">${t.first_name} ${t.last_name}</option>`).join('');
            if (selectedTeacherId) editTeacherSelect.value = String(selectedTeacherId);
        }
    }

    function populateEditStrands(selectedStrandId) {
        if (!editStrandSelect) return;
        if (allStrands && allStrands.length) {
            editStrandSelect.innerHTML = '<option value="">All Clusters / Select Cluster</option>' +
                allStrands.map(s => `<option value="${s.id}">${s.code} - ${s.title || s.name || ''}</option>`).join('');
            if (selectedStrandId) editStrandSelect.value = String(selectedStrandId);
        }
    }

    function renderEditSections(selectedSectionId) {
        if (!editSectionSelect) return;
        const selectedStrandId = editStrandSelect ? editStrandSelect.value : '';
        const filtered = selectedStrandId
            ? allSections.filter(s => String(s.strand_id) === String(selectedStrandId))
            : allSections;

        if (!filtered.length) {
            editSectionSelect.innerHTML = '<option value="" disabled selected>No sections found for this cluster</option>';
            return;
        }

        const currentVal = selectedSectionId || editSectionSelect.value;
        editSectionSelect.innerHTML = '<option value="" disabled selected>Select Section</option>' +
            filtered.map(s => `<option value="${s.id}">${s.grade_level ? 'Grade ' + s.grade_level + ' - ' : ''}${s.name} (${s.strandCode || ''})</option>`).join('');

        if (currentVal && filtered.some(s => String(s.id) === String(currentVal))) {
            editSectionSelect.value = String(currentVal);
        }
    }

    function renderEditSubjects(selectedSubjectId) {
        if (!editSubjectSelect) return;
        if (!allSubjects.length) {
            editSubjectSelect.innerHTML = '<option value="" disabled selected>No subjects available</option>';
            return;
        }

        const selectedTerm = editQuarterSelect ? editQuarterSelect.value : 'All Terms';
        const selectedStrand = editStrandSelect && editStrandSelect.value ? allStrands.find(st => String(st.id) === String(editStrandSelect.value)) : null;
        const selectedSec = editSectionSelect && editSectionSelect.value ? allSections.find(sc => String(sc.id) === String(editSectionSelect.value)) : null;
        const strandCode = selectedStrand ? selectedStrand.code.toUpperCase() : (selectedSec ? (selectedSec.strandCode || '').toUpperCase() : '');
        const gradeLevel = selectedSec ? Number(selectedSec.grade_level) : null;

        const currentVal = selectedSubjectId || editSubjectSelect.value;

        const termFiltered = allSubjects.filter(s => matchesTerm(s, selectedTerm));
        const candidateSubjects = termFiltered.length > 0 ? termFiltered : allSubjects;

        if (!strandCode && !gradeLevel) {
            editSubjectSelect.innerHTML = '<option value="" disabled selected>Select Subject</option>' +
                candidateSubjects.map(s => `<option value="${s.id}">${s.name} (${s.strand || 'Core'}${s.term && s.term !== 'All Terms' ? ' - ' + s.term : ''})</option>`).join('');
            if (currentVal && candidateSubjects.some(s => String(s.id) === String(currentVal))) {
                editSubjectSelect.value = String(currentVal);
            }
            return;
        }

        const relevant = [];
        const commonCore = [];

        for (const s of candidateSubjects) {
            const gradeMatches = matchesGrade(s, gradeLevel);
            if (gradeLevel && !gradeMatches) continue;

            const sStrand = (s.strand || '').toUpperCase();
            const isCommon = sStrand === 'COMMON' || sStrand === 'ALL' || sStrand === '' || (s.strandSection && s.strandSection.includes('All Sections'));

            if (strandCode && sStrand === strandCode) {
                relevant.push(s);
            } else if (isCommon) {
                commonCore.push(s);
            }
        }

        let html = '<option value="" disabled selected>Select Subject</option>';
        if (relevant.length) {
            html += `<optgroup label="${strandCode} Track Subjects (${gradeLevel ? 'Grade ' + gradeLevel : 'Specialized'}${selectedTerm !== 'All Terms' ? ' - ' + selectedTerm : ''})">` +
                relevant.map(s => `<option value="${s.id}">${s.name}</option>`).join('') +
                '</optgroup>';
        }
        if (commonCore.length) {
            html += `<optgroup label="Core & Applied Subjects (${gradeLevel ? 'Grade ' + gradeLevel + ' - ' : ''}${selectedTerm !== 'All Terms' ? selectedTerm : 'All Terms'})">` +
                commonCore.map(s => `<option value="${s.id}">${s.name}</option>`).join('') +
                '</optgroup>';
        }

        if (!relevant.length && !commonCore.length) {
            html += `<optgroup label="${strandCode || 'Selected Track'}"><option value="" disabled>No subjects found for this term</option></optgroup>`;
        }

        editSubjectSelect.innerHTML = html;
        if (currentVal && (relevant.some(s => String(s.id) === String(currentVal)) || commonCore.some(s => String(s.id) === String(currentVal)))) {
            editSubjectSelect.value = String(currentVal);
        }
    }

    if (editStrandSelect) {
        editStrandSelect.addEventListener('change', () => {
            renderEditSections();
            renderEditSubjects();
        });
    }

    if (editSectionSelect) {
        editSectionSelect.addEventListener('change', () => {
            const selectedSec = allSections.find(s => String(s.id) === String(editSectionSelect.value));
            if (selectedSec && !editStrandSelect.value) {
                editStrandSelect.value = String(selectedSec.strand_id);
                renderEditSections();
                editSectionSelect.value = String(selectedSec.id);
            }
            renderEditSubjects();
        });
    }

    if (editQuarterSelect) {
        editQuarterSelect.addEventListener('change', () => {
            renderEditSubjects();
        });
    }

    function updateEditDaysDropdownLabel() {
        if (!editDaysDropdownLabel) return;
        const checked = Array.from(editDayCheckboxes).filter(cb => cb.checked).map(cb => cb.value);
        if (!checked.length) {
            editDaysDropdownLabel.textContent = 'Select Days';
            editDaysDropdownLabel.classList.add('text-muted');
        } else {
            editDaysDropdownLabel.textContent = formatDisplayDays(checked);
            editDaysDropdownLabel.classList.remove('text-muted');
        }
    }

    editDayCheckboxes.forEach(cb => {
        cb.addEventListener('change', () => {
            updateEditDaysDropdownLabel();
            if (editDaySelectError) editDaySelectError.style.display = 'none';
            if (editDaysDropdownBtn) editDaysDropdownBtn.classList.remove('is-invalid');
        });
    });

    if (editPresetAllWeekdaysBtn) {
        editPresetAllWeekdaysBtn.addEventListener('click', () => {
            editDayCheckboxes.forEach(cb => { cb.checked = true; });
            updateEditDaysDropdownLabel();
            if (editDaySelectError) editDaySelectError.style.display = 'none';
            if (editDaysDropdownBtn) editDaysDropdownBtn.classList.remove('is-invalid');
        });
    }

    if (editPresetMwfBtn) {
        editPresetMwfBtn.addEventListener('click', () => {
            editDayCheckboxes.forEach(cb => {
                cb.checked = (cb.value === 'Monday' || cb.value === 'Wednesday' || cb.value === 'Friday');
            });
            updateEditDaysDropdownLabel();
            if (editDaySelectError) editDaySelectError.style.display = 'none';
            if (editDaysDropdownBtn) editDaysDropdownBtn.classList.remove('is-invalid');
        });
    }

    if (editPresetTthBtn) {
        editPresetTthBtn.addEventListener('click', () => {
            editDayCheckboxes.forEach(cb => {
                cb.checked = (cb.value === 'Tuesday' || cb.value === 'Thursday');
            });
            updateEditDaysDropdownLabel();
            if (editDaySelectError) editDaySelectError.style.display = 'none';
            if (editDaysDropdownBtn) editDaysDropdownBtn.classList.remove('is-invalid');
        });
    }

    if (editClearDaysBtn) {
        editClearDaysBtn.addEventListener('click', () => {
            editDayCheckboxes.forEach(cb => { cb.checked = false; });
            updateEditDaysDropdownLabel();
        });
    }

    function validateEditTimeInputs(isSubmitting = false) {
        const SCHOOL_OPEN = '07:00';
        const SCHOOL_CLOSE = '15:30';
        const toMinutes = (t) => {
            if (!t) return 0;
            const [h, m] = t.split(':').map(Number);
            return (h || 0) * 60 + (m || 0);
        };

        const startVal = (editStartTime ? editStartTime.value : '').trim();
        const endVal = (editEndTime ? editEndTime.value : '').trim();

        let startValid = true;
        let endValid = true;

        clearTimeError(editStartTime, editStartTimeError);
        clearTimeError(editEndTime, editEndTimeError);

        if (isSubmitting) {
            if (!startVal) {
                setTimeError(editStartTime, editStartTimeError, 'Please select a start time.');
                startValid = false;
            }
            if (!endVal) {
                setTimeError(editEndTime, editEndTimeError, 'Please select an end time.');
                endValid = false;
            }
            if (!startValid || !endValid) return false;
        }

        if (startVal) {
            if (startVal < SCHOOL_OPEN) {
                setTimeError(editStartTime, editStartTimeError, 'Cannot start before 7:00 AM.');
                startValid = false;
            } else if (startVal > SCHOOL_CLOSE) {
                setTimeError(editStartTime, editStartTimeError, 'Cannot start after 3:30 PM.');
                startValid = false;
            }
        }

        if (endVal) {
            if (endVal < SCHOOL_OPEN) {
                setTimeError(editEndTime, editEndTimeError, 'Cannot end before 7:00 AM.');
                endValid = false;
            } else if (endVal > SCHOOL_CLOSE) {
                setTimeError(editEndTime, editEndTimeError, 'Cannot end after 3:30 PM.');
                endValid = false;
            }
        }

        if (startValid && endValid && startVal && endVal) {
            const startMin = toMinutes(startVal);
            const endMin = toMinutes(endVal);

            if (startMin >= endMin) {
                setTimeError(editEndTime, editEndTimeError, 'End time must be after start time.');
                endValid = false;
            } else {
                const duration = endMin - startMin;
                if (duration < 30) {
                    setTimeError(editEndTime, editEndTimeError, 'Duration must be at least 30 minutes.');
                    endValid = false;
                } else if (duration > 120) {
                    setTimeError(editEndTime, editEndTimeError, 'Duration cannot exceed 2 hours.');
                    endValid = false;
                } else {
                    setTimeValid(editStartTime, editStartTimeError);
                    setTimeValid(editEndTime, editEndTimeError);
                }
            }
        }

        return startValid && endValid;
    }

    if (editStartTime) {
        editStartTime.addEventListener('change', () => validateEditTimeInputs(false));
        editStartTime.addEventListener('input', () => validateEditTimeInputs(false));
    }
    if (editEndTime) {
        editEndTime.addEventListener('change', () => validateEditTimeInputs(false));
        editEndTime.addEventListener('input', () => validateEditTimeInputs(false));
    }

    function openEditScheduleModal(s) {
        if (!editModal) return;

        if (editAlert) {
            editAlert.classList.add('d-none');
            editAlert.textContent = '';
        }

        if (editPrimaryId) editPrimaryId.value = s.ids[0] || '';
        if (editRelatedIds) editRelatedIds.value = s.ids.slice(1).join(',');

        let teacherId = s.teacherId;
        if (!teacherId && allTeachers && allTeachers.length) {
            const match = allTeachers.find(t => `${t.first_name} ${t.last_name}`.trim().toLowerCase() === (s.teacher || '').trim().toLowerCase());
            if (match) teacherId = match.id;
        }
        populateEditTeachers(teacherId);

        let strandId = s.strandId;
        if (!strandId && s.strand && allStrands && allStrands.length) {
            const rawCode = (s.strand.split(' ')[0] || '').trim().toUpperCase();
            const matchStrand = allStrands.find(st => (st.code || '').toUpperCase() === rawCode);
            if (matchStrand) strandId = matchStrand.id;
        }

        let sectionId = s.sectionId;
        if (!sectionId && allSections && allSections.length) {
            const targetSecName = (s.section || '').trim().toLowerCase();
            const rawStrandCode = (s.strand || '').split(' ')[0].trim().toUpperCase();

            // First try: match section name AND strand code
            let matchSec = allSections.find(sec => {
                const secName = (sec.name || '').trim().toLowerCase();
                const secStrand = (sec.strandCode || '').trim().toUpperCase();
                const strandMatch = !rawStrandCode || secStrand === rawStrandCode;
                return strandMatch && (secName === targetSecName || secName.includes(targetSecName));
            });

            // Second try: match section name alone
            if (!matchSec) {
                matchSec = allSections.find(sec => {
                    const secName = (sec.name || '').trim().toLowerCase();
                    return secName === targetSecName;
                });
            }

            if (matchSec) {
                sectionId = matchSec.id;
                if (!strandId) strandId = matchSec.strand_id;
            }
        }

        if (!strandId && sectionId && allSections && allSections.length) {
            const secObj = allSections.find(sec => String(sec.id) === String(sectionId));
            if (secObj) strandId = secObj.strand_id;
        }

        populateEditStrands(strandId);
        if (editStrandSelect && strandId) {
            editStrandSelect.value = String(strandId);
        }
        renderEditSections(sectionId);

        if (editQuarterSelect) {
            editQuarterSelect.value = s.quarter || '1st Term';
        }

        let subjectId = s.subjectId;
        if (!subjectId && allSubjects && allSubjects.length) {
            const targetSub = (s.subject || '').trim().toLowerCase();
            const matchSub = allSubjects.find(sub => (sub.name || '').trim().toLowerCase() === targetSub);
            if (matchSub) subjectId = matchSub.id;
        }
        renderEditSubjects(subjectId);

        editDayCheckboxes.forEach(cb => {
            cb.checked = Array.isArray(s.days) && s.days.includes(cb.value);
        });
        updateEditDaysDropdownLabel();
        if (editDaySelectError) editDaySelectError.style.display = 'none';
        if (editDaysDropdownBtn) editDaysDropdownBtn.classList.remove('is-invalid');

        const startStr = (s.startTime || '').slice(0, 5);
        const endStr = (s.endTime || '').slice(0, 5);
        if (editStartTime) editStartTime.value = startStr;
        if (editEndTime) editEndTime.value = endStr;
        clearTimeError(editStartTime, editStartTimeError);
        clearTimeError(editEndTime, editEndTimeError);

        editModal.show();
    }

    if (editForm) {
        editForm.addEventListener('submit', async (e) => {
            e.preventDefault();

            if (editAlert) {
                editAlert.classList.add('d-none');
                editAlert.textContent = '';
            }

            const primaryId = editPrimaryId ? editPrimaryId.value : null;
            const relatedIds = (editRelatedIds && editRelatedIds.value) ? editRelatedIds.value.split(',').filter(Boolean) : [];
            const teacherId = editTeacherSelect ? editTeacherSelect.value : '';
            const sectionId = editSectionSelect ? editSectionSelect.value : '';
            const quarter = editQuarterSelect ? editQuarterSelect.value : '1st Term';
            const subjectId = editSubjectSelect ? editSubjectSelect.value : '';
            const days = Array.from(editDayCheckboxes).filter(cb => cb.checked).map(cb => cb.value);

            if (!teacherId) {
                editTeacherSelect.focus();
                return;
            }
            if (!sectionId) {
                editSectionSelect.focus();
                return;
            }
            if (!subjectId) {
                editSubjectSelect.focus();
                return;
            }
            if (!days.length) {
                if (editDaySelectError) editDaySelectError.style.display = 'block';
                if (editDaysDropdownBtn) {
                    editDaysDropdownBtn.classList.add('is-invalid');
                    editDaysDropdownBtn.focus();
                }
                return;
            }

            if (!validateEditTimeInputs(true)) {
                if (editStartTime && editStartTime.classList.contains('is-invalid')) {
                    editStartTime.focus();
                } else if (editEndTime && editEndTime.classList.contains('is-invalid')) {
                    editEndTime.focus();
                }
                return;
            }

            const submitBtn = btnSaveScheduleEdit || editForm.querySelector('button[type="submit"]');
            const origHtml = submitBtn ? submitBtn.innerHTML : 'Save Changes';
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status"></span>Saving...';
            }

            try {
                const data = await authedFetch(`/api/schedules/${primaryId}`, token, {
                    method: 'PUT',
                    body: JSON.stringify({
                        relatedIds,
                        teacherId,
                        subjectId,
                        sectionId,
                        quarter,
                        days,
                        startTime: editStartTime.value,
                        endTime: editEndTime.value,
                    }),
                });

                if (!data || !data.success) {
                    const msg = (data && data.message) ? data.message : 'Could not update schedule.';
                    if (editAlert) {
                        editAlert.innerHTML = `<i class="bi bi-exclamation-triangle-fill me-1"></i> ${msg}`;
                        editAlert.classList.remove('d-none');
                    } else {
                        alert(msg);
                    }
                    return;
                }

                if (editModal) editModal.hide();
                loadSchedules();
            } catch (err) {
                console.error('Error updating schedule:', err);
                const errMsg = (err && err.message) ? err.message : 'Network error. Please try again.';
                if (editAlert) {
                    editAlert.innerHTML = `<i class="bi bi-exclamation-triangle-fill me-1"></i> ${errMsg}`;
                    editAlert.classList.remove('d-none');
                } else {
                    alert(errMsg);
                }
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.innerHTML = origHtml;
                }
            }
        });
    }

    function populateScheduleFilterDropdowns() {
        const teacherFilter = document.getElementById('filterScheduleTeacher');
        const sectionFilter = document.getElementById('filterScheduleSection');

        if (teacherFilter) {
            const currentTeacher = teacherFilter.value;
            const teachers = Array.from(new Set(allSchedules.map(s => s.teacher).filter(Boolean))).sort();
            teacherFilter.innerHTML = '<option value="all" selected>All Teachers</option>' +
                teachers.map(t => `<option value="${t}">${t}</option>`).join('');
            if (teachers.includes(currentTeacher)) teacherFilter.value = currentTeacher;
        }

        if (sectionFilter) {
            const currentSec = sectionFilter.value;
            const sections = Array.from(new Set(allSchedules.map(s => s.section).filter(Boolean))).sort();
            sectionFilter.innerHTML = '<option value="all" selected>All Sections</option>' +
                sections.map(s => `<option value="${s}">${s}</option>`).join('');
            if (sections.includes(currentSec)) sectionFilter.value = currentSec;
        }
    }

    function filterAndRender() {
        const term = (searchInput ? searchInput.value : '').toLowerCase().trim();
        const dayFilter = document.getElementById('filterScheduleDay');
        const teacherFilter = document.getElementById('filterScheduleTeacher');
        const sectionFilter = document.getElementById('filterScheduleSection');
        const termFilter = document.getElementById('filterScheduleTerm');

        const selectedDay = dayFilter ? dayFilter.value : 'all';
        const selectedTeacher = teacherFilter ? teacherFilter.value : 'all';
        const selectedSection = sectionFilter ? sectionFilter.value : 'all';
        const selectedTerm = termFilter ? termFilter.value : 'all';

        const grouped = groupSchedules(allSchedules);
        const filtered = grouped.filter(g => {
            if (selectedDay !== 'all' && (!g.days || !g.days.includes(selectedDay))) {
                return false;
            }
            if (selectedTeacher !== 'all' && (g.teacher || '').toLowerCase() !== selectedTeacher.toLowerCase()) {
                return false;
            }
            if (selectedSection !== 'all' && (g.section || '').toLowerCase() !== selectedSection.toLowerCase()) {
                return false;
            }
            if (selectedTerm !== 'all' && (g.quarter || '').toLowerCase() !== selectedTerm.toLowerCase()) {
                return false;
            }
            if (term) {
                const matchTerm = g.teacher.toLowerCase().includes(term) ||
                    g.subject.toLowerCase().includes(term) ||
                    g.section.toLowerCase().includes(term) ||
                    g.strand.toLowerCase().includes(term) ||
                    (g.quarter && g.quarter.toLowerCase().includes(term)) ||
                    g.displayDay.toLowerCase().includes(term) ||
                    g.days.some(d => d.toLowerCase().includes(term));
                if (!matchTerm) return false;
            }
            return true;
        });
        renderGroupedSchedules(filtered);
    }

    async function loadSchedules() {
        const data = await authedFetch('/api/schedules', token);
        allSchedules = data && data.success ? data.schedules : [];
        populateScheduleFilterDropdowns();
        filterAndRender();
    }

    const filterScheduleDay = document.getElementById('filterScheduleDay');
    const filterScheduleTeacher = document.getElementById('filterScheduleTeacher');
    const filterScheduleSection = document.getElementById('filterScheduleSection');
    const filterScheduleTerm = document.getElementById('filterScheduleTerm');
    const btnResetScheduleFilters = document.getElementById('btnResetScheduleFilters');

    if (filterScheduleDay) filterScheduleDay.addEventListener('change', filterAndRender);
    if (filterScheduleTeacher) filterScheduleTeacher.addEventListener('change', filterAndRender);
    if (filterScheduleSection) filterScheduleSection.addEventListener('change', filterAndRender);
    if (filterScheduleTerm) filterScheduleTerm.addEventListener('change', filterAndRender);
    if (btnResetScheduleFilters) {
        btnResetScheduleFilters.addEventListener('click', () => {
            if (searchInput) searchInput.value = '';
            if (filterScheduleDay) filterScheduleDay.value = 'all';
            if (filterScheduleTeacher) filterScheduleTeacher.value = 'all';
            if (filterScheduleSection) filterScheduleSection.value = 'all';
            if (filterScheduleTerm) filterScheduleTerm.value = 'all';
            filterAndRender();
        });
    }

    if (searchInput) {
        searchInput.addEventListener('input', filterAndRender);
    }

    // --- Bulk Import Schedules & Template Downloads ---
    function triggerDownloadTemplate(format) {
        window.open(`${window.MENTORAE_CONFIG.API_BASE_URL}/api/schedules/bulk-import/template?format=${format}&token=${encodeURIComponent(token)}`, '_blank');
    }

    const btnDownloadTshsTemplate = document.getElementById('btnDownloadTshsTemplate');
    if (btnDownloadTshsTemplate) {
        btnDownloadTshsTemplate.addEventListener('click', (e) => {
            e.preventDefault();
            triggerDownloadTemplate('tshs');
        });
    }

    const btnDownloadScheduleTemplate = document.getElementById('btnDownloadScheduleTemplate');
    if (btnDownloadScheduleTemplate) {
        btnDownloadScheduleTemplate.addEventListener('click', (e) => {
            e.preventDefault();
            triggerDownloadTemplate('tshs');
        });
    }

    const btnRunBulkImportSchedule = document.getElementById('btnRunBulkImportSchedule');
    if (btnRunBulkImportSchedule) {
        btnRunBulkImportSchedule.addEventListener('click', async () => {
            const fileInput = document.getElementById('bulkScheduleFileInput');
            const progressEl = document.getElementById('bulkScheduleProgress');
            const resultsEl = document.getElementById('bulkScheduleResults');

            const file = fileInput.files[0];
            if (!file) {
                alert('Please choose an Excel or CSV file first.');
                return;
            }

            const chkReplaceTerm = document.getElementById('chkReplaceTermSchedules');
            const replaceTermSchedules = chkReplaceTerm ? chkReplaceTerm.checked : false;
            const chkOverride = document.getElementById('chkOverrideSchedules');
            const overrideExisting = chkOverride ? chkOverride.checked : false;

            if (replaceTermSchedules) {
                const confirmed = confirm(
                    'Notice: "Replace existing schedules for imported sections in this term" is enabled.\n\n' +
                    'Existing schedules for every section found in this file (for the target term) will be cleared and replaced cleanly with this upload.\n\n' +
                    'Do you want to continue?'
                );
                if (!confirmed) return;
            } else if (overrideExisting) {
                const confirmed = confirm(
                    'Warning: "Override & reassign existing schedules" is enabled.\n\n' +
                    'Any conflicting time slots currently assigned to other teachers will be overwritten and reassigned to the teachers in this file.\n\n' +
                    'Do you want to continue?'
                );
                if (!confirmed) return;
            }

            btnRunBulkImportSchedule.disabled = true;
            btnRunBulkImportSchedule.innerHTML = '<span class="spinner-border spinner-border-sm me-2" role="status"></span>Importing...';

            progressEl.innerHTML = `
                <div class="card border border-success-subtle shadow-xs rounded-3 p-3 bg-white mb-2" id="bulkScheduleProgressCard">
                    <div class="d-flex justify-content-between align-items-center mb-2">
                        <span class="text-xs fw-bold text-uppercase d-flex align-items-center gap-2">
                            <span class="spinner-border spinner-border-sm text-success" id="bulkSchedBarSpinner" role="status" style="width: 14px; height: 14px;"></span>
                            <span id="bulkSchedStageTitle" class="text-dark">Uploading schedule spreadsheet...</span>
                        </span>
                        <span class="text-xs fw-bold text-success" id="bulkSchedPercent">15%</span>
                    </div>
                    <div class="progress" style="height: 10px; border-radius: 6px; background-color: #e9ecef;">
                        <div class="progress-bar progress-bar-striped progress-bar-animated bg-success"
                             id="bulkSchedProgressBar"
                             role="progressbar"
                             style="width: 15%; transition: width 0.3s ease;"
                             aria-valuenow="15" aria-valuemin="0" aria-valuemax="100"></div>
                    </div>
                    <div class="d-flex justify-content-between align-items-center mt-2 text-xs text-muted">
                        <span id="bulkSchedStageDetail">Reading spreadsheet rows...</span>
                        <span class="text-muted"><i class="bi bi-shield-lock me-1"></i>Please keep modal open</span>
                    </div>
                </div>
            `;
            resultsEl.innerHTML = '';

            function setSchedProgressBar(percent, title, detail, isError = false) {
                const bar = document.getElementById('bulkSchedProgressBar');
                const pctEl = document.getElementById('bulkSchedPercent');
                const titleEl = document.getElementById('bulkSchedStageTitle');
                const detailEl = document.getElementById('bulkSchedStageDetail');
                const spinner = document.getElementById('bulkSchedBarSpinner');
                if (bar) {
                    bar.style.width = `${percent}%`;
                    bar.setAttribute('aria-valuenow', percent);
                    if (isError) {
                        bar.classList.remove('bg-success', 'progress-bar-striped', 'progress-bar-animated');
                        bar.classList.add('bg-danger');
                    } else if (percent >= 100) {
                        bar.classList.remove('progress-bar-striped', 'progress-bar-animated');
                        bar.classList.add('bg-success');
                    }
                }
                if (pctEl) {
                    pctEl.textContent = `${percent}%`;
                    pctEl.className = isError ? 'text-xs fw-bold text-danger' : (percent >= 100 ? 'text-xs fw-bold text-success' : 'text-xs fw-bold text-primary');
                }
                if (titleEl) {
                    titleEl.textContent = title;
                    titleEl.className = isError ? 'text-danger fw-bold' : (percent >= 100 ? 'text-success fw-bold' : 'text-dark fw-bold');
                }
                if (detailEl) {
                    detailEl.textContent = detail;
                    detailEl.className = isError ? 'text-danger small' : 'text-muted';
                }
                if (spinner) {
                    if (isError) {
                        spinner.outerHTML = '<i class="bi bi-exclamation-triangle-fill text-danger fs-6" id="bulkSchedBarSpinner"></i>';
                    } else if (percent >= 100) {
                        spinner.outerHTML = '<i class="bi bi-check-circle-fill text-success fs-6" id="bulkSchedBarSpinner"></i>';
                    }
                }
            }

            let currentPct = 15;
            const progressInterval = setInterval(() => {
                if (currentPct < 40) {
                    currentPct += 5;
                    setSchedProgressBar(currentPct, 'Parsing Days, Times & Terms...', 'Validating time formats and weekday definitions...');
                } else if (currentPct < 75) {
                    currentPct += 4;
                    setSchedProgressBar(currentPct, 'Resolving Sections & Teachers...', 'Matching clusters, sections, and teacher assignments...');
                } else if (currentPct < 90) {
                    currentPct += 2;
                    setSchedProgressBar(currentPct, 'Saving Schedule Records...', 'Inserting class timetables into database...');
                }
            }, 250);

            const termSelect = document.getElementById('bulkScheduleTermSelect');
            const targetTerm = termSelect ? termSelect.value : '2nd Term';

            const formData = new FormData();
            formData.append('importFile', file);
            formData.append('overrideExisting', overrideExisting ? 'true' : 'false');
            formData.append('replaceTermSchedules', replaceTermSchedules ? 'true' : 'false');
            formData.append('targetTerm', targetTerm);

            try {
                const res = await fetch(`${window.MENTORAE_CONFIG.API_BASE_URL}/api/schedules/bulk-import?overrideExisting=${overrideExisting ? 'true' : 'false'}&replaceTermSchedules=${replaceTermSchedules ? 'true' : 'false'}&targetTerm=${encodeURIComponent(targetTerm)}&token=${encodeURIComponent(token)}`, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${token}`
                    },
                    body: formData,
                });
                const data = await res.json();

                clearInterval(progressInterval);

                const escapeHtml = (str) => {
                    if (str === null || str === undefined) return '';
                    return String(str)
                        .replace(/&/g, '&amp;')
                        .replace(/</g, '&lt;')
                        .replace(/>/g, '&gt;')
                        .replace(/"/g, '&quot;')
                        .replace(/'/g, '&#39;');
                };

                const getStatusBadge = (status) => {
                    switch (status) {
                        case 'created':
                            return { cls: 'bg-success-subtle text-success border border-success-subtle', icon: '<i class="bi bi-check-circle-fill me-1"></i>', text: 'SCHEDULED' };
                        case 'reassigned':
                            return { cls: 'bg-primary-subtle text-primary border border-primary-subtle', icon: '<i class="bi bi-arrow-repeat me-1"></i>', text: 'REASSIGNED' };
                        case 'partial':
                            return { cls: 'bg-warning-subtle text-warning-emphasis border border-warning-subtle', icon: '<i class="bi bi-exclamation-circle-fill me-1"></i>', text: 'PARTIAL' };
                        case 'unchanged':
                            return { cls: 'bg-secondary-subtle text-secondary border border-secondary-subtle', icon: '<i class="bi bi-check2-all me-1"></i>', text: 'UP TO DATE' };
                        case 'warning':
                            return { cls: 'bg-warning-subtle text-warning-emphasis border border-warning-subtle', icon: '<i class="bi bi-exclamation-triangle-fill me-1"></i>', text: 'CONFLICT / WARNING' };
                        case 'skipped':
                            return { cls: 'bg-secondary-subtle text-dark border border-secondary-subtle', icon: '<i class="bi bi-slash-circle me-1"></i>', text: 'SKIPPED' };
                        case 'error':
                            return { cls: 'bg-danger-subtle text-danger border border-danger-subtle', icon: '<i class="bi bi-x-circle-fill me-1"></i>', text: 'FAILED' };
                        default:
                            return { cls: 'bg-secondary-subtle text-secondary border border-secondary-subtle', icon: '<i class="bi bi-info-circle me-1"></i>', text: String(status || 'INFO').toUpperCase() };
                    }
                };

                const renderSheetCards = (items, isWorkbook) => {
                    const labelPrefix = isWorkbook ? 'Teacher Sheet' : 'Row';
                    return items.map(r => {
                        const badge = getStatusBadge(r.status);
                        const hasWarnings = (Array.isArray(r.warnings) && r.warnings.length > 0) || r.status === 'warning';
                        const sheetLabel = r.sheetName && r.sheetName !== r.name ? ` (${escapeHtml(r.sheetName)})` : '';

                        let changesHtml = '';
                        if (Array.isArray(r.changes) && r.changes.length > 0) {
                            changesHtml = `
                                <div class="mt-2 p-2 rounded bg-primary-subtle border border-primary-subtle text-xs text-primary-emphasis">
                                    <strong><i class="bi bi-arrow-repeat me-1"></i> Applied Changes (${r.changes.length}):</strong>
                                    <ul class="mb-0 ps-3 mt-1">
                                        ${r.changes.map(c => `<li>${escapeHtml(c)}</li>`).join('')}
                                    </ul>
                                </div>
                            `;
                        }

                        let warningsHtml = '';
                        if (Array.isArray(r.warnings) && r.warnings.length > 0) {
                            warningsHtml = `
                                <div class="mt-2 p-2 rounded bg-warning-subtle border border-warning-subtle text-xs text-warning-emphasis">
                                    <strong><i class="bi bi-exclamation-triangle-fill me-1"></i> Warnings &amp; Conflicts (${r.warnings.length}):</strong>
                                    <ul class="mb-0 ps-3 mt-1">
                                        ${r.warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}
                                    </ul>
                                </div>
                            `;
                        }

                        return `
                            <div class="p-2.5 mb-2 rounded border bg-light text-sm shadow-xs bulk-result-card"
                                 data-status="${escapeHtml(r.status)}"
                                 data-has-warnings="${hasWarnings}">
                                <div class="d-flex justify-content-between align-items-center mb-1">
                                    <strong class="text-dark">${labelPrefix} ${r.row}: ${escapeHtml(r.name)}${sheetLabel}</strong>
                                    <span class="badge ${badge.cls} px-2 py-1">${badge.icon}${badge.text}</span>
                                </div>
                                <div class="text-muted small">${escapeHtml(r.message)}</div>
                                ${changesHtml}
                                ${warningsHtml}
                            </div>
                        `;
                    }).join('');
                };

                if (!data.success) {
                    setSchedProgressBar(100, 'Import Failed', data.message || 'Could not import schedules.', true);

                    const errorTitle = (data.errorDetails && data.errorDetails.title) || 'Bulk Import Failed';
                    const errorReason = (data.errorDetails && data.errorDetails.reason) || data.message || 'An unexpected error occurred while processing the schedule workbook.';
                    const errorSuggestion = (data.errorDetails && data.errorDetails.suggestion) || 'Please check that the file follows the official schedule template and that all teacher names match existing user accounts under User Management.';

                    let partialHtml = '';
                    if (Array.isArray(data.results) && data.results.length > 0) {
                        partialHtml = `
                            <div class="mt-3">
                                <h6 class="text-xs fw-bold text-muted text-uppercase mb-2">
                                    <i class="bi bi-clock-history me-1"></i> Sheets Inspected Prior to Issue (${data.results.length})
                                </h6>
                                <div class="d-flex flex-column gap-2">
                                    ${renderSheetCards(data.results, !!data.totalSheets)}
                                </div>
                            </div>
                        `;
                    }

                    resultsEl.innerHTML = `
                        <div class="card border border-danger-subtle shadow-xs rounded-3 mb-3 bg-white">
                            <div class="card-body p-3">
                                <div class="d-flex align-items-start gap-2.5">
                                    <i class="bi bi-x-octagon-fill text-danger fs-4 mt-0.5"></i>
                                    <div class="flex-grow-1">
                                        <h6 class="fw-bold text-danger mb-1">${escapeHtml(errorTitle)}</h6>
                                        <p class="text-sm text-dark mb-2">${escapeHtml(errorReason)}</p>
                                        <div class="p-2.5 bg-danger-subtle bg-opacity-25 rounded-2 border border-danger-subtle text-xs text-danger-emphasis">
                                            <strong class="d-block mb-1"><i class="bi bi-lightbulb-fill text-warning me-1"></i> How to Resolve:</strong>
                                            <span>${escapeHtml(errorSuggestion)}</span>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                        ${partialHtml}
                    `;
                    return;
                }

                const hasOverallWarnings = (data.totalWarnings > 0) || (data.overallStatus === 'warning');
                setSchedProgressBar(
                    100,
                    hasOverallWarnings ? 'Import Complete with Warnings' : 'Import Complete!',
                    data.message || 'Schedules processed successfully.'
                );

                if (Array.isArray(data.results) && data.results.length) {
                    const totalCreated = data.totalEntriesCreated || 0;
                    const totalReassigned = data.totalEntriesReassigned || 0;
                    const totalUnchanged = data.totalEntriesUnchanged || 0;
                    const totalWarnings = data.totalWarnings || 0;
                    const totalSkipped = data.totalSkipped || 0;

                    const warningCount = data.results.filter(r => (Array.isArray(r.warnings) && r.warnings.length > 0) || r.status === 'warning' || r.status === 'error').length;
                    const reassignedCount = data.results.filter(r => r.status === 'reassigned' || r.status === 'partial').length;
                    const createdCount = data.results.filter(r => r.status === 'created').length;
                    const skippedCount = data.results.filter(r => r.status === 'skipped').length;
                    const unchangedCount = data.results.filter(r => r.status === 'unchanged').length;

                    const summaryHeader = `
                        <div class="alert alert-light border shadow-xs py-2.5 px-3 mb-3 rounded-3 text-sm">
                            <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                                <span class="fw-bold text-dark">
                                    <i class="bi bi-file-earmark-check-fill text-success me-1"></i> Timetable Import Results
                                </span>
                                <div class="d-flex flex-wrap gap-1">
                                    ${data.newTeachersRegistered ? `<span class="badge bg-success shadow-xs">+${data.newTeachersRegistered} Teachers Registered</span>` : ''}
                                    ${data.newSectionsCreated ? `<span class="badge bg-primary shadow-xs">+${data.newSectionsCreated} Sections Synced</span>` : ''}
                                </div>
                            </div>
                            <div class="d-flex flex-wrap gap-1.5 mb-2">
                                <span class="badge bg-success-subtle text-success border border-success-subtle px-2 py-1">
                                    <i class="bi bi-check-circle-fill me-1"></i>${totalCreated} New Scheduled
                                </span>
                                ${totalReassigned > 0 ? `
                                    <span class="badge bg-primary-subtle text-primary border border-primary-subtle px-2 py-1">
                                        <i class="bi bi-arrow-repeat me-1"></i>${totalReassigned} Reassigned / Overridden
                                    </span>
                                ` : ''}
                                ${totalUnchanged > 0 ? `
                                    <span class="badge bg-secondary-subtle text-secondary border border-secondary-subtle px-2 py-1">
                                        <i class="bi bi-check2-all me-1"></i>${totalUnchanged} Up to Date
                                    </span>
                                ` : ''}
                                ${totalWarnings > 0 ? `
                                    <span class="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle px-2 py-1">
                                        <i class="bi bi-exclamation-triangle-fill me-1"></i>${totalWarnings} Warning(s)
                                    </span>
                                ` : ''}
                                ${totalSkipped > 0 ? `
                                    <span class="badge bg-secondary-subtle text-dark border border-secondary-subtle px-2 py-1">
                                        <i class="bi bi-slash-circle me-1"></i>${totalSkipped} Skipped Auxiliary
                                    </span>
                                ` : ''}
                            </div>
                            <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 pt-2 border-top">
                                <div class="d-flex flex-wrap gap-1" id="bulkResultFilterGroup">
                                    <button type="button" class="btn btn-xs btn-dark rounded-pill active" data-filter="all">All (${data.results.length})</button>
                                    ${warningCount > 0 ? `
                                        <button type="button" class="btn btn-xs btn-outline-warning text-dark rounded-pill" data-filter="warnings">
                                            <i class="bi bi-exclamation-triangle-fill text-warning me-1"></i>Warnings (${warningCount})
                                        </button>
                                    ` : ''}
                                    ${reassignedCount > 0 ? `
                                        <button type="button" class="btn btn-xs btn-outline-primary rounded-pill" data-filter="reassigned">
                                            <i class="bi bi-arrow-repeat me-1"></i>Reassigned (${reassignedCount})
                                        </button>
                                    ` : ''}
                                    ${createdCount > 0 ? `
                                        <button type="button" class="btn btn-xs btn-outline-success rounded-pill" data-filter="created">
                                            <i class="bi bi-check-circle-fill me-1"></i>Scheduled (${createdCount})
                                        </button>
                                    ` : ''}
                                    ${skippedCount > 0 ? `
                                        <button type="button" class="btn btn-xs btn-outline-secondary rounded-pill" data-filter="skipped">
                                            <i class="bi bi-slash-circle me-1"></i>Skipped (${skippedCount})
                                        </button>
                                    ` : ''}
                                    ${unchangedCount > 0 ? `
                                        <button type="button" class="btn btn-xs btn-outline-secondary rounded-pill" data-filter="unchanged">
                                            <i class="bi bi-check2-all me-1"></i>Up to Date (${unchangedCount})
                                        </button>
                                    ` : ''}
                                </div>
                                <div style="min-width: 170px; max-width: 230px;" class="flex-grow-1">
                                    <input type="text" id="bulkResultSearchInput" class="form-control form-control-sm text-xs py-1" placeholder="Filter teacher or sheet...">
                                </div>
                            </div>
                        </div>
                    `;

                    resultsEl.innerHTML = summaryHeader + `<div id="bulkResultCardsContainer">${renderSheetCards(data.results, !!data.totalSheets)}</div>`;

                    // Wire up interactive filters and search
                    const filterButtons = resultsEl.querySelectorAll('#bulkResultFilterGroup button');
                    const searchInput = resultsEl.querySelector('#bulkResultSearchInput');
                    const cards = resultsEl.querySelectorAll('.bulk-result-card');

                    const applyFilters = () => {
                        const activeBtn = resultsEl.querySelector('#bulkResultFilterGroup button.active');
                        const filter = activeBtn ? activeBtn.getAttribute('data-filter') : 'all';
                        const query = searchInput ? searchInput.value.trim().toLowerCase() : '';

                        cards.forEach(card => {
                            const cardStatus = card.getAttribute('data-status') || '';
                            const cardHasWarnings = card.getAttribute('data-has-warnings') === 'true';
                            const cardText = card.textContent.toLowerCase();

                            let matchesFilter = true;
                            if (filter === 'warnings') {
                                matchesFilter = cardHasWarnings || cardStatus === 'warning' || cardStatus === 'error';
                            } else if (filter === 'reassigned') {
                                matchesFilter = cardStatus === 'reassigned' || cardStatus === 'partial';
                            } else if (filter === 'created') {
                                matchesFilter = cardStatus === 'created';
                            } else if (filter === 'skipped') {
                                matchesFilter = cardStatus === 'skipped';
                            } else if (filter === 'unchanged') {
                                matchesFilter = cardStatus === 'unchanged';
                            }

                            const matchesQuery = !query || cardText.includes(query);

                            if (matchesFilter && matchesQuery) {
                                card.classList.remove('d-none');
                            } else {
                                card.classList.add('d-none');
                            }
                        });
                    };

                    filterButtons.forEach(btn => {
                        btn.addEventListener('click', () => {
                            filterButtons.forEach(b => {
                                b.classList.remove('active', 'btn-dark');
                                if (!b.classList.contains('btn-outline-warning') &&
                                    !b.classList.contains('btn-outline-primary') &&
                                    !b.classList.contains('btn-outline-success') &&
                                    !b.classList.contains('btn-outline-secondary')) {
                                    b.classList.add('btn-outline-secondary');
                                }
                            });
                            btn.classList.add('active', 'btn-dark');
                            applyFilters();
                        });
                    });

                    if (searchInput) {
                        searchInput.addEventListener('input', applyFilters);
                    }
                }

                fileInput.value = '';
                loadSchedules();
            } catch (err) {
                clearInterval(progressInterval);
                console.error('Bulk schedule import error:', err);
                setSchedProgressBar(100, 'Import Error', 'Could not connect to the server.', true);
            } finally {
                clearInterval(progressInterval);
                btnRunBulkImportSchedule.disabled = false;
                btnRunBulkImportSchedule.innerHTML = '<i class="bi bi-upload me-1"></i> Import Schedules';
            }
        });
    }

    async function syncScheduleActiveTerm() {
        try {
            const data = await authedFetch('/api/settings', token);
            if (data && data.success && data.settings && data.settings.current_semester) {
                const termFilter = document.getElementById('filterScheduleTerm');
                const addQuarter = document.getElementById('quarter');
                const term = data.settings.current_semester;
                if (termFilter && Array.from(termFilter.options).some(o => o.value === term)) {
                    termFilter.value = term;
                }
                if (addQuarter && Array.from(addQuarter.options).some(o => o.value === term)) {
                    addQuarter.value = term;
                }
                const bulkTermSelect = document.getElementById('bulkScheduleTermSelect');
                if (bulkTermSelect && Array.from(bulkTermSelect.options).some(o => o.value === term)) {
                    bulkTermSelect.value = term;
                }
            }
        } catch (e) {
            console.warn('syncScheduleActiveTerm note:', e.message);
        }
    }

    loadTeachers();
    loadStrands();
    loadSections();
    loadSubjects();
    syncScheduleActiveTerm().finally(() => {
        loadSchedules();
    });
});
