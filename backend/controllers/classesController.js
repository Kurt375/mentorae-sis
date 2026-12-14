const pool = require('../config/db');
const bcrypt = require('bcrypt');
const { teacherTeachesSection, teacherTeachesStudent, getAdviserIdForStudent, isTeacherAdviserOfStudent, teacherIsSectionAdviser } = require('../utils/authz');
const { getManilaDate } = require('../utils/dateUtils');
const {
  ensurePromotionLogsTable,
  getActiveSchoolYear,
  computeStudentGradeSummaries,
} = require('../utils/promotionLogs');

/**
 * GET /api/classes/roster?sectionId=
 * Powers the top student roster table on Class Management (id, name,
 * overall grade, attendance %, today's status, profilePictureUrl).
 */
async function getRosterOverview(req, res) {
  const { sectionId, subjectId } = req.query;
  if (!sectionId) {
    return res.status(400).json({ success: false, message: 'sectionId is required.' });
  }

  try {
    const today = getManilaDate();
    const parsedSubId = (subjectId && subjectId !== 'all' && !isNaN(parseInt(subjectId, 10))) ? parseInt(subjectId, 10) : null;
    const gradeSubquery = parsedSubId
      ? `(SELECT ROUND(AVG(average), 1) FROM grades WHERE student_id = u.id AND subject_id = ${parsedSubId})`
      : `(SELECT ROUND(AVG(average), 1) FROM grades WHERE student_id = u.id)`;

    // 1. Fetch roster for the requested section (or all handled sections)
    let rows;
    if (sectionId === 'all' || sectionId === 'ALL') {
      if (req.user.role === 'admin') {
        [rows] = await pool.query(
          `SELECT u.id, u.id_number, u.first_name, u.middle_initial, u.last_name, u.profile_picture_url, u.enrollment_status AS enrollmentStatus, sec.name AS sectionName,
                  ${gradeSubquery} AS grade,
                  (SELECT ROUND(100 * SUM(status IN ('present','late')) / COUNT(*)) FROM attendance_logs WHERE student_id = u.id) AS attendanceRate,
                  (SELECT status FROM attendance_logs WHERE student_id = u.id AND scan_date = ? ORDER BY id DESC LIMIT 1) AS todayStatus
           FROM users u
           LEFT JOIN sections sec ON sec.id = u.section_id
           WHERE u.role = 'student'
           ORDER BY u.last_name`,
          [today]
        );
      } else {
        [rows] = await pool.query(
          `SELECT DISTINCT u.id, u.id_number, u.first_name, u.middle_initial, u.last_name, u.profile_picture_url, u.enrollment_status AS enrollmentStatus, sec.name AS sectionName,
                  ${gradeSubquery} AS grade,
                  (SELECT ROUND(100 * SUM(status IN ('present','late')) / COUNT(*)) FROM attendance_logs WHERE student_id = u.id) AS attendanceRate,
                  (SELECT status FROM attendance_logs WHERE student_id = u.id AND scan_date = ? ORDER BY id DESC LIMIT 1) AS todayStatus
           FROM users u
           LEFT JOIN sections sec ON sec.id = u.section_id
           WHERE u.role = 'student'
             AND (u.section_id IN (SELECT section_id FROM schedules WHERE teacher_id = ?)
                  OR u.section_id IN (SELECT id FROM sections WHERE adviser_id = ? OR co_adviser_id = ?))
           ORDER BY u.last_name`,
          [today, req.user.id, req.user.id, req.user.id]
        );
      }
    } else {
      [rows] = await pool.query(
        `SELECT u.id, u.id_number, u.first_name, u.middle_initial, u.last_name, u.profile_picture_url, u.enrollment_status AS enrollmentStatus, sec.name AS sectionName,
                ${gradeSubquery} AS grade,
                (SELECT ROUND(100 * SUM(status IN ('present','late')) / COUNT(*)) FROM attendance_logs WHERE student_id = u.id) AS attendanceRate,
                (SELECT status FROM attendance_logs WHERE student_id = u.id AND scan_date = ? ORDER BY id DESC LIMIT 1) AS todayStatus
         FROM users u
         LEFT JOIN sections sec ON sec.id = u.section_id
         WHERE u.role = 'student' AND u.section_id = ?
         ORDER BY u.last_name`,
        [today, sectionId]
      );
    }

    const roster = rows.map((r) => ({
      id: r.id,
      idNumber: r.id_number,
      name: `${r.first_name} ${r.middle_initial ? r.middle_initial + ' ' : ''}${r.last_name}`,
      profilePictureUrl: r.profile_picture_url || null,
      sectionName: r.sectionName || null,
      enrollmentStatus: r.enrollmentStatus || 'enrolled',
      grade: r.grade,
      attendance: r.attendanceRate !== null ? `${r.attendanceRate}%` : '—',
      status: r.todayStatus || 'not_scanned',
    }));

    // 2. Fetch overall overview metrics across all students handled by this teacher
    let allHandledRows;
    if (req.user.role === 'admin') {
      [allHandledRows] = await pool.query(
        `SELECT u.id,
                (SELECT status FROM attendance_logs WHERE student_id = u.id AND scan_date = ? ORDER BY id DESC LIMIT 1) AS todayStatus
         FROM users u
         WHERE u.role = 'student'`,
        [today]
      );
    } else {
      [allHandledRows] = await pool.query(
        `SELECT DISTINCT u.id,
                (SELECT status FROM attendance_logs WHERE student_id = u.id AND scan_date = ? ORDER BY id DESC LIMIT 1) AS todayStatus
         FROM users u
         WHERE u.role = 'student'
           AND (u.section_id IN (SELECT section_id FROM schedules WHERE teacher_id = ?)
                OR u.section_id IN (SELECT id FROM sections WHERE adviser_id = ? OR co_adviser_id = ?))`,
        [today, req.user.id, req.user.id, req.user.id]
      );
    }

    const totalHandled = allHandledRows.length;
    const presentToday = allHandledRows.filter((s) => s.todayStatus === 'present' || s.todayStatus === 'late').length;
    const absentToday = allHandledRows.filter((s) => s.todayStatus === 'absent').length;
    const excusedToday = allHandledRows.filter((s) => s.todayStatus === 'excused').length;

    return res.json({
      success: true,
      roster,
      overview: {
        totalHandled,
        presentToday,
        absentToday,
        excusedToday,
      },
    });
  } catch (err) {
    console.error('getRosterOverview error:', err);
    return res.status(500).json({ success: false, message: 'Could not load class roster.' });
  }
}

