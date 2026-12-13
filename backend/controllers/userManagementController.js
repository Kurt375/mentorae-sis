const bcrypt = require('bcrypt');
const crypto = require('crypto');
const XLSX = require('xlsx');
const ExcelJS = require('exceljs');
const pool = require('../config/db');
const { parsePagination, paginatedMeta } = require('../utils/pagination');
const { notify } = require('../utils/notifications');
const { ensurePromotionLogsTable, getActiveSchoolYear } = require('../utils/promotionLogs');

/** Shared by the single-create route AND bulk import, so both always
 * generate ID numbers / emails the exact same way. */
async function nextIdNumber() {
  const year = new Date().getFullYear().toString().slice(-2);
  const [[{ count }]] = await pool.query("SELECT COUNT(*) AS count FROM users WHERE id_number LIKE ?", [`${year}-%`]);
  let next = count + 1;
  let idNumber;
  for (let attempt = 0; attempt < 20; attempt++) {
    idNumber = `${year}-${String(next).padStart(5, '0')}`;
    const [existing] = await pool.query('SELECT 1 FROM users WHERE id_number = ?', [idNumber]);
    if (!existing[0]) break;
    next++;
  }
  return idNumber;
}

async function uniqueEmail(firstName, lastName, role) {
  const slugFirst = firstName.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const slugLast = lastName.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const roleSlug = role.trim().toLowerCase();
  const base = `${slugFirst}.${slugLast}@${roleSlug}.tshs.edu.ph`;
  let email = base;
  let suffix = 1;
  while (true) {
    const [existing] = await pool.query('SELECT 1 FROM users WHERE email = ?', [email]);
    if (!existing[0]) break;
    suffix++;
    email = `${slugFirst}.${slugLast}${suffix}@${roleSlug}.tshs.edu.ph`;
  }
  return email;
}

/**
 * Shared WHERE-clause builder for the users table, used by both the
 * paginated directory (listUsers) and the export (exportUsers) so the
 * "download" button always exports exactly what's on screen -- same
 * role filter, same search term.
 */
function buildUserFilter(query) {
  const conditions = [];
  const params = [];

  const role = query.role && query.role !== 'All' ? query.role.toLowerCase() : null;
  if (role) {
    conditions.push('u.role = ?');
    params.push(role);
  }

  // Grade level (Grade 11 or 12)
  if (query.grade_level) {
    const gl = parseInt(query.grade_level, 10);
    if (!isNaN(gl)) {
      if (role === 'student') {
        conditions.push('studSec.grade_level = ?');
        params.push(gl);
      } else if (role === 'teacher') {
        conditions.push('advSec.grade_level = ?');
        params.push(gl);
      } else {
        conditions.push('(studSec.grade_level = ? OR advSec.grade_level = ?)');
        params.push(gl, gl);
      }
    }
  }

  // Strand / Cluster
  if (query.strand_id) {
    const sid = parseInt(query.strand_id, 10);
    if (!isNaN(sid)) {
      if (role === 'student') {
        conditions.push('studSec.strand_id = ?');
        params.push(sid);
      } else if (role === 'teacher') {
        conditions.push('advSec.strand_id = ?');
        params.push(sid);
      } else {
        conditions.push('(studSec.strand_id = ? OR advSec.strand_id = ?)');
        params.push(sid, sid);
      }
    }
  }

  // Section
  if (query.section_id) {
    const secId = parseInt(query.section_id, 10);
    if (!isNaN(secId)) {
      if (role === 'student') {
        conditions.push('u.section_id = ?');
        params.push(secId);
      } else if (role === 'teacher') {
        conditions.push('advSec.id = ?');
        params.push(secId);
      } else {
        conditions.push('(u.section_id = ? OR advSec.id = ?)');
        params.push(secId, secId);
      }
    }
  }

  // Status (Active / Inactive)
  if (query.status) {
    const s = String(query.status).toLowerCase();
    if (s === 'active' || s === '1' || s === 'enrolled') {
      conditions.push('u.is_active = 1');
    } else if (s === 'inactive' || s === '0' || s === 'graduated') {
      conditions.push('u.is_active = 0');
    }
  }

  // Teacher advisory role
  if (query.advisory_role) {
    const adv = String(query.advisory_role).toLowerCase();
    if (adv === 'lead') {
      conditions.push('advSec.adviser_id = u.id');
    } else if (adv === 'co') {
      conditions.push('advSec.co_adviser_id = u.id');
    } else if (adv === 'adviser') {
      conditions.push('(advSec.adviser_id = u.id OR advSec.co_adviser_id = u.id)');
    } else if (adv === 'none') {
      conditions.push('advSec.id IS NULL');
    }
  }

  // Parent student link status
  if (query.has_student) {
    const hs = String(query.has_student).toLowerCase();
    if (hs === 'yes' || hs === '1' || hs === 'true') {
      conditions.push('EXISTS (SELECT 1 FROM parent_student_links psl WHERE psl.parent_id = u.id)');
    } else if (hs === 'no' || hs === '0' || hs === 'false') {
      conditions.push('NOT EXISTS (SELECT 1 FROM parent_student_links psl WHERE psl.parent_id = u.id)');
    }
  }

  if (query.search) {
    conditions.push(`(
      u.first_name LIKE ? OR u.last_name LIKE ? OR u.middle_initial LIKE ? OR
      u.email LIKE ? OR u.personal_email LIKE ? OR u.id_number LIKE ? OR
      u.contact_number LIKE ? OR u.role LIKE ? OR u.program LIKE ? OR
      CONCAT(u.first_name, ' ', u.last_name) LIKE ? OR
      advSec.name LIKE ? OR
      studSec.name LIKE ? OR
      (u.is_active = 1 AND ? IN ('active','Active')) OR
      (u.is_active = 0 AND ? IN ('inactive','Inactive'))
    )`);
    const like = `%${query.search}%`;
    const term = query.search;
    params.push(like, like, like, like, like, like, like, like, like, like, like, like, term, term);
  }

  return { whereClause: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

/** GET /api/users/generate-id?role=Student — next sequential ID for the current year */
async function generateId(req, res) {
  try {
    const idNumber = await nextIdNumber();
    return res.json({ success: true, idNumber });
  } catch (err) {
    console.error('generateId error:', err);
    return res.status(500).json({ success: false, message: 'Could not generate an ID number.' });
  }
}

/** GET /api/users/generate-email?firstName=&lastName=&role= */
async function generateEmail(req, res) {
  const { firstName, lastName, role } = req.query;
  if (!firstName || !lastName || !role) {
    return res.status(400).json({ success: false, message: 'firstName, lastName, and role are required.' });
  }
  try {
    const email = await uniqueEmail(firstName, lastName, role);
    return res.json({ success: true, email });
  } catch (err) {
    console.error('generateEmail error:', err);
    return res.status(500).json({ success: false, message: 'Could not generate an email.' });
  }
}

/** POST /api/users — create a user account. Uses the admin-supplied password if given, otherwise auto-generates a temporary one. */
async function createUser(req, res) {
  const {
    firstName, middleInitial, lastName, contactNumber, idNumber, email, role, sectionId, password, program, parentName,
    childNames, advisorySectionId, advisoryRole, subjectIds, parentContactNumber,
  } = req.body;

  const validRoles = ['Student', 'Teacher', 'Parent', 'Admin', 'Security'];
  const validPrograms = ['none', '4ps', 'aral'];
  if (!firstName || !lastName || !contactNumber || !idNumber || !email || !role || !validRoles.includes(role)) {
    return res.status(400).json({ success: false, message: 'All fields are required and role must be valid.' });
  }

  const nameRegex = /^[a-zA-ZñÑáéíóúÁÉÍÓÚ\s.\-']{2,50}$/;
  if (!nameRegex.test(firstName.trim())) {
    return res.status(400).json({ success: false, message: 'First name must contain letters only (minimum 2 characters).' });
  }
  if (!nameRegex.test(lastName.trim())) {
    return res.status(400).json({ success: false, message: 'Last name must contain letters only (minimum 2 characters).' });
  }

  if (role === 'Student' && !/^\d{12}$/.test(idNumber.trim())) {
    return res.status(400).json({ success: false, message: 'Student LRN must be exactly 12 digits (numeric only).' });
  }

  if (contactNumber && !/^09\d{9}$/.test(contactNumber.trim())) {
    return res.status(400).json({ success: false, message: 'Contact number must be an 11-digit Philippine mobile number starting with 09.' });
  }
  if (parentContactNumber && !/^09\d{9}$/.test(parentContactNumber.trim())) {
    return res.status(400).json({ success: false, message: 'Parent contact number must be an 11-digit Philippine mobile number starting with 09.' });
  }

  const userProgram = role === 'Student' && validPrograms.includes(program) ? program : 'none';

  if (password !== undefined && password !== null && password !== '' && password.length < 8) {
    return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
  }

  // Pre-check duplicate ID / LRN to provide a helpful message
  const [existingId] = await pool.query('SELECT id, role FROM users WHERE id_number = ?', [idNumber.trim()]);
  if (existingId.length) {
    return res.status(409).json({
      success: false,
      message: role === 'Student'
        ? `A student or user with LRN / ID "${idNumber.trim()}" already exists.`
        : `A user with ID "${idNumber.trim()}" already exists.`
    });
  }

  // Pre-check duplicate email across institutional and personal emails
  const cleanEmail = email.trim().toLowerCase();
  const [existingEmail] = await pool.query(
    'SELECT id, id_number FROM users WHERE email = ? OR personal_email = ? LIMIT 1',
    [cleanEmail, cleanEmail]
  );
  if (existingEmail.length) {
    return res.status(409).json({
      success: false,
      message: `The email "${cleanEmail}" is already registered to another account (ID: ${existingEmail[0].id_number}). Each user must have a unique email address.`
    });
  }

  if (password) {
    if (password.length < 8) {
      return res.status(400).json({ success: false, message: 'Manual password must be at least 8 characters long.' });
    }
    const missing = [];
    if (!/[A-Z]/.test(password)) missing.push('an uppercase letter (A-Z)');
    if (!/[a-z]/.test(password)) missing.push('a lowercase letter (a-z)');
    if (!/[0-9]/.test(password)) missing.push('a number (0-9)');
    if (!/[^A-Za-z0-9]/.test(password)) missing.push('a special character (e.g. !@#$%^&*)');
    if (missing.length > 0) {
      return res.status(400).json({ success: false, message: `Manual password must include ${missing.join(', ')}.` });
    }
  }

  try {
    const usingManualPassword = !!password;
    // Auto-generated accounts use the person's own ID number as their starting
    // password -- easy to remember/hand out, but exactly why must_change_password
    // is forced on: a predictable password must not stay in place.
    const tempPassword = usingManualPassword ? password : idNumber;
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    const mustChangePassword = usingManualPassword ? 0 : 1;

    const [result] = await pool.query(
      `INSERT INTO users (role, program, id_number, first_name, middle_initial, last_name, contact_number, email, password_hash, must_change_password, temp_password, section_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        role.toLowerCase(),
        userProgram,
        idNumber,
        firstName,
        middleInitial || null,
        lastName,
        contactNumber,
        email,
        passwordHash,
        mustChangePassword,
        tempPassword,
        role === 'Student' ? sectionId || null : null,
      ]
    );

    // New-account notification: tells the user their account was created and
    // that they can attach a personal email (Profile page) for real-time updates.
    await notify({
      recipientId: result.insertId,
      type: 'account_created',
      title: 'Welcome to Mentorae',
      message: `Your ${role} account has been created. Go to your Profile to review your details and add a personal email for real-time updates.`,
    });

    // Student accounts: Auto-link to existing Parent account (Smart Sibling Linking),
    // or automatically create a new Parent Portal account if not registered yet.
    let parentLinkMessage = null;
    let createdParent = null;

    if (role === 'Student' && parentName && parentName.trim()) {
      const typedName = parentName.trim().toLowerCase().replace(/\s+/g, ' ');
      const cleanParentPhone = parentContactNumber ? cleanPhone(parentContactNumber) : '';

      // 1. Search for existing parent by phone OR full name
      let existingParent = null;
      if (cleanParentPhone) {
        const [byPhone] = await pool.query(
          `SELECT id, id_number, first_name, last_name, email, contact_number FROM users
           WHERE role = 'parent' AND contact_number = ?`,
          [cleanParentPhone]
        );
        if (byPhone.length >= 1) existingParent = byPhone[0];
      }

      if (!existingParent) {
        const [byName] = await pool.query(
          `SELECT id, id_number, first_name, last_name, email, contact_number FROM users
           WHERE role = 'parent' AND LOWER(TRIM(CONCAT(first_name, ' ', last_name))) = ?`,
          [typedName]
        );
        if (byName.length >= 1) existingParent = byName[0];
      }

      if (existingParent) {
        // Smart Sibling Linking: Link to existing registered parent without duplicating
        await pool.query(
          'INSERT IGNORE INTO parent_student_links (parent_id, student_id) VALUES (?, ?)',
          [existingParent.id, result.insertId]
        );
        if (cleanParentPhone && !existingParent.contact_number) {
          await pool.query('UPDATE users SET contact_number = ? WHERE id = ?', [cleanParentPhone, existingParent.id]);
        }
        parentLinkMessage = `Linked to existing parent account: ${existingParent.first_name} ${existingParent.last_name} (${existingParent.id_number}).`;
      } else {
        // Auto-create new parent account
        const parsedP = parseFullName(parentName);
        if (parsedP.firstName && parsedP.lastName) {
          const parentIdNumber = await nextIdNumber();
          const parentEmail = await uniqueEmail(parsedP.firstName, parsedP.lastName, 'Parent');
          const parentTempPassword = parentIdNumber; // Default temporary password = ID number
          const parentHash = await bcrypt.hash(parentTempPassword, 10);

          const [newParentRes] = await pool.query(
            `INSERT INTO users (role, program, id_number, first_name, middle_initial, last_name, contact_number, email, password_hash, must_change_password, temp_password)
             VALUES ('parent', 'none', ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
            [
              parentIdNumber,
              parsedP.firstName,
              parsedP.middleInitial || null,
              parsedP.lastName,
              cleanParentPhone || null,
              parentEmail,
              parentHash,
              parentTempPassword,
            ]
          );

          await pool.query(
            'INSERT IGNORE INTO parent_student_links (parent_id, student_id) VALUES (?, ?)',
            [newParentRes.insertId, result.insertId]
          );

          await notify({
            recipientId: newParentRes.insertId,
            type: 'account_created',
            title: 'Welcome to Mentorae',
            message: `Your Parent account has been created and linked to student ${firstName} ${lastName}. Go to your Profile to review your details and add a personal email for real-time updates.`,
          });

          createdParent = {
            idNumber: parentIdNumber,
            name: `${parsedP.firstName} ${parsedP.middleInitial ? parsedP.middleInitial + ' ' : ''}${parsedP.lastName}`.trim(),
            email: parentEmail,
            tempPassword: parentTempPassword,
            contactNumber: cleanParentPhone || '—',
          };

          parentLinkMessage = `New Parent account automatically created for ${createdParent.name} (${parentIdNumber}) and linked to ${firstName}.`;
        }
      }
    }

    // Parent accounts: the reverse direction -- match each typed child name
    // (comma-separated) against existing Student accounts and link them.
    // Same one-match-or-report-back approach as the Student->Parent case above.
    let childLinkMessages = [];
    if (role === 'Parent' && childNames && childNames.trim()) {
      const names = childNames.split(',').map((n) => n.trim()).filter(Boolean);
      for (const rawName of names) {
        const typedName = rawName.toLowerCase().replace(/\s+/g, ' ');
        const [studentMatches] = await pool.query(
          `SELECT id, first_name, last_name FROM users
           WHERE role = 'student' AND LOWER(TRIM(CONCAT(first_name, ' ', last_name))) = ?`,
          [typedName]
        );
        if (studentMatches.length === 1) {
          await pool.query(
            'INSERT IGNORE INTO parent_student_links (parent_id, student_id) VALUES (?, ?)',
            [result.insertId, studentMatches[0].id]
          );
          childLinkMessages.push(`Linked to student: ${studentMatches[0].first_name} ${studentMatches[0].last_name}.`);
        } else if (studentMatches.length === 0) {
          childLinkMessages.push(`No student account matching "${rawName}" was found -- not linked. Check the spelling, create the student account first, or fix this later in the Parent-Student Links table.`);
        } else {
          childLinkMessages.push(`More than one student account matches "${rawName}" -- not automatically linked to avoid linking the wrong one. Resolve this manually in the Parent-Student Links table.`);
        }
      }
    }

    // Teacher accounts: optionally make them the adviser of one section,
    // and record which subjects they're authorized to handle.
    let advisoryMessage = null;
    if (role === 'Teacher' && advisorySectionId) {
      const [[section]] = await pool.query('SELECT id FROM sections WHERE id = ?', [advisorySectionId]);
      if (section) {
        if (advisoryRole === 'co') {
          await pool.query('UPDATE sections SET co_adviser_id = ? WHERE id = ?', [result.insertId, advisorySectionId]);
          advisoryMessage = 'Set as co-adviser of the selected section.';
        } else {
          await pool.query('UPDATE sections SET adviser_id = ? WHERE id = ?', [result.insertId, advisorySectionId]);
          advisoryMessage = 'Set as adviser of the selected section.';
        }
      } else {
        advisoryMessage = 'That advisory section could not be found -- not assigned.';
      }
    }
    if (role === 'Teacher' && Array.isArray(subjectIds) && subjectIds.length) {
      const values = subjectIds.map((subjectId) => [result.insertId, subjectId]);
      await pool.query('INSERT IGNORE INTO teacher_subjects (teacher_id, subject_id) VALUES ?', [values]);
    }

    return res.json({
      success: true,
      message: `${firstName} ${lastName} created as ${role}.`,
      // Only sent back when auto-generated — shown once, admin must share it with the new user.
      // When the admin set the password manually, nothing is echoed back.
      ...(usingManualPassword ? {} : { tempPassword }),
      ...(parentLinkMessage ? { parentLinkMessage } : {}),
      ...(createdParent ? { createdParent } : {}),
      ...(childLinkMessages.length ? { childLinkMessages } : {}),
      ...(advisoryMessage ? { advisoryMessage } : {}),
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'That ID number or email is already in use.' });
    }
    console.error('createUser error:', err);
    return res.status(500).json({ success: false, message: 'Could not create user.' });
  }
}

