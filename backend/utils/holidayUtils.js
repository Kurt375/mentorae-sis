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

// Suspension detection regex patterns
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

/**
 * Checks if the given title or description expresses a class suspension or holiday intent.
 * 
 * @param {string} title 
 * @param {string} [description=''] 
 * @returns {boolean}
 */
function detectSuspensionIntent(title, description = '') {
  const combined = `${title || ''} ${description || ''}`.trim();
  if (!combined) return false;
  return SUSPENSION_PATTERNS.some((pattern) => pattern.test(combined));
}

/**
 * Checks whether a given YYYY-MM-DD date is a weekend, holiday, or declared class suspension.
 * 
 * @param {string} dateStr Format YYYY-MM-DD
 * @returns {Promise<{ isNoClass: boolean, reason: string|null, type: string|null, title: string|null }>}
 */
async function isHolidayOrSuspended(dateStr) {
  if (!dateStr) {
    return { isNoClass: false, reason: null, type: null, title: null };
  }

  // 1. Check database for active holidays or school suspensions
  try {
    const [rows] = await pool.query(
      `SELECT id, calendar_date, title, type, description, announcement_id 
       FROM school_calendar 
       WHERE calendar_date = ? AND is_active = 1 
       LIMIT 1`,
      [dateStr]
    );

    if (rows && rows.length > 0) {
      const entry = rows[0];
      const typeLabel = entry.type === 'school_suspension' 
        ? 'Class Suspension' 
        : (entry.type === 'regular_holiday' ? 'Regular Holiday' : 'Special Non-Working Holiday');

      return {
        isNoClass: true,
        reason: `${typeLabel}: ${entry.title}`,
        type: entry.type,
        title: entry.title,
        announcementId: entry.announcement_id,
      };
    }
  } catch (err) {
    console.warn('[HOLIDAY UTILS] Database check warning:', err.message);
  }

  // 2. Fallback to pre-configured official Philippine holidays
  if (BUILTIN_HOLIDAYS.has(dateStr)) {
    const title = BUILTIN_HOLIDAYS.get(dateStr);
    return {
      isNoClass: true,
      reason: `Official Holiday: ${title}`,
      type: 'regular_holiday',
      title,
      announcementId: null,
    };
  }

  return { isNoClass: false, reason: null, type: null, title: null };
}

/**
 * Synchronizes an announcement with the school calendar as a suspension.
 * 
 * @param {object} params
 * @param {number} params.announcementId
 * @param {string} params.eventDate YYYY-MM-DD
 * @param {string} params.title
 * @param {string} [params.description]
 * @param {boolean} [params.isSuspension] Explicit flag from frontend or admin
 * @returns {Promise<{ isSuspension: boolean, message: string }>}
 */
async function syncAnnouncementSuspension({ announcementId, eventDate, title, description, isSuspension }) {
  const shouldSuspend = isSuspension === true || (isSuspension !== false && detectSuspensionIntent(title, description));

  if (!shouldSuspend) {
    // If it was previously marked as suspension, remove/deactivate it
    if (announcementId) {
      await pool.query(
        'DELETE FROM school_calendar WHERE announcement_id = ?',
        [announcementId]
      );
    }
    return { isSuspension: false, message: 'Not a class suspension' };
  }

  const calendarTitle = title.length > 150 ? title.substring(0, 147) + '...' : title;

  // Insert or update in school_calendar
  await pool.query(
    `INSERT INTO school_calendar (calendar_date, title, type, description, announcement_id, is_active)
     VALUES (?, ?, 'school_suspension', ?, ?, 1)
     ON DUPLICATE KEY UPDATE 
       title = VALUES(title),
       description = VALUES(description),
       announcement_id = VALUES(announcement_id),
       is_active = 1`,
    [eventDate, calendarTitle, description || '', announcementId]
  );

  return {
    isSuspension: true,
    message: `Registered class suspension for ${eventDate}: "${calendarTitle}"`,
  };
}

/**
 * Automatically purges false-positive 'absent' logs if a class suspension was declared for dateStr.
 * Particularly important when suspensions are declared after the 7:00 AM cutoff!
 * 
 * @param {string} dateStr YYYY-MM-DD
 * @returns {Promise<number>} Number of cleared absent records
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
  detectSuspensionIntent,
  isHolidayOrSuspended,
  syncAnnouncementSuspension,
  cleanupSuspensionAbsences,
};