/** GET /api/classes/my-sections?term= — sections this teacher has a schedule in or advises (for the filter dropdowns) */
async function getMySections(req, res) {
  try {
    let targetTermStr = null;
    if (req.query.term && req.query.term !== 'all') {
      const termStr = String(req.query.term).toLowerCase();
      if (termStr.includes('2') || termStr.includes('second')) {
        targetTermStr = '2nd Term';
      } else if (termStr.includes('3') || termStr.includes('third')) {
        targetTermStr = '3rd Term';
      } else {
        targetTermStr = '1st Term';
      }
    }

    const params = [req.user.id, req.user.id, req.user.id];
    let schTermJoin = '';
    let schTermWhere = 'sch.teacher_id = ?';

    if (targetTermStr) {
      schTermJoin = ' AND (sch.quarter = ? OR sch.quarter = "All Terms")';
      params.push(targetTermStr);
      schTermWhere = '(sch.teacher_id = ? AND (sch.quarter = ? OR sch.quarter = "All Terms"))';
      params.push(req.user.id, targetTermStr);
    } else {
      params.push(req.user.id);
    }
    params.push(req.user.id, req.user.id);

    let [rows] = await pool.query(
      `SELECT sec.id, sec.name, sec.grade_level, st.code AS strandCode,
              IF(sec.adviser_id = ? OR sec.co_adviser_id = ?, 1, 0) AS isAdvisory,
              GROUP_CONCAT(DISTINCT sub.name ORDER BY sub.name SEPARATOR ', ') AS subjectsTaught
       FROM sections sec
       JOIN strands st ON st.id = sec.strand_id
       LEFT JOIN schedules sch ON sch.section_id = sec.id AND sch.teacher_id = ?${schTermJoin}
       LEFT JOIN subjects sub ON sub.id = sch.subject_id
       WHERE ${schTermWhere} OR sec.adviser_id = ? OR sec.co_adviser_id = ?
       GROUP BY sec.id, sec.name, sec.grade_level, st.code, sec.adviser_id, sec.co_adviser_id
       ORDER BY isAdvisory DESC, st.code, sec.grade_level, sec.name`,
      params
    );
    if ((!rows.length || req.user.role === 'admin') && req.user.role === 'admin') {
      [rows] = await pool.query(
        `SELECT sec.id, sec.name, sec.grade_level, st.code AS strandCode,
                IF(sec.adviser_id = ? OR sec.co_adviser_id = ?, 1, 0) AS isAdvisory,
                GROUP_CONCAT(DISTINCT sub.name ORDER BY sub.name SEPARATOR ', ') AS subjectsTaught
         FROM sections sec
         JOIN strands st ON st.id = sec.strand_id
         LEFT JOIN schedules sch ON sch.section_id = sec.id
         LEFT JOIN subjects sub ON sub.id = sch.subject_id
         GROUP BY sec.id, sec.name, sec.grade_level, st.code, sec.adviser_id, sec.co_adviser_id
         ORDER BY isAdvisory DESC, st.code, sec.grade_level, sec.name`,
        [req.user.id, req.user.id]
      );
    }
    return res.json({ success: true, sections: rows });
  } catch (err) {
    console.error('getMySections error:', err);
    return res.status(500).json({ success: false, message: 'Could not load your sections.' });
  }
}

/** GET /api/classes/my-subjects?sectionId=&term= — subjects this teacher actually teaches (scoped to section and academic term) */
async function getMySubjects(req, res) {
  try {
    const params = [req.user.id];
    let targetTermStr = null;
    let targetQuarterNum = null;

    if (req.query.term && req.query.term !== 'all') {
      const termStr = String(req.query.term).toLowerCase();
      if (termStr.includes('2') || termStr.includes('second')) {
        targetTermStr = '2nd Term';
        targetQuarterNum = 2;
      } else if (termStr.includes('3') || termStr.includes('third')) {
        targetTermStr = '3rd Term';
        targetQuarterNum = 3;
      } else {
        targetTermStr = '1st Term';
        targetQuarterNum = 1;
      }
    }

    let sql = `
      SELECT DISTINCT sub.id, sub.code, sub.name, sub.classification, sub.grade_level, sub.quarter,
                      COALESCE(sub.ww_weight, 20.00) AS ww_weight,
                      COALESCE(sub.pt_weight, 50.00) AS pt_weight,
                      COALESCE(sub.qa_weight, 30.00) AS qa_weight
      FROM schedules sch JOIN subjects sub ON sub.id = sch.subject_id
      WHERE sch.teacher_id = ?`;

    if (req.query.sectionId && req.query.sectionId !== 'all') {
      sql += ' AND sch.section_id = ?';
      params.push(req.query.sectionId);
    }

    if (targetTermStr) {
      sql += ' AND (sch.quarter = ? OR sch.quarter = "All Terms")';
      params.push(targetTermStr);
    }

    sql += ' ORDER BY sub.name';
    let [rows] = await pool.query(sql, params);

    // If teacher has no direct teaching schedule in this section, check if they are the section adviser
    if (!rows.length && req.query.sectionId && req.query.sectionId !== 'all') {
      const isAdv = await teacherIsSectionAdviser(req.user.id, req.query.sectionId);
      if (isAdv) {
        let advSql = `
          SELECT DISTINCT sub.id, sub.code, sub.name, sub.classification, sub.grade_level, sub.quarter,
                 COALESCE(sub.ww_weight, 20.00) AS ww_weight,
                 COALESCE(sub.pt_weight, 50.00) AS pt_weight,
                 COALESCE(sub.qa_weight, 30.00) AS qa_weight
          FROM schedules sch
          JOIN subjects sub ON sub.id = sch.subject_id
          WHERE sch.section_id = ?`;
        const advParams = [req.query.sectionId];
        if (targetTermStr) {
          advSql += ' AND (sch.quarter = ? OR sch.quarter = "All Terms")';
          advParams.push(targetTermStr);
        }
        advSql += ' ORDER BY sub.name';
        [rows] = await pool.query(advSql, advParams);
      }
    }

    // Filter by subject quarter curriculum rule if applicable (quarter 0 = year-round)
    if (targetQuarterNum) {
      rows = rows.filter(sub => {
        const q = sub.quarter != null ? Number(sub.quarter) : 0;
        return q === 0 || q === targetQuarterNum;
      });
    }

    return res.json({ success: true, subjects: rows });
  } catch (err) {
    console.error('getMySubjects error:', err);
    return res.status(500).json({ success: false, message: 'Could not load your subjects.' });
  }
}

/**
 * GET /api/classes/my-assigned-classes?term=
 * Returns the teacher's scheduled teaching classes (unique subject + section combinations),
 * along with student counts, strand, grade level, and category.
 */