/** GET /api/users?role=&search=&page=&limit= */
async function listUsers(req, res) {
  try {
    const { page, limit, offset } = parsePagination(req.query, { limit: 500, maxLimit: 2000 });
    const { whereClause, params } = buildUserFilter(req.query);

    const [[{ total }]] = await pool.query(
      `SELECT COUNT(DISTINCT u.id) AS total
       FROM users u
       LEFT JOIN sections advSec ON (advSec.adviser_id = u.id OR advSec.co_adviser_id = u.id)
       LEFT JOIN sections studSec ON studSec.id = u.section_id
       ${whereClause}`,
      params
    );

    const [rows] = await pool.query(
      `SELECT u.id, u.role, u.id_number, u.first_name, u.middle_initial, u.last_name, u.contact_number, u.email,
              u.is_active, u.created_at, u.profile_picture_url, u.temp_password, u.must_change_password,
              advSec.id AS advisory_section_id, advSec.name AS advisory_section_name, advSec.grade_level AS advisory_grade_level,
              advSec.adviser_id AS advisory_lead_id, advSec.co_adviser_id AS advisory_co_id,
              advSt.code AS advisory_strand_code,
              studSec.id AS student_section_id, studSec.name AS student_section_name, studSec.grade_level AS student_grade_level,
              studSt.code AS student_strand_code
       FROM users u
       LEFT JOIN sections advSec ON (advSec.adviser_id = u.id OR advSec.co_adviser_id = u.id)
       LEFT JOIN strands advSt ON advSt.id = advSec.strand_id
       LEFT JOIN sections studSec ON studSec.id = u.section_id
       LEFT JOIN strands studSt ON studSt.id = studSec.strand_id
       ${whereClause}
       ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const users = rows.map((u) => {
      let advisoryClass = null;
      let advisoryRole = null;
      if (u.advisory_section_name) {
        if (u.advisory_co_id === u.id) advisoryRole = 'co';
        else if (u.advisory_lead_id === u.id) advisoryRole = 'lead';

        const parts = [];
        if (u.advisory_grade_level) parts.push(`Grade ${u.advisory_grade_level}`);
        if (u.advisory_strand_code) parts.push(u.advisory_strand_code);
        const prefix = parts.join(' - ');
        advisoryClass = prefix ? `${prefix} (${u.advisory_section_name})` : u.advisory_section_name;
      }

      let studentSection = null;
      if (u.student_section_name) {
        const parts = [];
        if (u.student_grade_level) parts.push(`Grade ${u.student_grade_level}`);
        if (u.student_strand_code) parts.push(u.student_strand_code);
        const prefix = parts.join(' - ');
        studentSection = prefix ? `${prefix} (${u.student_section_name})` : u.student_section_name;
      }

      return {
        ...u,
        advisoryClass,
        advisoryRole,
        studentSection,
      };
    });

    return res.json({ success: true, users, ...paginatedMeta(total, page, limit) });
  } catch (err) {
    console.error('listUsers error:', err);
    return res.status(500).json({ success: false, message: 'Could not load users.' });
  }
}

/**
 * GET /api/users/export?role=&search=&format=csv|xlsx
 * Exports the users directory -- respects the exact same role/search
 * filter as the on-screen table (via buildUserFilter), so "Download"
 * exports whatever the admin is currently looking at, not everyone.
 */
async function exportUsers(req, res) {
  try {
    const { whereClause, params } = buildUserFilter(req.query);
    const [rows] = await pool.query(
      `SELECT u.role, u.id_number, u.first_name, u.middle_initial, u.last_name, u.contact_number, u.email,
              u.temp_password, u.is_active, u.created_at,
              advSec.name AS advisory_section_name, advSec.grade_level AS advisory_grade_level, advSt.code AS advisory_strand_code,
              advSec.adviser_id AS advisory_lead_id, advSec.co_adviser_id AS advisory_co_id,
              studSec.name AS student_section_name, studSec.grade_level AS student_grade_level, studSt.code AS student_strand_code
       FROM users u
       LEFT JOIN sections advSec ON (advSec.adviser_id = u.id OR advSec.co_adviser_id = u.id)
       LEFT JOIN strands advSt ON advSt.id = advSec.strand_id
       LEFT JOIN sections studSec ON studSec.id = u.section_id
       LEFT JOIN strands studSt ON studSt.id = studSec.strand_id
       ${whereClause}
       ORDER BY u.created_at DESC`,
      params
    );

    const headers = ['Role', 'LRN / ID Number', 'First Name', 'M.I.', 'Last Name', 'Section / Advisory', 'Contact Number', 'Email', 'Initial / Generated Password', 'Status', 'Date Added'];
    const dataRows = rows.map((u) => {
      let sectionOrAdvisory = '—';
      if (u.role === 'teacher') {
        if (u.advisory_section_name) {
          const parts = [];
          if (u.advisory_grade_level) parts.push(`Grade ${u.advisory_grade_level}`);
          if (u.advisory_strand_code) parts.push(u.advisory_strand_code);
          const prefix = parts.join(' - ');
          const isCo = u.advisory_co_id === u.id;
          const rolePrefix = isCo ? 'Co-Advisory' : 'Advisory';
          sectionOrAdvisory = `${rolePrefix}: ${prefix ? `${prefix} (${u.advisory_section_name})` : u.advisory_section_name}`;
        } else {
          sectionOrAdvisory = 'No Advisory';
        }
      } else if (u.role === 'student') {
        if (u.student_section_name) {
          const parts = [];
          if (u.student_grade_level) parts.push(`Grade ${u.student_grade_level}`);
          if (u.student_strand_code) parts.push(u.student_strand_code);
          const prefix = parts.join(' - ');
          sectionOrAdvisory = prefix ? `${prefix} (${u.student_section_name})` : u.student_section_name;
        } else {
          sectionOrAdvisory = 'Unassigned';
        }
      }
      let formattedDate = '—';
      if (u.created_at) {
        try {
          formattedDate = new Date(u.created_at).toISOString().slice(0, 10);
        } catch {
          formattedDate = String(u.created_at).slice(0, 10);
        }
      }
      return [
        u.role.charAt(0).toUpperCase() + u.role.slice(1),
        String(u.id_number || ''),
        u.first_name || '',
        u.middle_initial || '',
        u.last_name || '',
        sectionOrAdvisory,
        u.contact_number || '',
        u.email || '',
        u.temp_password || 'Private (Changed)',
        u.is_active ? 'Active' : 'Inactive',
        formattedDate,
      ];
    });

    const format = (req.query.format || (req.path?.endsWith('.csv') ? 'csv' : 'xlsx')).toLowerCase();

    // CSV export fallback if explicitly requested
    if (format === 'csv') {
      const escapeCsv = (val) => `"${String(val).replace(/"/g, '""')}"`;
      let csv = headers.map(escapeCsv).join(',') + '\n';
      for (const row of dataRows) {
        csv += row.map(escapeCsv).join(',') + '\n';
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="users-directory.csv"');
      return res.send(csv);
    }

    // Default: High-visibility Excel (.xlsx) workbook using ExcelJS
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Mentorae SIS';
    wb.lastModifiedBy = 'Mentorae SIS Admin';
    wb.created = new Date();
    wb.modified = new Date();

    const ws = wb.addWorksheet('User Accounts', {
      views: [{ state: 'frozen', xSplit: 0, ySplit: 1, activeCell: 'A2' }],
      properties: { defaultRowHeight: 22 }
    });

    ws.columns = [
      { header: 'Role', key: 'role', width: 14 },
      { header: 'LRN / ID Number', key: 'idNumber', width: 22 },
      { header: 'First Name', key: 'firstName', width: 22 },
      { header: 'M.I.', key: 'middleInitial', width: 8 },
      { header: 'Last Name', key: 'lastName', width: 22 },
      { header: 'Section / Advisory', key: 'sectionOrAdvisory', width: 36 },
      { header: 'Contact Number', key: 'contactNumber', width: 20 },
      { header: 'Email', key: 'email', width: 35 },
      { header: 'Initial / Generated Password', key: 'tempPassword', width: 30 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Date Added', key: 'dateAdded', width: 16 },
    ];

    const headerRow = ws.getRow(1);
    headerRow.height = 30;
    headerRow.eachCell((cell) => {
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF0A5C2C' },
      };
      cell.font = {
        name: 'Segoe UI',
        size: 11,
        bold: true,
        color: { argb: 'FFFFFFFF' },
      };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = {
        top: { style: 'medium', color: { argb: 'FF07421F' } },
        bottom: { style: 'medium', color: { argb: 'FF07421F' } },
        left: { style: 'thin', color: { argb: 'FF15803D' } },
        right: { style: 'thin', color: { argb: 'FF15803D' } },
      };
    });

    dataRows.forEach((rowValues, idx) => {
      const row = ws.addRow(rowValues);
      row.height = 22;
      const isEven = idx % 2 === 0;
      row.eachCell((cell, colNum) => {
        cell.font = { name: 'Segoe UI', size: 10, color: { argb: 'FF1F2937' } };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: isEven ? 'FFFFFFFF' : 'FFF9FAFB' },
        };
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
          bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
          left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
          right: { style: 'thin', color: { argb: 'FFE5E7EB' } },
        };

        if ([1, 2, 4, 7, 9, 10, 11].includes(colNum)) {
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
        } else {
          cell.alignment = { vertical: 'middle', horizontal: 'left' };
        }

        // Keep ID / LRN Number formatted as text to preserve leading zeros
        if (colNum === 2) {
          cell.numFmt = '@';
        }

        // Highlight Active / Inactive status for quick visibility
        if (colNum === 10) {
          if (cell.value === 'Active') {
            cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FF15803D' } };
          } else {
            cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FFDC2626' } };
          }
        }
      });
    });

    ws.autoFilter = 'A1:K1';

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="users-directory.xlsx"');
    return res.send(buffer);
  } catch (err) {
    console.error('exportUsers error:', err);
    return res.status(500).json({ success: false, message: 'Could not export users.' });
  }
}

