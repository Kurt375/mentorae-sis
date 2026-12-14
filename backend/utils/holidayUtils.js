const pool = require('../config/db');

// Built-in standard national holidays as immediate zero-latency fallback
const BUILTIN_HOLIDAYS = new Map([
  ['2026-01-01', "New Year's Day"],
  ['2026-04-02', 'Maundy Thursday'],
  ['2026-04-03', 'Good Friday'],
  ['2026-04-04', 'Black Saturday'],
  ['2026-04-09', 'Araw ng Kagitingan (Day of Valor)'],
  ['2026-05-01', 'Labor Day'],
  ['2026-06-12', 'Independence Day'],
  ['2026-08-21', 'Ninoy Aquino Day'],
  ['2026-08-31', 'National Heroes Day'],
  ['2026-11-01', "All Saints' Day"],
  ['2026-11-02', "All Souls' Day"],
  ['2026-11-30', 'Bonifacio Day'],
  ['2026-12-08', 'Feast of the Immaculate Conception'],
  ['2026-12-24', 'Christmas Eve'],
  ['2026-12-25', 'Christmas Day'],
  ['2026-12-30', 'Rizal Day'],
  ['2026-12-31', 'Last Day of the Year'],
  ['2027-01-01', "New Year's Day"],
  ['2027-02-10', 'Chinese New Year'],
  ['2027-02-25', 'EDSA People Power Revolution Anniversary'],
  ['2027-03-25', 'Maundy Thursday'],
  ['2027-03-26', 'Good Friday'],
  ['2027-03-27', 'Black Saturday'],
  ['2027-04-09', 'Araw ng Kagitingan'],
  ['2027-05-01', 'Labor Day'],
  ['2027-06-12', 'Independence Day'],
]);

// Full-day suspension detection regex patterns
const SUSPENSION_PATTERNS = [
  /\bno\s+class(?:es)?\b/i,
  /\bclass(?:es)?\s+(?:are\s+)?suspended\b/i,
  /\bclass(?:es)?\s+suspension\b/i,
  /\bsuspension\s+of\s+class(?:es)?\b/i,
  /\bsuspend(?:ed)?\s+class(?:es)?\b/i,
  /\bwalang\b.*\bpasok\b/i,
  /\bschool\s+closed\b/i,
  /\bholiday\b/i,
  /\btyphoon\b/i,
  /\bsignal\s+no\.?\s*\d+/i,
  /\bextreme\s+heat\b/i,
  /\bheat\s+index\b/i,
  /\bemergency\s+suspension\b/i,
];

// Mid-day emergency cancellation patterns
const EMERGENCY_DISMISSAL_PATTERNS = [
  /\bemergency\s+dismissal\b/i,
  /\bimmediate\s+dismissal\b/i,
  /\bafternoon\s+class(?:es)?\s+(?:are\s+)?(?:suspended|cancel(?:led|ed))\b/i,
  /\bmid[- ]?day\s+(?:suspension|dismissal|cancel)/i,
  /\bsuspend(?:ed)?\s+(?:effective|starting|as\s+of)\b/i,
  /\bclass(?:es)?\s+(?:are\s+)?(?:suspended|cancel(?:led|ed))\s+(?:effective|starting|at|as\s+of)\b/i,
];

// Half-day / planned early dismissal patterns
const HALF_DAY_PATTERNS = [
  /\bhalf[- ]?day\b/i,
  /\bearly\s+dismissal\b/i,
  /\bmorning\s+class(?:es)?\s+only\b/i,
  /\bshortened\s+(?:schedule|period|class)/i,
];

let schemaMigrated = false;

/**
 * Ensures announcements and school_calendar have schedule_mode and dismissal_time columns.
 */