async function getMyAssignedClasses(req, res) {
  try {
    const params = [req.user.id, req.user.id, req.user.id];
    let termSql = '';

    if (req.query.term && req.query.term !== 'all') {
      const termStr = String(req.query.term).toLowerCase();
      let targetTerm = '1st Term';
      if (termStr.includes('2') || termStr.includes('second')) targetTerm = '2nd Term';
      else if (termStr.includes('3') || termStr.includes('third')) targetTerm = '3rd Term';
      termSql = ' AND (sch.quarter = ? OR sch.quarter = "All Terms")';
      params.push(targetTerm);
    }

    const [rows] = await pool.query(
      `SELECT DISTINCT
         sub.id AS subjectId,
         sub.code AS subjectCode,
         sub.name AS subjectName,
         COALESCE(sub.classification, 'Specialized Subject') AS category,
         sub.quarter,
         sec.id AS sectionId,
         sec.name AS sectionName,
         sec.grade_level AS gradeLevel,
         st.code AS strand,
         IF(sec.adviser_id = ? OR sec.co_adviser_id = ?, 1, 0) AS isAdvisory,
         (SELECT COUNT(*) FROM users u WHERE u.section_id = sec.id AND u.role = 'student') AS studentCount
       FROM schedules sch
       JOIN subjects sub ON sub.id = sch.subject_id
       JOIN sections sec ON sec.id = sch.section_id
       JOIN strands st ON st.id = sec.strand_id
       WHERE sch.teacher_id = ?${termSql}
       ORDER BY sec.name, sub.name`,
      params
    );

    return res.json({ success: true, assignedClasses: rows });
  } catch (err) {
    console.error('getMyAssignedClasses error:', err);
    return res.status(500).json({ success: false, message: 'Could not load your assigned classes.' });
  }
}

/**
 * PATCH /api/classes/student/:studentId/avatar
 * Allows teachers (and admins) to upload/update an official school ID photo for a student.
 */
async function updateStudentAvatar(req, res) {
  const { studentId } = req.params;
  const { avatarBase64 } = req.body;

  if (!avatarBase64 || !/^data:image\/(png|jpe?g|webp);base64,/.test(avatarBase64)) {
    return res.status(400).json({ success: false, message: 'A valid PNG, JPG, or WEBP image is required.' });
  }

  try {
    const [studentRows] = await pool.query('SELECT id, role, section_id FROM users WHERE id = ?', [studentId]);
    const student = studentRows[0];
    if (!student || student.role !== 'student') {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }

    if (req.user.role !== 'admin') {
      const teaches = await teacherTeachesStudent(req.user.id, studentId);
      const isAdviser = await isTeacherAdviserOfStudent(req.user.id, studentId);
      if (!teaches && !isAdviser) {
        return res.status(403).json({
          success: false,
          message: 'You can only update profile photos for students in your assigned sections.',
        });
      }
    }

    await pool.query('UPDATE users SET profile_picture_url = ? WHERE id = ?', [avatarBase64, studentId]);

    return res.json({
      success: true,
      message: 'Student official ID photo updated successfully.',
      profilePictureUrl: avatarBase64,
    });
  } catch (err) {
    console.error('updateStudentAvatar error:', err);
    return res.status(500).json({ success: false, message: 'Could not update student ID photo.' });
  }
}

/**
 * GET /api/classes/eclass-data?sectionId=&subjectId=
 * Returns section info, subject info, students enrolled, and any existing grades.
 */
async function getEclassData(req, res) {
  try {
    let { sectionId, subjectId } = req.query;

    if (!sectionId) {
      const [secRows] = await pool.query(
        `SELECT sec.id FROM sections sec
         LEFT JOIN schedules sch ON sch.section_id = sec.id AND sch.teacher_id = ?
         ORDER BY (sch.teacher_id IS NOT NULL) DESC, sec.grade_level, sec.name LIMIT 1`,
        [req.user.id]
      );
      if (secRows.length) sectionId = secRows[0].id;
    }

    if (!subjectId) {
      const [subRows] = await pool.query(
        `SELECT sub.id FROM subjects sub
         LEFT JOIN schedules sch ON sch.subject_id = sub.id AND sch.teacher_id = ?
         ORDER BY (sch.teacher_id IS NOT NULL) DESC, sub.name LIMIT 1`,
        [req.user.id]
      );
      if (subRows.length) subjectId = subRows[0].id;
    }

    let section = null;
    if (sectionId) {
      const [sRows] = await pool.query(
        `SELECT sec.id, sec.name, sec.grade_level, st.code AS strandCode, st.title AS strandTitle
         FROM sections sec
         JOIN strands st ON st.id = sec.strand_id
         WHERE sec.id = ?`,
        [sectionId]
      );
      section = sRows[0] || null;
    }

    let subject = null;
    if (subjectId) {
      const [sbRows] = await pool.query(
        `SELECT id, code, name, classification FROM subjects WHERE id = ?`,
        [subjectId]
      );
      subject = sbRows[0] || null;
    }

    let students = [];
    if (sectionId) {
      const [stRows] = await pool.query(
        `SELECT u.id, u.id_number, u.first_name, u.middle_initial, u.last_name, u.sex,
                MAX(CASE WHEN g.term LIKE '%1st%' OR g.term LIKE '%Q1%' THEN g.average END) AS term1,
                MAX(CASE WHEN g.term LIKE '%2nd%' OR g.term LIKE '%Q2%' THEN g.average END) AS term2,
                MAX(CASE WHEN g.term LIKE '%3rd%' OR g.term LIKE '%Q3%' THEN g.average END) AS term3,
                ROUND(AVG(g.average), 1) AS average
         FROM users u
         LEFT JOIN grades g ON g.student_id = u.id AND g.subject_id = ?
         WHERE u.role = 'student' AND u.section_id = ?
         GROUP BY u.id, u.id_number, u.first_name, u.middle_initial, u.last_name, u.sex
         ORDER BY u.last_name ASC, u.first_name ASC`,
        [subjectId || 0, sectionId]
      );
      students = stRows.map((r, idx) => ({
        no: idx + 1,
        id: r.id,
        idNumber: r.id_number,
        name: `${r.last_name}, ${r.first_name}${r.middle_initial ? ' ' + r.middle_initial + '.' : ''}`,
        firstName: r.first_name,
        lastName: r.last_name,
        sex: r.sex || 'Male',
        term1: r.term1 !== null ? Number(r.term1) : null,
        term2: r.term2 !== null ? Number(r.term2) : null,
        term3: r.term3 !== null ? Number(r.term3) : null,
        average: r.average !== null ? Number(r.average) : null,
      }));
    }

    return res.json({
      success: true,
      section,
      subject,
      teacher: {
        id: req.user.id,
        name: req.user.full_name || `${req.user.first_name || ''} ${req.user.last_name || ''}`.trim() || 'Subject Teacher'
      },
      students,
    });
  } catch (err) {
    console.error('getEclassData error:', err);
    return res.status(500).json({ success: false, message: 'Could not load e-Class record data.' });
  }
}

