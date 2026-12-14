const pool = require('../config/db');
const XLSX = require('xlsx');
const ExcelJS = require('exceljs');
const path = require('path');
const fs = require('fs');
const { getActiveTermConfig } = require('../utils/termUtils');
const {
  isNonGradedSubject,
  areSubjectsSimilar,
  validateSubjectForSection,
  resolveStrictSubjectFromCatalog,
  MAX_ACADEMIC_SUBJECTS_PER_TERM,
} = require('../utils/subjectMatcher');

const SCHOOL_OPEN = '07:00:00';
const SCHOOL_CLOSE = '15:30:00';

function toMinutes(t) {
  if (!t) return 0;
  const [h, m] = t.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

const validTerms = [
  'All Terms', '1st Term', '2nd Term', '3rd Term',
  '1st Quarter', '2nd Quarter', '3rd Quarter', '4th Quarter'
];

function parseTerm(raw, fallbackTerm = null) {
  if (!raw) return fallbackTerm || '2nd Term';
  const str = String(raw).trim().toLowerCase();
  if (str === 'all' || str.includes('all term') || str.includes('all quarter')) {
    return 'All Terms';
  }
  // Quarters
  if (str.includes('1st quarter') || str.includes('quarter 1') || str.includes('q1') || str.includes('first quarter')) {
    return '1st Quarter';
  }
  if (str.includes('2nd quarter') || str.includes('quarter 2') || str.includes('q2') || str.includes('second quarter')) {
    return '2nd Quarter';
  }
  if (str.includes('3rd quarter') || str.includes('quarter 3') || str.includes('q3') || str.includes('third quarter')) {
    return '3rd Quarter';
  }
  if (str.includes('4th quarter') || str.includes('quarter 4') || str.includes('q4') || str.includes('fourth quarter')) {
    return '4th Quarter';
  }
  // Terms / Semesters / Termino
  if (/\b(2nd|second|termino\s*2|term\s*2|sem\s*2|semester\s*2)\b/i.test(str) || str.includes('2nd') || str.includes('termino')) {
    return '2nd Term';
  }
  if (/\b(1st|first|termino\s*1|term\s*1|sem\s*1|semester\s*1)\b/i.test(str) || str.includes('1st')) {
    return '1st Term';
  }
  if (/\b(3rd|third|termino\s*3|term\s*3|sem\s*3|semester\s*3)\b/i.test(str) || str.includes('3rd')) {
    return '3rd Term';
  }

  const exactMatch = validTerms.find((t) => str.includes(t.toLowerCase()));
  return exactMatch || fallbackTerm || '2nd Term';
}

function parseTime(val) {
  if (val === null || val === undefined || val === '') return null;

  // 1. Raw JavaScript number
  if (typeof val === 'number') {
    // Excel decimal time fraction (e.g. 0.2916666666666667 for 7:00 AM)
    if (val >= 0 && val < 1) {
      const totalMinutes = Math.round(val * 1440);
      const hours = Math.floor(totalMinutes / 60) % 24;
      const minutes = totalMinutes % 60;
      return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`;
    }
    // Excel date+time serial (e.g. 45566.2916666666666667)
    if (val >= 1000 && val < 100000) {
      const frac = val % 1;
      const totalMinutes = Math.round(frac * 1440);
      const hours = Math.floor(totalMinutes / 60) % 24;
      const minutes = totalMinutes % 60;
      return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`;
    }
    // Plain hour number (e.g. 7 or 14)
    if (val >= 1 && val < 24) {
      const h = Math.floor(val);
      const m = Math.round((val % 1) * 60);
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
    }
  }

  let str = String(val).trim().replace(/^["']+|["']+$/g, '').trim();
  if (!str) return null;

  // Normalize non-breaking spaces, excess whitespace, and a.m./p.m./am/pm notations
  str = str.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ');
  str = str.replace(/([ap])\s*\.?\s*m\.?/i, (_match, p) => p.toUpperCase() + 'M');

  // 2. Excel decimal serial string (e.g. "0.2916666666666667", "0.375", "0.5")
  if (/^0\.\d+$/.test(str)) {
    const num = parseFloat(str);
    if (!isNaN(num) && num >= 0 && num < 1) {
      const totalMinutes = Math.round(num * 1440);
      const hours = Math.floor(totalMinutes / 60) % 24;
      const minutes = totalMinutes % 60;
      return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`;
    }
  }

  // 3. Excel date+time serial string (e.g. "45566.2916666666666667")
  if (/^\d{4,5}\.\d+$/.test(str)) {
    const num = parseFloat(str);
    const frac = num % 1;
    const totalMinutes = Math.round(frac * 1440);
    const hours = Math.floor(totalMinutes / 60) % 24;
    const minutes = totalMinutes % 60;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`;
  }

  // 4. Military / compact 4-digit time (e.g. "0730", "1330", "0900")
  if (/^\d{4}$/.test(str)) {
    const h = parseInt(str.slice(0, 2), 10);
    const m = parseInt(str.slice(2), 10);
    if (h >= 0 && h < 24 && m >= 0 && m < 60) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
    }
  }

  // 5. Standard format with hours and minutes, colon or dot separator, optional seconds, optional AM/PM
  // Matches: "7:30 AM", "7:30 am", "7:30 Am", "07:30am", "7.30 AM", "7.30am", "13:30", "7:30", "7.30", "07:30:00 AM", etc.
  const colonOrDotMatch = str.match(/^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?\s*(AM|PM)?$/i);
  if (colonOrDotMatch) {
    let h = parseInt(colonOrDotMatch[1], 10);
    const m = parseInt(colonOrDotMatch[2], 10);
    const ampm = colonOrDotMatch[4] ? colonOrDotMatch[4].toUpperCase() : null;
    if (h >= 0 && h <= 24 && m >= 0 && m < 60) {
      if (ampm === 'PM' && h < 12) h += 12;
      if (ampm === 'AM' && h === 12) h = 0;
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
    }
  }

  // 6. Hour-only format with AM/PM (e.g. "7 AM", "7am", "7AM", "12 PM", "2pm", "03 PM")
  const hourOnlyMatch = str.match(/^(\d{1,2})\s*(AM|PM)$/i);
  if (hourOnlyMatch) {
    let h = parseInt(hourOnlyMatch[1], 10);
    const ampm = hourOnlyMatch[2].toUpperCase();
    if (h >= 1 && h <= 12) {
      if (ampm === 'PM' && h < 12) h += 12;
      if (ampm === 'AM' && h === 12) h = 0;
      return `${String(h).padStart(2, '0')}:00:00`;
    }
  }

  // 7. Plain integer hour (e.g. "7", "14")
  if (/^\d{1,2}$/.test(str)) {
    const h = parseInt(str, 10);
    if (h >= 0 && h < 24) {
      return `${String(h).padStart(2, '0')}:00:00`;
    }
  }

  return null;
}

const validDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

function parseDays(raw) {
  if (!raw) return [];
  const str = String(raw).trim();
  const upper = str.toUpperCase().replace(/\s+/g, ' ');

  // Full week / all weekdays / daily
  if (
    upper === 'ALL' ||
    upper === 'ALL WEEKDAYS' ||
    upper === 'WEEKDAYS' ||
    upper === 'DAILY' ||
    upper === 'MON-FRI' ||
    upper === 'M-F' ||
    upper === 'MONDAY-FRIDAY' ||
    upper === 'MONDAY TO FRIDAY' ||
    upper === 'MTWTHF' ||
    upper === 'MTWTF'
  ) {
    return ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  }

  // Cleaned alphanumeric only for quick acronym matching (case-insensitive)
  const cleanedCompact = upper.replace(/[^A-Z]/g, '');
  if (cleanedCompact === 'MWF' || upper === 'MON-WED-FRI' || upper === 'MON/WED/FRI') {
    return ['Monday', 'Wednesday', 'Friday'];
  }
  if (
    cleanedCompact === 'TTH' ||
    cleanedCompact === 'TTHS' ||
    upper === 'T-TH' ||
    upper === 'T/TH' ||
    upper === 'T TH' ||
    upper === 'TUE-THU' ||
    upper === 'TUE/THU' ||
    upper === 'TUES-THURS' ||
    upper === 'TUES/THURS'
  ) {
    return ['Tuesday', 'Thursday'];
  }
  if (cleanedCompact === 'MW' || upper === 'MON-WED' || upper === 'MON/WED') {
    return ['Monday', 'Wednesday'];
  }
  if (cleanedCompact === 'TF' || upper === 'TUE-FRI' || upper === 'TUE/FRI') {
    return ['Tuesday', 'Friday'];
  }

  // Split on delimiters: commas, slashes, hyphens, semicolons, ampersands, "+", "and"
  const tokens = str
    .split(/[,;/+&|\s]+|(?:\s+and\s+)|\s*-\s*/i)
    .map((t) => t.trim())
    .filter(Boolean);

  const dayMap = {
    m: 'Monday',
    mo: 'Monday',
    mon: 'Monday',
    monday: 'Monday',

    t: 'Tuesday',
    tu: 'Tuesday',
    tue: 'Tuesday',
    tues: 'Tuesday',
    tuesday: 'Tuesday',

    w: 'Wednesday',
    we: 'Wednesday',
    wed: 'Wednesday',
    wednesday: 'Wednesday',

    th: 'Thursday',
    thu: 'Thursday',
    thur: 'Thursday',
    thurs: 'Thursday',
    thursday: 'Thursday',

    f: 'Friday',
    fr: 'Friday',
    fri: 'Friday',
    friday: 'Friday',
  };

  const resolved = [];
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (key === 'tth' || key === 'tths') {
      if (!resolved.includes('Tuesday')) resolved.push('Tuesday');
      if (!resolved.includes('Thursday')) resolved.push('Thursday');
      continue;
    }
    if (key === 'mwf') {
      if (!resolved.includes('Monday')) resolved.push('Monday');
      if (!resolved.includes('Wednesday')) resolved.push('Wednesday');
      if (!resolved.includes('Friday')) resolved.push('Friday');
      continue;
    }
    if (key === 'mw') {
      if (!resolved.includes('Monday')) resolved.push('Monday');
      if (!resolved.includes('Wednesday')) resolved.push('Wednesday');
      continue;
    }
    if (dayMap[key] && !resolved.includes(dayMap[key])) {
      resolved.push(dayMap[key]);
    }
  }

  return resolved;
}

/**
 * Checks whether a given teacher or section has an overlapping schedule.
 * Returns { hasConflict: boolean, type: 'teacher'|'section'|null, message: string }
 */
async function checkScheduleConflict({
  teacherId,
  sectionId,
  day,
  startTime,
  endTime,
  quarter = 'All Terms',
  excludeScheduleId = null,
  excludeScheduleIds = [],
  inMemorySchedules = [],
}) {
  const qFilter = (quarter === 'All Terms')
    ? ''
    : "AND (sch.quarter = ? OR sch.quarter = 'All Terms')";
  const qParams = (quarter === 'All Terms') ? [] : [quarter];

  const excludeList = [
    ...(excludeScheduleId ? [excludeScheduleId] : []),
    ...(Array.isArray(excludeScheduleIds) ? excludeScheduleIds : []),
  ].map(Number).filter((n) => Number.isInteger(n) && n > 0);

  let excludeFilter = '';
  let excludeParams = [];
  if (excludeList.length === 1) {
    excludeFilter = 'AND sch.id != ?';
    excludeParams = [excludeList[0]];
  } else if (excludeList.length > 1) {
    excludeFilter = `AND sch.id NOT IN (${excludeList.map(() => '?').join(',')})`;
    excludeParams = excludeList;
  }

  // 1. Database Teacher Overlap Check
  const [teacherConflicts] = await pool.query(
    `SELECT sch.id, sch.start_time, sch.end_time, sch.day_of_week, sch.quarter,
            sub.name AS subject_name, sec.name AS section_name
     FROM schedules sch
     JOIN subjects sub ON sub.id = sch.subject_id
     JOIN sections sec ON sec.id = sch.section_id
     WHERE sch.teacher_id = ? AND sch.day_of_week = ?
       ${qFilter}
       ${excludeFilter}
       AND NOT (sch.end_time <= ? OR sch.start_time >= ?)
     LIMIT 1`,
    [teacherId, day, ...qParams, ...excludeParams, startTime, endTime]
  );

  if (teacherConflicts.length > 0) {
    const c = teacherConflicts[0];
    return {
      hasConflict: true,
      type: 'teacher',
      message: `Teacher conflict on ${day}: Already assigned to ${c.subject_name} (${c.section_name}) at ${c.start_time.slice(0, 5)} - ${c.end_time.slice(0, 5)}.`,
    };
  }

  // 2. Database Section Overlap Check
  const [sectionConflicts] = await pool.query(
    `SELECT sch.id, sch.start_time, sch.end_time, sch.day_of_week, sch.quarter,
            sub.name AS subject_name, sec.name AS section_name,
            u.first_name, u.last_name
     FROM schedules sch
     JOIN subjects sub ON sub.id = sch.subject_id
     JOIN sections sec ON sec.id = sch.section_id
     JOIN users u ON u.id = sch.teacher_id
     WHERE sch.section_id = ? AND sch.day_of_week = ?
       ${qFilter}
       ${excludeFilter}
       AND NOT (sch.end_time <= ? OR sch.start_time >= ?)
     LIMIT 1`,
    [sectionId, day, ...qParams, ...excludeParams, startTime, endTime]
  );

  if (sectionConflicts.length > 0) {
    const c = sectionConflicts[0];
    return {
      hasConflict: true,
      type: 'section',
      message: `Section conflict on ${day}: Section ${c.section_name} already has ${c.subject_name} with ${c.first_name} ${c.last_name} at ${c.start_time.slice(0, 5)} - ${c.end_time.slice(0, 5)}.`,
    };
  }

  // 3. In-Memory Staged Schedules Check (for bulk import batches)
  const newStartMin = toMinutes(startTime);
  const newEndMin = toMinutes(endTime);

  for (const s of inMemorySchedules) {
    if (s.day !== day) continue;

    const termsOverlap = (s.quarter === 'All Terms' || quarter === 'All Terms' || s.quarter === quarter);
    if (!termsOverlap) continue;

    const sStartMin = toMinutes(s.startTime);
    const sEndMin = toMinutes(s.endTime);
    const timeOverlap = !(sEndMin <= newStartMin || sStartMin >= newEndMin);

    if (timeOverlap) {
      if (s.teacherId === teacherId) {
        return {
          hasConflict: true,
          type: 'teacher',
          message: `Teacher conflict on ${day} (file overlap): Already assigned to another class during ${s.startTime.slice(0, 5)} - ${s.endTime.slice(0, 5)}.`,
        };
      }
      if (s.sectionId === sectionId) {
        return {
          hasConflict: true,
          type: 'section',
          message: `Section conflict on ${day} (file overlap): Section already assigned to another class during ${s.startTime.slice(0, 5)} - ${s.endTime.slice(0, 5)}.`,
        };
      }
    }
  }

  return { hasConflict: false };
}

/** GET /api/schedules — full schedule table (admin), optionally ?search= */
async function listSchedules(req, res) {
  try {
    const params = [];
    let sql = `
      SELECT sch.id, sch.day_of_week, sch.start_time, sch.end_time, sch.quarter,
             sch.teacher_id, sch.subject_id, sch.section_id,
             t.first_name AS teacherFirst, t.last_name AS teacherLast,
             sub.name AS subjectName,
             st.id AS strandId, st.code AS strandCode, sec.grade_level, sec.name AS sectionName
      FROM schedules sch
      JOIN users t ON t.id = sch.teacher_id
      JOIN subjects sub ON sub.id = sch.subject_id
      JOIN sections sec ON sec.id = sch.section_id
      JOIN strands st ON st.id = sec.strand_id`;

    if (req.query.search) {
      sql += ` WHERE t.first_name LIKE ? OR t.last_name LIKE ? OR sub.name LIKE ? OR sec.name LIKE ? OR sch.day_of_week LIKE ?`;
      const like = `%${req.query.search}%`;
      params.push(like, like, like, like, like);
    }
    sql += " ORDER BY FIELD(sch.day_of_week, 'Monday','Tuesday','Wednesday','Thursday','Friday'), sch.start_time";

    const [rows] = await pool.query(sql, params);
    const schedules = rows.map((r) => ({
      id: r.id,
      teacherId: r.teacher_id,
      subjectId: r.subject_id,
      sectionId: r.section_id,
      strandId: r.strandId,
      teacher: `${r.teacherFirst} ${r.teacherLast}`,
      subject: r.subjectName,
      strand: `${r.strandCode} ${r.grade_level}`,
      section: r.sectionName,
      day: r.day_of_week,
      startTime: r.start_time,
      endTime: r.end_time,
      quarter: r.quarter,
    }));

    return res.json({ success: true, schedules });
  } catch (err) {
    console.error('listSchedules error:', err);
    return res.status(500).json({ success: false, message: 'Could not load schedules.' });
  }
}

/** POST /api/schedules  { teacherId, subjectId, sectionId, days: [], startTime, endTime } */
async function createSchedule(req, res) {
  const { teacherId, subjectId, sectionId, days: rawDays, startTime: rawStart, endTime: rawEnd, quarter } = req.body;
  const scheduleQuarter = parseTerm(quarter);
  const startTime = parseTime(rawStart);
  const endTime = parseTime(rawEnd);
  const days = Array.isArray(rawDays) ? rawDays : parseDays(rawDays);

  if (!teacherId || !subjectId || !sectionId || !Array.isArray(days) || !days.length || !startTime || !endTime) {
    return res.status(400).json({ success: false, message: 'All fields are required and time format must be valid (e.g. 07:30 AM or 13:30).' });
  }

  const invalidDay = days.find((d) => !validDays.includes(d));
  if (invalidDay) {
    return res.status(400).json({ success: false, message: `Invalid day: ${invalidDay}. Classes can only be scheduled Monday through Friday.` });
  }

  if (startTime < SCHOOL_OPEN) {
    return res.status(400).json({ success: false, message: 'Schedule cannot start before 7:00 AM.' });
  }
  if (endTime > SCHOOL_CLOSE) {
    return res.status(400).json({ success: false, message: 'Schedule cannot end after 3:30 PM.' });
  }
  if (toMinutes(startTime) >= toMinutes(endTime)) {
    return res.status(400).json({ success: false, message: 'End time must be after start time.' });
  }
  const duration = toMinutes(endTime) - toMinutes(startTime);
  if (duration < 30) {
    return res.status(400).json({ success: false, message: 'Duration must be at least 30 minutes.' });
  }
  if (duration > 120) {
    return res.status(400).json({ success: false, message: 'Duration cannot exceed 2 hours.' });
  }

  try {
    const created = [];
    for (const day of days) {
      // Universal conflict check: ensure teacher and section are both free
      const conflict = await checkScheduleConflict({
        teacherId,
        sectionId,
        day,
        startTime,
        endTime,
        quarter: scheduleQuarter,
      });

      if (conflict.hasConflict) {
        return res.status(409).json({
          success: false,
          message: conflict.message,
        });
      }

      const [result] = await pool.query(
        'INSERT INTO schedules (teacher_id, subject_id, section_id, quarter, day_of_week, start_time, end_time) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [teacherId, subjectId, sectionId, scheduleQuarter, day, startTime, endTime]
      );
      created.push(result.insertId);
    }

    return res.json({ success: true, message: `Schedule(s) created for ${days.join(', ')}.`, ids: created });
  } catch (err) {
    console.error('createSchedule error:', err);
    return res.status(500).json({ success: false, message: 'Could not create schedule.' });
  }
}

/** DELETE /api/schedules/:id */
async function deleteSchedule(req, res) {
  try {
    const [result] = await pool.query('DELETE FROM schedules WHERE id = ?', [req.params.id]);
    if (!result.affectedRows) {
      return res.status(404).json({ success: false, message: 'Schedule not found.' });
    }
    return res.json({ success: true, message: 'Schedule deleted.' });
  } catch (err) {
    console.error('deleteSchedule error:', err);
    return res.status(500).json({ success: false, message: 'Could not delete schedule.' });
  }
}

/** PUT /api/schedules/:id  { relatedIds: [], teacherId, subjectId, sectionId, days: [], startTime, endTime, quarter } */
async function updateSchedule(req, res) {
  const primaryId = Number(req.params.id);
  const { relatedIds = [], teacherId, subjectId, sectionId, days: rawDays, startTime: rawStart, endTime: rawEnd, quarter } = req.body;
  const scheduleQuarter = parseTerm(quarter);
  const startTime = parseTime(rawStart);
  const endTime = parseTime(rawEnd);
  const days = Array.isArray(rawDays) ? rawDays : parseDays(rawDays);

  if (!primaryId || !teacherId || !subjectId || !sectionId || !Array.isArray(days) || !days.length || !startTime || !endTime) {
    return res.status(400).json({ success: false, message: 'All fields are required and time format must be valid (e.g. 07:30 AM or 13:30).' });
  }

  const invalidDay = days.find((d) => !validDays.includes(d));
  if (invalidDay) {
    return res.status(400).json({ success: false, message: `Invalid day: ${invalidDay}. Classes can only be scheduled Monday through Friday.` });
  }

  if (startTime < SCHOOL_OPEN) {
    return res.status(400).json({ success: false, message: 'Schedule cannot start before 7:00 AM.' });
  }
  if (endTime > SCHOOL_CLOSE) {
    return res.status(400).json({ success: false, message: 'Schedule cannot end after 3:30 PM.' });
  }
  if (toMinutes(startTime) >= toMinutes(endTime)) {
    return res.status(400).json({ success: false, message: 'End time must be after start time.' });
  }
  const duration = toMinutes(endTime) - toMinutes(startTime);
  if (duration < 30) {
    return res.status(400).json({ success: false, message: 'Duration must be at least 30 minutes.' });
  }
  if (duration > 120) {
    return res.status(400).json({ success: false, message: 'Duration cannot exceed 2 hours.' });
  }

  const allTargetIds = Array.from(new Set([
    primaryId,
    ...(Array.isArray(relatedIds) ? relatedIds.map(Number) : [])
  ])).filter((n) => Number.isInteger(n) && n > 0);

  try {
    // 1. Conflict checks excluding all target IDs
    for (const day of days) {
      const conflict = await checkScheduleConflict({
        teacherId,
        sectionId,
        day,
        startTime,
        endTime,
        quarter: scheduleQuarter,
        excludeScheduleIds: allTargetIds,
      });

      if (conflict.hasConflict) {
        return res.status(409).json({
          success: false,
          message: conflict.message,
        });
      }
    }

    // 2. Delete previous entries
    if (allTargetIds.length === 1) {
      await pool.query('DELETE FROM schedules WHERE id = ?', [allTargetIds[0]]);
    } else if (allTargetIds.length > 1) {
      await pool.query(
        `DELETE FROM schedules WHERE id IN (${allTargetIds.map(() => '?').join(',')})`,
        allTargetIds
      );
    }

    // 3. Insert updated entries for the specified days
    const newIds = [];
    for (const day of days) {
      const [result] = await pool.query(
        'INSERT INTO schedules (teacher_id, subject_id, section_id, quarter, day_of_week, start_time, end_time) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [teacherId, subjectId, sectionId, scheduleQuarter, day, startTime, endTime]
      );
      newIds.push(result.insertId);
    }

    return res.json({
      success: true,
      message: `Schedule updated successfully for ${days.join(', ')}.`,
      ids: newIds,
    });
  } catch (err) {
    console.error('updateSchedule error:', err);
    return res.status(500).json({ success: false, message: 'Could not update schedule.' });
  }
}

/** GET /api/schedules/mine — the logged-in teacher's weekly grid */
async function getMySchedule(req, res) {
  try {
    const { currentTerm } = await getActiveTermConfig();
    const requestedTerm = req.query.term || currentTerm || '2nd Term';

    const params = [req.user.id];
    let sql = `
      SELECT sch.day_of_week, sch.start_time, sch.end_time, sch.quarter, sub.name AS subjectName,
             st.code AS strandCode, sec.grade_level, sec.name AS sectionName
      FROM schedules sch
      JOIN subjects sub ON sub.id = sch.subject_id
      JOIN sections sec ON sec.id = sch.section_id
      JOIN strands st ON st.id = sec.strand_id
      WHERE sch.teacher_id = ?`;

    if (requestedTerm !== 'all') {
      sql += ' AND (sch.quarter = ? OR sch.quarter = \'All Terms\')';
      params.push(requestedTerm);
    }
    sql += ' ORDER BY sch.start_time';

    const [rows] = await pool.query(sql, params);

    // Fetch teacher's name from database
    const [teacherRows] = await pool.query(
      'SELECT first_name, last_name FROM users WHERE id = ?',
      [req.user.id]
    );
    const teacherName = teacherRows.length
      ? `${teacherRows[0].first_name || ''} ${teacherRows[0].last_name || ''}`.trim()
      : 'Teacher';

    // Fetch school principal settings
    const [settingRows] = await pool.query(
      "SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN ('school_principal', 'school_principal_title')"
    );
    const settingsMap = {};
    settingRows.forEach((r) => (settingsMap[r.setting_key] = r.setting_value));

    // Also get all distinct terms that exist in the database for schedule selection
    const [termRows] = await pool.query(
      'SELECT DISTINCT quarter FROM schedules WHERE teacher_id = ?',
      [req.user.id]
    );
    const availableTerms = Array.from(new Set(termRows.map(r => r.quarter).filter(Boolean)));

    const schedule = rows.map((r) => ({
      day: r.day_of_week,
      startTime: r.start_time,
      endTime: r.end_time,
      quarter: r.quarter,
      subject: r.subjectName,
      strand: `${r.strandCode} ${r.grade_level}`,
      section: r.sectionName,
    }));

    return res.json({
      success: true,
      activeTerm: currentTerm,
      selectedTerm: requestedTerm,
      availableTerms,
      teacherName,
      principalName: settingsMap.school_principal || 'SCHOOL PRINCIPAL / HEAD',
      principalTitle: settingsMap.school_principal_title || 'Talisay Senior High School',
      schedule,
    });
  } catch (err) {
    console.error('getMySchedule error:', err);
    return res.status(500).json({ success: false, message: 'Could not load your schedule.' });
  }
}

/**
 * GET /api/schedules/bulk-import/template
 * Downloads either:
 * - format=tshs (default): Official DepEd / TSHS Teacher's Program Timetable Workbook
 * - format=master: Full 43-Teacher TSHS Real Timetable Workbook
 * - format=table: Standard row-by-row table template (.xlsx)
 */
async function downloadScheduleTemplate(req, res) {
  try {
    const format = String(req.query.format || 'tshs').toLowerCase().trim();

    // 1. Full Master 43-Teacher Schedule Workbook
    if (format === 'master') {
      const masterPath = fs.existsSync(path.resolve(__dirname, '../templates/tshs_master_real_schedule.xlsx'))
        ? path.resolve(__dirname, '../templates/tshs_master_real_schedule.xlsx')
        : path.resolve(__dirname, '../../frontend/Teacher\'s Real Sched.xlsx');
      if (fs.existsSync(masterPath)) {
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="TSHS_Master_Teachers_Schedule.xlsx"');
        return fs.createReadStream(masterPath).pipe(res);
      }
    }

    // 2. Tabular Row-by-Row Schedule Template (.xlsx)
    if (format === 'table') {
      const wb = new ExcelJS.Workbook();
      wb.creator = 'Mentorae SIS';
      wb.lastModifiedBy = 'Mentorae SIS Admin';
      wb.created = new Date();
      wb.modified = new Date();

      const ws = wb.addWorksheet('Schedules', {
        views: [{ state: 'frozen', xSplit: 0, ySplit: 1, activeCell: 'A2' }]
      });

      ws.columns = [
        { header: 'Teacher ID or Name', key: 'teacher', width: 26 },
        { header: 'Subject', key: 'subject', width: 32 },
        { header: 'Cluster Code', key: 'strand', width: 16 },
        { header: 'Grade Level', key: 'grade', width: 14 },
        { header: 'Section Name', key: 'section', width: 28 },
        { header: 'Academic Term', key: 'quarter', width: 18 },
        { header: 'Day of Week', key: 'day', width: 22 },
        { header: 'Start Time', key: 'startTime', width: 16 },
        { header: 'End Time', key: 'endTime', width: 16 },
      ];

      const headerRow = ws.getRow(1);
      headerRow.height = 30;
      headerRow.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A5C2C' } };
        cell.font = { name: 'Segoe UI', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = {
          top: { style: 'medium', color: { argb: 'FF07421F' } },
          bottom: { style: 'medium', color: { argb: 'FF07421F' } },
          left: { style: 'thin', color: { argb: 'FF15803D' } },
          right: { style: 'thin', color: { argb: 'FF15803D' } },
        };
      });

      const samples = [
        ['Princess Mel Suelto', 'General Mathematics', 'STEM', '11', 'Medical Sciences', '1st Term', 'Monday, Wednesday', '07:00 AM', '08:00 AM'],
        ['Angelica Mae Custodio', 'General Mathematics', 'STEM', '11', 'Engineering', '1st Term', 'Tuesday, Thursday', '09:20 AM', '10:20 AM'],
        ['Joshua R. Almazon', 'Effective Communication', 'ASSH', '11', 'Humanities 2', '1st Term', 'Wednesday, Thursday, Friday', '07:00 AM', '08:00 AM'],
      ];

      samples.forEach((r, idx) => {
        const row = ws.addRow(r);
        row.height = 22;
        const isEven = idx % 2 === 0;
        row.eachCell((cell, colNum) => {
          cell.font = { name: 'Segoe UI', size: 10, color: { argb: 'FF1F2937' } };
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: isEven ? 'FFFFFFFF' : 'FFF0FDF4' },
          };
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
            bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
            left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
            right: { style: 'thin', color: { argb: 'FFE5E7EB' } },
          };
          if ([3, 4, 6, 8, 9].includes(colNum)) {
            cell.alignment = { vertical: 'middle', horizontal: 'center' };
          } else {
            cell.alignment = { vertical: 'middle', horizontal: 'left' };
          }
        });
      });

      ws.autoFilter = 'A1:I1';
      ws.getColumn(8).numFmt = '@';
      ws.getColumn(9).numFmt = '@';

      const buffer = await wb.xlsx.writeBuffer();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="mentorae-schedule-table-template.xlsx"');
      return res.send(buffer);
    }

    // 3. Official TSHS Real Teacher Program Timetable Workbook (Default)
    const masterPath = fs.existsSync(path.resolve(__dirname, '../templates/tshs_master_real_schedule.xlsx'))
      ? path.resolve(__dirname, '../templates/tshs_master_real_schedule.xlsx')
      : (fs.existsSync(path.resolve(__dirname, '../../frontend/Teacher\'s Real Sched.xlsx'))
          ? path.resolve(__dirname, '../../frontend/Teacher\'s Real Sched.xlsx')
          : path.resolve(__dirname, '../templates/tshs_schedule_template.xlsx'));

    if (fs.existsSync(masterPath)) {
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="Teacher\'s Real Sched.xlsx"');
      return fs.createReadStream(masterPath).pipe(res);
    }

    return res.status(404).json({ success: false, message: 'Template file not found.' });
  } catch (err) {
    console.error('downloadScheduleTemplate error:', err);
    return res.status(500).json({ success: false, message: 'Could not generate template file.' });
  }
}

