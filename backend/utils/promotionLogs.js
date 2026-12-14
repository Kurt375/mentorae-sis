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

/**
 * Computes per-student subject averages, overall general average, and failing subject count.
 * Returns a Map<studentId, { generalAverage, gradedSubjectsCount, failingSubjectsCount, academicStatus }>.
 */
async function computeStudentGradeSummaries(studentIds) {
  const map = new Map();
  if (!Array.isArray(studentIds) || !studentIds.length) return map;

  const placeholders = studentIds.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT g.student_id, g.subject_id, sub.code, sub.name, sub.classification, ROUND(AVG(g.average), 2) AS subjAvg
     FROM grades g
     LEFT JOIN subjects sub ON sub.id = g.subject_id
     WHERE g.student_id IN (${placeholders}) AND g.average IS NOT NULL
     GROUP BY g.student_id, g.subject_id, sub.code, sub.name, sub.classification`,
    studentIds
  );

  const grouped = new Map();
  for (const r of rows) {
    if (isNonGradedSubject(r)) continue;
    const sid = Number(r.student_id);
    if (!grouped.has(sid)) grouped.set(sid, []);
    grouped.get(sid).push(Number(r.subjAvg));
  }

  for (const rawId of studentIds) {
    const sid = Number(rawId);
    const avgs = grouped.get(sid) || [];
    if (!avgs.length) {
      map.set(sid, {
        generalAverage: null,
        gradedSubjectsCount: 0,
        failingSubjectsCount: 0,
        academicStatus: 'no_grades',
      });
      continue;
    }
    const sum = avgs.reduce((acc, v) => acc + v, 0);
    const generalAverage = Math.round((sum / avgs.length) * 100) / 100;
    const failingSubjectsCount = avgs.filter((v) => v < 75).length;
    const academicStatus =
      generalAverage < 75 || failingSubjectsCount > 0 ? 'failing' : 'passing';
    map.set(sid, {
      generalAverage,
      gradedSubjectsCount: avgs.length,
      failingSubjectsCount,
      academicStatus,
    });
  }

  return map;
}

module.exports = {
  ensurePromotionLogsTable,
  getActiveSchoolYear,
  computeStudentGradeSummaries,
};