function normalizeCanonicalTerm(term) {
  const t = String(term || '').trim().toLowerCase();
  if (t === 't1' || t.includes('1st') || t.includes('first')) return '1st Term';
  if (t === 't2' || t.includes('2nd') || t.includes('second')) return '2nd Term';
  if (t === 't3' || t.includes('3rd') || t.includes('third')) return '3rd Term';
  if (t === 't4' || t.includes('4th') || t.includes('fourth')) return '4th Term';
  return term || '1st Term';
}

/**
 * POST /api/classes/eclass-save
 * Body: { sectionId, subjectId, term, grades: [ { studentId, idNumber, name, written_works, performance_tasks, quarterly_assessment, average } ] }
 * Saves or updates transmuted grades into database grades table.
 */
async function saveEclassGrades(req, res) {
  const { sectionId, subjectId, grades } = req.body;
  if (!subjectId || !Array.isArray(grades) || grades.length === 0) {
    return res.status(400).json({ success: false, message: 'Subject and grades array are required.' });
  }

  const termName = normalizeCanonicalTerm(req.body.term || '1st Term');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [subRows] = await conn.query('SELECT ww_weight, pt_weight, qa_weight FROM subjects WHERE id = ? LIMIT 1', [subjectId]);
    const subWwRatio = subRows[0] ? (Number(subRows[0].ww_weight) / 100) : 0.20;
    const subPtRatio = subRows[0] ? (Number(subRows[0].pt_weight) / 100) : 0.50;
    const subQaRatio = subRows[0] ? (Number(subRows[0].qa_weight) / 100) : 0.30;

    // Fast-path: Pre-fetch valid student IDs in bulk along with their enrolled section_id
    const numericIds = grades.map((g) => Number(g.studentId)).filter((id) => !isNaN(id) && id > 0);
    const validStudentIdSet = new Set();
    const studentSectionMap = new Map();
    if (numericIds.length > 0) {
      const [uRows] = await conn.query('SELECT id, section_id FROM users WHERE role = "student" AND id IN (?)', [numericIds]);
      uRows.forEach((u) => {
        validStudentIdSet.add(u.id);
        if (u.section_id) studentSectionMap.set(u.id, u.section_id);
      });
    }

    // Fallback: If any entries have string names or id_number without a numeric studentId
    const unresolved = grades.filter((g) => {
      const n = Number(g.studentId);
      return isNaN(n) || n <= 0;
    });
    const fallbackMap = new Map();
    if (unresolved.length > 0) {
      const [allStudentRows] = await conn.query('SELECT id, id_number, section_id, first_name, last_name FROM users WHERE role = "student"');
      for (const s of allStudentRows) {
        if (s.id_number) fallbackMap.set(String(s.id_number).trim().toLowerCase(), s.id);
        const fullName1 = `${s.first_name} ${s.last_name}`.trim().toLowerCase();
        const fullName2 = `${s.last_name}, ${s.first_name}`.trim().toLowerCase();
        fallbackMap.set(fullName1, s.id);
        fallbackMap.set(fullName2, s.id);
        if (s.section_id) studentSectionMap.set(s.id, s.section_id);
      }
    }

    let resolvedSectionId = Number(sectionId);
    if (isNaN(resolvedSectionId) || resolvedSectionId <= 0) {
      resolvedSectionId = null;
    }

    const gradesValues = [];
    const activityLogValues = [];
    let savedCount = 0;

    for (const g of grades) {
      let targetStudentId = Number(g.studentId);
      if (!isNaN(targetStudentId) && targetStudentId > 0) {
        if (!validStudentIdSet.has(targetStudentId)) continue;
      } else {
        const keyId = (g.idNumber || g.studentId || '').toString().trim().toLowerCase();
        const keyName = (g.name || '').toString().trim().toLowerCase();
        targetStudentId = fallbackMap.get(keyId) || fallbackMap.get(keyName);
        if (!targetStudentId) continue;
      }

      // Ensure valid section_id that satisfies FOREIGN KEY (section_id) REFERENCES sections(id)
      const targetSectionId = resolvedSectionId || studentSectionMap.get(targetStudentId);
      if (!targetSectionId || isNaN(targetSectionId) || targetSectionId <= 0) {
        console.warn(`[saveEclassGrades] Skipping student ${targetStudentId}: no valid section_id found in database.`);
        continue;
      }

      if (g.written_works !== undefined || g.average !== undefined) {
        const q = (g.written_works !== undefined && g.written_works !== null && g.written_works !== '') ? Number(g.written_works) : null;
        const a = (g.performance_tasks !== undefined && g.performance_tasks !== null && g.performance_tasks !== '') ? Number(g.performance_tasks) : null;
        const e = (g.quarterly_assessment !== undefined && g.quarterly_assessment !== null && g.quarterly_assessment !== '') ? Number(g.quarterly_assessment) : null;
        
        let avg = (g.average !== undefined && g.average !== null && g.average !== '' && !isNaN(Number(g.average))) ? Number(g.average) : null;
        if (avg === null) {
          let weightedSum = 0;
          let activeWeightSum = 0;
          if (q !== null) { weightedSum += q; activeWeightSum += (subWwRatio * 100); }
          if (a !== null) { weightedSum += a; activeWeightSum += (subPtRatio * 100); }
          if (e !== null) { weightedSum += e; activeWeightSum += (subQaRatio * 100); }
          if (activeWeightSum > 0) {
            const initial = (weightedSum / activeWeightSum) * 100;
            avg = initial >= 70 ? Math.round(75 + ((initial - 70) / 30) * 25) : Math.round(60 + (initial / 70) * 14);
          }
        }
        const rawScoresJson = g.raw_scores ? (typeof g.raw_scores === 'string' ? g.raw_scores : JSON.stringify(g.raw_scores)) : null;

        gradesValues.push([
          targetStudentId,
          subjectId,
          targetSectionId,
          termName,
          q,
          a,
          e,
          avg,
          rawScoresJson,
          req.user.id,
        ]);

        activityLogValues.push([
          targetStudentId,
          `ECR Grade synchronized (${termName}): WW ${q !== null ? q : 'Pending'}, PT ${a !== null ? a : 'Pending'}, QA ${e !== null ? e : 'Pending'} (Average: ${avg !== null ? avg : 'Pending'})`,
        ]);
        savedCount++;
      } else {
        const termsToSave = [
          { term: '1st Term', score: g.term1 },
          { term: '2nd Term', score: g.term2 },
          { term: '3rd Term', score: g.term3 },
        ];

        let studentSaved = false;
        for (const t of termsToSave) {
          if (t.score !== undefined && t.score !== null && t.score !== '' && !isNaN(Number(t.score))) {
            const score = Number(t.score);
            const q = Math.round(score * subWwRatio * 100) / 100;
            const a = Math.round(score * subPtRatio * 100) / 100;
            const e = Math.round((score - q - a) * 100) / 100;

            gradesValues.push([
              targetStudentId,
              subjectId,
              targetSectionId,
              t.term,
              q,
              a,
              e,
              score,
              null,
              req.user.id,
            ]);
            studentSaved = true;
          }
        }
        if (studentSaved) savedCount++;
      }
    }

    if (gradesValues.length > 0) {
      await conn.query(
        `INSERT INTO grades (student_id, subject_id, section_id, term, quiz_score, activity_score, exam_score, average, raw_scores, recorded_by)
         VALUES ?
         ON DUPLICATE KEY UPDATE
           section_id = VALUES(section_id),
           quiz_score = COALESCE(VALUES(quiz_score), grades.quiz_score),
           activity_score = COALESCE(VALUES(activity_score), grades.activity_score),
           exam_score = COALESCE(VALUES(exam_score), grades.exam_score),
           average = COALESCE(VALUES(average), grades.average),
           raw_scores = COALESCE(VALUES(raw_scores), grades.raw_scores),
           recorded_by = VALUES(recorded_by)`,
        [gradesValues]
      );
    }

    if (activityLogValues.length > 0) {
      await conn.query(
        'INSERT INTO activity_log (student_id, description) VALUES ?',
        [activityLogValues]
      );
    }

    await conn.commit();
    return res.json({
      success: true,
      message: `Successfully synchronized ${savedCount} learner records to Mentorae database.`,
      savedCount,
    });
  } catch (err) {
    await conn.rollback();
    console.error('saveEclassGrades error:', err);
    return res.status(500).json({ success: false, message: 'Could not save e-Class grades.' });
  } finally {
    conn.release();
  }
}

