const pool = require('../config/db');
const { sendAnnouncementEmail, isDeliverableEmail } = require('../utils/mailer');
const { notifyMany } = require('../utils/notifications');
const { getManilaTime } = require('../utils/dateUtils');
const {
  ensureCalendarScheduleColumns,
  detectScheduleModeIntent,
  normalizeTimeHHMMSS,
  formatTime12h,
  syncAnnouncementSuspension,
  cleanupSuspensionAbsences,
} = require('../utils/holidayUtils');

function classifyType(title, scheduleMode = 'normal') {
  if (scheduleMode && scheduleMode !== 'normal') return 'event';
  const lower = title.toLowerCase();
  if (lower.includes('exam') || lower.includes('science') || lower.includes('academic')) return 'academic';
  if (lower.includes('seminar') || lower.includes('workshop')) return 'seminar';
  return 'event';
}

/** GET /api/announcements — feed visible to the caller's role, most recent first */
async function listAnnouncements(req, res) {
  try {
    await ensureCalendarScheduleColumns();
    let query = `SELECT id, title, description, event_date, type, audience, is_suspension, schedule_mode, dismissal_time, created_by, created_at
                 FROM announcements `;
    const params = [];
    if (req.user.role !== 'admin') {
      query += `WHERE audience = 'all' OR audience = ? `;
      params.push(req.user.role);
    }
    query += `ORDER BY created_at DESC LIMIT 100`;

    const [rows] = await pool.query(query, params);
    return res.json({ success: true, announcements: rows });
  } catch (err) {
    console.error('listAnnouncements error:', err);
    return res.status(500).json({ success: false, message: 'Could not load announcements.' });
  }
}