/**
 * Checks if an Excel workbook follows the official DepEd / TSHS Teacher Program Timetable layout.
 */
function isTshsTeacherProgramWorkbook(workbook) {
  if (!workbook || !Array.isArray(workbook.SheetNames)) return false;
  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    const a12 = String((sheet['A12'] || {}).v || '').toUpperCase();
    const a13 = String((sheet['A13'] || {}).v || '').toUpperCase();
    const a14 = String((sheet['A14'] || {}).v || '').toUpperCase();
    const a16 = String((sheet['A16'] || {}).v || '').toUpperCase();
    const b16 = String((sheet['B16'] || {}).v || '').toUpperCase();
    const c16 = String((sheet['C16'] || {}).v || '').toUpperCase();

    if (
      a12.includes("TEACHER'S PROGRAM") ||
      a13.includes("TERM") ||
      (a16.includes("TIME") && (b16.includes("MONDAY") || c16.includes("TUESDAY")))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Helper to parse a time range like "7:00 am - 8:00 am" or "12:00 nn - 2:00 pm".
 */
function parseTimeRangeBlock(raw) {
  if (!raw) return null;
  let str = String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
  str = str.replace(/(\d{1,2}:\d{2}):(\d{1,2}:\d{2})/, '$1-$2');

  const m = str.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm|nn)?)\s*[-–to]\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm|nn)?)/i);
  if (!m) return null;

  function toTimeString(t, fallbackAmPm = null) {
    t = t.replace(/\s+/g, '').toLowerCase();
    let ampm = null;
    if (t.includes('nn') || t.includes('noon')) {
      ampm = 'PM';
      t = t.replace(/(nn|noon)/g, '');
    } else if (t.includes('am')) {
      ampm = 'AM';
      t = t.replace('am', '');
    } else if (t.includes('pm')) {
      ampm = 'PM';
      t = t.replace('pm', '');
    } else {
      ampm = fallbackAmPm;
    }

    let [h, min] = t.split(':').map(Number);
    if (isNaN(min)) min = 0;
    if (isNaN(h)) return null;

    if (!ampm) {
      if (h >= 1 && h <= 5) ampm = 'PM';
      else if (h >= 6 && h <= 11) ampm = 'AM';
      else if (h === 12) ampm = 'PM';
    }

    if (ampm === 'PM' && h < 12) h += 12;
    if (ampm === 'AM' && h === 12) h = 0;

    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:00`;
  }

  const s = toTimeString(m[1].trim());
  const e = toTimeString(m[2].trim());
  if (!s || !e) return null;
  return { startTime: s, endTime: e };
}

function formatTime12(t) {
  if (!t) return '';
  const [hStr, mStr] = String(t).split(':');
  let h = parseInt(hStr, 10);
  const m = mStr ? mStr.padStart(2, '0') : '00';
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${m} ${ampm}`;
}