/**
 * POST /api/classes/export-ecr
 * Streams the 100% original, pristine official DepEd Macro-Enabled Class Record (.xlsm)
 * preserving all official seals, styles, colors, formulas, and VBA macros without corruption.
 */
async function exportECRWorkbook(req, res) {
  try {
    const { sectionId, subjectId } = req.body;
    const path = require('path');
    const fs = require('fs');

    let templatePath = path.join(__dirname, '../../frontend/Teacher/Sample_Template.xlsm');
    if (!fs.existsSync(templatePath)) {
      templatePath = path.join(__dirname, '../../frontend/Teacher/ASSH 11 - 2-e-CLASS-RECORD.xlsm');
    }
    if (!fs.existsSync(templatePath)) {
      return res.status(404).json({ success: false, message: 'DepEd ECR template file not found on server.' });
    }

    let sectionName = 'Class';
    let subjectCode = 'Subject';

    if (sectionId) {
      const [secRows] = await pool.query('SELECT name FROM sections WHERE id = ?', [sectionId]);
      if (secRows.length) sectionName = secRows[0].name;
    }
    if (subjectId) {
      const [subRows] = await pool.query('SELECT code, name FROM subjects WHERE id = ?', [subjectId]);
      if (subRows.length) subjectCode = subRows[0].code || subRows[0].name || 'Subject';
    }

    const cleanSec = sectionName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const cleanSub = subjectCode.replace(/[^a-zA-Z0-9_-]/g, '_');
    const outFilename = `${cleanSec}_${cleanSub}_e-CLASS-RECORD.xlsm`;

    res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.macroEnabled.12');
    res.setHeader('Content-Disposition', `attachment; filename="${outFilename}"`);
    return res.sendFile(templatePath);
  } catch (err) {
    console.error('exportECRWorkbook error:', err);
    return res.status(500).json({ success: false, message: 'Could not export DepEd ECR template.' });
  }
}

/**
 * POST /api/classes/student/:studentId/reset-password
 * Allows a teacher or admin to reset a student's password to their default (LRN / ID Number),
 * setting must_change_password = 1. Essential when a student has no personal email and forgets their password.
 */
async function resetStudentPasswordByTeacher(req, res) {
  const { studentId } = req.params;
  try {
    const [[student]] = await pool.query(
      'SELECT id, role, id_number, first_name, last_name, section_id FROM users WHERE id = ? AND role = "student"',
      [studentId]
    );
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student account not found.' });
    }

    const defaultPassword = student.id_number;
    const passwordHash = await bcrypt.hash(defaultPassword, 10);

    await pool.query(
      'UPDATE users SET password_hash = ?, temp_password = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL WHERE id = ?',
      [passwordHash, defaultPassword, student.id]
    );

    return res.json({
      success: true,
      message: `Password for ${student.first_name} ${student.last_name} has been reset to default (${defaultPassword}).`,
      defaultPassword,
    });
  } catch (err) {
    console.error('resetStudentPasswordByTeacher error:', err);
    return res.status(500).json({ success: false, message: 'Could not reset student password.' });
  }
}

function formatSectionLabel(sec) {
  if (!sec) return 'Unassigned';
  const strand = sec.strandCode ? `${sec.strandCode} - ` : '';
  const grade = sec.grade_level ? `Grade ${sec.grade_level} - ` : '';
  return `${strand}${grade}${sec.name || ''}`.trim();
}

/**
 * GET /api/classes/advisory/:sectionId/promotion-candidates
 * Adviser/Co-Adviser only. Returns advisory section metadata, students with general average &
 * pass/fail indicators, enrollment status, and eligible target Grade 12 sections (for Grade 11).
 */