async function ensureCalendarScheduleColumns() {
  if (schemaMigrated) return;
  try {
    // 1. announcements: schedule_mode + dismissal_time
    const [annCols] = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'announcements'
         AND COLUMN_NAME IN ('schedule_mode', 'dismissal_time')`
    );
    const annSet = new Set((annCols || []).map((c) => c.COLUMN_NAME));
    if (!annSet.has('schedule_mode')) {
      await pool.query("ALTER TABLE announcements ADD COLUMN schedule_mode VARCHAR(30) NOT NULL DEFAULT 'normal'");
      // Backfill existing suspension announcements
      await pool.query("UPDATE announcements SET schedule_mode = 'full_suspension' WHERE is_suspension = 1 AND schedule_mode = 'normal'");
    }
    if (!annSet.has('dismissal_time')) {
      await pool.query('ALTER TABLE announcements ADD COLUMN dismissal_time TIME NULL DEFAULT NULL');
    }

    // 2. school_calendar: expand type column to VARCHAR(30) & add dismissal_time
    const [calCols] = await pool.query(
      `SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'school_calendar'
         AND COLUMN_NAME IN ('type', 'dismissal_time')`
    );
    const calMap = new Map((calCols || []).map((c) => [c.COLUMN_NAME, c.DATA_TYPE]));
    if (calMap.get('type') && String(calMap.get('type')).toLowerCase() === 'enum') {
      await pool.query("ALTER TABLE school_calendar MODIFY COLUMN type VARCHAR(30) NOT NULL DEFAULT 'school_suspension'");
    }
    if (!calMap.has('dismissal_time')) {
      await pool.query('ALTER TABLE school_calendar ADD COLUMN dismissal_time TIME NULL DEFAULT NULL');
    }
    schemaMigrated = true;
  } catch (err) {
    console.warn('[HOLIDAY UTILS] Schema migration note:', err.message);
  }
}

function normalizeTimeHHMMSS(rawTime) {
  if (!rawTime) return null;
  const s = String(rawTime).trim();
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = m[3] ? Number(m[3]) : 0;
  if (h < 0 || h > 23 || min < 0 || min > 59 || sec < 0 || sec > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function formatTime12h(timeStr) {
  if (!timeStr) return null;
  const parts = String(timeStr).split(':');
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1] || '0', 10);
  if (isNaN(h)) return String(timeStr);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
}

function detectSuspensionIntent(title, description = '') {
  const combined = `${title || ''} ${description || ''}`.trim();
  if (!combined) return false;
  return SUSPENSION_PATTERNS.some((pattern) => pattern.test(combined));
}

function detectScheduleModeIntent(title, description = '') {
  const combined = `${title || ''} ${description || ''}`.trim();
  if (!combined) return 'normal';
  if (EMERGENCY_DISMISSAL_PATTERNS.some((p) => p.test(combined))) return 'emergency_dismissal';
  if (HALF_DAY_PATTERNS.some((p) => p.test(combined))) return 'half_day';
  if (SUSPENSION_PATTERNS.some((p) => p.test(combined))) return 'full_suspension';
  return 'normal';
}

/**
 * Returns full schedule status for a YYYY-MM-DD date:
 * - normal: regular school day
 * - full_suspension / holiday: whole day closed (isNoClass: true)
 * - half_day: morning Time-In allowed; official Time-Out cutoff overridden to dismissalTime
 * - emergency_dismissal: new Time-Ins blocked; Time-Outs stay open & auto-confirmed at/after dismissalTime
 */
async function isHolidayOrSuspended(dateStr) {
  const normalResult = {
    mode: 'normal',
    isNoClass: false,
    allowTimeIn: true,
    allowTimeOut: true,
    autoConfirmTimeOut: false,
    dismissalTime: null,
    dismissalTime12h: null,
    reason: null,
    type: null,
    title: null,
    announcementId: null,
  };

  if (!dateStr) return normalResult;

  try {
    await ensureCalendarScheduleColumns();
    const [rows] = await pool.query(
      `SELECT id, calendar_date, title, type, description, announcement_id, dismissal_time
       FROM school_calendar
       WHERE calendar_date = ? AND is_active = 1
       ORDER BY id DESC
       LIMIT 1`,
      [dateStr]
    );

    if (rows && rows.length > 0) {
      const entry = rows[0];
      const t = String(entry.type || 'school_suspension');
      const dTime = normalizeTimeHHMMSS(entry.dismissal_time);
      const dTime12 = formatTime12h(dTime);

      if (t === 'half_day') {
        return {
          mode: 'half_day',
          isNoClass: false,
          allowTimeIn: true,
          allowTimeOut: true,
          autoConfirmTimeOut: false,
          dismissalTime: dTime || '12:00:00',
          dismissalTime12h: dTime12 || '12:00 PM',
          reason: `Half-Day Schedule (${dTime12 || '12:00 PM'} Dismissal): ${entry.title}`,
          type: 'half_day',
          title: entry.title,
          announcementId: entry.announcement_id,
        };
      }

      if (t === 'emergency_dismissal') {
        return {
          mode: 'emergency_dismissal',
          isNoClass: false,
          allowTimeIn: false,
          allowTimeOut: true,
          autoConfirmTimeOut: true,
          dismissalTime: dTime || '12:00:00',
          dismissalTime12h: dTime12 || '12:00 PM',
          reason: `Emergency Early Dismissal (Effective ${dTime12 || 'Immediately'}): ${entry.title}`,
          type: 'emergency_dismissal',
          title: entry.title,
          announcementId: entry.announcement_id,
        };
      }

      const typeLabel =
        t === 'school_suspension'
          ? 'Class Suspension'
          : t === 'regular_holiday'
          ? 'Regular Holiday'
          : 'Special Non-Working Holiday';

      return {
        mode: 'full_suspension',
        isNoClass: true,
        allowTimeIn: false,
        allowTimeOut: false,
        autoConfirmTimeOut: false,
        dismissalTime: null,
        dismissalTime12h: null,
        reason: `${typeLabel}: ${entry.title}`,
        type: t,
        title: entry.title,
        announcementId: entry.announcement_id,
      };
    }
  } catch (err) {
    console.warn('[HOLIDAY UTILS] Database check warning:', err.message);
  }

  // Fallback to pre-configured official Philippine holidays
  if (BUILTIN_HOLIDAYS.has(dateStr)) {
    const title = BUILTIN_HOLIDAYS.get(dateStr);
    return {
      mode: 'full_suspension',
      isNoClass: true,
      allowTimeIn: false,
      allowTimeOut: false,
      autoConfirmTimeOut: false,
      dismissalTime: null,
      dismissalTime12h: null,
      reason: `Official Holiday: ${title}`,
      type: 'regular_holiday',
      title,
      announcementId: null,
    };
  }

  return normalResult;
}

/**
 * Synchronizes an announcement's schedule impact with school_calendar.
 * Supports: 'normal', 'full_suspension', 'half_day', 'emergency_dismissal'.
 */
async function syncAnnouncementSuspension({
  announcementId,
  eventDate,
  title,
  description,
  isSuspension,
  scheduleMode,
  dismissalTime,
}) {
  await ensureCalendarScheduleColumns();

  const validModes = new Set(['normal', 'full_suspension', 'half_day', 'emergency_dismissal']);
  let resolvedMode = validModes.has(scheduleMode) ? scheduleMode : null;
  if (!resolvedMode) {
    if (isSuspension === true) resolvedMode = 'full_suspension';
    else if (isSuspension === false) resolvedMode = 'normal';
    else resolvedMode = detectScheduleModeIntent(title, description);
  }

  if (resolvedMode === 'normal') {
    if (announcementId) {
      await pool.query('DELETE FROM school_calendar WHERE announcement_id = ?', [announcementId]);
    }
    return { mode: 'normal', isSuspension: false, dismissalTime: null, message: 'Regular school day' };
  }

  const calendarTitle = title.length > 150 ? title.substring(0, 147) + '...' : title;
  const calendarType =
    resolvedMode === 'full_suspension' ? 'school_suspension' : resolvedMode;
  const cleanDismissal =
    resolvedMode === 'half_day' || resolvedMode === 'emergency_dismissal'
      ? normalizeTimeHHMMSS(dismissalTime) || '12:00:00'
      : null;

  // Replace any prior calendar row for the same date+announcement or insert fresh
  await pool.query(
    `INSERT INTO school_calendar (calendar_date, title, type, dismissal_time, description, announcement_id, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE
       type = VALUES(type),
       dismissal_time = VALUES(dismissal_time),
       description = VALUES(description),
       announcement_id = VALUES(announcement_id),
       is_active = 1`,
    [eventDate, calendarTitle, calendarType, cleanDismissal, description || '', announcementId]
  );

  return {
    mode: resolvedMode,
    isSuspension: resolvedMode === 'full_suspension' || resolvedMode === 'emergency_dismissal',
    dismissalTime: cleanDismissal,
    dismissalTime12h: formatTime12h(cleanDismissal),
    message: `Registered ${resolvedMode} for ${eventDate}: "${calendarTitle}"`,
  };
}

/**
 * Automatically purges false-positive 'absent' logs if a full or emergency suspension was declared for dateStr.
 * Preserves all 'present', 'late', and 'excused' logs!
 */
async function cleanupSuspensionAbsences(dateStr) {
  if (!dateStr) return 0;
  try {
    const [result] = await pool.query(
      `DELETE FROM attendance_logs
       WHERE scan_date = ?
         AND status = 'absent'
         AND (scanned_by IS NULL OR overridden_by IS NULL)`,
      [dateStr]
    );

    const clearedCount = result.affectedRows || 0;
    if (clearedCount > 0) {
      console.log(`[HOLIDAY UTILS] Cleared ${clearedCount} automated 'absent' logs for suspended date ${dateStr}.`);
    }
    return clearedCount;
  } catch (err) {
    console.error('[HOLIDAY UTILS] Error cleaning up suspension absences:', err);
    return 0;
  }
}

module.exports = {
  BUILTIN_HOLIDAYS,
  ensureCalendarScheduleColumns,
  normalizeTimeHHMMSS,
  formatTime12h,
  detectSuspensionIntent,
  detectScheduleModeIntent,
  isHolidayOrSuspended,
  getDayScheduleStatus: isHolidayOrSuspended,
  syncAnnouncementSuspension,
  cleanupSuspensionAbsences,
};