/**
 * Bulk imports schedules from the official TSHS Teacher Program Timetable layout.
 */
async function importTshsTeacherProgramGrid(workbook, req, res) {
  const sheetResults = [];
  try {
    const overrideExisting = req.overrideExisting === true;
    const replaceTermSchedules = req.replaceTermSchedules === true;
    const { currentTerm: systemActiveTerm } = await getActiveTermConfig();

    // 1. Fetch DB reference datasets
    const [teachers] = await pool.query("SELECT id, id_number, first_name, last_name, email FROM users WHERE role = 'teacher'");
    const [strands] = await pool.query("SELECT id, code, title FROM strands");
    const [sections] = await pool.query(`
      SELECT sec.id, sec.name, sec.grade_level, sec.strand_id, st.code AS strand_code
      FROM sections sec
      JOIN strands st ON st.id = sec.strand_id
    `);
    const [subjects] = await pool.query("SELECT id, name, code, classification, strand, grade_level, quarter FROM subjects");
    const subjectById = new Map(subjects.map((sub) => [Number(sub.id), sub]));

    // Pre-load existing schedules with full metadata
    const [existingSchedules] = await pool.query(`
      SELECT s.id, s.teacher_id, s.subject_id, s.section_id, s.quarter, s.day_of_week, s.start_time, s.end_time,
             CONCAT(u.first_name, ' ', u.last_name) AS teacher_name,
             sec.name AS section_name,
             sub.name AS subject_name,
             sub.code AS subject_code,
             sub.classification AS subject_classification
      FROM schedules s
      JOIN users u ON u.id = s.teacher_id
      JOIN sections sec ON sec.id = s.section_id
      JOIN subjects sub ON sub.id = s.subject_id
    `);

    const existingSchedSet = new Set(
      existingSchedules.map(
        (s) => `${s.teacher_id}_${s.subject_id}_${s.section_id}_${s.quarter}_${s.day_of_week}_${s.start_time}_${s.end_time}`
      )
    );

    // Track scheduled subjects per (sectionId, term) to enforce 8-subject cap & prevent similar duplicates
    const sectionTermSubjects = new Map();
    const clearedSectionTerms = new Set();
    const sectionTermsToDelete = [];

    function getSecTermKey(secId, q) {
      return `${secId}::${q}`;
    }

    function registerSectionTermSubject(secId, q, sub) {
      if (!sub) return;
      const key = getSecTermKey(secId, q);
      if (!sectionTermSubjects.has(key)) sectionTermSubjects.set(key, new Map());
      sectionTermSubjects.get(key).set(Number(sub.id), {
        id: Number(sub.id),
        name: sub.name,
        code: sub.code || '',
        nonGraded: isNonGradedSubject(sub),
      });
    }

    function getOverlappingSubjectsForSectionTerm(secId, q) {
      const merged = new Map();
      for (const [key, subMap] of sectionTermSubjects.entries()) {
        const [kSec, kTerm] = key.split('::');
        if (Number(kSec) !== Number(secId)) continue;
        const termsOverlap = kTerm === 'All Terms' || q === 'All Terms' || kTerm === q;
        if (!termsOverlap) continue;
        for (const [sid, meta] of subMap.entries()) {
          if (!merged.has(sid)) merged.set(sid, meta);
        }
      }
      return merged;
    }

    function checkSectionSubjectRules(secId, q, subject, sectionObj) {
      const existingSubs = getOverlappingSubjectsForSectionTerm(secId, q);
      if (existingSubs.has(Number(subject.id))) {
        return { ok: true };
      }
      // 1. Prevent scheduling a near-duplicate / similar subject alongside an existing one in the same section & term
      for (const ex of existingSubs.values()) {
        const sim = areSubjectsSimilar(ex.name, subject.name);
        if (sim.similar) {
          return {
            ok: false,
            reason: `Similar subject "${ex.name}" (${ex.code}) is already scheduled for ${sectionObj.name} in ${q}. Skipped duplicate "${subject.name}".`,
          };
        }
      }
      // 2. Enforce max 8 graded academic subjects per section per term (Homeroom Guidance / Institutional excluded)
      if (!isNonGradedSubject(subject)) {
        const academicCount = Array.from(existingSubs.values()).filter((x) => !x.nonGraded).length;
        if (academicCount >= MAX_ACADEMIC_SUBJECTS_PER_TERM) {
          return {
            ok: false,
            reason: `Subject limit reached (${MAX_ACADEMIC_SUBJECTS_PER_TERM} graded academic subjects max per term) for ${sectionObj.name} (${q}). Skipped "${subject.name}".`,
          };
        }
      }
      return { ok: true };
    }

    function clearExistingSectionTermInMemory(secId, q) {
      const stKey = getSecTermKey(secId, q);
      if (clearedSectionTerms.has(stKey)) return;
      clearedSectionTerms.add(stKey);
      sectionTermsToDelete.push({ sectionId: Number(secId), quarter: q });

      // Remove from sectionTermSubjects
      sectionTermSubjects.delete(stKey);

      // Remove matching slots from teacherDaySlots & sectionDaySlots
      for (const [k, arr] of teacherDaySlots.entries()) {
        const filtered = arr.filter((sl) => !(Number(sl.secId) === Number(secId) && sl.quarter === q && sl.schedId != null));
        teacherDaySlots.set(k, filtered);
      }
      for (const [k, arr] of sectionDaySlots.entries()) {
        const filtered = arr.filter((sl) => !(Number(sl.secId) === Number(secId) && sl.quarter === q && sl.schedId != null));
        sectionDaySlots.set(k, filtered);
      }

      // Remove from existingSchedSet
      for (const sKey of Array.from(existingSchedSet)) {
        const parts = sKey.split('_');
        if (Number(parts[2]) === Number(secId) && parts[3] === q) {
          existingSchedSet.delete(sKey);
        }
      }
    }

    // In-memory conflict checker index (O(1) lookups, zero DB round-trips in loop)
    const teacherDaySlots = new Map();
    const sectionDaySlots = new Map();

    function addSlotToMemory(schedId, tId, secId, subId, d, sTime, eTime, q, tName, secName, subName) {
      const sMin = toMinutes(sTime);
      const eMin = toMinutes(eTime);
      const slotObj = {
        schedId,
        tId,
        secId,
        subId,
        quarter: q,
        startTime: sTime,
        endTime: eTime,
        sMin,
        eMin,
        teacherName: tName,
        sectionName: secName,
        subjectName: subName,
      };

      const tKey = `${tId}_${d}`;
      if (!teacherDaySlots.has(tKey)) teacherDaySlots.set(tKey, []);
      teacherDaySlots.get(tKey).push(slotObj);

      const secKey = `${secId}_${d}`;
      if (!sectionDaySlots.has(secKey)) sectionDaySlots.set(secKey, []);
      sectionDaySlots.get(secKey).push(slotObj);
      return slotObj;
    }

    existingSchedules.forEach((s) => {
      addSlotToMemory(
        s.id,
        s.teacher_id,
        s.section_id,
        s.subject_id,
        s.day_of_week,
        String(s.start_time),
        String(s.end_time),
        s.quarter,
        s.teacher_name,
        s.section_name,
        s.subject_name
      );
      const subObj = subjectById.get(Number(s.subject_id)) || {
        id: s.subject_id,
        name: s.subject_name,
        code: s.subject_code,
        classification: s.subject_classification,
      };
      registerSectionTermSubject(s.section_id, s.quarter, subObj);
    });

    function findSlotConflicts(tId, secId, d, sTime, eTime, q) {
      const sMin = toMinutes(sTime);
      const eMin = toMinutes(eTime);
      const list = [];

      const tKey = `${tId}_${d}`;
      const tSlots = teacherDaySlots.get(tKey);
      if (tSlots) {
        for (const slot of tSlots) {
          const termsOverlap = (slot.quarter === 'All Terms' || q === 'All Terms' || slot.quarter === q);
          if (termsOverlap && !(slot.eMin <= sMin || slot.sMin >= eMin)) {
            list.push({ type: 'teacher', slot });
          }
        }
      }

      const secKey = `${secId}_${d}`;
      const secSlots = sectionDaySlots.get(secKey);
      if (secSlots) {
        for (const slot of secSlots) {
          const termsOverlap = (slot.quarter === 'All Terms' || q === 'All Terms' || slot.quarter === q);
          if (termsOverlap && !(slot.eMin <= sMin || slot.sMin >= eMin)) {
            list.push({ type: 'section', slot });
          }
        }
      }

      return list;
    }

    function cleanTeacherString(raw) {
      if (!raw) return '';
      let s = String(raw).replace(/\s+/g, ' ').trim();
      // Remove common prefix titles and honorifics
      s = s.replace(/\b(Mr\.?|Mrs\.?|Ms\.?|Miss|Dr\.?|Doctor|Engr\.?|Prof\.?|Atty\.?|Rev\.?)\b/gi, ' ');
      // Remove professional ranks/titles
      s = s.replace(/\b(LSB\s+Teacher|Special\s+Science\s+Teacher(?:\s+[I|V|X\d]+)?|Master\s+Teacher(?:\s+[I|V|X\d]+)?|Teacher(?:\s+[I|V|X\d]+)?)\b/gi, ' ');
      s = s.replace(/\b(T-?I{1,3}|MT-?I{1,3}|SST-?I{1,3}|Faculty|Adviser|Instructor)\b/gi, ' ');
      // Remove parenthetical details e.g. (Adviser)
      s = s.replace(/\([^\)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ');
      return s.replace(/\s+/g, ' ').trim();
    }

    const teacherMap = new Map();
    teachers.forEach((t) => {
      const fName = String(t.first_name || '').trim();
      const lName = String(t.last_name || '').trim();
      const full1 = `${fName} ${lName}`.toLowerCase().replace(/\s+/g, ' ').trim();
      const full2 = `${lName}, ${fName}`.toLowerCase().replace(/\s+/g, ' ').trim();
      const full3 = `${lName} ${fName}`.toLowerCase().replace(/\s+/g, ' ').trim();
      if (full1) teacherMap.set(full1, t);
      if (full2) teacherMap.set(full2, t);
      if (full3) teacherMap.set(full3, t);
      if (t.id_number) teacherMap.set(String(t.id_number).toLowerCase().trim(), t);

      const noPunct1 = full1.replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
      const noPunct2 = full2.replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
      if (noPunct1) teacherMap.set(noPunct1, t);
      if (noPunct2) teacherMap.set(noPunct2, t);
    });

    const sectionMap = new Map();
    const sectionNameCounts = new Map();
    sections.forEach((s) => {
      const nm = `${s.name}`.toLowerCase().replace(/\s+/g, ' ').trim();
      sectionNameCounts.set(nm, (sectionNameCounts.get(nm) || 0) + 1);
    });
    sections.forEach((s) => {
      const nm = `${s.name}`.toLowerCase().replace(/\s+/g, ' ').trim();
      const keyFull = `${s.strand_code} ${s.grade_level} - ${s.name}`.toLowerCase().replace(/\s+/g, ' ').trim();
      const keyGradeName = `${s.grade_level}::${nm}`;
      const keyStrandGradeName = `${String(s.strand_code || '').toLowerCase()}::${s.grade_level}::${nm}`;
      sectionMap.set(keyFull, s);
      sectionMap.set(keyGradeName, s);
      sectionMap.set(keyStrandGradeName, s);
      // Only map by bare section name when it is unique across Grade 11 and Grade 12
      if (sectionNameCounts.get(nm) === 1) {
        sectionMap.set(nm, s);
      }
    });

    function resolveRegisteredTeacher(teacherRawName, sheetName) {
      const cleanedRaw = cleanTeacherString(teacherRawName);
      const cleanedSheet = cleanTeacherString(sheetName);
      const targetName = cleanedRaw || cleanedSheet || '';

      const targetLower = targetName.toLowerCase().trim();
      const targetNoPunct = targetLower.replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

      if (!targetLower) return null;
      if (teacherMap.has(targetLower)) return teacherMap.get(targetLower);
      if (teacherMap.has(targetNoPunct)) return teacherMap.get(targetNoPunct);

      // Check last_name & first_name matching against existing registered teachers
      for (const t of teachers) {
        const tLast = (t.last_name || '').toLowerCase().trim();
        const tFirst = (t.first_name || '').toLowerCase().trim();
        const tFirstRoot = tFirst.split(' ')[0];

        if (tLast && (targetLower.includes(tLast) || targetNoPunct.includes(tLast))) {
          if (targetLower.includes(tFirst) || (tFirstRoot && targetLower.includes(tFirstRoot))) {
            teacherMap.set(targetLower, t);
            return t;
          }
        }
      }

      return null;
    }

    async function getOrCreateSection(sectionRaw) {
      let str = String(sectionRaw || '').replace(/\s+/g, ' ').trim();
      if (!str) return null;

      // Only split on '&' if it joins two distinct strand/grade section expressions (e.g. "STEM 11 - A & STEM 11 - B"),
      // NOT when '&' is part of a section name like "Arts & Social Sciences 1" or "A&SS 1".
      if (/\s*&\s*(?:[A-Z]{2,}\s*\d{2})\b/i.test(str)) {
        str = str.split(/\s*&\s*(?=[A-Z]{2,}\s*\d{2}\b)/i)[0].trim();
      }

      const key = str.toLowerCase();
      if (sectionMap.has(key)) return sectionMap.get(key);

      const m = str.match(/^([A-Z&]+)?\s*(\d{2})?\s*[-–]?\s*(.+)$/i);
      let strandCode = m && m[1] ? m[1].toUpperCase() : '';
      const parsedGrade = m && m[2] ? parseInt(m[2], 10) : null;
      let grade = parsedGrade || 11;
      let secName = m && m[3] ? m[3].trim() : str;

      if (secName.toLowerCase().includes('buisness')) secName = secName.replace(/buisness/i, 'Business');
      if (secName.toLowerCase().includes('criminilogy')) secName = secName.replace(/criminilogy/i, 'Criminology');
      if (secName.toLowerCase() === 'a&ss 1') secName = 'Arts & Social Sciences 1';
      if (secName.toLowerCase() === 'a&ss 2') secName = 'Arts & Social Sciences 2';

      const normSecName = secName.toLowerCase().replace(/\s+/g, ' ').trim();
      const strandGradeKey = strandCode ? `${strandCode.toLowerCase()}::${grade}::${normSecName}` : '';
      const gradeNameKey = `${grade}::${normSecName}`;

      if (strandGradeKey && sectionMap.has(strandGradeKey)) {
        return sectionMap.get(strandGradeKey);
      }
      if (parsedGrade && sectionMap.has(gradeNameKey)) {
        return sectionMap.get(gradeNameKey);
      }

      // Search loaded sections with strict grade_level + optional strand match
      const matchedExisting = sections.find((s) => {
        const nameMatch = s.name.toLowerCase().trim() === normSecName;
        const gradeMatch = !parsedGrade || Number(s.grade_level) === parsedGrade;
        const strandMatch = !strandCode || String(s.strand_code || '').toUpperCase() === strandCode;
        return nameMatch && gradeMatch && strandMatch;
      });
      if (matchedExisting) {
        sectionMap.set(key, matchedExisting);
        return matchedExisting;
      }

      let targetStrand = strands.find((st) => st.code.toUpperCase() === strandCode);
      if (!targetStrand) {
        if (str.toUpperCase().includes('ALS')) targetStrand = strands.find((st) => st.code === 'ALS' || st.code === 'TVL') || strands[0];
        else if (str.toUpperCase().includes('HUMANITIES') || str.toUpperCase().includes('ARTS')) targetStrand = strands.find((st) => st.code === 'ASSH') || strands[0];
        else targetStrand = strands[0];
      }

      // Check existing in DB by name + grade_level (+ strand_id) before insert
      const [existingSec] = await pool.query(
        'SELECT sec.id, sec.name, sec.grade_level, sec.strand_id, st.code AS strand_code FROM sections sec JOIN strands st ON st.id = sec.strand_id WHERE LOWER(TRIM(sec.name)) = LOWER(?) AND sec.grade_level = ? LIMIT 1',
        [secName, grade]
      );
      if (existingSec.length > 0) {
        const found = existingSec[0];
        sectionMap.set(key, found);
        sectionMap.set(`${found.grade_level}::${found.name.toLowerCase().trim()}`, found);
        return found;
      }

      const [res] = await pool.query(
        'INSERT INTO sections (strand_id, grade_level, name) VALUES (?, ?, ?)',
        [targetStrand.id, grade, secName]
      );

      const newSec = {
        id: res.insertId,
        name: secName,
        grade_level: grade,
        strand_id: targetStrand.id,
        strand_code: targetStrand.code,
        isNew: true,
      };

      sections.push(newSec);
      sectionMap.set(key, newSec);
      sectionMap.set(`${grade}::${normSecName}`, newSec);
      sectionMap.set(`${targetStrand.code} ${grade} - ${secName}`.toLowerCase(), newSec);
      return newSec;
    }

    function resolveSubject(raw, targetSection, targetTerm) {
      const { subject } = resolveStrictSubjectFromCatalog(raw, subjects, targetSection, targetTerm);
      return subject;
    }

    const schedulesToInsert = [];
    const schedulesToReassign = [];
    let newSectionsCount = 0;

    for (let sIdx = 0; sIdx < workbook.SheetNames.length; sIdx++) {
      const sheetName = workbook.SheetNames[sIdx];
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) continue;

      const teacherHeader = String((sheet['A14'] || {}).v || sheetName).trim();
      const lowerSheet = sheetName.toLowerCase().trim();
      const lowerHeader = teacherHeader.toLowerCase().trim();

      // Skip non-teacher helper sheets (e.g. Instructions, Blank Template, Reference Guides, Summary)
      const isHelperSheet = (
        lowerSheet.includes('instruction') ||
        lowerSheet.includes('guide') ||
        lowerSheet.includes('blank') ||
        lowerSheet.includes('reference') ||
        lowerSheet.includes('section') ||
        lowerSheet.includes('subject') ||
        lowerSheet.includes('summary') ||
        lowerSheet.includes('cover') ||
        lowerSheet.includes('overview') ||
        lowerSheet.includes('matrix') ||
        lowerSheet.includes('master') ||
        lowerSheet.includes('room') ||
        lowerSheet.includes('template') ||
        lowerSheet.includes('note') ||
        lowerHeader.includes('[teacher') ||
        lowerHeader.includes('teacher full name') ||
        lowerHeader.includes('instructions') ||
        lowerHeader.includes('summary') ||
        lowerHeader === 'teacher' ||
        lowerHeader === 'name' ||
        lowerHeader === ''
      );

      if (isHelperSheet) {
        sheetResults.push({
          row: sIdx + 1,
          name: sheetName,
          status: 'skipped',
          createdCount: 0,
          reassignedCount: 0,
          unchangedCount: 0,
          warningCount: 0,
          message: `Auxiliary / non-schedule sheet skipped (${sheetName})`,
          changes: [],
          warnings: [`Sheet "${sheetName}" was recognized as a guide/summary/auxiliary sheet and skipped automatically.`],
        });
        continue;
      }

      try {
        const explicitTerm = req.body.targetTerm || req.query.targetTerm;
        let term;
        if (explicitTerm && explicitTerm !== 'auto') {
          term = parseTerm(explicitTerm, systemActiveTerm || '2nd Term');
        } else {
          const a13Val = (sheet['A13'] || {}).v;
          const a12Val = (sheet['A12'] || {}).v;
          const fileName = (req.file && req.file.originalname) || '';

          if (a13Val && String(a13Val).trim()) {
            term = parseTerm(a13Val, systemActiveTerm || '2nd Term');
          } else if (a12Val && String(a12Val).trim() && (String(a12Val).includes('Term') || String(a12Val).includes('Sem'))) {
            term = parseTerm(a12Val, systemActiveTerm || '2nd Term');
          } else if (fileName) {
            term = parseTerm(fileName, systemActiveTerm || '2nd Term');
          } else {
            term = systemActiveTerm || '2nd Term';
          }
        }

        const teacher = resolveRegisteredTeacher(teacherHeader, sheetName);
        if (!teacher) {
          sheetResults.push({
            row: sIdx + 1,
            name: teacherHeader || sheetName,
            sheetName,
            status: 'error',
            createdCount: 0,
            reassignedCount: 0,
            unchangedCount: 0,
            warningCount: 1,
            message: `Teacher "${teacherHeader}" is not registered in the system. Please create their account under User Management first.`,
            changes: [],
            warnings: [
              `Unregistered teacher "${teacherHeader}" on sheet "${sheetName}". Sheet skipped — auto-registration of teacher accounts is disabled.`,
            ],
          });
          continue;
        }

        let footerRow = 40;
        for (let r = 17; r <= 50; r++) {
          const val = String((sheet['A' + r] || {}).v || '').toLowerCase();
          if (val.includes('prepared by') || val.includes('reference:')) {
            footerRow = r;
            break;
          }
        }

        const timeSlots = [];
        for (let r = 17; r < footerRow; r++) {
          const aVal = (sheet['A' + r] || {}).v;
          if (!aVal) continue;
          const t = parseTimeRangeBlock(aVal);
          if (t) {
            timeSlots.push({ row: r, startTime: t.startTime, endTime: t.endTime });
          }
        }

        if (timeSlots.length === 0) {
          sheetResults.push({
            row: sIdx + 1,
            name: `${teacher.first_name} ${teacher.last_name}`,
            status: 'warning',
            createdCount: 0,
            reassignedCount: 0,
            unchangedCount: 0,
            warningCount: 1,
            message: 'No time blocks found in column A (Rows 17–40). Please check the sheet time layout.',
            changes: [],
            warnings: [`Sheet "${sheetName}": Could not detect time blocks (e.g. "07:00 AM - 08:00 AM") in column A.`],
          });
          continue;
        }

        function getTimeAtRow(rowNum) {
          for (let i = timeSlots.length - 1; i >= 0; i--) {
            if (timeSlots[i].row <= rowNum) return timeSlots[i];
          }
          return timeSlots[0] || null;
        }

        const dayCols = [
          { col: 'B', day: 'Monday' },
          { col: 'C', day: 'Tuesday' },
          { col: 'D', day: 'Wednesday' },
          { col: 'E', day: 'Thursday' },
          { col: 'F', day: 'Friday' },
        ];

        let sheetCreated = 0;
        let sheetReassigned = 0;
        let sheetUnchanged = 0;
        const sheetChanges = [];
        const sheetWarnings = [];

        for (const { col, day } of dayCols) {
          let r = 17;
          while (r < footerRow) {
            const cellVal = String((sheet[col + r] || {}).v || '').trim();
            if (!cellVal) {
              r++;
              continue;
            }

            const lower = cellVal.toLowerCase();
            if (lower.includes('flag ceremony') || lower.includes('break') || lower.includes('ground improvement')) {
              r++;
              continue;
            }

            let subjectName = cellVal;
            let sectionName = '';
            let slotTime = null;

            if (cellVal.includes('(') || /\d:\d/.test(cellVal)) {
              const inlineTime = parseTimeRangeBlock(cellVal);
              slotTime = inlineTime || getTimeAtRow(r);

              const cleanText = cellVal
                .replace(/\(?\d{1,2}:\d{2}\s*(?:am|pm)?\s*[-–:]\s*\d{1,2}:\d{2}\s*(?:am|pm)?\)?/gi, '')
                .replace(/\(?\d+\s*(?:minutes|mins|min)\.?\)?/gi, '')
                .replace(/\s+/g, ' ')
                .trim();

              const m = cleanText.match(/^(.+?)\s+([A-Z&]{2,}\s*\d{2}\s*[-–].+|ALS\s*\d{2}.*)$/i);
              if (m) {
                subjectName = m[1].trim();
                sectionName = m[2].trim();
              } else {
                subjectName = cleanText;
                sectionName = String((sheet[col + (r + 1)] || {}).v || '').trim();
              }
              r++;
            } else {
              let endRow = r + 1;
              for (let nextR = r + 1; nextR < Math.min(footerRow, r + 5); nextR++) {
                const nextVal = String((sheet[col + nextR] || {}).v || '').trim();
                if (nextVal) {
                  const nl = nextVal.toLowerCase();
                  if (!nl.includes('break') && !nl.includes('ground improvement')) {
                    sectionName = nextVal;
                    endRow = nextR;
                  }
                  break;
                }
              }

              const startTimeSlot = getTimeAtRow(r);
              const endTimeSlot = getTimeAtRow(endRow) || startTimeSlot;
              if (startTimeSlot && endTimeSlot) {
                slotTime = { startTime: startTimeSlot.startTime, endTime: endTimeSlot.endTime };
              }
              r = Math.max(r + 1, endRow + 1);
            }

            if (!slotTime || !slotTime.startTime || !slotTime.endTime) {
              sheetWarnings.push(`Unrecognized or missing time slot on ${day} row ${r}. Skipped.`);
              continue;
            }

            const timeFmt = `${formatTime12(slotTime.startTime)} – ${formatTime12(slotTime.endTime)}`;

            const section = await getOrCreateSection(sectionName);
            if (!section) {
              sheetWarnings.push(`Section "${sectionName}" for "${subjectName}" on ${day} (${timeFmt}) could not be resolved. Skipped.`);
              continue;
            }
            if (section.isNew) newSectionsCount++;

            const subject = resolveSubject(subjectName, section, term);
            if (!subject) {
              sheetWarnings.push(`Subject "${subjectName}" on ${day} (${timeFmt}) is not registered in Admin Subject Management. Add it first before importing. Skipped.`);
              continue;
            }

            const secCompat = validateSubjectForSection(subject, section, term);
            if (!secCompat.valid) {
              sheetWarnings.push(`${secCompat.reason} (${day} ${timeFmt}) Skipped.`);
              continue;
            }

            if (replaceTermSchedules) {
              clearExistingSectionTermInMemory(section.id, term);
            }

            const schedKey = `${teacher.id}_${subject.id}_${section.id}_${term}_${day}_${slotTime.startTime}_${slotTime.endTime}`;
            if (existingSchedSet.has(schedKey)) {
              sheetUnchanged++;
              continue;
            }

            const subjectRule = checkSectionSubjectRules(section.id, term, subject, section);
            if (!subjectRule.ok) {
              sheetWarnings.push(`${subjectRule.reason} (${day} ${timeFmt})`);
              continue;
            }

            const conflicts = findSlotConflicts(teacher.id, section.id, day, slotTime.startTime, slotTime.endTime, term);
            const secConflict = conflicts.find((c) => c.type === 'section');
            const teacherConflict = conflicts.find((c) => c.type === 'teacher');

            if (secConflict) {
              const prev = secConflict.slot;
              if (prev.tId !== teacher.id) {
                if (overrideExisting) {
                  if (prev.schedId) {
                    schedulesToReassign.push({
                      schedId: prev.schedId,
                      newTeacherId: teacher.id,
                      newSubjectId: subject.id,
                      term,
                      day,
                      startTime: slotTime.startTime,
                      endTime: slotTime.endTime,
                    });
                  } else {
                    // Staged earlier in this same import batch
                    const stagedIdx = schedulesToInsert.findIndex(
                      (si) => si[2] === section.id && si[4] === day && si[5] === slotTime.startTime && si[6] === slotTime.endTime
                    );
                    if (stagedIdx >= 0) {
                      schedulesToInsert[stagedIdx][0] = teacher.id;
                      schedulesToInsert[stagedIdx][1] = subject.id;
                    }
                  }

                  prev.tId = teacher.id;
                  prev.subId = subject.id;
                  const prevName = prev.teacherName || 'previous teacher';
                  prev.teacherName = `${teacher.first_name} ${teacher.last_name}`;
                  prev.subjectName = subject.name;
                  registerSectionTermSubject(section.id, term, subject);

                  sheetChanges.push(`Reassigned: ${subject.name} | ${section.name} (${day} ${timeFmt}) from ${prevName} to ${teacher.first_name} ${teacher.last_name}`);
                  sheetReassigned++;
                  continue;
                } else {
                  sheetWarnings.push(`Section Conflict on ${day} (${timeFmt}): ${section.name} is already assigned to ${prev.teacherName || 'another teacher'}. Skipped.`);
                  continue;
                }
              } else {
                // Same teacher, different subject/time overlap
                if (overrideExisting && prev.schedId) {
                  schedulesToReassign.push({
                    schedId: prev.schedId,
                    newTeacherId: teacher.id,
                    newSubjectId: subject.id,
                    term,
                    day,
                    startTime: slotTime.startTime,
                    endTime: slotTime.endTime,
                  });
                  const prevSubName = prev.subjectName || 'previous subject';
                  prev.subId = subject.id;
                  prev.subjectName = subject.name;
                  registerSectionTermSubject(section.id, term, subject);
                  sheetChanges.push(`Updated Subject: ${section.name} (${day} ${timeFmt}) updated from ${prevSubName} to ${subject.name}`);
                  sheetReassigned++;
                  continue;
                }
              }
            }

            if (teacherConflict) {
              const prev = teacherConflict.slot;
              sheetWarnings.push(`Teacher Double-Booking on ${day} (${timeFmt}): ${teacher.first_name} ${teacher.last_name} is already scheduled with ${prev.sectionName || 'another section'}. Skipped.`);
              continue;
            }

            // No conflict: create new schedule
            addSlotToMemory(
              null,
              teacher.id,
              section.id,
              subject.id,
              day,
              slotTime.startTime,
              slotTime.endTime,
              term,
              `${teacher.first_name} ${teacher.last_name}`,
              section.name,
              subject.name
            );
            existingSchedSet.add(schedKey);
            registerSectionTermSubject(section.id, term, subject);
            schedulesToInsert.push([
              teacher.id,
              subject.id,
              section.id,
              term,
              day,
              slotTime.startTime,
              slotTime.endTime,
            ]);
            sheetCreated++;
          }
        }

        let status = 'unchanged';
        if (sheetCreated > 0 || sheetReassigned > 0) {
          status = sheetWarnings.length > 0 ? 'partial' : (sheetReassigned > 0 && sheetCreated === 0 ? 'reassigned' : 'created');
        } else if (sheetWarnings.length > 0) {
          status = 'warning';
        } else if (sheetUnchanged > 0) {
          status = 'unchanged';
        } else {
          status = 'warning';
        }

        const summaryParts = [];
        if (sheetCreated > 0) summaryParts.push(`${sheetCreated} scheduled`);
        if (sheetReassigned > 0) summaryParts.push(`${sheetReassigned} reassigned/updated`);
        if (sheetUnchanged > 0) summaryParts.push(`${sheetUnchanged} up to date`);
        if (sheetWarnings.length > 0) summaryParts.push(`${sheetWarnings.length} warning(s)`);

        sheetResults.push({
          row: sIdx + 1,
          name: `${teacher.first_name} ${teacher.last_name}`,
          sheetName,
          status,
          createdCount: sheetCreated,
          reassignedCount: sheetReassigned,
          unchangedCount: sheetUnchanged,
          warningCount: sheetWarnings.length,
          message: summaryParts.join(', ') || 'No class entries in this sheet',
          changes: sheetChanges,
          warnings: sheetWarnings,
        });
      } catch (sheetErr) {
        console.error(`Error processing sheet "${sheetName}":`, sheetErr);
        sheetResults.push({
          row: sIdx + 1,
          name: sheetName,
          sheetName,
          status: 'error',
          createdCount: 0,
          reassignedCount: 0,
          unchangedCount: 0,
          warningCount: 1,
          message: `Sheet processing issue: ${sheetErr.message}`,
          changes: [],
          warnings: [`Sheet "${sheetName}" could not be completed: ${sheetErr.message}`],
        });
      }
    }

    // If replaceTermSchedules is enabled and we have valid entries, clear old schedules for touched (section, term) pairs first
    if (replaceTermSchedules && sectionTermsToDelete.length > 0 && schedulesToInsert.length > 0) {
      for (const pair of sectionTermsToDelete) {
        await pool.query(
          'DELETE FROM schedules WHERE section_id = ? AND quarter = ?',
          [pair.sectionId, pair.quarter]
        );
      }
    }

    // Execute DB reassignments
    for (const r of schedulesToReassign) {
      await pool.query(
        'UPDATE schedules SET teacher_id = ?, subject_id = ?, quarter = ? WHERE id = ?',
        [r.newTeacherId, r.newSubjectId, r.term, r.schedId]
      );
    }

    // Batch insert schedules in chunks of 50
    const chunkSize = 50;
    for (let i = 0; i < schedulesToInsert.length; i += chunkSize) {
      const chunk = schedulesToInsert.slice(i, i + chunkSize);
      await pool.query(
        'INSERT INTO schedules (teacher_id, subject_id, section_id, quarter, day_of_week, start_time, end_time) VALUES ?',
        [chunk]
      );
    }

    const totalCreated = schedulesToInsert.length;
    const totalReassigned = schedulesToReassign.length;
    const totalWarnings = sheetResults.reduce((acc, r) => acc + (r.warningCount || 0), 0);
    const totalUnchanged = sheetResults.reduce((acc, r) => acc + (r.unchangedCount || 0), 0);
    const totalSkipped = sheetResults.filter((r) => r.status === 'skipped').length;
    const totalErrors = sheetResults.filter((r) => r.status === 'error').length;

    let overallStatus = 'success';
    if (totalErrors > 0 && totalCreated === 0 && totalReassigned === 0) {
      overallStatus = 'error';
    } else if (totalErrors > 0 || totalWarnings > 0) {
      overallStatus = 'warning';
    }

    const summaryMessage = overallStatus === 'error'
      ? `TSHS Timetable Import Failed: ${totalErrors} sheet(s) could not be imported (check unregistered teachers or sheet formatting).`
      : `TSHS Timetable Import Complete: ${totalCreated} scheduled, ${totalReassigned} overridden/reassigned across ${workbook.SheetNames.length} sheet(s).${totalErrors > 0 ? ` (${totalErrors} sheet(s) rejected)` : ''}`;

    return res.json({
      success: overallStatus !== 'error',
      overallStatus,
      message: summaryMessage,
      totalEntriesCreated: totalCreated,
      totalEntriesReassigned: totalReassigned,
      totalEntriesUnchanged: totalUnchanged,
      totalWarnings,
      totalSkipped,
      totalErrors,
      totalSheets: workbook.SheetNames.length,
      newTeachersRegistered: 0,
      newSectionsCreated: newSectionsCount,
      results: sheetResults,
    });
  } catch (err) {
    console.error('importTshsTeacherProgramGrid error:', err);
    let friendlyMessage = 'Could not process TSHS schedule workbook.';
    let suggestion = 'Please check that the file is not corrupted and follows the official TSHS timetable format.';

    if (err.message && err.message.includes('Duplicate entry')) {
      friendlyMessage = 'A user account conflict occurred while registering a teacher: ' + err.message;
      suggestion = 'Verify teacher names under User Management or check for duplicate ID numbers.';
    }

    return res.status(500).json({
      success: false,
      message: friendlyMessage,
      errorDetails: {
        title: 'Schedule Import Encountered An Issue',
        reason: err.message,
        suggestion,
      },
      results: sheetResults,
    });
  }
}

/**
 * Bulk imports schedules from standard tabular format (Columns: Teacher, Subject, Strand, Section, Day, Start, End).
 */
async function importTabularSchedules(workbook, req, res) {
  let rows;
  try {
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
  } catch (err) {
    return res.status(400).json({ success: false, message: 'Could not read file. Ensure it is a valid .xlsx, .xls, or .csv file.' });
  }

  if (!rows.length) {
    return res.status(400).json({ success: false, message: 'The uploaded file has no data rows.' });
  }

  function getRaw(row, ...names) {
    const keys = Object.keys(row);
    for (const name of names) {
      const targetNorm = name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const key = keys.find((k) => {
        const kTrim = k.trim().toLowerCase();
        if (kTrim === name.toLowerCase()) return true;
        return kTrim.replace(/[^a-z0-9]/g, '') === targetNorm;
      });
      if (key && row[key] !== null && row[key] !== undefined && String(row[key]).trim() !== '') {
        return row[key];
      }
    }
    return '';
  }

  function getStr(row, ...names) {
    const val = getRaw(row, ...names);
    return val !== null && val !== undefined ? String(val).trim() : '';
  }

  const overrideExisting = req.overrideExisting === true;
  const replaceTermSchedules = req.replaceTermSchedules === true;
  const { currentTerm: systemActiveTerm } = await getActiveTermConfig();
  const explicitTerm = req.body.targetTerm || req.query.targetTerm;

  const [catalogSubjects] = await pool.query(
    'SELECT id, name, code, classification, strand, grade_level, quarter FROM subjects'
  );
  const catalogById = new Map(catalogSubjects.map((sub) => [Number(sub.id), sub]));

  const [existingSchedules] = await pool.query(`
    SELECT s.id, s.teacher_id, s.section_id, s.subject_id, s.quarter, s.day_of_week, s.start_time, s.end_time,
           CONCAT(u.first_name, ' ', u.last_name) AS teacher_name,
           sec.name AS section_name,
           sub.name AS subject_name,
           sub.code AS subject_code,
           sub.classification AS subject_classification
    FROM schedules s
    JOIN users u ON u.id = s.teacher_id
    JOIN sections sec ON sec.id = s.section_id
    JOIN subjects sub ON sub.id = s.subject_id
  `);

  const sectionTermSubjects = new Map();
  const clearedSectionTerms = new Set();

  function registerTabSecTermSubject(secId, q, sub) {
    if (!sub) return;
    const key = `${secId}::${q}`;
    if (!sectionTermSubjects.has(key)) sectionTermSubjects.set(key, new Map());
    sectionTermSubjects.get(key).set(Number(sub.id), {
      id: Number(sub.id),
      name: sub.name,
      code: sub.code || '',
      nonGraded: isNonGradedSubject(sub),
    });
  }

  function checkTabSectionSubjectRules(secId, q, subject, sectionObj) {
    const merged = new Map();
    for (const [key, subMap] of sectionTermSubjects.entries()) {
      const [kSec, kTerm] = key.split('::');
      if (Number(kSec) !== Number(secId)) continue;
      if (!(kTerm === 'All Terms' || q === 'All Terms' || kTerm === q)) continue;
      for (const [sid, meta] of subMap.entries()) {
        if (!merged.has(sid)) merged.set(sid, meta);
      }
    }
    if (merged.has(Number(subject.id))) return { ok: true };
    for (const ex of merged.values()) {
      if (areSubjectsSimilar(ex.name, subject.name).similar) {
        return {
          ok: false,
          reason: `Similar subject "${ex.name}" (${ex.code}) is already scheduled for ${sectionObj.name} in ${q}. Skipped duplicate "${subject.name}".`,
        };
      }
    }
    if (!isNonGradedSubject(subject)) {
      const academicCount = Array.from(merged.values()).filter((x) => !x.nonGraded).length;
      if (academicCount >= MAX_ACADEMIC_SUBJECTS_PER_TERM) {
        return {
          ok: false,
          reason: `Subject limit reached (${MAX_ACADEMIC_SUBJECTS_PER_TERM} graded academic subjects max per term) for ${sectionObj.name} (${q}). Skipped "${subject.name}".`,
        };
      }
    }
    return { ok: true };
  }

  async function clearTabSectionTermIfNeeded(secId, q) {
    const key = `${secId}::${q}`;
    if (clearedSectionTerms.has(key)) return;
    clearedSectionTerms.add(key);
    await pool.query('DELETE FROM schedules WHERE section_id = ? AND quarter = ?', [secId, q]);
    sectionTermSubjects.delete(key);
    for (const [k, arr] of teacherDaySlots.entries()) {
      teacherDaySlots.set(k, arr.filter((sl) => !(Number(sl.secId) === Number(secId) && sl.quarter === q && sl.schedId != null)));
    }
    for (const [k, arr] of sectionDaySlots.entries()) {
      sectionDaySlots.set(k, arr.filter((sl) => !(Number(sl.secId) === Number(secId) && sl.quarter === q && sl.schedId != null)));
    }
  }

  const teacherDaySlots = new Map();
  const sectionDaySlots = new Map();

  function addSlotToMemory(schedId, tId, secId, subId, d, sTime, eTime, q, tName, secName, subName) {
    const sMin = toMinutes(sTime);
    const eMin = toMinutes(eTime);
    const slotObj = {
      schedId,
      tId,
      secId,
      subId,
      quarter: q,
      startTime: sTime,
      endTime: eTime,
      sMin,
      eMin,
      teacherName: tName,
      sectionName: secName,
      subjectName: subName,
    };

    const tKey = `${tId}_${d}`;
    if (!teacherDaySlots.has(tKey)) teacherDaySlots.set(tKey, []);
    teacherDaySlots.get(tKey).push(slotObj);

    const secKey = `${secId}_${d}`;
    if (!sectionDaySlots.has(secKey)) sectionDaySlots.set(secKey, []);
    sectionDaySlots.get(secKey).push(slotObj);
    return slotObj;
  }

  existingSchedules.forEach((s) => {
    addSlotToMemory(
      s.id,
      s.teacher_id,
      s.section_id,
      s.subject_id,
      s.day_of_week,
      String(s.start_time),
      String(s.end_time),
      s.quarter,
      s.teacher_name,
      s.section_name,
      s.subject_name
    );
    const subObj = catalogById.get(Number(s.subject_id)) || {
      id: s.subject_id,
      name: s.subject_name,
      code: s.subject_code,
      classification: s.subject_classification,
    };
    registerTabSecTermSubject(s.section_id, s.quarter, subObj);
  });

  function checkSlotConflictFast(tId, secId, d, sTime, eTime, q) {
    const sMin = toMinutes(sTime);
    const eMin = toMinutes(eTime);

    const tKey = `${tId}_${d}`;
    const tSlots = teacherDaySlots.get(tKey);
    if (tSlots) {
      for (const slot of tSlots) {
        const termsOverlap = (slot.quarter === 'All Terms' || q === 'All Terms' || slot.quarter === q);
        if (termsOverlap && !(slot.eMin <= sMin || slot.sMin >= eMin)) {
          return {
            hasConflict: true,
            type: 'teacher',
            slot,
            message: `Teacher Double-Booking on ${d}: Already assigned to ${slot.sectionName || 'another class'} during ${formatTime12(slot.startTime)} – ${formatTime12(slot.endTime)}.`,
          };
        }
      }
    }

    const secKey = `${secId}_${d}`;
    const secSlots = sectionDaySlots.get(secKey);
    if (secSlots) {
      for (const slot of secSlots) {
        const termsOverlap = (slot.quarter === 'All Terms' || q === 'All Terms' || slot.quarter === q);
        if (termsOverlap && !(slot.eMin <= sMin || slot.sMin >= eMin)) {
          return {
            hasConflict: true,
            type: 'section',
            slot,
            message: `Section Conflict on ${d}: Section ${slot.sectionName || ''} is already assigned to ${slot.teacherName || 'another teacher'} during ${formatTime12(slot.startTime)} – ${formatTime12(slot.endTime)}.`,
          };
        }
      }
    }

    return { hasConflict: false };
  }

  const results = [];
  let totalEntriesCreated = 0;
  let totalEntriesReassigned = 0;
  let totalEntriesUnchanged = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + 2;

    const teacherInput = getStr(row, 'Teacher ID or Name', 'Teacher', 'Teacher ID', 'Instructor', 'Faculty');
    const subjectInput = getStr(row, 'Subject', 'Subject Name', 'Course', 'Subject Code');
    const strandCode = getStr(row, 'Cluster Code', 'Cluster', 'Strand Code', 'Strand', 'Track');
    const gradeLevel = getStr(row, 'Grade Level', 'Grade', 'Year');
    const sectionName = getStr(row, 'Section Name', 'Section');
    const termRaw = getStr(row, 'Academic Term', 'Term', 'Quarter', 'Semester');
    const daysRaw = getStr(row, 'Day of Week', 'Day', 'Days', 'Day(s)', 'Schedule Day');
    let startTimeRaw = getRaw(row, 'Start Time', 'Start', 'From', 'Time Start');
    let endTimeRaw = getRaw(row, 'End Time', 'End', 'To', 'Time End');

    if (typeof startTimeRaw === 'string' && (!endTimeRaw || String(endTimeRaw).trim() === '')) {
      const trimmed = startTimeRaw.trim();
      if (trimmed.includes('-') || trimmed.includes('–') || /\bto\b/i.test(trimmed)) {
        const parts = trimmed.split(/[-–]|\bto\b/i).map((s) => s.trim());
        if (parts.length >= 2) {
          startTimeRaw = parts[0];
          endTimeRaw = parts[1];
        }
      }
    }

    const rowLabel = `${teacherInput || 'Unknown'} - ${subjectInput || 'Unknown'} (${strandCode ? strandCode + ' ' : ''}${sectionName || ''})`.trim();

    if (!teacherInput || !subjectInput || !sectionName || !daysRaw || (!startTimeRaw && startTimeRaw !== 0) || (!endTimeRaw && endTimeRaw !== 0)) {
      results.push({
        row: rowNum,
        name: rowLabel,
        status: 'error',
        message: 'Missing required field(s). Teacher, Subject, Section, Day, Start Time, and End Time are all required.',
      });
      continue;
    }

    const cleanTeacher = teacherInput.replace(/\s+/g, ' ').trim();
    let [teachers] = await pool.query(
      "SELECT id, id_number, first_name, last_name FROM users WHERE role = 'teacher' AND (LOWER(TRIM(id_number)) = LOWER(?) OR LOWER(TRIM(CONCAT(first_name, ' ', last_name))) = LOWER(?))",
      [cleanTeacher, cleanTeacher]
    );
    if (!teachers.length) {
      [teachers] = await pool.query(
        "SELECT id, id_number, first_name, last_name FROM users WHERE role = 'teacher' AND (LOWER(TRIM(CONCAT(last_name, ', ', first_name))) = LOWER(?) OR LOWER(TRIM(CONCAT(last_name, ' ', first_name))) = LOWER(?))",
        [cleanTeacher, cleanTeacher]
      );
    }
    if (!teachers.length) {
      [teachers] = await pool.query(
        "SELECT id, id_number, first_name, last_name FROM users WHERE role = 'teacher' AND LOWER(TRIM(last_name)) = LOWER(?)",
        [cleanTeacher]
      );
    }
    if (!teachers.length) {
      results.push({
        row: rowNum,
        name: rowLabel,
        status: 'error',
        message: `Teacher "${teacherInput}" was not found in the system. Check spelling or ID number.`,
      });
      continue;
    }
    const teacher = teachers[0];

    let section = null;
    const cleanStrand = strandCode.replace(/\s+/g, ' ').trim();
    const cleanSection = sectionName.replace(/\s+/g, ' ').trim();
    const cleanGrade = gradeLevel ? String(gradeLevel).replace(/\D/g, '').trim() : '';

    if (cleanStrand) {
      const sql = `
        SELECT sec.id, sec.name, st.code AS strand_code, sec.grade_level
        FROM sections sec
        JOIN strands st ON st.id = sec.strand_id
        WHERE (LOWER(TRIM(st.code)) = LOWER(?) OR LOWER(TRIM(st.title)) = LOWER(?))
          AND LOWER(TRIM(sec.name)) = LOWER(?)
          ${cleanGrade ? 'AND sec.grade_level = ?' : ''}`;
      const params = cleanGrade
        ? [cleanStrand, cleanStrand, cleanSection, cleanGrade]
        : [cleanStrand, cleanStrand, cleanSection];
      const [[sec]] = await pool.query(sql, params);
      section = sec;
    }

    if (!section && cleanSection) {
      const [secs] = await pool.query(
        `SELECT sec.id, sec.name, st.code AS strand_code, sec.grade_level
         FROM sections sec
         JOIN strands st ON st.id = sec.strand_id
         WHERE LOWER(TRIM(sec.name)) = LOWER(?) ${cleanGrade ? 'AND sec.grade_level = ?' : ''}`,
        cleanGrade ? [cleanSection, cleanGrade] : [cleanSection]
      );
      if (secs.length === 1) {
        section = secs[0];
      } else if (secs.length > 1) {
        const matched = secs.filter((s) => s.strand_code.toLowerCase() === cleanStrand.toLowerCase());
        if (matched.length === 1) {
          section = matched[0];
        } else {
          results.push({
            row: rowNum,
            name: rowLabel,
            status: 'error',
            message: `Section "${sectionName}" exists in multiple strands/grades. Please specify the correct Strand Code and Grade Level.`,
          });
          continue;
        }
      }
    }

    if (!section) {
      results.push({
        row: rowNum,
        name: rowLabel,
        status: 'error',
        message: `Section "${strandCode ? strandCode + ' - ' : ''}${sectionName}" was not found. Please verify the section name, grade level, and cluster.`,
      });
      continue;
    }

    const term = (explicitTerm && explicitTerm !== 'auto')
      ? parseTerm(explicitTerm, systemActiveTerm || '2nd Term')
      : parseTerm(termRaw || (req.file && req.file.originalname), systemActiveTerm || '2nd Term');

    const cleanSubject = subjectInput.replace(/\s+/g, ' ').trim();
    const { subject } = resolveStrictSubjectFromCatalog(cleanSubject, catalogSubjects, section, term);
    if (!subject) {
      results.push({
        row: rowNum,
        name: rowLabel,
        status: 'error',
        message: `Subject "${subjectInput}" is not registered in Admin Subject Management. Add it first before importing.`,
      });
      continue;
    }

    const secCompat = validateSubjectForSection(subject, section, term);
    if (!secCompat.valid) {
      results.push({
        row: rowNum,
        name: rowLabel,
        status: 'error',
        message: secCompat.reason,
      });
      continue;
    }

    const startTime = parseTime(startTimeRaw);
    const endTime = parseTime(endTimeRaw);
    if (!startTime || !endTime) {
      results.push({
        row: rowNum,
        name: rowLabel,
        status: 'error',
        message: `Invalid time format ("${startTimeRaw}" - "${endTimeRaw}"). Use formats like 07:30 AM, 7:30 am, or 13:30.`,
      });
      continue;
    }

    if (startTime < SCHOOL_OPEN) {
      results.push({ row: rowNum, name: rowLabel, status: 'error', message: 'Schedule cannot start before 7:00 AM.' });
      continue;
    }
    if (endTime > SCHOOL_CLOSE) {
      results.push({ row: rowNum, name: rowLabel, status: 'error', message: 'Schedule cannot end after 3:30 PM.' });
      continue;
    }
    if (toMinutes(startTime) >= toMinutes(endTime)) {
      results.push({ row: rowNum, name: rowLabel, status: 'error', message: 'End time must be after start time.' });
      continue;
    }

    const days = parseDays(daysRaw);
    if (!days.length) {
      results.push({
        row: rowNum,
        name: rowLabel,
        status: 'error',
        message: `Unrecognized day(s): "${daysRaw}". Use Monday, Tuesday, Wednesday, Thursday, Friday, or MWF/TTH.`,
      });
      continue;
    }

    if (replaceTermSchedules) {
      await clearTabSectionTermIfNeeded(section.id, term);
    }

    const tabSubjectRule = checkTabSectionSubjectRules(section.id, term, subject, section);
    if (!tabSubjectRule.ok) {
      results.push({
        row: rowNum,
        name: rowLabel,
        status: 'error',
        message: tabSubjectRule.reason,
      });
      continue;
    }

    let rowCreatedCount = 0;
    let rowReassignedCount = 0;
    let rowUnchangedCount = 0;
    const rowErrors = [];
    const rowChanges = [];

    for (const day of days) {
      // Check if identical schedule already exists
      const [existingExact] = await pool.query(
        'SELECT id FROM schedules WHERE teacher_id = ? AND subject_id = ? AND section_id = ? AND quarter = ? AND day_of_week = ? AND start_time = ? AND end_time = ?',
        [teacher.id, subject.id, section.id, term, day, startTime, endTime]
      );
      if (existingExact.length > 0) {
        rowUnchangedCount++;
        totalEntriesUnchanged++;
        continue;
      }

      // Instant in-memory overlap check
      const conflict = checkSlotConflictFast(teacher.id, section.id, day, startTime, endTime, term);

      if (conflict.hasConflict) {
        if (conflict.type === 'section' && conflict.slot.tId !== teacher.id && overrideExisting) {
          if (conflict.slot.schedId) {
            await pool.query(
              'UPDATE schedules SET teacher_id = ?, subject_id = ?, quarter = ? WHERE id = ?',
              [teacher.id, subject.id, term, conflict.slot.schedId]
            );
          }
          const prevName = conflict.slot.teacherName || 'previous teacher';
          conflict.slot.tId = teacher.id;
          conflict.slot.subId = subject.id;
          conflict.slot.teacherName = `${teacher.first_name} ${teacher.last_name}`;
          conflict.slot.subjectName = subject.name;

          rowChanges.push(`Reassigned on ${day} (${formatTime12(startTime)}–${formatTime12(endTime)}) from ${prevName} to ${teacher.first_name} ${teacher.last_name}`);
          registerTabSecTermSubject(section.id, term, subject);
          rowReassignedCount++;
          totalEntriesReassigned++;
          continue;
        } else {
          rowErrors.push(conflict.message);
          continue;
        }
      }

      addSlotToMemory(
        null,
        teacher.id,
        section.id,
        subject.id,
        day,
        startTime,
        endTime,
        term,
        `${teacher.first_name} ${teacher.last_name}`,
        section.name,
        subject.name
      );

      await pool.query(
        'INSERT INTO schedules (teacher_id, subject_id, section_id, quarter, day_of_week, start_time, end_time) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [teacher.id, subject.id, section.id, term, day, startTime, endTime]
      );
      registerTabSecTermSubject(section.id, term, subject);
      rowCreatedCount++;
      totalEntriesCreated++;
    }

    if (rowCreatedCount > 0 || rowReassignedCount > 0) {
      const summaryMsg = [
        rowCreatedCount > 0 ? `${rowCreatedCount} created` : '',
        rowReassignedCount > 0 ? `${rowReassignedCount} reassigned` : '',
        rowUnchangedCount > 0 ? `${rowUnchangedCount} up to date` : '',
      ].filter(Boolean).join(', ');

      results.push({
        row: rowNum,
        name: `${teacher.first_name} ${teacher.last_name} • ${subject.name} • ${section.name}`,
        status: rowErrors.length > 0 ? 'partial' : (rowReassignedCount > 0 && rowCreatedCount === 0 ? 'reassigned' : 'created'),
        message: `${summaryMsg} for ${days.join(', ')} (${formatTime12(startTime)}–${formatTime12(endTime)}).`,
        changes: rowChanges,
        warnings: rowErrors,
      });
    } else if (rowUnchangedCount > 0 && rowErrors.length === 0) {
      results.push({
        row: rowNum,
        name: `${teacher.first_name} ${teacher.last_name} • ${subject.name} • ${section.name}`,
        status: 'unchanged',
        message: `Already up to date for ${days.join(', ')} (${formatTime12(startTime)}–${formatTime12(endTime)}).`,
        changes: [],
        warnings: [],
      });
    } else {
      results.push({
        row: rowNum,
        name: `${teacher.first_name} ${teacher.last_name} • ${subject.name} • ${section.name}`,
        status: 'error',
        message: rowErrors.join(' ') || 'Could not schedule class.',
        changes: [],
        warnings: rowErrors,
      });
    }
  }

  const successRows = results.filter((r) => r.status === 'created' || r.status === 'reassigned' || r.status === 'partial' || r.status === 'unchanged').length;
  return res.json({
    success: true,
    message: `${totalEntriesCreated} schedule entry(s) created, ${totalEntriesReassigned} reassigned/overridden across ${successRows} row(s).`,
    totalEntriesCreated,
    totalEntriesReassigned,
    totalEntriesUnchanged,
    results,
  });
}

