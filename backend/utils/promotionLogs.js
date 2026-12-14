const pool = require('../config/db');
const { isNonGradedSubject } = require('./subjectMatcher');

let tableEnsured = false;

/**
 * Ensures the promotion_logs table exists (safe for serverless cold starts and local runs).
 */
async function ensurePromotionLogsTable() {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS promotion_logs (
      id                 INT AUTO_INCREMENT PRIMARY KEY,
      student_id         INT NOT NULL,
      action             ENUM('promoted', 'graduated', 'undo_graduated') NOT NULL,
      from_section_id    INT NULL,
      from_section_label VARCHAR(180) NULL,
      to_section_id      INT NULL,
      to_section_label   VARCHAR(180) NULL,
      from_grade_level   TINYINT NULL,
      to_grade_level     TINYINT NULL,
      strand_code        VARCHAR(30) NULL,
      general_average    DECIMAL(5,2) NULL,
      school_year        VARCHAR(40) NULL,
      performed_by       INT NOT NULL,
      remarks            VARCHAR(255) NULL,
      created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_promo_student (student_id),
      INDEX idx_promo_action (action),
      INDEX idx_promo_sy (school_year),
      INDEX idx_promo_created (created_at)
    )
  `);
  tableEnsured = true;
}

/**
 * Fetches the active school year string from system_settings (falls back gracefully).
 */
async function getActiveSchoolYear() {
  try {
    const [rows] = await pool.query(
      "SELECT setting_value FROM system_settings WHERE setting_key = 'school_year' LIMIT 1"
    );
    if (rows && rows[0] && rows[0].setting_value) {
      return String(rows[0].setting_value).trim();
    }
  } catch (_) {}
  const now = new Date();
  const y = now.getFullYear();
  return `${y} - ${y + 1}`;
}

const REQUIRED_TERMS = ['1st Term', '2nd Term', '3rd Term'];

function normalizeTermBucket(rawTerm) {
  const s = String(rawTerm || '').trim().toLowerCase();
  if (!s) return null;
  if (s.includes('1st') || s.includes('first') || s === 't1' || s === '1') return '1st Term';
  if (s.includes('2nd') || s.includes('second') || s === 't2' || s === '2') return '2nd Term';
  if (s.includes('3rd') || s.includes('third') || s === 't3' || s === '3') return '3rd Term';
  return null;
}

/**
 * Computes per-student subject averages, overall general average, failing subject count,
 * and term completeness (1st Term, 2nd Term, 3rd Term) for promotion eligibility.
 */
async function computeStudentGradeSummaries(studentIds, gradeLevel = null) {
  const map = new Map();
  if (!Array.isArray(studentIds) || !studentIds.length) return map;

  const placeholders = studentIds.map(() => '?').join(',');
  const params = [...studentIds];
  let gradeFilterSql = '';
  if (gradeLevel != null && Number(gradeLevel) > 0) {
    gradeFilterSql = ' AND (sub.grade_level IS NULL OR sub.grade_level = 0 OR sub.grade_level = ?)';
    params.push(Number(gradeLevel));
  }

  const [rows] = await pool.query(
    `SELECT g.student_id, g.subject_id, g.term, g.average,
            sub.code, sub.name, sub.classification, sub.grade_level
     FROM grades g
     LEFT JOIN subjects sub ON sub.id = g.subject_id
     WHERE g.student_id IN (${placeholders}) AND g.average IS NOT NULL${gradeFilterSql}`,
    params
  );

  // Track per-student subject averages and distinct graded terms
  const subjectGroups = new Map(); // sid -> Map<subjectId, number[]>
  const termSets = new Map();      // sid -> Set<'1st Term' | '2nd Term' | '3rd Term'>

  for (const r of rows) {
    if (isNonGradedSubject(r)) continue;
    const sid = Number(r.student_id);
    const subId = Number(r.subject_id);
    const avg = Number(r.average);
    if (isNaN(avg)) continue;

    if (!subjectGroups.has(sid)) subjectGroups.set(sid, new Map());
    const sMap = subjectGroups.get(sid);
    if (!sMap.has(subId)) sMap.set(subId, []);
    sMap.get(subId).push(avg);

    const bucket = normalizeTermBucket(r.term);
    if (bucket) {
      if (!termSets.has(sid)) termSets.set(sid, new Set());
      termSets.get(sid).add(bucket);
    }
  }

  for (const rawId of studentIds) {
    const sid = Number(rawId);
    const sMap = subjectGroups.get(sid);
    const tSet = termSets.get(sid) || new Set();
    const gradedTerms = REQUIRED_TERMS.filter((t) => tSet.has(t));
    const missingTerms = REQUIRED_TERMS.filter((t) => !tSet.has(t));
    const hasAllRequiredTerms = missingTerms.length === 0;

    if (!sMap || !sMap.size) {
      map.set(sid, {
        generalAverage: null,
        gradedSubjectsCount: 0,
        failingSubjectsCount: 0,
        gradedTerms,
        missingTerms,
        hasAllRequiredTerms: false,
        academicStatus: 'no_grades',
      });
      continue;
    }

    const avgs = [];
    for (const scores of sMap.values()) {
      const subAvg = scores.reduce((a, b) => a + b, 0) / scores.length;
      avgs.push(Math.round(subAvg * 100) / 100);
    }
    const sum = avgs.reduce((acc, v) => acc + v, 0);
    const generalAverage = Math.round((sum / avgs.length) * 100) / 100;
    const failingSubjectsCount = avgs.filter((v) => v < 75).length;

    let academicStatus = 'passing';
    if (!hasAllRequiredTerms) {
      academicStatus = 'incomplete_terms';
    } else if (generalAverage < 75 || failingSubjectsCount > 0) {
      academicStatus = 'failing';
    }

    map.set(sid, {
      generalAverage,
      gradedSubjectsCount: avgs.length,
      failingSubjectsCount,
      gradedTerms,
      missingTerms,
      hasAllRequiredTerms,
      academicStatus,
    });
  }

  return map;
}

module.exports = {
  REQUIRED_TERMS,
  ensurePromotionLogsTable,
  getActiveSchoolYear,
  computeStudentGradeSummaries,
};