async function getAdvisoryPromotionCandidates(req, res) {
  const sectionId = Number(req.params.sectionId);
  if (!sectionId) {
    return res.status(400).json({ success: false, message: 'Valid sectionId is required.' });
  }
  try {
    await ensurePromotionLogsTable();

    const isAdviser = await teacherIsSectionAdviser(req.user.id, sectionId);
    if (!isAdviser) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Only the Class Adviser or Co-Adviser of this section can manage student promotion or graduation.',
      });
    }

    const [[section]] = await pool.query(
      `SELECT sec.id, sec.name, sec.grade_level, sec.strand_id, st.code AS strandCode, st.title AS strandTitle
       FROM sections sec
       LEFT JOIN strands st ON st.id = sec.strand_id
       WHERE sec.id = ? LIMIT 1`,
      [sectionId]
    );
    if (!section) {
      return res.status(404).json({ success: false, message: 'Advisory section not found.' });
    }

    const [studentRows] = await pool.query(
      `SELECT u.id, u.id_number AS idNumber, u.first_name AS firstName, u.middle_initial AS middleInitial,
              u.last_name AS lastName, u.enrollment_status AS enrollmentStatus, u.is_active AS isActive
       FROM users u
       WHERE u.role = 'student' AND u.section_id = ?
       ORDER BY u.last_name ASC, u.first_name ASC`,
      [sectionId]
    );

    const studentIds = studentRows.map((s) => s.id);
    const sectionGradeNum = Number(section.grade_level);
    const gradeSummaries = await computeStudentGradeSummaries(studentIds, sectionGradeNum);

    const students = studentRows.map((s) => {
      const g = gradeSummaries.get(Number(s.id)) || {
        generalAverage: null,
        gradedSubjectsCount: 0,
        failingSubjectsCount: 0,
        gradedTerms: [],
        missingTerms: ['1st Term', '2nd Term', '3rd Term'],
        hasAllRequiredTerms: false,
        academicStatus: 'no_grades',
      };
      const fullName = `${s.lastName}, ${s.firstName}${s.middleInitial ? ' ' + s.middleInitial + '.' : ''}`;
      const isEnrolled = (s.enrollmentStatus || 'enrolled') !== 'graduated';
      const eligibleForPromotion = sectionGradeNum < 12 ? (isEnrolled && Boolean(g.hasAllRequiredTerms)) : isEnrolled;
      const ineligibleReason = !g.hasAllRequiredTerms
        ? `Cannot promote: no recorded grades yet for ${g.missingTerms.join(', ')}.`
        : null;
      return {
        id: s.id,
        idNumber: s.idNumber,
        name: fullName,
        enrollmentStatus: s.enrollmentStatus || 'enrolled',
        isActive: Boolean(s.isActive),
        generalAverage: g.generalAverage,
        gradedSubjectsCount: g.gradedSubjectsCount,
        failingSubjectsCount: g.failingSubjectsCount,
        gradedTerms: g.gradedTerms || [],
        missingTerms: g.missingTerms || [],
        hasAllRequiredTerms: Boolean(g.hasAllRequiredTerms),
        eligibleForPromotion,
        ineligibleReason,
        academicStatus: g.academicStatus,
      };
    });

    let targetSections = [];
    if (Number(section.grade_level) < 12) {
      const [targets] = await pool.query(
        `SELECT sec.id, sec.name, sec.grade_level AS gradeLevel, sec.strand_id AS strandId,
                st.code AS strandCode, st.title AS strandTitle,
                (SELECT COUNT(*) FROM users u WHERE u.role = 'student' AND u.section_id = sec.id AND u.enrollment_status != 'graduated') AS enrolledCount
         FROM sections sec
         LEFT JOIN strands st ON st.id = sec.strand_id
         WHERE sec.grade_level > ?
         ORDER BY (sec.strand_id = ?) DESC, st.code ASC, sec.grade_level ASC, sec.name ASC`,
        [section.grade_level, section.strand_id || 0]
      );
      targetSections = targets.map((t) => ({
        ...t,
        sameStrand: Number(t.strandId) === Number(section.strand_id),
      }));
    }

    const schoolYear = await getActiveSchoolYear();

    return res.json({
      success: true,
      section: {
        id: section.id,
        name: section.name,
        gradeLevel: Number(section.grade_level),
        strandId: section.strand_id,
        strandCode: section.strandCode || '',
        strandTitle: section.strandTitle || '',
        label: formatSectionLabel(section),
      },
      schoolYear,
      students,
      targetSections,
    });
  } catch (err) {
    console.error('getAdvisoryPromotionCandidates error:', err);
    return res.status(500).json({ success: false, message: 'Could not load advisory promotion data.' });
  }
}

/**
 * POST /api/classes/advisory/:sectionId/promote
 * { studentIds: [...], targetSectionId, remarks? }
 * Adviser/Co-Adviser only. Promotes enrolled students from their Grade 11 advisory section
 * into a higher-grade section and writes an audit record to promotion_logs.
 */
