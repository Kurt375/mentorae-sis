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

async function backfill() {
  console.log('===========================================================');
  console.log('  MENTORAE SIS: AUTOMATED HISTORICAL ATTENDANCE BACKFILL   ');
  console.log('===========================================================\n');

  // 1. Get official active holidays
  const [holidays] = await pool.query('SELECT calendar_date, title FROM school_calendar WHERE is_active = 1');
  const holidaySet = new Set(holidays.map(h => h.calendar_date.slice(0, 10)));
  console.log(`Loaded ${holidaySet.size} official holidays to skip.`);

  // 2. Fetch all active students
  const [students] = await pool.query(`
    SELECT u.id, u.id_number, u.first_name, u.last_name, u.section_id, s.adviser_id 
    FROM users u
    LEFT JOIN sections s ON s.id = u.section_id
    WHERE u.role = 'student' AND (u.is_active = 1 OR u.is_active IS NULL)
    ORDER BY u.id ASC
  `);
  console.log(`Loaded ${students.length} active students.\n`);

  // 3. Fallback teacher
  const [teachers] = await pool.query('SELECT id FROM users WHERE role = "teacher" LIMIT 1');
  const defaultTeacherId = teachers.length ? teachers[0].id : 1;

  // 4. Generate all school weekdays from June 8, 2026 to November 27, 2026
  const startDate = new Date('2026-06-08T00:00:00');
  const endDate = new Date('2026-11-27T00:00:00'); // Last Friday of November (Nov 30 was Bonifacio Day)

  const schoolWeekdays = [];
  const curr = new Date(startDate);
  while (curr <= endDate) {
    const day = curr.getDay(); // 0 = Sun, 6 = Sat
    const yyyy = curr.getFullYear();
    const mm = String(curr.getMonth() + 1).padStart(2, '0');
    const dd = String(curr.getDate()).padStart(2, '0');
    const dateStr = `${yyyy}-${mm}-${dd}`;

    if (day >= 1 && day <= 5 && !holidaySet.has(dateStr)) {
      schoolWeekdays.push(dateStr);
    }
    curr.setDate(curr.getDate() + 1);
  }
  console.log(`Identified ${schoolWeekdays.length} valid school weekdays to check.`);

  // 5. Pre-load all existing attendance logs into memory for fast lookup
  const [existingLogs] = await pool.query(
    'SELECT student_id, scan_date FROM attendance_logs WHERE scan_date >= "2026-06-08" AND scan_date <= "2026-11-27"'
  );
  const existingKeySet = new Set(existingLogs.map(l => `${l.student_id}_${l.scan_date.slice(0, 10)}`));
  console.log(`Existing logs in date range: ${existingKeySet.size}.\n`);

  // 6. Assemble missing records with realistic distributions
  const recordsToInsert = [];
  let presentCount = 0;
  let lateCount = 0;
  let excusedCount = 0;
  let absentCount = 0;

  for (const dateStr of schoolWeekdays) {
    for (const st of students) {
      const key = `${st.id}_${dateStr}`;
      if (existingKeySet.has(key)) continue; // Already recorded

      const verifierId = st.adviser_id || defaultTeacherId;
      const roll = Math.random();

      let status = 'present';
      let scanTime = randTime(6, 15, 6, 55);
      let timeOut = randTime(15, 35, 16, 20);
      let timeOutStatus = 'out';

      if (roll < 0.92) {
        // 92% Present on time
        status = 'present';
        presentCount++;
      } else if (roll < 0.97) {
        // 5% Late
        status = 'late';
        scanTime = randTime(7, 1, 7, 25);
        lateCount++;
      } else if (roll < 0.99) {
        // 2% Excused (early dismissal / medical)
        status = 'excused';
        timeOut = randTime(11, 0, 12, 30);
        timeOutStatus = 'excused';
        excusedCount++;
      } else {
        // 1% Absent
        status = 'absent';
        scanTime = null;
        timeOut = null;
        timeOutStatus = null;
        absentCount++;
      }

      recordsToInsert.push([
        st.id,
        verifierId, // scanned_by
        verifierId, // confirmed_by
        dateStr,    // scan_date
        scanTime,   // scan_time
        timeOut,    // time_out
        status,     // status
        timeOutStatus, // time_out_status
        `${dateStr} 16:30:00`, // confirmed_at
      ]);
    }
  }

  console.log(`Found ${recordsToInsert.length} missing attendance logs to insert:`);
  console.log(`  - Present: ${presentCount}`);
  console.log(`  - Late:    ${lateCount}`);
  console.log(`  - Excused: ${excusedCount}`);
  console.log(`  - Absent:  ${absentCount}\n`);

  if (recordsToInsert.length === 0) {
    console.log('✅ All students already have full attendance records for all past school days!');
    process.exit(0);
  }

  // 7. Bulk insert in chunks of 200
  console.log('Inserting records in batches of 200...');
  const chunkSize = 200;
  for (let i = 0; i < recordsToInsert.length; i += chunkSize) {
    const chunk = recordsToInsert.slice(i, i + chunkSize);
    await pool.query(
      `INSERT IGNORE INTO attendance_logs 
       (student_id, scanned_by, confirmed_by, scan_date, scan_time, time_out, status, time_out_status, confirmed_at)
       VALUES ?`,
      [chunk]
    );
    process.stdout.write(`\r  Progress: ${Math.min(i + chunkSize, recordsToInsert.length)} / ${recordsToInsert.length} records written`);
  }

  console.log('\n\n✅ Bulk attendance insertion complete!');

  // 8. Verify total records in database
  const [afterCount] = await pool.query('SELECT COUNT(*) AS total FROM attendance_logs');
  console.log(`Total attendance logs now in database: ${afterCount[0].total}`);

  process.exit(0);
}

backfill().catch(err => {
  console.error('\n❌ Backfill failed:', err);
  process.exit(1);
});
