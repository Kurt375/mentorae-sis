require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const fs = require('fs');
const path = require('path');
const pool = require('../config/db');

async function run() {
  console.log('Running Migration 026: School calendar and holidays...');
  const sql = fs.readFileSync(path.join(__dirname, '../db/migrations/026_school_calendar_and_holidays.sql'), 'utf8');
  
  // Remove SQL comments
  const cleanSql = sql.replace(/--.*$/gm, '');
  const statements = cleanSql
    .split(';')
    .map(s => s.trim())
    .filter(s => s.length > 0);

  for (const stmt of statements) {
    try {
      console.log('Executing:', stmt.slice(0, 50));
      await pool.query(stmt);
      console.log('Executed statement successfully.');
    } catch (err) {
      console.error('Statement error on stmt:', stmt.slice(0, 50), err);
    }
  }

  const [count] = await pool.query('SELECT COUNT(*) AS total FROM school_calendar');
  console.log('Total calendar entries in school_calendar:', count[0].total);

  const [cols] = await pool.query('SHOW COLUMNS FROM announcements LIKE "is_suspension"');
  console.log('announcements.is_suspension column exists:', cols.length > 0);

  process.exit(0);
}

run().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