/** GET /api/users/:id */
async function getUser(req, res) {
  try {
    const [[user]] = await pool.query(
      `SELECT id, role, id_number, first_name, middle_initial, last_name, contact_number, email, program, is_active, section_id, profile_picture_url, created_at
       FROM users WHERE id = ?`,
      [req.params.id]
    );
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    let adviserSectionId = null;
    let advisoryRole = 'lead';
    let subjectIds = [];
    let parentName = '';
    let childrenNames = '';

    if (user.role === 'teacher') {
      const [[section]] = await pool.query('SELECT id, adviser_id, co_adviser_id FROM sections WHERE adviser_id = ? OR co_adviser_id = ? LIMIT 1', [user.id, user.id]);
      if (section) {
        adviserSectionId = section.id;
        if (section.co_adviser_id === user.id) {
          advisoryRole = 'co';
        }
      }
      const [subjects] = await pool.query('SELECT subject_id FROM teacher_subjects WHERE teacher_id = ?', [user.id]);
      subjectIds = subjects.map(s => s.subject_id);
    } else if (user.role === 'student') {
      const [parents] = await pool.query(
        `SELECT CONCAT(p.first_name, ' ', p.last_name) AS name
         FROM parent_student_links l
         JOIN users p ON p.id = l.parent_id
         WHERE l.student_id = ? LIMIT 1`,
        [user.id]
      );
      if (parents.length) parentName = parents[0].name;
    } else if (user.role === 'parent') {
      const [children] = await pool.query(
        `SELECT CONCAT(s.first_name, ' ', s.last_name) AS name
         FROM parent_student_links l
         JOIN users s ON s.id = l.student_id
         WHERE l.parent_id = ?`,
        [user.id]
      );
      childrenNames = children.map(c => c.name).join(', ');
    }

    return res.json({
      success: true,
      user: {
        ...user,
        adviserSectionId,
        advisoryRole,
        subjectIds,
        parent_name: parentName,
        children_names: childrenNames,
      }
    });
  } catch (err) {
    console.error('getUser error:', err);
    return res.status(500).json({ success: false, message: 'Could not load user details.' });
  }
}

/** PATCH /api/users/:id */
async function updateUser(req, res) {
  const {
    isActive,
    archived,
    sectionId,
    avatarBase64,
    firstName,
    middleInitial,
    lastName,
    contactNumber,
    email,
    personalEmail,
    idNumber,
    program,
    parentName,
    childrenNames,
    adviserSectionId,
    advisoryRole,
    subjectIds
  } = req.body;
  try {
    const [[user]] = await pool.query('SELECT id, role FROM users WHERE id = ?', [req.params.id]);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const updates = [];
    const params = [];

    if (isActive !== undefined) {
      updates.push('is_active = ?');
      params.push(isActive ? 1 : 0);
    }
    if (archived !== undefined) {
      updates.push('is_active = ?');
      params.push(archived ? 0 : 1);
    }
    const nameRegex = /^[a-zA-ZñÑáéíóúÁÉÍÓÚ\s.\-']{2,50}$/;
    if (firstName !== undefined) {
      if (typeof firstName !== 'string' || !nameRegex.test(firstName.trim())) {
        return res.status(400).json({ success: false, message: 'First name must contain letters only (minimum 2 characters).' });
      }
      updates.push('first_name = ?');
      params.push(firstName.trim());
    }
    if (middleInitial !== undefined) {
      updates.push('middle_initial = ?');
      params.push(typeof middleInitial === 'string' ? middleInitial.trim().slice(0, 3) || null : null);
    }
    if (lastName !== undefined) {
      if (typeof lastName !== 'string' || !nameRegex.test(lastName.trim())) {
        return res.status(400).json({ success: false, message: 'Last name must contain letters only (minimum 2 characters).' });
      }
      updates.push('last_name = ?');
      params.push(lastName.trim());
    }
    if (contactNumber !== undefined) {
      if (typeof contactNumber === 'string' && contactNumber.trim()) {
        const cleanVal = contactNumber.trim();
        if (!/^09\d{9}$/.test(cleanVal)) {
          return res.status(400).json({ success: false, message: 'Contact number must be an 11-digit Philippine mobile number starting with 09.' });
        }
        updates.push('contact_number = ?');
        params.push(cleanVal);
      } else {
        updates.push('contact_number = ?');
        params.push(null);
      }
    }
    if (email !== undefined) {
      if (typeof email !== 'string' || !email.trim()) {
        return res.status(400).json({ success: false, message: 'Email cannot be empty.' });
      }
      const cleanEmail = email.trim().toLowerCase();
      const [dupEmail] = await pool.query(
        'SELECT id, id_number FROM users WHERE (email = ? OR personal_email = ?) AND id != ? LIMIT 1',
        [cleanEmail, cleanEmail, req.params.id]
      );
      if (dupEmail.length) {
        return res.status(409).json({
          success: false,
          message: `The email "${cleanEmail}" is already registered to another user (ID: ${dupEmail[0].id_number}).`
        });
      }
      updates.push('email = ?');
      params.push(cleanEmail);
    }
    if (personalEmail !== undefined) {
      if (personalEmail && typeof personalEmail === 'string' && personalEmail.trim()) {
        const cleanPEmail = personalEmail.trim().toLowerCase();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(cleanPEmail)) {
          return res.status(400).json({ success: false, message: 'Please enter a valid personal email address.' });
        }
        const [dupPEmail] = await pool.query(
          'SELECT id, id_number FROM users WHERE (email = ? OR personal_email = ?) AND id != ? LIMIT 1',
          [cleanPEmail, cleanPEmail, req.params.id]
        );
        if (dupPEmail.length) {
          return res.status(409).json({
            success: false,
            message: `The personal email "${cleanPEmail}" is already registered to another user (ID: ${dupPEmail[0].id_number}).`
          });
        }
        updates.push('personal_email = ?');
        params.push(cleanPEmail);
      } else {
        updates.push('personal_email = ?');
        params.push(null);
      }
    }
    if (idNumber !== undefined) {
      if (typeof idNumber !== 'string' || !idNumber.trim()) {
        return res.status(400).json({ success: false, message: 'LRN / ID Number cannot be empty.' });
      }
      if (user.role === 'student' && !/^\d{12}$/.test(idNumber.trim())) {
        return res.status(400).json({ success: false, message: 'Student LRN must be exactly 12 digits (numeric only).' });
      }
      const [dup] = await pool.query('SELECT id FROM users WHERE id_number = ? AND id != ?', [idNumber.trim(), req.params.id]);
      if (dup.length) {
        return res.status(409).json({ success: false, message: `The LRN / ID "${idNumber.trim()}" is already in use by another user.` });
      }
      updates.push('id_number = ?');
      params.push(idNumber.trim());
    }
    if (program !== undefined && user.role === 'student') {
      updates.push('program = ?');
      params.push(program);
    }

    if (sectionId !== undefined) {
      if (user.role !== 'student') {
        return res.status(400).json({ success: false, message: 'Only students can be assigned to a section.' });
      }
      if (sectionId !== null) {
        const [[section]] = await pool.query('SELECT id FROM sections WHERE id = ?', [sectionId]);
        if (!section) {
          return res.status(400).json({ success: false, message: 'That section does not exist.' });
        }
      }
      updates.push('section_id = ?');
      params.push(sectionId);
    }

    if (avatarBase64 !== undefined) {
      if (user.role !== 'student') {
        return res.status(403).json({ success: false, message: 'Only student profile photos can be updated in admin user management.' });
      }
      if (avatarBase64 && !/^data:image\/(png|jpe?g|webp);base64,/.test(avatarBase64)) {
        return res.status(400).json({ success: false, message: 'Profile picture must be a PNG, JPG, or WEBP image.' });
      }
      updates.push('profile_picture_url = ?');
      params.push(avatarBase64 || null);
    }

    if (updates.length) {
      params.push(req.params.id);
      await pool.query(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
    }

    if (user.role === 'teacher') {
      if (adviserSectionId !== undefined) {
        await pool.query('UPDATE sections SET adviser_id = NULL WHERE adviser_id = ?', [user.id]);
        await pool.query('UPDATE sections SET co_adviser_id = NULL WHERE co_adviser_id = ?', [user.id]);
        if (adviserSectionId) {
          if (advisoryRole === 'co') {
            await pool.query('UPDATE sections SET co_adviser_id = ? WHERE id = ?', [user.id, adviserSectionId]);
          } else {
            await pool.query('UPDATE sections SET adviser_id = ? WHERE id = ?', [user.id, adviserSectionId]);
          }
        }
      }
      if (Array.isArray(subjectIds)) {
        await pool.query('DELETE FROM teacher_subjects WHERE teacher_id = ?', [user.id]);
        if (subjectIds.length) {
          const values = subjectIds.map(sId => [user.id, sId]);
          await pool.query('INSERT IGNORE INTO teacher_subjects (teacher_id, subject_id) VALUES ?', [values]);
        }
      }
    }

    if (user.role === 'parent' && childrenNames !== undefined) {
      await pool.query('DELETE FROM parent_student_links WHERE parent_id = ?', [user.id]);
      if (childrenNames && childrenNames.trim()) {
        const rawNames = childrenNames.split(',').map(n => n.trim()).filter(Boolean);
        for (const rawName of rawNames) {
          const [studentMatches] = await pool.query(
            "SELECT id FROM users WHERE role = 'student' AND (CONCAT(first_name, ' ', last_name) = ? OR last_name = ?)",
            [rawName, rawName]
          );
          if (studentMatches.length >= 1) {
            await pool.query(
              'INSERT IGNORE INTO parent_student_links (parent_id, student_id) VALUES (?, ?)',
              [user.id, studentMatches[0].id]
            );
          }
        }
      }
    }

    if (user.role === 'student' && parentName !== undefined) {
      await pool.query('DELETE FROM parent_student_links WHERE student_id = ?', [user.id]);
      if (parentName && parentName.trim()) {
        const [parentMatches] = await pool.query(
          "SELECT id FROM users WHERE role = 'parent' AND (CONCAT(first_name, ' ', last_name) = ? OR last_name = ?)",
          [parentName.trim(), parentName.trim()]
        );
        if (parentMatches.length >= 1) {
          await pool.query(
            'INSERT IGNORE INTO parent_student_links (parent_id, student_id) VALUES (?, ?)',
            [parentMatches[0].id, user.id]
          );
        }
      }
    }

    return res.json({ success: true, message: 'User updated.' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'That email is already in use.' });
    }
    console.error('updateUser error:', err);
    return res.status(500).json({ success: false, message: 'Could not update user.' });
  }
}

/** DELETE /api/users/:id */
async function deleteUser(req, res) {
  try {
    const [result] = await pool.query('DELETE FROM users WHERE id = ?', [req.params.id]);
    if (!result.affectedRows) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }
    return res.json({ success: true, message: 'User deleted.' });
  } catch (err) {
    console.error('deleteUser error:', err);
    return res.status(500).json({ success: false, message: 'Could not delete user.' });
  }
}

