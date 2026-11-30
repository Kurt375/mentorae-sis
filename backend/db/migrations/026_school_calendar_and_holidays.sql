-- Migration 026: School calendar, holidays, and automatic class suspensions
CREATE TABLE IF NOT EXISTS school_calendar (
  id INT AUTO_INCREMENT PRIMARY KEY,
  calendar_date DATE NOT NULL,
  title VARCHAR(150) NOT NULL,
  type ENUM('regular_holiday', 'special_non_working', 'school_suspension', 'term_break') NOT NULL DEFAULT 'school_suspension',
  description TEXT NULL,
  announcement_id INT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_calendar_date_title (calendar_date, title),
  INDEX idx_calendar_date (calendar_date),
  INDEX idx_calendar_active (is_active),
  INDEX idx_calendar_announcement (announcement_id)
);

-- Pre-seed Philippine Regular and Special Non-Working Holidays for SY 2026-2027
INSERT IGNORE INTO school_calendar (calendar_date, title, type, description) VALUES
  ('2026-01-01', 'New Year''s Day', 'regular_holiday', 'Regular national holiday'),
  ('2026-04-02', 'Maundy Thursday', 'regular_holiday', 'Holy Week'),
  ('2026-04-03', 'Good Friday', 'regular_holiday', 'Holy Week'),
  ('2026-04-04', 'Black Saturday', 'special_non_working', 'Holy Week'),
  ('2026-04-09', 'Araw ng Kagitingan (Day of Valor)', 'regular_holiday', 'Regular national holiday'),
  ('2026-05-01', 'Labor Day', 'regular_holiday', 'Regular national holiday'),
  ('2026-06-12', 'Independence Day', 'regular_holiday', 'Philippine Independence Day'),
  ('2026-08-21', 'Ninoy Aquino Day', 'special_non_working', 'Special non-working holiday'),
  ('2026-08-31', 'National Heroes Day', 'regular_holiday', 'Regular national holiday (Last Monday of August)'),
  ('2026-11-01', 'All Saints'' Day', 'special_non_working', 'Undas special non-working holiday'),
  ('2026-11-02', 'All Souls'' Day', 'special_non_working', 'Undas special non-working holiday'),
  ('2026-11-30', 'Bonifacio Day', 'regular_holiday', 'Regular national holiday'),
  ('2026-12-08', 'Feast of the Immaculate Conception', 'special_non_working', 'Special non-working holiday'),
  ('2026-12-24', 'Christmas Eve', 'special_non_working', 'Special non-working holiday'),
  ('2026-12-25', 'Christmas Day', 'regular_holiday', 'Regular national holiday'),
  ('2026-12-30', 'Rizal Day', 'regular_holiday', 'Regular national holiday'),
  ('2026-12-31', 'Last Day of the Year', 'special_non_working', 'Special non-working holiday'),
  ('2027-01-01', 'New Year''s Day', 'regular_holiday', 'Regular national holiday'),
  ('2027-02-10', 'Chinese New Year', 'special_non_working', 'Special non-working holiday'),
  ('2027-02-25', 'EDSA People Power Revolution Anniversary', 'special_non_working', 'Special non-working holiday'),
  ('2027-03-25', 'Maundy Thursday', 'regular_holiday', 'Holy Week'),
  ('2027-03-26', 'Good Friday', 'regular_holiday', 'Holy Week'),
  ('2027-03-27', 'Black Saturday', 'special_non_working', 'Holy Week'),
  ('2027-04-09', 'Araw ng Kagitingan', 'regular_holiday', 'Regular national holiday'),
  ('2027-05-01', 'Labor Day', 'regular_holiday', 'Regular national holiday'),
  ('2027-06-12', 'Independence Day', 'regular_holiday', 'Regular national holiday');

-- Add is_suspension column to announcements table if not present
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS is_suspension TINYINT(1) NOT NULL DEFAULT 0;
