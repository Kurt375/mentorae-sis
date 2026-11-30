require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const pool = require('../config/db');

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randTime(startH, startM, endH, endM) {
  const h = randInt(startH, endH);
  const m = randInt(startM, endM);
  const s = randInt(0, 59);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

async function remix() {
  console.log('===========================================================');
  console.log('  REMIXING NOVEMBER 12-27 ATTENDANCE LOGS (REALISTIC)     ');
  console.log('===========================================================\n');

  const targetDates = [
    '2026-11-12',
    '2026-11-13',
    '2026-11-16',
    '2026-11-17',
    '2026-11-18',
    '2026-11-19',
    '2026-11-20',
    '2026-11-23',
    '2026-11-24',
    '2026-11-26',
    '2026-11-27',
  ];

  // 1. Get all active students with their sections/advisers
  const [students] = await pool.query(`
    SELECT u.id, u.id_number, u.first_name, u.last_name, u.section_id, s.adviser_id 
    FROM users u
    LEFT JOIN sections s ON s.id = u.section_id
    WHERE u.role = 'student' AND (u.is_active = 1 OR u.is_active IS NULL)
    ORDER BY u.id ASC
  `);
  console.log(`Processing ${students.length} students across ${targetDates.length} school dates.`);

  const [teachers] = await pool.query('SELECT id FROM users WHERE role = "teacher" LIMIT 1');
  const defaultTeacherId = teachers.length ? teachers[0].id : 6;

  // 2. Fetch all existing logs for these dates
  const [existingLogs] = await pool.query(
    'SELECT id, student_id, scan_date, status, scan_time FROM attendance_logs WHERE scan_date IN (?)',
    [targetDates]
  );
  console.log(`Found ${existingLogs.length} existing logs to update.`);

  const studentMap = new Map(students.map(s => [s.id, s]));

  let presentCount = 0;
  let lateCount = 0;
  let excusedCount = 0;
  let absentCount = 0;

  // We can update records in batches using CASE statements or bulk updates
  // Or delete and cleanly bulk-insert for these exact target dates to ensure consistency
  console.log('\nRefreshing attendance logs for target dates...');
  await pool.query('DELETE FROM attendance_logs WHERE scan_date IN (?)', [targetDates]);

  const newRecords = [];
  for (const dateStr of targetDates) {
    for (const st of students) {
      const verifierId = st.adviser_id || defaultTeacherId;
      const roll = Math.random();

      let status = 'present';
      let scanTime = randTime(6, 15, 6, 55);
      let timeOut = randTime(15, 35, 16, 20);
      let timeOutStatus = 'out';

      if (roll < 0.89) {
        // 89% Present on time
        status = 'present';
        presentCount++;
      } else if (roll < 0.95) {
        // 6% Late
        status = 'late';
        scanTime = randTime(7, 1, 7, 24);
        lateCount++;
      } else if (roll < 0.98) {
        // 3% Excused
        status = 'excused';
        timeOut = randTime(11, 0, 12, 30);
        timeOutStatus = 'excused';
        excusedCount++;
      } else {
        // 2% Absent
        status = 'absent';
        scanTime = null;
        timeOut = null;
        timeOutStatus = null;
        absentCount++;
      }

      newRecords.push([
        st.id,
        status === 'absent' ? null : verifierId, // scanned_by
        verifierId,                              // confirmed_by
        dateStr,                                 // scan_date
        scanTime,                                // scan_time
        timeOut,                                 // time_out
        status,                                  // status
        timeOutStatus,                           // time_out_status
        `${dateStr} 16:30:00`,                   // confirmed_at
      ]);
    }
  }

  console.log(`Generated ${newRecords.length} fresh realistic records:`);
  console.log(`  - Present: ${presentCount} (${((presentCount / newRecords.length) * 100).toFixed(1)}%)`);
  console.log(`  - Late:    ${lateCount} (${((lateCount / newRecords.length) * 100).toFixed(1)}%)`);
  console.log(`  - Excused: ${excusedCount} (${((excusedCount / newRecords.length) * 100).toFixed(1)}%)`);
  console.log(`  - Absent:  ${absentCount} (${((absentCount / newRecords.length) * 100).toFixed(1)}%)\n`);

  // Bulk insert in chunks of 200
  const chunkSize = 200;
  for (let i = 0; i < newRecords.length; i += chunkSize) {
    const chunk = newRecords.slice(i, i + chunkSize);
    await pool.query(
      `INSERT INTO attendance_logs 
       (student_id, scanned_by, confirmed_by, scan_date, scan_time, time_out, status, time_out_status, confirmed_at)
       VALUES ?`,
      [chunk]
    );
    process.stdout.write(`\r  Progress: ${Math.min(i + chunkSize, newRecords.length)} / ${newRecords.length} records written`);
  }

  console.log('\n\n✅ Bulk attendance refresh complete!');

  // Verify breakdown
  const [breakdown] = await pool.query(`
    SELECT scan_date, status, COUNT(*) AS count
    FROM attendance_logs
    WHERE scan_date IN (?)
    GROUP BY scan_date, status
    ORDER BY scan_date ASC, status ASC
  `, [targetDates]);
  console.table(breakdown);

  // Check Kurt's records
  const [kurtLogs] = await pool.query(`
    SELECT scan_date, status, scan_time, time_out 
    FROM attendance_logs 
    WHERE student_id = 4 AND scan_date >= '2026-11-12' AND scan_date <= '2026-11-27'
    ORDER BY scan_date ASC
  `);
  console.log('\nKurt Ifan Castillo sample records:');
  console.table(kurtLogs);

  process.exit(0);
}

remix().catch(err => {
  console.error('\n❌ Remix failed:', err);
  process.exit(1);
});