/**
 * POST /api/schedules/bulk-import (multipart, field "importFile")
 * Auto-detects whether the uploaded file is an official TSHS Teacher Program workbook
 * or a standard tabular schedule spreadsheet.
 */
async function bulkImportSchedules(req, res) {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No file was uploaded.' });
  }

  const overrideExisting = (
    req.body.overrideExisting === 'true' ||
    req.body.overrideExisting === true ||
    req.body.overrideExisting === '1' ||
    req.query.overrideExisting === 'true' ||
    req.query.overrideExisting === '1'
  );
  const replaceTermSchedules = (
    req.body.replaceTermSchedules === 'true' ||
    req.body.replaceTermSchedules === true ||
    req.body.replaceTermSchedules === '1' ||
    req.query.replaceTermSchedules === 'true' ||
    req.query.replaceTermSchedules === '1'
  );
  req.overrideExisting = overrideExisting;
  req.replaceTermSchedules = replaceTermSchedules;

  let workbook;
  try {
    workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
  } catch (err) {
    return res.status(400).json({ success: false, message: 'Could not read file. Ensure it is a valid .xlsx, .xls, or .csv file.' });
  }

  if (!workbook || !workbook.SheetNames || !workbook.SheetNames.length) {
    return res.status(400).json({ success: false, message: 'The uploaded file contains no sheets.' });
  }

  // Smart Detection: TSHS Teacher Program layout vs Tabular layout
  if (isTshsTeacherProgramWorkbook(workbook)) {
    return await importTshsTeacherProgramGrid(workbook, req, res);
  } else {
    return await importTabularSchedules(workbook, req, res);
  }
}

module.exports = {
  listSchedules,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  getMySchedule,
  downloadScheduleTemplate,
  bulkImportSchedules,
};