/** GET /api/users/parent-links?parentId=&studentId= — list parent-student links (optionally filtered) */
async function listParentLinks(req, res) {
  try {
    const conditions = [];
    const params = [];
    if (req.query.parentId) {
      conditions.push('l.parent_id = ?');
      params.push(req.query.parentId);
    }
    if (req.query.studentId) {
      conditions.push('l.student_id = ?');
      params.push(req.query.studentId);
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const [rows] = await pool.query(
      `SELECT l.id, l.parent_id, l.student_id,
              CONCAT(p.first_name, ' ', p.last_name) AS parentName, p.email AS parentEmail,
              CONCAT(s.first_name, ' ', s.last_name) AS studentName, s.id_number AS studentIdNumber,
              sec.grade_level AS gradeLevel, sec.name AS sectionName, st.code AS strandCode, st.id AS strandId
       FROM parent_student_links l
       JOIN users p ON p.id = l.parent_id
       JOIN users s ON s.id = l.student_id
       LEFT JOIN sections sec ON sec.id = s.section_id
       LEFT JOIN strands st ON st.id = sec.strand_id
       ${whereClause}
       ORDER BY s.last_name, s.first_name`,
      params
    );
    return res.json({ success: true, links: rows });
  } catch (err) {
    console.error('listParentLinks error:', err);
    return res.status(500).json({ success: false, message: 'Could not load parent-student links.' });
  }
}

/** POST /api/users/parent-links  { parentId, studentId } — link a parent to their child */
async function linkParentToStudent(req, res) {
  const { parentId, studentId } = req.body;
  if (!parentId || !studentId) {
    return res.status(400).json({ success: false, message: 'parentId and studentId are required.' });
  }
  try {
    const [[parent]] = await pool.query('SELECT role FROM users WHERE id = ?', [parentId]);
    const [[student]] = await pool.query('SELECT role FROM users WHERE id = ?', [studentId]);
    if (!parent || parent.role !== 'parent') {
      return res.status(400).json({ success: false, message: 'That parent account was not found.' });
    }
    if (!student || student.role !== 'student') {
      return res.status(400).json({ success: false, message: 'That student account was not found.' });
    }

    await pool.query('INSERT INTO parent_student_links (parent_id, student_id) VALUES (?, ?)', [parentId, studentId]);

    await notify({
      recipientId: parentId,
      type: 'account_created',
      title: 'Child linked to your account',
      message: 'A student has been linked to your parent account. You can now view their progress and attendance.',
    });

    return res.json({ success: true, message: 'Parent linked to student.' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'This parent is already linked to this student.' });
    }
    console.error('linkParentToStudent error:', err);
    return res.status(500).json({ success: false, message: 'Could not link parent to student.' });
  }
}

/** DELETE /api/users/parent-links/:id — remove a parent-student link */
async function unlinkParentFromStudent(req, res) {
  try {
    const [result] = await pool.query('DELETE FROM parent_student_links WHERE id = ?', [req.params.id]);
    if (!result.affectedRows) {
      return res.status(404).json({ success: false, message: 'Link not found.' });
    }
    return res.json({ success: true, message: 'Link removed.' });
  } catch (err) {
    console.error('unlinkParentFromStudent error:', err);
    return res.status(500).json({ success: false, message: 'Could not remove link.' });
  }
}

/**
 * GET /api/users/students?strandId=&gradeLevel=&sectionId=&unassigned=&enrollmentStatus=&search=
 * Purpose-built, filterable student list for section-assignment / promotion / graduation
 * tooling (as opposed to the generic listUsers, which powers the main directory table).
 * By default excludes graduated students unless enrollmentStatus is explicitly passed.
 */
async function listStudents(req, res) {
  try {
    const conditions = ["u.role = 'student'"];
    const params = [];

    if (req.query.strandId) {
      conditions.push('sec.strand_id = ?');
      params.push(req.query.strandId);
    }
    if (req.query.gradeLevel) {
      conditions.push('sec.grade_level = ?');
      params.push(req.query.gradeLevel);
    }
    if (req.query.sectionId) {
      conditions.push('u.section_id = ?');
      params.push(req.query.sectionId);
    }
    if (req.query.unassigned === 'true') {
      conditions.push('u.section_id IS NULL');
    }
    if (req.query.enrollmentStatus === 'all') {
      // no filter — show every status including graduated
    } else if (req.query.enrollmentStatus) {
      conditions.push('u.enrollment_status = ?');
      params.push(req.query.enrollmentStatus);
    } else {
      conditions.push("u.enrollment_status != 'graduated'");
    }
    if (req.query.search) {
      conditions.push(`(u.first_name LIKE ? OR u.last_name LIKE ? OR u.id_number LIKE ? OR CONCAT(u.first_name, ' ', u.last_name) LIKE ?)`);
      const like = `%${req.query.search}%`;
      params.push(like, like, like, like);
    }

    const [rows] = await pool.query(
      `SELECT u.id, u.id_number AS idNumber, u.first_name AS firstName, u.middle_initial AS middleInitial,
              u.last_name AS lastName, u.section_id AS sectionId, u.enrollment_status AS enrollmentStatus,
              sec.grade_level AS gradeLevel, sec.name AS sectionName, sec.strand_id AS strandId, st.code AS strandCode
       FROM users u
       LEFT JOIN sections sec ON sec.id = u.section_id
       LEFT JOIN strands st ON st.id = sec.strand_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY st.code, sec.grade_level, sec.name, u.last_name, u.first_name
       LIMIT 2000`,
      params
    );
    return res.json({ success: true, students: rows });
  } catch (err) {
    console.error('listStudents error:', err);
    return res.status(500).json({ success: false, message: 'Could not load students.' });
  }
}

/** POST /api/users/bulk-assign-section  { studentIds: [...], userIds: [...], sectionId: number|null } */
async function bulkAssignSection(req, res) {
  const { studentIds, userIds, sectionId } = req.body;
  const targetIds = Array.isArray(userIds) && userIds.length ? userIds : (Array.isArray(studentIds) ? studentIds : []);
  if (!targetIds.length) {
    return res.status(400).json({ success: false, message: 'Select at least one user or student.' });
  }
  try {
    if (sectionId !== null && sectionId !== undefined && sectionId !== '') {
      const [[section]] = await pool.query('SELECT id, name FROM sections WHERE id = ?', [sectionId]);
      if (!section) {
        return res.status(400).json({ success: false, message: 'That section does not exist.' });
      }
    }
    const cleanSectionId = (sectionId === '' || sectionId === undefined) ? null : sectionId;
    const placeholders = targetIds.map(() => '?').join(',');

    // Find which of the selected users are students
    const [matchingUsers] = await pool.query(
      `SELECT id, role FROM users WHERE id IN (${placeholders})`,
      targetIds
    );
    const studentUsers = matchingUsers.filter(u => u.role === 'student');
    const nonStudentCount = matchingUsers.length - studentUsers.length;

    if (!studentUsers.length) {
      return res.status(400).json({
        success: false,
        message: 'None of the selected accounts are students. Only student accounts can be enrolled in a section.'
      });
    }

    const studentPlaceholders = studentUsers.map(() => '?').join(',');
    const [result] = await pool.query(
      `UPDATE users SET section_id = ? WHERE role = 'student' AND id IN (${studentPlaceholders})`,
      [cleanSectionId, ...studentUsers.map(u => u.id)]
    );

    let msg = `${result.affectedRows} student(s) assigned to section.`;
    if (nonStudentCount > 0) {
      msg += ` (${nonStudentCount} non-student account${nonStudentCount === 1 ? '' : 's'} were skipped)`;
    }

    return res.json({
      success: true,
      message: msg,
      affectedRows: result.affectedRows,
      skippedCount: nonStudentCount
    });
  } catch (err) {
    console.error('bulkAssignSection error:', err);
    return res.status(500).json({ success: false, message: 'Could not bulk-assign section.' });
  }
}

/**
 * POST /api/users/promote — Deprecated for Admin.
 * Student promotion is exclusively handled by Class Advisers in Teacher Class Management.
 */
async function promoteStudents(req, res) {
  return res.status(403).json({
    success: false,
    message: 'Student promotion is exclusively managed by Class Advisers in Teacher Class Management.',
  });
}

/**
 * POST /api/users/graduate — Deprecated for Admin.
 * Student graduation is exclusively handled by Grade 12 Class Advisers in Teacher Class Management.
 */
async function graduateStudents(req, res) {
  return res.status(403).json({
    success: false,
    message: 'Student graduation is exclusively managed by Class Advisers in Teacher Class Management.',
  });
}

/**
 * POST /api/users/undo-graduate — Deprecated for Admin.
 * Reversing graduation is exclusively handled by Class Advisers in Teacher Class Management.
 */
async function undoGraduateStudents(req, res) {
  return res.status(403).json({
    success: false,
    message: 'Reversing graduation is exclusively managed by Class Advisers in Teacher Class Management.',
  });
}

/**
 * Helper to query promotion & graduation audit records with filters.
 */
async function queryPromotionReportRows(query = {}) {
  await ensurePromotionLogsTable();

  const conditions = ['1 = 1'];
  const params = [];

  if (query.action && ['promoted', 'graduated', 'undo_graduated'].includes(query.action)) {
    conditions.push('pl.action = ?');
    params.push(query.action);
  }
  if (query.strandCode && query.strandCode !== 'all') {
    conditions.push('pl.strand_code = ?');
    params.push(query.strandCode);
  }
  if (query.schoolYear && query.schoolYear !== 'all') {
    conditions.push('pl.school_year = ?');
    params.push(query.schoolYear);
  }
  if (query.search && String(query.search).trim()) {
    const like = `%${String(query.search).trim()}%`;
    conditions.push(`(
      s.first_name LIKE ? OR s.last_name LIKE ? OR s.id_number LIKE ?
      OR CONCAT(s.first_name, ' ', s.last_name) LIKE ?
      OR CONCAT(s.last_name, ', ', s.first_name) LIKE ?
      OR adv.first_name LIKE ? OR adv.last_name LIKE ?
      OR CONCAT(adv.first_name, ' ', adv.last_name) LIKE ?
      OR pl.from_section_label LIKE ? OR pl.to_section_label LIKE ?
    )`);
    params.push(like, like, like, like, like, like, like, like, like, like);
  }

  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 500, 1), 2000);

  const [rows] = await pool.query(
    `SELECT pl.id, pl.student_id AS studentId, pl.action,
            pl.from_section_id AS fromSectionId, pl.from_section_label AS fromSectionLabel,
            pl.to_section_id AS toSectionId, pl.to_section_label AS toSectionLabel,
            pl.from_grade_level AS fromGradeLevel, pl.to_grade_level AS toGradeLevel,
            pl.strand_code AS strandCode, pl.general_average AS generalAverage,
            pl.school_year AS schoolYear, pl.remarks, pl.created_at AS createdAt,
            s.id_number AS studentIdNumber, s.first_name AS studentFirstName,
            s.middle_initial AS studentMiddleInitial, s.last_name AS studentLastName,
            s.enrollment_status AS currentEnrollmentStatus,
            adv.id AS adviserId, adv.id_number AS adviserIdNumber,
            adv.first_name AS adviserFirstName, adv.middle_initial AS adviserMiddleInitial,
            adv.last_name AS adviserLastName
     FROM promotion_logs pl
     LEFT JOIN users s ON s.id = pl.student_id
     LEFT JOIN users adv ON adv.id = pl.performed_by
     WHERE ${conditions.join(' AND ')}
     ORDER BY pl.created_at DESC, pl.id DESC
     LIMIT ?`,
    [...params, limit]
  );

  return rows.map((r) => {
    const studentName = r.studentFirstName || r.studentLastName
      ? `${r.studentLastName || ''}, ${r.studentFirstName || ''}${r.studentMiddleInitial ? ' ' + r.studentMiddleInitial + '.' : ''}`.replace(/^,\s*/, '').trim()
      : `Student #${r.studentId}`;
    const adviserName = r.adviserFirstName || r.adviserLastName
      ? `${r.adviserFirstName || ''} ${r.adviserMiddleInitial ? r.adviserMiddleInitial + '. ' : ''}${r.adviserLastName || ''}`.trim()
      : 'Class Adviser';
    return {
      id: r.id,
      studentId: r.studentId,
      studentIdNumber: r.studentIdNumber || '—',
      studentName,
      currentEnrollmentStatus: r.currentEnrollmentStatus || 'enrolled',
      action: r.action,
      fromSectionId: r.fromSectionId,
      fromSectionLabel: r.fromSectionLabel || '—',
      toSectionId: r.toSectionId,
      toSectionLabel: r.toSectionLabel || '—',
      fromGradeLevel: r.fromGradeLevel,
      toGradeLevel: r.toGradeLevel,
      strandCode: r.strandCode || '—',
      generalAverage: r.generalAverage !== null && r.generalAverage !== undefined ? Number(r.generalAverage) : null,
      schoolYear: r.schoolYear || '—',
      adviserId: r.adviserId,
      adviserIdNumber: r.adviserIdNumber || '',
      adviserName,
      remarks: r.remarks || '',
      createdAt: r.createdAt,
    };
  });
}

/**
 * GET /api/users/promotion-report
 * Read-only Admin audit report of adviser-processed student promotions and graduations.
 */
async function getPromotionReport(req, res) {
  try {
    const records = await queryPromotionReportRows(req.query);

    const [[counts]] = await pool.query(`
      SELECT
        SUM(CASE WHEN action = 'promoted' THEN 1 ELSE 0 END) AS totalPromoted,
        SUM(CASE WHEN action = 'graduated' THEN 1 ELSE 0 END) AS totalGraduated,
        SUM(CASE WHEN action = 'undo_graduated' THEN 1 ELSE 0 END) AS totalRestored,
        COUNT(*) AS totalRecords
      FROM promotion_logs
    `);

    const [syRows] = await pool.query(
      `SELECT DISTINCT school_year FROM promotion_logs WHERE school_year IS NOT NULL AND school_year != '' ORDER BY school_year DESC`
    );
    const activeSY = await getActiveSchoolYear();
    const schoolYears = [...new Set([activeSY, ...syRows.map((r) => r.school_year)].filter(Boolean))];

    return res.json({
      success: true,
      records,
      summary: {
        totalPromoted: Number(counts?.totalPromoted || 0),
        totalGraduated: Number(counts?.totalGraduated || 0),
        totalRestored: Number(counts?.totalRestored || 0),
        totalRecords: Number(counts?.totalRecords || 0),
      },
      activeSchoolYear: activeSY,
      schoolYears,
    });
  } catch (err) {
    console.error('getPromotionReport error:', err);
    return res.status(500).json({ success: false, message: 'Could not load promotion & graduation report.' });
  }
}