async function promoteAdvisoryStudents(req, res) {
  const sectionId = Number(req.params.sectionId);
  const { studentIds, targetSectionId, remarks } = req.body || {};
  if (!sectionId) {
    return res.status(400).json({ success: false, message: 'Valid sectionId is required.' });
  }
  if (!Array.isArray(studentIds) || !studentIds.length || !targetSectionId) {
    return res.status(400).json({ success: false, message: 'Select at least one student and a target Grade 12 section.' });
  }

  const cleanIds = [...new Set(studentIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (!cleanIds.length) {
    return res.status(400).json({ success: false, message: 'No valid student IDs provided.' });
  }

  try {
    await ensurePromotionLogsTable();

    const isAdviser = await teacherIsSectionAdviser(req.user.id, sectionId);
    if (!isAdviser) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Only the Class Adviser or Co-Adviser of this section can promote its students.',
      });
    }

    const [[sourceSection]] = await pool.query(
      `SELECT sec.id, sec.name, sec.grade_level, sec.strand_id, st.code AS strandCode
       FROM sections sec LEFT JOIN strands st ON st.id = sec.strand_id
       WHERE sec.id = ? LIMIT 1`,
      [sectionId]
    );
    if (!sourceSection) {
      return res.status(404).json({ success: false, message: 'Source advisory section not found.' });
    }

    const [[targetSection]] = await pool.query(
      `SELECT sec.id, sec.name, sec.grade_level, sec.strand_id, st.code AS strandCode
       FROM sections sec LEFT JOIN strands st ON st.id = sec.strand_id
       WHERE sec.id = ? LIMIT 1`,
      [Number(targetSectionId)]
    );
    if (!targetSection) {
      return res.status(400).json({ success: false, message: 'Target section does not exist.' });
    }
    if (Number(targetSection.grade_level) <= Number(sourceSection.grade_level)) {
      return res.status(400).json({
        success: false,
        message: `Target section must be a higher grade level than Grade ${sourceSection.grade_level}.`,
      });
    }

    const placeholders = cleanIds.map(() => '?').join(',');
    const [candidates] = await pool.query(
      `SELECT id, first_name, last_name, enrollment_status
       FROM users
       WHERE role = 'student' AND section_id = ? AND id IN (${placeholders})`,
      [sectionId, ...cleanIds]
    );

    const enrolledCandidates = candidates.filter((c) => c.enrollment_status !== 'graduated');
    const enrolledIds = enrolledCandidates.map((c) => Number(c.id));

    if (!enrolledIds.length) {
      return res.status(400).json({
        success: false,
        message: 'None of the selected students belong to this advisory section or are eligible for promotion.',
      });
    }

    const gradeSummaries = await computeStudentGradeSummaries(enrolledIds, Number(sourceSection.grade_level));

    // Hard promotion restriction: student MUST have recorded grades in all 3 terms (1st Term, 2nd Term, 3rd Term)
    const eligibleIds = [];
    const blockedIncomplete = [];
    for (const c of enrolledCandidates) {
      const sid = Number(c.id);
      const summary = gradeSummaries.get(sid);
      if (!summary || !summary.hasAllRequiredTerms) {
        const missing = summary && summary.missingTerms && summary.missingTerms.length
          ? summary.missingTerms.join(', ')
          : '1st Term, 2nd Term, 3rd Term';
        blockedIncomplete.push({
          id: sid,
          name: `${c.first_name || ''} ${c.last_name || ''}`.trim(),
          missingTerms: summary ? summary.missingTerms : ['1st Term', '2nd Term', '3rd Term'],
          detail: `${`${c.first_name || ''} ${c.last_name || ''}`.trim()} (missing ${missing})`,
        });
      } else {
        eligibleIds.push(sid);
      }
    }

    if (!eligibleIds.length) {
      const preview = blockedIncomplete.slice(0, 3).map((b) => b.detail).join('; ');
      const extra = blockedIncomplete.length > 3 ? ` and ${blockedIncomplete.length - 3} more` : '';
      return res.status(400).json({
        success: false,
        blockedIncomplete,
        message: `Promotion blocked: Students cannot be promoted to Grade ${targetSection.grade_level} while missing grades in any term (1st, 2nd, and 3rd Term are all required). Incomplete: ${preview}${extra}.`,
      });
    }

    const skipped = cleanIds.length - eligibleIds.length;
    const schoolYear = await getActiveSchoolYear();
    const fromLabel = formatSectionLabel(sourceSection);
    const toLabel = formatSectionLabel(targetSection);
    const cleanRemarks = remarks ? String(remarks).trim().slice(0, 255) : null;

    const eligiblePlaceholders = eligibleIds.map(() => '?').join(',');
    const [result] = await pool.query(
      `UPDATE users SET section_id = ?
       WHERE role = 'student' AND section_id = ? AND enrollment_status != 'graduated' AND id IN (${eligiblePlaceholders})`,
      [targetSection.id, sectionId, ...eligibleIds]
    );

    const logValues = eligibleIds.map((sid) => {
      const g = gradeSummaries.get(sid);
      return [
        sid,
        'promoted',
        sourceSection.id,
        fromLabel,
        targetSection.id,
        toLabel,
        Number(sourceSection.grade_level),
        Number(targetSection.grade_level),
        targetSection.strandCode || sourceSection.strandCode || null,
        g ? g.generalAverage : null,
        schoolYear,
        req.user.id,
        cleanRemarks,
      ];
    });

    await pool.query(
      `INSERT INTO promotion_logs
        (student_id, action, from_section_id, from_section_label, to_section_id, to_section_label,
         from_grade_level, to_grade_level, strand_code, general_average, school_year, performed_by, remarks)
       VALUES ?`,
      [logValues]
    );

    try {
      const actValues = eligibleIds.map((sid) => [
        sid,
        `Promoted from ${fromLabel} to ${toLabel} (${schoolYear})`.slice(0, 255),
      ]);
      await pool.query('INSERT INTO activity_log (student_id, description) VALUES ?', [actValues]);
    } catch (_) {}

    const blockedNote = blockedIncomplete.length
      ? ` ${blockedIncomplete.length} blocked due to missing term grade(s).`
      : (skipped ? ` ${skipped} skipped.` : '');

    return res.json({
      success: true,
      promotedCount: result.affectedRows,
      skippedCount: skipped,
      blockedIncomplete,
      message: `${result.affectedRows} student(s) promoted to ${toLabel}.${blockedNote}`,
    });
  } catch (err) {
    console.error('promoteAdvisoryStudents error:', err);
    return res.status(500).json({ success: false, message: 'Could not promote students.' });
  }
}

/**
 * POST /api/classes/advisory/:sectionId/graduate
 * { studentIds: [...], remarks? }
 * Adviser/Co-Adviser only (Grade 12 advisory section). Marks students graduated, deactivates login,
 * and logs to promotion_logs.
 */
