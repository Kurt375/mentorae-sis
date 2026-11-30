require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const pool = require('../config/db');

async function analyze() {
  // 1. Get all declared holidays from school_calendar
  const [holidays] = await pool.query('SELECT calendar_date, title FROM school_calendar WHERE is_active = 1');
  const holidayMap = new Map(holidays.map(h => [h.calendar_date.slice(0, 10), h.title]));

  // 2. Count active students
  const [students] = await pool.query('SELECT id, id_number, first_name, last_name FROM users WHERE role = "student" AND (is_active = 1 OR is_active IS NULL)');
  console.log(`Active student count: ${students.length}`);

  // 3. Scan all weekdays from 2026-06-08 to 2026-11-30
  const startDate = new Date('2026-06-08T00:00:00');
  const endDate = new Date('2026-11-30T00:00:00');

  const [existingDateCounts] = await pool.query(`
    SELECT scan_date, COUNT(*) AS count 
    FROM attendance_logs 
    WHERE scan_date >= '2026-06-08' AND scan_date <= '2026-11-30'
    GROUP BY scan_date
  `);
  const existingMap = new Map(existingDateCounts.map(r => [r.scan_date.slice(0, 10), r.count]));

  const missingDates = [];
  const partialDates = [];
  const holidayDates = [];
  let totalSchoolDays = 0;

  const curr = new Date(startDate);
  while (curr <= endDate) {
    const day = curr.getDay(); // 0 = Sun, 6 = Sat
    const yyyy = curr.getFullYear();
    const mm = String(curr.getMonth() + 1).padStart(2, '0');
    const dd = String(curr.getDate()).padStart(2, '0');
    const dateStr = `${yyyy}-${mm}-${dd}`;

    if (day >= 1 && day <= 5) {
      // It's a weekday
      if (holidayMap.has(dateStr)) {
        holidayDates.push({ date: dateStr, holiday: holidayMap.get(dateStr) });
      } else {
        totalSchoolDays++;
        const count = existingMap.get(dateStr) || 0;
        if (count === 0) {
          missingDates.push(dateStr);
        } else if (count < students.length) {
          partialDates.push({ date: dateStr, count, missing: students.length - count });
        }
      }
    }
    curr.setDate(curr.getDate() + 1);
  }

  console.log(`Total expected school weekdays: ${totalSchoolDays}`);
  console.log(`Holidays encountered: ${holidayDates.length}`);
  console.log(`Completely missing school days: ${missingDates.length}`);
  console.log(`Partially recorded school days: ${partialDates.length}`);

  if (missingDates.length > 0) {
    console.log('\nMissing school dates:', missingDates);
  }
  if (partialDates.length > 0) {
    console.log('\nPartial school dates:', partialDates);
    const [missingStudent] = await pool.query(
      'SELECT u.id, u.id_number, u.first_name, u.last_name FROM users u WHERE u.role = "student" AND (u.is_active = 1 OR u.is_active IS NULL) AND u.id NOT IN (SELECT student_id FROM attendance_logs WHERE scan_date = ?)',
      [partialDates[0].date]
    );
    console.log(`Missing student on ${partialDates[0].date}:`, missingStudent);
    const [ramonLogs] = await pool.query('SELECT COUNT(*) AS total FROM attendance_logs WHERE student_id = ?', [missingStudent[0].id]);
    console.log(`Total logs for student ${missingStudent[0].id} (${missingStudent[0].first_name}):`, ramonLogs[0].total);
  }

  process.exit(0);
}

analyze().catch(err => {
  console.error(err);
  process.exit(1);
});