/**
 * GET /api/users/promotion-report/export
 * Downloads the filtered Promotion & Graduation Report as an Excel (.xlsx) workbook.
 */
async function exportPromotionReport(req, res) {
  try {
    const records = await queryPromotionReportRows({ ...req.query, limit: 2000 });
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Mentorae SIS';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Promotion & Graduation Report', {
      views: [{ state: 'frozen', ySplit: 4 }],
    });

    sheet.mergeCells('A1:K1');
    const titleCell = sheet.getCell('A1');
    titleCell.value = 'MENTORAE SIS — STUDENT PROMOTION & GRADUATION REPORT';
    titleCell.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
    titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF14532D' } };
    titleCell.alignment = { vertical: 'middle', horizontal: 'center' };
    sheet.getRow(1).height = 28;

    sheet.mergeCells('A2:K2');
    const subCell = sheet.getCell('A2');
    const generatedAt = new Date().toLocaleString('en-PH', { timeZone: 'Asia/Manila' });
    subCell.value = `Generated on ${generatedAt}  |  Total Records: ${records.length}  |  Processed by Class Advisers`;
    subCell.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF334155' } };
    subCell.alignment = { vertical: 'middle', horizontal: 'center' };
    sheet.getRow(2).height = 20;

    sheet.addRow([]);

    const headers = [
      'Date & Time',
      'School Year',
      'Student ID',
      'Student Name',
      'Action',
      'Cluster',
      'From Section',
      'To Section / Status',
      'General Average',
      'Processed By (Adviser)',
      'Remarks',
    ];
    const headerRow = sheet.addRow(headers);
    headerRow.height = 24;
    headerRow.eachCell((cell) => {
      cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF166534' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
    });

    const actionLabels = {
      promoted: 'Promoted',
      graduated: 'Graduated',
      undo_graduated: 'Restored (Undo Graduation)',
    };

    records.forEach((r, idx) => {
      const dt = r.createdAt
        ? new Date(r.createdAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })
        : '—';
      const row = sheet.addRow([
        dt,
        r.schoolYear,
        r.studentIdNumber,
        r.studentName,
        actionLabels[r.action] || r.action,
        r.strandCode,
        r.fromSectionLabel,
        r.toSectionLabel,
        r.generalAverage !== null ? r.generalAverage.toFixed(2) : 'N/A',
        r.adviserName,
        r.remarks || '',
      ]);
      const bg = idx % 2 === 1 ? 'FFF8FAFC' : 'FFFFFFFF';
      row.eachCell((cell) => {
        cell.font = { name: 'Calibri', size: 10 };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        };
      });
    });

    sheet.columns = [
      { width: 22 },
      { width: 15 },
      { width: 16 },
      { width: 28 },
      { width: 22 },
      { width: 12 },
      { width: 32 },
      { width: 32 },
      { width: 16 },
      { width: 26 },
      { width: 30 },
    ];

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Mentorae_Promotion_Graduation_Report_${new Date().toISOString().slice(0, 10)}.xlsx"`
    );
    await workbook.xlsx.write(res);
    return res.end();
  } catch (err) {
    console.error('exportPromotionReport error:', err);
    return res.status(500).json({ success: false, message: 'Could not export promotion & graduation report.' });
  }
}

/**
 * GET /api/users/bulk-import/template — a starter .xlsx with the exact
 * expected column headers, so admins don't have to guess the format.
 */
/**
 * GET /api/users/bulk-import/template — Multi-tab Mentorae .xlsx template
 * matching the user's Google Sheet:
 *   - Tab 1: "Student/Parent" (LRN, Name of student, Sex, Contact Number, Grade Level, Strand, Section, Status, Parent's Name, Parent's Contact Number)
 *   - Tab 2: "Teacher" (Name, Contact Number, Advisory Section, Subjects Handled)
 */
async function downloadImportTemplate(req, res) {
  try {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Mentorae SIS';
    wb.lastModifiedBy = 'Mentorae SIS Admin';
    wb.created = new Date();
    wb.modified = new Date();

    // ==========================================
    // 1. Tab 1: Student-Parent (Matches Student/Parent in Google Sheets)
    // ==========================================
    const wsStudent = wb.addWorksheet('Student-Parent', {
      views: [{ state: 'frozen', xSplit: 0, ySplit: 1, activeCell: 'A2' }]
    });

    wsStudent.columns = [
      { header: 'LRN', key: 'lrn', width: 18 },
      { header: 'Name of student', key: 'nameOfStudent', width: 28 },
      { header: 'Sex', key: 'sex', width: 12 },
      { header: 'Contact Number', key: 'contactNumber', width: 18 },
      { header: 'Grade Level', key: 'gradeLevel', width: 15 },
      { header: 'Cluster', key: 'strand', width: 14 },
      { header: 'Section', key: 'section', width: 32 },
      { header: 'Status(Student, 4ps or Aral Program)', key: 'status', width: 34 },
      { header: "Parent's Name", key: 'parentName', width: 26 },
      { header: "Parent's Contact Number", key: 'parentContact', width: 22 },
    ];

    const studentHeader = wsStudent.getRow(1);
    studentHeader.height = 30;
    studentHeader.eachCell((cell) => {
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

    const studentSampleRows = [
      ['10774111001', 'Adrian M. Suelto', 'Male', '0917-628-3491', 'Grade 11', 'ABM', 'Accountancy', 'Student', 'Roberto M. Suelto', '0917-482-6310'],
      ['10774111002', 'Angelica R. Maligalig', 'Female', '0926-913-5742', 'Grade 11', 'STEM', 'Engineering', '4Ps', 'Marissa R. Maligalig', '0926-715-3048'],
      ['10774112003', 'Joshua P. Castillo', 'Male', '0908-245-7813', 'Grade 12', 'HUMSS', 'Criminology 1', 'Student', 'Ernesto P. Castillo', '0908-392-7461'],
    ];

    studentSampleRows.forEach((r, idx) => {
      const row = wsStudent.addRow(r);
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
        if ([1, 3, 4, 5, 6, 8, 10].includes(colNum)) {
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
        } else {
          cell.alignment = { vertical: 'middle', horizontal: 'left' };
        }
      });
    });

    wsStudent.autoFilter = 'A1:J1';

    // Dropdown validations for rows 2..500
    for (let r = 2; r <= 500; r++) {
      wsStudent.getCell(`C${r}`).dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: ['"Male,Female"'],
      };
      wsStudent.getCell(`E${r}`).dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: ['"Grade 11,Grade 12,11,12"'],
      };
      wsStudent.getCell(`F${r}`).dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: ['"STEM,ABM,HUMSS,ASSH,BAE,HE,H&T"'],
      };
      wsStudent.getCell(`H${r}`).dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: ['"Student,4Ps,Aral Program"'],
      };
    }

    // ==========================================
    // 2. Tab 2: Teacher
    // ==========================================
    const wsTeacher = wb.addWorksheet('Teacher', {
      views: [{ state: 'frozen', xSplit: 0, ySplit: 1, activeCell: 'A2' }]
    });

    wsTeacher.columns = [
      { header: 'Name', key: 'name', width: 26 },
      { header: 'Contact Number', key: 'contactNumber', width: 18 },
      { header: 'Advisory Section', key: 'advisorySection', width: 30 },
      { header: 'Subjects Handled', key: 'subjectsHandled', width: 50 },
    ];

    const teacherHeader = wsTeacher.getRow(1);
    teacherHeader.height = 30;
    teacherHeader.eachCell((cell) => {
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

    const teacherSampleRows = [
      ['Andrey M. Augustine', '09612345678', 'Arts & Social Sciences 1', 'Creative Composition, Philippine Governance'],
      ['Benice I. Zuela', '09612345679', 'Arts & Social Sciences 1 (Co-Adviser)', 'Finite Mathematics 1, Physics 1'],
      ['Charmaine N. Cruz', '09612345671', 'Sports Management', 'Human Movement 1'],
      ['Dan E. Daranobo', '09612345672', 'Education 1', 'Creative Writing, English for Academic and Professional Purposes'],
      ['Elsa A. Macy', '09612345673', 'Biomedical Engineering (Co-Adviser)', 'Physics 1, Chemistry 1'],
    ];

    teacherSampleRows.forEach((r, idx) => {
      const row = wsTeacher.addRow(r);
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
        if (colNum === 2) {
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
        } else {
          cell.alignment = { vertical: 'middle', horizontal: 'left' };
        }
      });
    });

    wsTeacher.autoFilter = 'A1:D1';

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="mentorae-users-import-template.xlsx"');
    return res.send(buffer);
  } catch (err) {
    console.error('downloadImportTemplate error:', err);
    return res.status(500).json({ success: false, message: 'Could not generate template file.' });
  }
}

// --------------------------------------------------------------------------
// Helpers for Parsing Names, Numbers, Programs, Sections
// --------------------------------------------------------------------------

function parseFullName(rawName) {
  if (!rawName || typeof rawName !== 'string') {
    return { firstName: '', middleInitial: null, lastName: '' };
  }
  const str = rawName.trim().replace(/\s+/g, ' ');
  if (!str) return { firstName: '', middleInitial: null, lastName: '' };

  // "Lastname, Firstname M." format
  if (str.includes(',')) {
    const parts = str.split(',').map(s => s.trim());
    const lastName = parts[0];
    const rest = parts[1] || '';
    const restParts = rest.split(' ').filter(Boolean);
    let middleInitial = null;
    if (restParts.length > 1 && (restParts[restParts.length - 1].length <= 2 || restParts[restParts.length - 1].endsWith('.'))) {
      middleInitial = restParts.pop().replace(/\./g, '').toUpperCase();
    }
    const firstName = restParts.join(' ');
    return { firstName, middleInitial, lastName };
  }

  // "Firstname M. Lastname" or "Firstname Lastname"
  const tokens = str.split(' ').filter(Boolean);
  if (tokens.length === 1) {
    return { firstName: tokens[0], middleInitial: null, lastName: tokens[0] };
  }
  if (tokens.length === 2) {
    return { firstName: tokens[0], middleInitial: null, lastName: tokens[1] };
  }

  // Check if intermediate token is single letter / MI (e.g., "M" or "M.")
  let miIndex = -1;
  for (let i = 1; i < tokens.length - 1; i++) {
    const t = tokens[i].replace(/\./g, '');
    if (t.length === 1 && /^[a-zA-Z]$/.test(t)) {
      miIndex = i;
      break;
    }
  }

  if (miIndex !== -1) {
    const firstName = tokens.slice(0, miIndex).join(' ');
    const middleInitial = tokens[miIndex].replace(/\./g, '').toUpperCase();
    const lastName = tokens.slice(miIndex + 1).join(' ');
    return { firstName, middleInitial, lastName };
  }

  // If no single-character MI, pop last token as surname
  const lastName = tokens.pop();
  const firstName = tokens.join(' ');
  return { firstName, middleInitial: null, lastName };
}

function cleanPhone(raw) {
  if (!raw) return '';
  let digits = String(raw).replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('9')) {
    digits = '0' + digits;
  } else if (digits.length === 12 && digits.startsWith('639')) {
    digits = '0' + digits.slice(2);
  }
  return digits;
}

function mapProgram(statusRaw) {
  if (!statusRaw) return 'none';
  const s = String(statusRaw).toLowerCase().trim();
  if (s.includes('4p')) return '4ps';
  if (s.includes('aral')) return 'aral';
  return 'none';
}

function parseGradeLevel(raw) {
  if (!raw) return '';
  const match = String(raw).match(/\d+/);
  return match ? match[0] : String(raw).trim();
}

async function findSection(strandCode, gradeLevel, sectionName) {
  if (!sectionName) return null;
  const normName = sectionName.trim();

  // 1. Exact match with strand + grade
  if (strandCode && gradeLevel) {
    const [[sec]] = await pool.query(
      `SELECT sec.id, sec.name, sec.grade_level, st.code AS strand_code
       FROM sections sec
       JOIN strands st ON st.id = sec.strand_id
       WHERE LOWER(TRIM(st.code)) = LOWER(TRIM(?))
         AND sec.grade_level = ?
         AND LOWER(TRIM(sec.name)) = LOWER(TRIM(?))`,
      [strandCode, gradeLevel, normName]
    );
    if (sec) return sec;
  }

  // 2. Match by section name and grade
  if (gradeLevel) {
    const [[sec]] = await pool.query(
      `SELECT sec.id, sec.name, sec.grade_level, st.code AS strand_code
       FROM sections sec
       JOIN strands st ON st.id = sec.strand_id
       WHERE sec.grade_level = ?
         AND LOWER(TRIM(sec.name)) = LOWER(TRIM(?))`,
      [gradeLevel, normName]
    );
    if (sec) return sec;
  }

  // 3. Match solely by section name
  const [matches] = await pool.query(
    `SELECT sec.id, sec.name, sec.grade_level, st.code AS strand_code
     FROM sections sec
     JOIN strands st ON st.id = sec.strand_id
     WHERE LOWER(TRIM(sec.name)) = LOWER(TRIM(?))`,
    [normName]
  );
  if (matches.length === 1) return matches[0];

  // 4. Match prefix
  const [likeMatches] = await pool.query(
    `SELECT sec.id, sec.name, sec.grade_level, st.code AS strand_code
     FROM sections sec
     JOIN strands st ON st.id = sec.strand_id
     WHERE LOWER(TRIM(sec.name)) LIKE LOWER(CONCAT(TRIM(?), '%'))`,
    [normName]
  );
  if (likeMatches.length === 1) return likeMatches[0];

  return null;
}