/** POST /api/announcements  { title, description, eventDate, audience?, isSuspension?, scheduleMode?, dismissalTime? } — admin only */
async function createAnnouncement(req, res) {
  const { title, description, eventDate, audience, isSuspension, scheduleMode, dismissalTime } = req.body;
  if (!title || !description || !eventDate) {
    return res.status(400).json({ success: false, message: 'Title, description, and date are required.' });
  }

  try {
    await ensureCalendarScheduleColumns();

    // Prevent rapid duplicate clicks (within 30 seconds)
    const [recent] = await pool.query(
      `SELECT id FROM announcements 
       WHERE title = ? AND event_date = ? AND created_by = ? 
       AND created_at >= NOW() - INTERVAL 30 SECOND 
       LIMIT 1`,
      [title, eventDate, req.user.id]
    );
    if (recent.length > 0) {
      return res.json({ success: true, message: 'Announcement posted (duplicate submission prevented).' });
    }

    // Resolve schedule impact mode: 'normal' | 'full_suspension' | 'half_day' | 'emergency_dismissal'
    const validModes = new Set(['normal', 'full_suspension', 'half_day', 'emergency_dismissal']);
    let resolvedMode = validModes.has(scheduleMode) ? scheduleMode : null;
    if (!resolvedMode) {
      if (isSuspension === true) resolvedMode = 'full_suspension';
      else if (isSuspension === false) resolvedMode = 'normal';
      else resolvedMode = detectScheduleModeIntent(title, description);
    }

    let cleanDismissalTime = null;
    if (resolvedMode === 'half_day') {
      cleanDismissalTime = normalizeTimeHHMMSS(dismissalTime) || '12:00:00';
    } else if (resolvedMode === 'emergency_dismissal') {
      cleanDismissalTime = normalizeTimeHHMMSS(dismissalTime) || getManilaTime();
    }

    const isSuspensionVal = (resolvedMode === 'full_suspension' || resolvedMode === 'emergency_dismissal') ? 1 : 0;
    const type = classifyType(title, resolvedMode);

    const [insertResult] = await pool.query(
      'INSERT INTO announcements (title, description, event_date, type, audience, is_suspension, schedule_mode, dismissal_time, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [title, description, eventDate, type, audience || 'all', isSuspensionVal, resolvedMode, cleanDismissalTime, req.user.id]
    );
    const announcementId = insertResult.insertId;

    // Synchronize with school calendar for any non-normal schedule mode
    let scheduleNotice = null;
    const dismissal12h = formatTime12h(cleanDismissalTime);
    if (resolvedMode !== 'normal') {
      await syncAnnouncementSuspension({
        announcementId,
        eventDate,
        title,
        description,
        scheduleMode: resolvedMode,
        dismissalTime: cleanDismissalTime,
      });

      if (resolvedMode === 'full_suspension') {
        const clearedCount = await cleanupSuspensionAbsences(eventDate);
        scheduleNotice = clearedCount > 0
          ? `Full-day class suspension registered and ${clearedCount} automated 'absent' mark(s) cleared for ${eventDate}.`
          : `Full-day class suspension registered for ${eventDate}.`;
      } else if (resolvedMode === 'emergency_dismissal') {
        const clearedCount = await cleanupSuspensionAbsences(eventDate);
        scheduleNotice = `Emergency mid-day dismissal registered (effective ${dismissal12h}). New Time-Ins blocked; gate Time-Out remains open with instant parent notifications.${clearedCount > 0 ? ` Cleared ${clearedCount} automated 'absent' mark(s).` : ''}`;
      } else if (resolvedMode === 'half_day') {
        scheduleNotice = `Half-day schedule registered for ${eventDate} (official dismissal at ${dismissal12h}).`;
      }
    }

    // Dispatch announcement emails and in-app notifications
    try {
      const [[setting]] = await pool.query(
        "SELECT setting_value FROM system_settings WHERE setting_key = 'notify_email'"
      );
      const emailEnabled = !setting || setting.setting_value !== '0';

      let userSql = 'SELECT id, email, personal_email, role FROM users WHERE is_active = 1 ';
      const userParams = [];
      if (audience && audience !== 'all') {
        if (audience === 'student' || audience === 'students') {
          userSql += 'AND (role = "student" OR role = "parent") ';
        } else {
          userSql += 'AND role = ? ';
          userParams.push(audience);
        }
      }
      const [users] = await pool.query(userSql, userParams);

      const validEmails = new Set();
      const targetUserIds = [];
      for (const u of users) {
        targetUserIds.push(u.id);
        if (isDeliverableEmail(u.personal_email)) {
          validEmails.add(u.personal_email.trim().toLowerCase());
        } else if (isDeliverableEmail(u.email)) {
          validEmails.add(u.email.trim().toLowerCase());
        }
      }

      let notifTitle = `Announcement: ${title}`;
      let emailTitle = title;
      if (resolvedMode === 'full_suspension') {
        notifTitle = `Class Suspension: ${title}`;
        emailTitle = `[Class Suspension] ${title}`;
      } else if (resolvedMode === 'half_day') {
        notifTitle = `Half-Day Schedule (${dismissal12h} Dismissal): ${title}`;
        emailTitle = `[Half-Day — ${dismissal12h} Dismissal] ${title}`;
      } else if (resolvedMode === 'emergency_dismissal') {
        notifTitle = `Emergency Early Dismissal (Effective ${dismissal12h}): ${title}`;
        emailTitle = `[Emergency Early Dismissal — ${dismissal12h}] ${title}`;
      }

      await notifyMany(targetUserIds, {
        type: 'announcement',
        title: notifTitle,
        message: description.length > 140 ? description.slice(137) + '...' : description,
        skipEmail: true,
      });

      if (emailEnabled && validEmails.size > 0) {
        await sendAnnouncementEmail(Array.from(validEmails), {
          title: emailTitle,
          description,
          eventDate,
          type,
          audience: audience || 'all',
        });
      }
    } catch (emailErr) {
      console.error('Announcement email dispatch error:', emailErr);
    }

    return res.json({ 
      success: true, 
      message: scheduleNotice || 'Announcement posted.',
      isSuspension: isSuspensionVal === 1,
      scheduleMode: resolvedMode,
      dismissalTime: cleanDismissalTime,
    });
  } catch (err) {
    console.error('createAnnouncement error:', err);
    return res.status(500).json({ success: false, message: 'Could not post announcement.' });
  }
}

/** POST /api/announcements/delete-batch  { ids: [] } — admin only */
async function deleteBatch(req, res) {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) {
    return res.status(400).json({ success: false, message: 'No announcements selected.' });
  }
  try {
    // Delete associated school calendar suspension entries
    await pool.query('DELETE FROM school_calendar WHERE announcement_id IN (?)', [ids]);
    // Delete announcements
    await pool.query('DELETE FROM announcements WHERE id IN (?)', [ids]);
    return res.json({ success: true, message: `Deleted ${ids.length} announcement(s).` });
  } catch (err) {
    console.error('deleteBatch error:', err);
    return res.status(500).json({ success: false, message: 'Could not delete announcements.' });
  }
}

module.exports = { listAnnouncements, createAnnouncement, deleteBatch };