async function graduateAdvisoryStudents(req, res) {
  const sectionId = Number(req.params.sectionId);
  const { studentIds, remarks } = req.body || {};
  if (!sectionId) {
    return res.status(400).json({ success: false, message: 'Valid sectionId is required.' });
  }
  if (!Array.isArray(studentIds) || !studentIds.length) {
    return res.status(400).json({ success: false, message: 'Select at least one student to graduate.' });
  }

  const cleanIds = [...new Set(studentIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (!cleanIds.length) {
    return res.status(400).json({ success: false, message: 'No valid student IDs provided.' });
  }

  try {
    await ensurePromotionLogsTable();

    const isAdviser = await teacherIsSectionAdviser(req.user.id, sectionId);
    if (!isAdviser) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Only the Class Adviser or Co-Adviser of this section can graduate its students.',
      });
    }

    const [[sourceSection]] = await pool.query(
      `SELECT sec.id, sec.name, sec.grade_level, sec.strand_id, st.code AS strandCode
       FROM sections sec LEFT JOIN strands st ON st.id = sec.strand_id
       WHERE sec.id = ? LIMIT 1`,
      [sectionId]
    );
    if (!sourceSection) {
      return res.status(404).json({ success: false, message: 'Advisory section not found.' });
    }
    if (Number(sourceSection.grade_level) < 12) {
      return res.status(400).json({
        success: false,
        message: 'Only Grade 12 advisory students can be marked as graduated. Promote Grade 11 students first.',
      });
    }

    const placeholders = cleanIds.map(() => '?').join(',');
    const [candidates] = await pool.query(
      `SELECT id, enrollment_status
       FROM users
       WHERE role = 'student' AND section_id = ? AND id IN (${placeholders})`,
      [sectionId, ...cleanIds]
    );

    const eligibleIds = candidates
      .filter((c) => c.enrollment_status !== 'graduated')
      .map((c) => Number(c.id));

    if (!eligibleIds.length) {
      return res.status(400).json({
        success: false,
        message: 'None of the selected students are currently enrolled in this Grade 12 advisory section.',
      });
    }

    const gradeSummaries = await computeStudentGradeSummaries(eligibleIds, Number(sourceSection.grade_level));
    const schoolYear = await getActiveSchoolYear();
    const fromLabel = formatSectionLabel(sourceSection);
    const cleanRemarks = remarks ? String(remarks).trim().slice(0, 255) : null;

    const eligiblePlaceholders = eligibleIds.map(() => '?').join(',');
    const [result] = await pool.query(
      `UPDATE users SET enrollment_status = 'graduated', is_active = 0
       WHERE role = 'student' AND section_id = ? AND enrollment_status != 'graduated' AND id IN (${eligiblePlaceholders})`,
      [sectionId, ...eligibleIds]
    );

    const logValues = eligibleIds.map((sid) => {
      const g = gradeSummaries.get(sid);
      return [
        sid,
        'graduated',
        sourceSection.id,
        fromLabel,
        null,
        'Graduated',
        Number(sourceSection.grade_level),
        null,
        sourceSection.strandCode || null,
        g ? g.generalAverage : null,
        schoolYear,
        req.user.id,
        cleanRemarks,
      ];
    });

    await pool.query(
      `INSERT INTO promotion_logs
        (student_id, action, from_section_id, from_section_label, to_section_id, to_section_label,
         from_grade_level, to_grade_level, strand_code, general_average, school_year, performed_by, remarks)
       VALUES ?`,
      [logValues]
    );

    try {
      const actValues = eligibleIds.map((sid) => [
        sid,
        `Marked as Graduated from ${fromLabel} (${schoolYear})`.slice(0, 255),
      ]);
      await pool.query('INSERT INTO activity_log (student_id, description) VALUES ?', [actValues]);
    } catch (_) {}

    return res.json({
      success: true,
      graduatedCount: result.affectedRows,
      message: `${result.affectedRows} student(s) marked as graduated.`,
    });
  } catch (err) {
    console.error('graduateAdvisoryStudents error:', err);
    return res.status(500).json({ success: false, message: 'Could not graduate students.' });
  }
}

/**
 * POST /api/classes/advisory/:sectionId/undo-graduate
 * { studentIds: [...], remarks? }
 * Adviser/Co-Adviser only. Reverses accidental graduation for students in their advisory section.
 */
async function undoGraduateAdvisoryStudents(req, res) {
  const sectionId = Number(req.params.sectionId);
  const { studentIds, remarks } = req.body || {};
  if (!sectionId) {
    return res.status(400).json({ success: false, message: 'Valid sectionId is required.' });
  }
  if (!Array.isArray(studentIds) || !studentIds.length) {
    return res.status(400).json({ success: false, message: 'Select at least one graduated student to restore.' });
  }

  const cleanIds = [...new Set(studentIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (!cleanIds.length) {
    return res.status(400).json({ success: false, message: 'No valid student IDs provided.' });
  }

  try {
    await ensurePromotionLogsTable();

    const isAdviser = await teacherIsSectionAdviser(req.user.id, sectionId);
    if (!isAdviser) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Only the Class Adviser or Co-Adviser of this section can restore graduated students.',
      });
    }

    const [[sourceSection]] = await pool.query(
      `SELECT sec.id, sec.name, sec.grade_level, sec.strand_id, st.code AS strandCode
       FROM sections sec LEFT JOIN strands st ON st.id = sec.strand_id
       WHERE sec.id = ? LIMIT 1`,
      [sectionId]
    );
    if (!sourceSection) {
      return res.status(404).json({ success: false, message: 'Advisory section not found.' });
    }

    const placeholders = cleanIds.map(() => '?').join(',');
    const [candidates] = await pool.query(
      `SELECT id FROM users
       WHERE role = 'student' AND section_id = ? AND enrollment_status = 'graduated' AND id IN (${placeholders})`,
      [sectionId, ...cleanIds]
    );
    const eligibleIds = candidates.map((c) => Number(c.id));

    if (!eligibleIds.length) {
      return res.status(400).json({
        success: false,
        message: 'None of the selected students are graduated members of this advisory section.',
      });
    }

    const gradeSummaries = await computeStudentGradeSummaries(eligibleIds, Number(sourceSection.grade_level));
    const schoolYear = await getActiveSchoolYear();
    const secLabel = formatSectionLabel(sourceSection);
    const cleanRemarks = remarks ? String(remarks).trim().slice(0, 255) : null;

    const eligiblePlaceholders = eligibleIds.map(() => '?').join(',');
    const [result] = await pool.query(
      `UPDATE users SET enrollment_status = 'enrolled', is_active = 1
       WHERE role = 'student' AND section_id = ? AND enrollment_status = 'graduated' AND id IN (${eligiblePlaceholders})`,
      [sectionId, ...eligibleIds]
    );

    const logValues = eligibleIds.map((sid) => {
      const g = gradeSummaries.get(sid);
      return [
        sid,
        'undo_graduated',
        sourceSection.id,
        'Graduated',
        sourceSection.id,
        secLabel,
        Number(sourceSection.grade_level),
        Number(sourceSection.grade_level),
        sourceSection.strandCode || null,
        g ? g.generalAverage : null,
        schoolYear,
        req.user.id,
        cleanRemarks,
      ];
    });

    await pool.query(
      `INSERT INTO promotion_logs
        (student_id, action, from_section_id, from_section_label, to_section_id, to_section_label,
         from_grade_level, to_grade_level, strand_code, general_average, school_year, performed_by, remarks)
       VALUES ?`,
      [logValues]
    );

    try {
      const actValues = eligibleIds.map((sid) => [
        sid,
        `Graduation reversed; restored to ${secLabel} (${schoolYear})`.slice(0, 255),
      ]);
      await pool.query('INSERT INTO activity_log (student_id, description) VALUES ?', [actValues]);
    } catch (_) {}

    return res.json({
      success: true,
      restoredCount: result.affectedRows,
      message: `${result.affectedRows} student(s) restored to enrolled.`,
    });
  } catch (err) {
    console.error('undoGraduateAdvisoryStudents error:', err);
    return res.status(500).json({ success: false, message: 'Could not undo graduation.' });
  }
}

module.exports = {
  getRosterOverview,
  getMySections,
  getMySubjects,
  getMyAssignedClasses,
  updateStudentAvatar,
  getEclassData,
  saveEclassGrades,
  exportECRWorkbook,
  resetStudentPasswordByTeacher,
  getAdvisoryPromotionCandidates,
  promoteAdvisoryStudents,
  graduateAdvisoryStudents,
  undoGraduateAdvisoryStudents,
};