/**
 * POST /api/users/bulk-import  (multipart, field "importFile")
 * Unified bulk import supporting:
 *   - "Student/Parent" tab: Creates Student account, creates Parent account, and links them.
 *   - "Teacher" tab: Creates Teacher account, assigns Advisory Section, and links Subjects Handled.
 */
async function bulkImportStudents(req, res) {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No file was uploaded.' });
  }

  let workbook;
  try {
    workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
  } catch (err) {
    return res.status(400).json({ success: false, message: 'Could not read that file. Make sure it is a valid .xlsx, .xls, or .csv file.' });
  }

  const sheetNames = workbook.SheetNames || [];
  if (!sheetNames.length) {
    return res.status(400).json({ success: false, message: 'The uploaded file has no sheets.' });
  }

  const mode = (req.query.mode || req.body.mode || 'all').toLowerCase();

  // Helper to extract value from row using case-insensitive header lookup
  function get(row, ...names) {
    const keys = Object.keys(row);
    for (const name of names) {
      const target = name.trim().toLowerCase();
      const key = keys.find((k) => k.trim().toLowerCase() === target);
      if (key && String(row[key]).trim() !== '') return String(row[key]).trim();
    }
    // Partial fallback for headers like "Advisory Class", "Advisory Section", etc.
    for (const name of names) {
      const target = name.trim().toLowerCase();
      if (target.length >= 4) {
        const key = keys.find((k) => k.trim().toLowerCase().includes(target));
        if (key && String(row[key]).trim() !== '') return String(row[key]).trim();
      }
    }
    return '';
  }

  // Detect sheets
  let studentSheet = null;
  let teacherSheet = null;

  for (const name of sheetNames) {
    const norm = name.trim().toLowerCase().replace(/[\/\-_&]/g, ' ');
    if (norm.includes('student')) {
      studentSheet = workbook.Sheets[name];
    } else if (norm.includes('teacher')) {
      teacherSheet = workbook.Sheets[name];
    }
  }

  // Fallback if sheets have arbitrary names (e.g. Sheet1)
  if (!studentSheet && !teacherSheet && sheetNames.length > 0) {
    const firstSheet = workbook.Sheets[sheetNames[0]];
    const sample = XLSX.utils.sheet_to_json(firstSheet, { defval: '' });
    if (sample.length > 0) {
      const keys = Object.keys(sample[0]).map(k => k.toLowerCase());
      const isTeacher = keys.some(k => k.includes('advisory') || k.includes('subjects handled'));
      if (isTeacher) {
        teacherSheet = firstSheet;
      } else {
        studentSheet = firstSheet;
      }
    }
  }

  const results = [];
  const studentCreds = [];
  const parentCreds = [];
  const teacherCreds = [];

  let studentsCreatedCount = 0;
  let studentsSkippedCount = 0;
  let parentsCreatedCount = 0;
  let parentsLinkedCount = 0;
  let teachersCreatedCount = 0;

  // ----------------------------------------------------
  // Pre-fetch reference data to eliminate hundreds of remote DB queries
  // ----------------------------------------------------
  const [allSections] = await pool.query(
    `SELECT sec.id, sec.name, sec.grade_level, sec.strand_id, sec.adviser_id, sec.co_adviser_id, st.code AS strand_code
     FROM sections sec
     JOIN strands st ON st.id = sec.strand_id`
  );
  const allStrandCodes = [...new Set(allSections.map(s => (s.strand_code || '').trim().toLowerCase()).filter(Boolean))];
  allStrandCodes.push('stem', 'abm', 'humss', 'tvl', 'gas', 'assh', 'bae', 'he', 'ict');

  function levenshteinDistance(a, b) {
    const m = a.length, n = b.length;
    const d = [];
    for (let i = 0; i <= m; i++) d[i] = [i];
    for (let j = 0; j <= n; j++) d[0][j] = j;
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      }
    }
    return d[m][n];
  }

  function stringSimilarity(a, b) {
    if (!a || !b) return 0;
    const s1 = String(a).trim().toLowerCase();
    const s2 = String(b).trim().toLowerCase();
    if (s1 === s2) return 1.0;
    const maxLen = Math.max(s1.length, s2.length);
    if (maxLen === 0) return 1.0;
    return (maxLen - levenshteinDistance(s1, s2)) / maxLen;
  }

  function findSectionCached(strandCode, gradeLevel, sectionName) {
    if (!sectionName) return null;
    const normName = sectionName.trim().toLowerCase();
    const normStrand = (strandCode || '').trim().toLowerCase();
    const normGrade = gradeLevel ? String(gradeLevel).trim() : '';

    if (normStrand && normGrade) {
      const match = allSections.find(s =>
        (s.strand_code || '').trim().toLowerCase() === normStrand &&
        String(s.grade_level).trim() === normGrade &&
        s.name.trim().toLowerCase() === normName
      );
      if (match) return match;
    }

    if (normGrade) {
      const match = allSections.find(s =>
        String(s.grade_level).trim() === normGrade &&
        s.name.trim().toLowerCase() === normName
      );
      if (match) return match;
    }

    const exactNameMatches = allSections.filter(s => s.name.trim().toLowerCase() === normName);
    if (exactNameMatches.length === 1) return exactNameMatches[0];

    const prefixMatches = allSections.filter(s => s.name.trim().toLowerCase().startsWith(normName));
    if (prefixMatches.length === 1) return prefixMatches[0];

    // Fuzzy fallback for minor typos (>= 85% similarity)
    let best = null;
    let bestSim = 0;
    for (const s of allSections) {
      if (normGrade && String(s.grade_level).trim() !== normGrade) continue;
      const sim = stringSimilarity(normName, s.name.trim().toLowerCase());
      if (sim > bestSim) {
        bestSim = sim;
        best = s;
      }
    }
    if (bestSim >= 0.85) return best;

    return null;
  }

  const [allSubjects] = await pool.query(`SELECT id, name, code FROM subjects`);
  function findSubjectCached(subjName) {
    if (!subjName) return null;
    const norm = subjName.trim().toLowerCase();
    const exact = allSubjects.find(s =>
      s.name.trim().toLowerCase() === norm ||
      (s.code && s.code.trim().toLowerCase() === norm)
    );
    if (exact) return exact;
    const prefix = allSubjects.find(s => s.name.trim().toLowerCase().startsWith(norm));
    if (prefix) return prefix;

    // Fuzzy match for minor typos in subject names (>= 85% similarity)
    let bestSubj = null;
    let bestSubjSim = 0;
    for (const s of allSubjects) {
      const sim = Math.max(
        stringSimilarity(norm, s.name.trim().toLowerCase()),
        s.code ? stringSimilarity(norm, s.code.trim().toLowerCase()) : 0
      );
      if (sim > bestSubjSim) {
        bestSubjSim = sim;
        bestSubj = s;
      }
    }
    return bestSubjSim >= 0.85 ? bestSubj : null;
  }

  const [existingUsers] = await pool.query(
    `SELECT id, role, id_number, first_name, last_name, contact_number, email, temp_password FROM users`
  );

  const existingIdSet = new Set();
  const existingEmailSet = new Set();
  const parentsByPhone = new Map();
  const parentsByName = new Map();
  const teachersByPhone = new Map();
  const teachersByName = new Map();

  const year = new Date().getFullYear().toString().slice(-2);
  let currentMaxIdNum = 0;

  for (const u of existingUsers) {
    const id = String(u.id_number || '').trim();
    if (id) {
      existingIdSet.add(id.toLowerCase());
      if (id.startsWith(`${year}-`)) {
        const parts = id.split('-');
        const num = parseInt(parts[1], 10);
        if (!isNaN(num) && num > currentMaxIdNum) currentMaxIdNum = num;
      }
    }
    const em = String(u.email || '').trim().toLowerCase();
    if (em) existingEmailSet.add(em);
    const pem = String(u.personal_email || '').trim().toLowerCase();
    if (pem) existingEmailSet.add(pem);

    const phone = cleanPhone(u.contact_number);
    const fullName = `${u.first_name || ''} ${u.last_name || ''}`.trim().toLowerCase();

    if (u.role === 'parent') {
      if (phone) parentsByPhone.set(phone, u);
      if (fullName) parentsByName.set(fullName, u);
    } else if (u.role === 'teacher') {
      if (phone) teachersByPhone.set(phone, u);
      if (fullName) teachersByName.set(fullName, u);
    }
  }

  function allocateNextIdNumber() {
    while (true) {
      currentMaxIdNum++;
      const candidate = `${year}-${String(currentMaxIdNum).padStart(5, '0')}`;
      if (!existingIdSet.has(candidate.toLowerCase())) {
        existingIdSet.add(candidate.toLowerCase());
        return candidate;
      }
    }
  }

  function allocateUniqueEmail(firstName, lastName, role) {
    const slugFirst = (firstName || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const slugLast = (lastName || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const roleSlug = (role || '').trim().toLowerCase();
    let email = `${slugFirst}.${slugLast}@${roleSlug}.tshs.edu.ph`;
    let suffix = 1;
    while (existingEmailSet.has(email.toLowerCase())) {
      suffix++;
      email = `${slugFirst}.${slugLast}${suffix}@${roleSlug}.tshs.edu.ph`;
    }
    existingEmailSet.add(email.toLowerCase());
    return email;
  }

  const pendingNotifications = [];
  const pendingParentLinks = [];
  const pendingTeacherSubjects = [];

  // ==========================================
  // A. Process Student/Parent Sheet
  // ==========================================
  if (studentSheet && mode !== 'teachers') {
    const studentRows = XLSX.utils.sheet_to_json(studentSheet, { defval: '' });
    for (let i = 0; i < studentRows.length; i++) {
      const row = studentRows[i];
      const rowNum = i + 2;

      const lrnRaw = get(row, 'LRN', 'Learner Reference Number', 'Student LRN', 'ID Number', 'ID');
      const nameOfStudent = get(row, 'Name of student', 'Student Name', 'Name');
      let firstName = get(row, 'First Name', 'FirstName');
      let middleInitial = get(row, 'Middle Initial', 'MI');
      let lastName = get(row, 'Last Name', 'LastName');

      if (nameOfStudent) {
        const parsed = parseFullName(nameOfStudent);
        firstName = parsed.firstName;
        middleInitial = parsed.middleInitial;
        lastName = parsed.lastName;
      }

      const sexRaw = get(row, 'Sex', 'Gender');
      const sex = ['male', 'female', 'other'].includes(sexRaw.toLowerCase())
        ? (sexRaw.charAt(0).toUpperCase() + sexRaw.slice(1).toLowerCase())
        : null;

      const contactNumber = cleanPhone(get(row, 'Contact Number', 'Contact', 'Phone'));
      const gradeLevel = parseGradeLevel(get(row, 'Grade Level', 'Grade'));
      const strandCode = get(row, 'Cluster', 'Cluster Code', 'Strand', 'Strand Code');
      const sectionName = get(row, 'Section', 'Section Name');
      const statusRaw = get(row, 'Status(Student, 4ps or Aral Program)', 'Status', 'Program');
      const program = mapProgram(statusRaw);

      const parentName = get(row, "Parent's Name", 'Parent Name', 'Parent');
      const parentContact = cleanPhone(get(row, "Parent's Contact Number", 'Parent Contact', 'Parent Phone'));

      const rowLabel = `${firstName} ${lastName}`.trim() || (nameOfStudent || `(row ${rowNum})`);

      if (!firstName || !lastName || !sectionName) {
        results.push({
          type: 'student',
          row: rowNum,
          name: rowLabel,
          status: 'error',
          message: 'Missing required student field (Name of student, Section).',
        });
        continue;
      }

      try {
        const section = findSectionCached(strandCode, gradeLevel, sectionName);
        if (!section) {
          results.push({
            type: 'student',
            row: rowNum,
            name: rowLabel,
            status: 'error',
            message: `Section "${(strandCode ? strandCode + ' ' : '')}${sectionName}" does not exist. Please check spelling or create the section in Sections & Subjects first.`,
          });
          continue;
        }

        let idNumber = lrnRaw || allocateNextIdNumber();
        let email = get(row, 'Email');
        if (!email) email = allocateUniqueEmail(firstName, lastName, 'Student');

        if (existingIdSet.has(String(idNumber).toLowerCase())) {
          studentsSkippedCount++;
          results.push({
            type: 'student',
            row: rowNum,
            name: rowLabel,
            status: 'skipped',
            message: `Account with ID/LRN "${idNumber}" already exists — skipped (ignored).`,
          });
          continue;
        }

        existingIdSet.add(String(idNumber).toLowerCase());
        existingEmailSet.add(String(email).toLowerCase());

        const tempPassword = idNumber;
        const passwordHash = await bcrypt.hash(tempPassword, 10);

        const [studentRes] = await pool.query(
          `INSERT INTO users (role, program, id_number, first_name, middle_initial, last_name, sex, contact_number, email, password_hash, must_change_password, temp_password, section_id)
           VALUES ('student', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [program, idNumber, firstName, middleInitial || null, lastName, sex, contactNumber || null, email, passwordHash, tempPassword, section.id]
        );
        const studentUserId = studentRes.insertId;
        studentsCreatedCount++;

        pendingNotifications.push([
          studentUserId,
          'account_created',
          'Welcome to Mentorae',
          'Your Student account has been created. Go to your Profile to review your details and add a personal email for real-time updates.',
          null
        ]);

        studentCreds.push({
          idNumber,
          name: rowLabel,
          email,
          tempPassword,
          role: 'Student',
          section: section.name,
          gradeLevel: section.grade_level,
        });

        // ----------------------------------------------------
        // Simultaneous Parent Account Creation & Linking
        // ----------------------------------------------------
        let parentLinkedNotice = '';
        if (parentName && parentName.trim()) {
          const pParsed = parseFullName(parentName);
          const pTypedFullName = `${pParsed.firstName} ${pParsed.lastName}`.trim().toLowerCase();

          let parentUser = null;
          if (pTypedFullName && parentsByName.has(pTypedFullName)) {
            parentUser = parentsByName.get(pTypedFullName);
          } else if (parentContact && parentsByPhone.has(parentContact)) {
            const candidate = parentsByPhone.get(parentContact);
            const candFullName = `${candidate.first_name || ''} ${candidate.last_name || ''}`.trim().toLowerCase();
            if (candFullName === pTypedFullName || stringSimilarity(candFullName, pTypedFullName) >= 0.85) {
              parentUser = candidate;
            }
          }

          let isNewParent = false;
          if (!parentUser) {
            const parentIdNumber = allocateNextIdNumber();
            const parentEmail = allocateUniqueEmail(pParsed.firstName, pParsed.lastName, 'Parent');
            const parentTempPass = parentIdNumber;
            const parentHash = await bcrypt.hash(parentTempPass, 10);

            const [pRes] = await pool.query(
              `INSERT INTO users (role, id_number, first_name, middle_initial, last_name, contact_number, email, password_hash, must_change_password, temp_password)
               VALUES ('parent', ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
              [parentIdNumber, pParsed.firstName, pParsed.middleInitial || null, pParsed.lastName, parentContact || null, parentEmail, parentHash, parentTempPass]
            );

            parentUser = {
              id: pRes.insertId,
              id_number: parentIdNumber,
              first_name: pParsed.firstName,
              last_name: pParsed.lastName,
              email: parentEmail,
              temp_password: parentTempPass,
            };
            isNewParent = true;
            parentsCreatedCount++;

            existingIdSet.add(String(parentIdNumber).toLowerCase());
            existingEmailSet.add(String(parentEmail).toLowerCase());
            if (parentContact) parentsByPhone.set(parentContact, parentUser);
            if (pTypedFullName) parentsByName.set(pTypedFullName, parentUser);

            pendingNotifications.push([
              pRes.insertId,
              'account_created',
              'Welcome to Mentorae',
              "Your Parent account has been created. Log in to monitor your child's attendance and academic progress.",
              null
            ]);
          }

          // Link parent to student
          pendingParentLinks.push([parentUser.id, studentUserId]);
          parentsLinkedCount++;

          parentLinkedNotice = ` Linked to parent: ${parentUser.first_name} ${parentUser.last_name}${isNewParent ? ' (New Account Created)' : ''}.`;

          parentCreds.push({
            idNumber: parentUser.id_number,
            name: `${parentUser.first_name} ${parentUser.last_name}`.trim(),
            email: parentUser.email,
            tempPassword: isNewParent ? parentUser.temp_password : '(Existing Account)',
            role: 'Parent',
            childName: rowLabel,
            isNew: isNewParent,
          });
        }

        results.push({
          type: 'student',
          row: rowNum,
          name: rowLabel,
          status: 'created',
          message: `Created Student (${idNumber}).${parentLinkedNotice}`,
        });
      } catch (err) {
        console.error('bulkImport student row error:', err);
        const message = err.code === 'ER_DUP_ENTRY'
          ? 'That ID/LRN or email is already in use.'
          : 'Could not create this student account.';
        results.push({ type: 'student', row: rowNum, name: rowLabel, status: 'error', message });
      }
    }
  }

  // ==========================================
  // B. Process Teacher Sheet
  // ==========================================
  if (teacherSheet && mode !== 'students') {
    const teacherRows = XLSX.utils.sheet_to_json(teacherSheet, { defval: '' });
    for (let i = 0; i < teacherRows.length; i++) {
      const row = teacherRows[i];
      const rowNum = i + 2;

      const rawName = get(row, 'Name', 'Teacher Name', 'Full Name');
      let firstName = get(row, 'First Name', 'FirstName');
      let middleInitial = get(row, 'Middle Initial', 'MI');
      let lastName = get(row, 'Last Name', 'LastName');

      if (rawName) {
        const parsed = parseFullName(rawName);
        firstName = parsed.firstName;
        middleInitial = parsed.middleInitial;
        lastName = parsed.lastName;
      }

      const contactNumber = cleanPhone(get(row, 'Contact Number', 'Contact', 'Phone'));
      const advisorySectionName = get(row, 'Advisory Section', 'Advisory Class', 'Advisory', 'Adviser', 'Section', 'Advisory Section Name', 'Class');
      const subjectsHandled = get(row, 'Subjects Handled', 'Subjects', 'Subject');

      const rowLabel = `${firstName} ${lastName}`.trim() || (rawName || `(row ${rowNum})`);

      if (!firstName || !lastName) {
        results.push({
          type: 'teacher',
          row: rowNum,
          name: rowLabel,
          status: 'error',
          message: 'Missing teacher name.',
        });
        continue;
      }

      try {
        let teacherUser = null;
        const tFullName = `${firstName} ${lastName}`.trim().toLowerCase();
        if (tFullName && teachersByName.has(tFullName)) {
          teacherUser = teachersByName.get(tFullName);
        } else if (contactNumber && teachersByPhone.has(contactNumber)) {
          const candidate = teachersByPhone.get(contactNumber);
          const candFullName = `${candidate.first_name || ''} ${candidate.last_name || ''}`.trim().toLowerCase();
          if (candFullName === tFullName || stringSimilarity(candFullName, tFullName) >= 0.85) {
            teacherUser = candidate;
          }
        }

        let isNewTeacher = false;
        let teacherUserId;
        let tIdNumber;
        let tEmail;
        let tTempPass;

        if (!teacherUser) {
          tIdNumber = allocateNextIdNumber();
          tEmail = allocateUniqueEmail(firstName, lastName, 'Teacher');
          tTempPass = tIdNumber;
          const tHash = await bcrypt.hash(tTempPass, 10);

          const [tRes] = await pool.query(
            `INSERT INTO users (role, id_number, first_name, middle_initial, last_name, contact_number, email, password_hash, must_change_password, temp_password)
             VALUES ('teacher', ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
            [tIdNumber, firstName, middleInitial || null, lastName, contactNumber || null, tEmail, tHash, tTempPass]
          );
          teacherUserId = tRes.insertId;
          isNewTeacher = true;
          teachersCreatedCount++;

          teacherUser = {
            id: teacherUserId,
            id_number: tIdNumber,
            first_name: firstName,
            last_name: lastName,
            email: tEmail,
            temp_password: tTempPass,
          };
          existingIdSet.add(String(tIdNumber).toLowerCase());
          existingEmailSet.add(String(tEmail).toLowerCase());
          if (contactNumber) teachersByPhone.set(contactNumber, teacherUser);
          const tFullName = `${firstName} ${lastName}`.trim().toLowerCase();
          if (tFullName) teachersByName.set(tFullName, teacherUser);

          pendingNotifications.push([
            teacherUserId,
            'account_created',
            'Welcome to Mentorae',
            'Your Teacher account has been created. Log in to manage your classes, grading, and attendance.',
            null
          ]);
        } else {
          teacherUserId = teacherUser.id;
          tIdNumber = teacherUser.id_number;
          tEmail = teacherUser.email;
          tTempPass = '(Existing account)';
        }

        // Handle Advisory Section (supports Lead Adviser, Co-Adviser, Grade/Strand prefixes, Parentheses, New Section Counterpart Auto-Creation, and Typo/Fuzzy matching)
        let advisoryAssigned = null;
        if (advisorySectionName) {
          const rawAdv = String(advisorySectionName).trim();
          const isCo = /\b(co[- ]?advis[eo]r|\(co[- ]?advis[eo]r\)|assistant[- ]?advis[eo]r|\(co\)|co-advisory)\b/i.test(rawAdv);
          let stripped = rawAdv.replace(/\b(co[- ]?advis[eo]r|\(co[- ]?advis[eo]r\)|assistant[- ]?advis[eo]r|lead[- ]?advis[eo]r|\(lead[- ]?advis[eo]r\)|lead|advis[eo]r|\(advis[eo]r\)|advisory)\b/gi, '').trim();

          const parenMatch = stripped.match(/\(([^)]+)\)/);
          const insideParen = parenMatch ? parenMatch[1].trim() : '';

          let extractedGrade = null;
          const gradeMatch = stripped.match(/(?:grade\s*|g)?\b(11|12)\b/i);
          if (gradeMatch) {
            extractedGrade = parseInt(gradeMatch[1], 10);
            stripped = stripped.replace(/(?:grade\s*|g)?\b(11|12)\b/i, '').trim();
          }

          for (const sc of allStrandCodes) {
            const reg = new RegExp(`\\b${sc}\\b`, 'gi');
            stripped = stripped.replace(reg, '').trim();
          }

          const cleanSecName = stripped
            .replace(/[:\-–—\(\)]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
          const normClean = cleanSecName.replace(/[^a-z0-9]/g, '');
          const normParen = insideParen.replace(/[^a-z0-9]/g, '').toLowerCase();

          let sec = null;
          // 1. Try match against text inside parentheses if present (e.g. Grade 11 - STEM (Engineering))
          if (insideParen) {
            sec = allSections.find(s =>
              (!extractedGrade || s.grade_level === extractedGrade) &&
              (s.name.trim().toLowerCase() === insideParen.toLowerCase() || s.name.replace(/[^a-z0-9]/g, '').toLowerCase() === normParen)
            );
          }

          // 2. Try match against stripped section name
          if (!sec && cleanSecName) {
            sec = allSections.find(s =>
              (!extractedGrade || s.grade_level === extractedGrade) &&
              (s.name.trim().toLowerCase() === cleanSecName || s.name.replace(/[^a-z0-9]/g, '').toLowerCase() === normClean)
            );
          }

          // 3. Substring containment match
          if (!sec && cleanSecName) {
            sec = allSections.find(s =>
              (!extractedGrade || s.grade_level === extractedGrade) &&
              (cleanSecName.includes(s.name.trim().toLowerCase()) || s.name.trim().toLowerCase().includes(cleanSecName))
            );
          }

          // 4. Try without grade restriction
          if (!sec && (cleanSecName || insideParen)) {
            sec = allSections.find(s =>
              (insideParen && (s.name.trim().toLowerCase() === insideParen.toLowerCase() || s.name.replace(/[^a-z0-9]/g, '').toLowerCase() === normParen)) ||
              (cleanSecName && (s.name.trim().toLowerCase() === cleanSecName || s.name.replace(/[^a-z0-9]/g, '').toLowerCase() === normClean))
            );
          }

          let autoCorrectNote = '';

          // 5. Typo / Fuzzy match against existing sections (>= 75% similarity)
          if (!sec && (cleanSecName || insideParen)) {
            let bestMatch = null;
            let bestSim = 0;
            for (const s of allSections) {
              if (extractedGrade && s.grade_level !== extractedGrade) continue;
              const sim = Math.max(
                cleanSecName ? stringSimilarity(cleanSecName, s.name.trim().toLowerCase()) : 0,
                insideParen ? stringSimilarity(insideParen, s.name.trim().toLowerCase()) : 0
              );
              if (sim > bestSim) {
                bestSim = sim;
                bestMatch = s;
              }
            }
            if (!bestMatch && !extractedGrade) {
              for (const s of allSections) {
                const sim = Math.max(
                  cleanSecName ? stringSimilarity(cleanSecName, s.name.trim().toLowerCase()) : 0,
                  insideParen ? stringSimilarity(insideParen, s.name.trim().toLowerCase()) : 0
                );
                if (sim > bestSim) {
                  bestSim = sim;
                  bestMatch = s;
                }
              }
            }
            if (bestSim >= 0.75 && bestMatch) {
              sec = bestMatch;
              autoCorrectNote = ` (Auto-matched from "${rawAdv}")`;
            }
          }

          // 6. Auto-create new section if it exists in another grade (e.g. Grade 11 counterpart of Grade 12 section)
          if (!sec && extractedGrade) {
            const counterpart = allSections.find(s =>
              s.name.trim().toLowerCase() === cleanSecName || s.name.replace(/[^a-z0-9]/g, '') === normClean
            );
            if (counterpart && counterpart.strand_id) {
              try {
                const [newSecRes] = await pool.query(
                  'INSERT INTO sections (strand_id, grade_level, name, adviser_id, co_adviser_id) VALUES (?, ?, ?, ?, ?)',
                  [counterpart.strand_id, extractedGrade, counterpart.name, isCo ? null : teacherUserId, isCo ? teacherUserId : null]
                );
                const newSecObj = {
                  id: newSecRes.insertId,
                  name: counterpart.name,
                  grade_level: extractedGrade,
                  strand_id: counterpart.strand_id,
                  strand_code: counterpart.strand_code,
                  adviser_id: isCo ? null : teacherUserId,
                  co_adviser_id: isCo ? teacherUserId : null,
                };
                allSections.push(newSecObj);
                sec = newSecObj;
                advisoryAssigned = `${counterpart.name} (Grade ${extractedGrade} ${isCo ? 'Co-Adviser' : 'Lead Adviser'} - New Section Created)`;
              } catch (createErr) {
                console.error('Auto-create section error:', createErr);
              }
            }
          }

          // 7. Update adviser/co-adviser in database safely without destroying existing assignments
          if (sec && !advisoryAssigned) {
            if (isCo) {
              await pool.query('UPDATE sections SET co_adviser_id = ? WHERE id = ?', [teacherUserId, sec.id]);
              sec.co_adviser_id = teacherUserId;
              advisoryAssigned = `${sec.name} (Co-Adviser)${autoCorrectNote}`;
            } else {
              // If lead adviser is already taken by another teacher and co_adviser is empty, assign as Co-Adviser
              if (sec.adviser_id && sec.adviser_id !== teacherUserId && !sec.co_adviser_id) {
                await pool.query('UPDATE sections SET co_adviser_id = ? WHERE id = ?', [teacherUserId, sec.id]);
                sec.co_adviser_id = teacherUserId;
                advisoryAssigned = `${sec.name} (Co-Adviser)${autoCorrectNote}`;
              } else {
                await pool.query('UPDATE sections SET adviser_id = ? WHERE id = ?', [teacherUserId, sec.id]);
                sec.adviser_id = teacherUserId;
                advisoryAssigned = `${sec.name} (Lead Adviser)${autoCorrectNote}`;
              }
            }
          }
        }

        // Handle Subjects Handled
        let subjectsAssigned = [];
        if (subjectsHandled) {
          const subjectList = subjectsHandled.split(/[,;]/).map(s => s.trim()).filter(Boolean);
          for (const subjName of subjectList) {
            const matchedSubj = findSubjectCached(subjName);
            if (matchedSubj) {
              pendingTeacherSubjects.push([teacherUserId, matchedSubj.id]);
              subjectsAssigned.push(matchedSubj.name);
            }
          }
        }

        teacherCreds.push({
          idNumber: tIdNumber,
          name: rowLabel,
          email: tEmail,
          tempPassword: tTempPass,
          role: 'Teacher',
          advisorySection: advisoryAssigned || 'None',
          subjectsCount: subjectsAssigned.length,
          isNew: isNewTeacher,
        });

        let msg = `Created Teacher account (${tIdNumber}).`;
        if (!isNewTeacher) msg = `Updated existing Teacher account (${tIdNumber}).`;
        if (advisoryAssigned) {
          msg += ` Assigned advisory: ${advisoryAssigned}.`;
        } else if (advisorySectionName) {
          msg += ` Advisory section "${advisorySectionName}" was not found (please verify or create it in Database Management).`;
        }
        if (subjectsAssigned.length) msg += ` Linked ${subjectsAssigned.length} subject(s).`;

        results.push({
          type: 'teacher',
          row: rowNum,
          name: rowLabel,
          status: 'created',
          message: msg,
        });
      } catch (err) {
        console.error('bulkImport teacher row error:', err);
        results.push({ type: 'teacher', row: rowNum, name: rowLabel, status: 'error', message: 'Could not create this teacher account.' });
      }
    }
  }

  // ----------------------------------------------------
  // Bulk write notifications, parent links, teacher subjects
  // ----------------------------------------------------
  if (pendingNotifications.length > 0) {
    try {
      await pool.query(
        `INSERT INTO notifications (recipient_id, type, title, message, related_student_id) VALUES ?`,
        [pendingNotifications]
      );
    } catch (e) {
      console.error('Bulk notifications insert error:', e);
    }
  }

  if (pendingParentLinks.length > 0) {
    try {
      await pool.query(
        `INSERT IGNORE INTO parent_student_links (parent_id, student_id) VALUES ?`,
        [pendingParentLinks]
      );
    } catch (e) {
      console.error('Bulk parent links insert error:', e);
    }
  }

  if (pendingTeacherSubjects.length > 0) {
    try {
      await pool.query(
        `INSERT IGNORE INTO teacher_subjects (teacher_id, subject_id) VALUES ?`,
        [pendingTeacherSubjects]
      );
    } catch (e) {
      console.error('Bulk teacher subjects insert error:', e);
    }
  }

  // Combined flat credentials list for backwards compatibility
  const flatCredentials = [
    ...studentCreds.map(s => ({ role: 'Student', idNumber: s.idNumber, name: s.name, email: s.email, tempPassword: s.tempPassword })),
    ...parentCreds.filter(p => p.isNew).map(p => ({ role: 'Parent', idNumber: p.idNumber, name: p.name, email: p.email, tempPassword: p.tempPassword })),
    ...teacherCreds.filter(t => t.isNew).map(t => ({ role: 'Teacher', idNumber: t.idNumber, name: t.name, email: t.email, tempPassword: t.tempPassword })),
  ];

  const totalCreated = studentsCreatedCount + parentsCreatedCount + teachersCreatedCount;
  return res.json({
    success: true,
    message: `Import complete: ${studentsCreatedCount} student(s), ${parentsCreatedCount} new parent(s) (${parentsLinkedCount} linked), and ${teachersCreatedCount} teacher(s) created.`,
    summary: {
      studentsCreated: studentsCreatedCount,
      studentsSkipped: studentsSkippedCount,
      parentsCreated: parentsCreatedCount,
      parentsLinked: parentsLinkedCount,
      teachersCreated: teachersCreatedCount,
      totalErrors: results.filter(r => r.status === 'error').length,
    },
    results,
    credentials: flatCredentials,
    categorizedCredentials: {
      students: studentCreds,
      parents: parentCreds,
      teachers: teacherCreds,
    },
  });
}
async function getOverview(req, res) {
  try {
    const [[counts]] = await pool.query(
      `SELECT COUNT(*) AS total,
              SUM(role = 'student') AS students,
              SUM(role = 'teacher') AS teachers,
              SUM(role = 'parent') AS parents,
              SUM(role IN ('admin','security')) AS staff
       FROM users`
    );
    return res.json({
      success: true,
      total: Number(counts.total || 0),
      students: Number(counts.students || 0),
      teachers: Number(counts.teachers || 0),
      parents: Number(counts.parents || 0),
      staff: Number(counts.staff || 0),
    });
  } catch (err) {
    console.error('getOverview error:', err);
    return res.status(500).json({ success: false, message: 'Could not load overview.' });
  }
}

/** POST /api/users/generate-scanner-key — makes a new QR scanner access key */
async function generateScannerKey(req, res) {
  try {
    const rawKey = crypto.randomBytes(24).toString('base64url');
    const keyHash = await bcrypt.hash(rawKey, 10);
    // Invalidate previous scanner keys so only the newly generated key remains valid
    await pool.query('UPDATE scanner_keys SET is_active = 0 WHERE is_active = 1');
    await pool.query('INSERT INTO scanner_keys (key_hash, is_active, created_by) VALUES (?, 1, ?)', [keyHash, req.user.id]);
    return res.json({ success: true, key: rawKey });
  } catch (err) {
    console.error('generateScannerKey error:', err);
    return res.status(500).json({ success: false, message: 'Could not generate a scanner key.' });
  }
}

/** POST /api/users/:id/reset-default-password */
async function resetDefaultPassword(req, res) {
  try {
    const [[user]] = await pool.query('SELECT id, role, id_number, first_name, last_name FROM users WHERE id = ?', [req.params.id]);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }
    const defaultPassword = user.id_number;
    const passwordHash = await bcrypt.hash(defaultPassword, 10);

    await pool.query(
      'UPDATE users SET password_hash = ?, temp_password = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL WHERE id = ?',
      [passwordHash, defaultPassword, user.id]
    );

    await notify({
      recipientId: user.id,
      type: 'password_reset',
      title: 'Password Reset to Default',
      message: `Your password has been reset by the administrator to your ID/LRN (${defaultPassword}). You will be required to choose a new password upon your next login.`,
    });

    return res.json({
      success: true,
      message: `Password for ${user.first_name} ${user.last_name} has been reset to default (${defaultPassword}).`,
      defaultPassword,
    });
  } catch (err) {
    console.error('resetDefaultPassword error:', err);
    return res.status(500).json({ success: false, message: 'Could not reset password.' });
  }
}

/** POST /api/users/bulk-reset-password  { userIds: [...] } */
async function bulkResetPassword(req, res) {
  const { userIds } = req.body;
  if (!Array.isArray(userIds) || !userIds.length) {
    return res.status(400).json({ success: false, message: 'Select at least one user.' });
  }
  try {
    const placeholders = userIds.map(() => '?').join(',');
    const [users] = await pool.query(
      `SELECT id, role, id_number, first_name, last_name FROM users WHERE id IN (${placeholders})`,
      userIds
    );
    if (!users.length) {
      return res.status(404).json({ success: false, message: 'No matching users found.' });
    }

    let successCount = 0;
    for (const user of users) {
      const defaultPassword = user.id_number;
      if (!defaultPassword) continue;
      const passwordHash = await bcrypt.hash(defaultPassword, 10);
      await pool.query(
        'UPDATE users SET password_hash = ?, temp_password = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL WHERE id = ?',
        [passwordHash, defaultPassword, user.id]
      );
      try {
        await notify({
          recipientId: user.id,
          type: 'password_reset',
          title: 'Password Reset to Default',
          message: `Your password has been reset by the administrator to your ID/LRN (${defaultPassword}). You will be required to choose a new password upon your next login.`,
        });
      } catch (e) {
        // Notification failure shouldn't abort batch
      }
      successCount++;
    }

    return res.json({
      success: true,
      message: `Password reset to default ID/LRN successfully for ${successCount} user(s).`,
      affectedRows: successCount,
    });
  } catch (err) {
    console.error('bulkResetPassword error:', err);
    return res.status(500).json({ success: false, message: 'Could not reset passwords.' });
  }
}

/** POST /api/users/bulk-status  { userIds: [...], isActive: boolean } */
async function bulkUpdateStatus(req, res) {
  const { userIds, isActive } = req.body;
  if (!Array.isArray(userIds) || !userIds.length) {
    return res.status(400).json({ success: false, message: 'Select at least one user.' });
  }
  const activeVal = Boolean(isActive) ? 1 : 0;
  const currentAdminId = req.user?.id;
  const filteredIds = (activeVal === 0 && currentAdminId)
    ? userIds.filter(id => String(id) !== String(currentAdminId))
    : userIds;

  if (!filteredIds.length) {
    return res.status(400).json({ success: false, message: 'You cannot deactivate your own admin account.' });
  }

  try {
    const placeholders = filteredIds.map(() => '?').join(',');
    const [result] = await pool.query(
      `UPDATE users SET is_active = ? WHERE id IN (${placeholders})`,
      [activeVal, ...filteredIds]
    );
    const actionLabel = activeVal === 1 ? 'activated' : 'deactivated';
    return res.json({
      success: true,
      message: `${result.affectedRows} user(s) ${actionLabel} successfully.`,
      affectedRows: result.affectedRows,
    });
  } catch (err) {
    console.error('bulkUpdateStatus error:', err);
    return res.status(500).json({ success: false, message: 'Could not update status.' });
  }
}

/** POST /api/users/bulk-archive  { userIds: [...] } */
async function bulkArchiveUsers(req, res) {
  const { userIds } = req.body;
  if (!Array.isArray(userIds) || !userIds.length) {
    return res.status(400).json({ success: false, message: 'Select at least one user.' });
  }
  const currentAdminId = req.user?.id;
  const filteredIds = currentAdminId
    ? userIds.filter(id => String(id) !== String(currentAdminId))
    : userIds;

  if (!filteredIds.length) {
    return res.status(400).json({ success: false, message: 'You cannot archive your own admin account.' });
  }

  try {
    const placeholders = filteredIds.map(() => '?').join(',');
    const [result] = await pool.query(
      `UPDATE users SET is_active = 0 WHERE id IN (${placeholders})`,
      filteredIds
    );
    return res.json({
      success: true,
      message: `${result.affectedRows} user(s) archived successfully.`,
      affectedRows: result.affectedRows,
    });
  } catch (err) {
    console.error('bulkArchiveUsers error:', err);
    return res.status(500).json({ success: false, message: 'Could not archive users.' });
  }
}

/** POST /api/users/bulk-delete  { userIds: [...] } */
async function bulkDeleteUsers(req, res) {
  const { userIds } = req.body;
  if (!Array.isArray(userIds) || !userIds.length) {
    return res.status(400).json({ success: false, message: 'Select at least one user.' });
  }
  const currentAdminId = req.user?.id;
  const filteredIds = currentAdminId
    ? userIds.filter(id => String(id) !== String(currentAdminId))
    : userIds;

  if (!filteredIds.length) {
    return res.status(400).json({ success: false, message: 'You cannot delete your own admin account.' });
  }

  try {
    const placeholders = filteredIds.map(() => '?').join(',');
    const [result] = await pool.query(
      `DELETE FROM users WHERE id IN (${placeholders})`,
      filteredIds
    );
    return res.json({
      success: true,
      message: `${result.affectedRows} user(s) permanently deleted.`,
      affectedRows: result.affectedRows,
    });
  } catch (err) {
    console.error('bulkDeleteUsers error:', err);
    return res.status(500).json({ success: false, message: 'Could not delete users.' });
  }
}

module.exports = {
  generateId,
  generateEmail,
  createUser,
  getUser,
  listUsers,
  exportUsers,
  updateUser,
  deleteUser,
  getOverview,
  generateScannerKey,
  listParentLinks,
  linkParentToStudent,
  unlinkParentFromStudent,
  listStudents,
  bulkAssignSection,
  promoteStudents,
  graduateStudents,
  undoGraduateStudents,
  getPromotionReport,
  exportPromotionReport,
  downloadImportTemplate,
  bulkImportStudents,
  resetDefaultPassword,
  bulkResetPassword,
  bulkUpdateStatus,
  bulkArchiveUsers,
  bulkDeleteUsers,
};
