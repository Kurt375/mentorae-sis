/**
 * Shared Subject Normalization, Similarity Detection, Non-Graded Classification,
 * and Strict Bulk-Schedule Validation utilities.
 */

const STOPWORDS = new Set([
  'of', 'the', 'and', 'in', 'to', 'for', 'a', 'an', 'ng', 'at', 'sa', 'on', 'with',
]);

// Safe whole-word DepEd abbreviation / typo expansions
const WORD_EXPANSIONS = {
  pe: 'physical education',
  math: 'mathematics',
  maths: 'mathematics',
  sci: 'science',
  comm: 'communication',
  intro: 'introduction',
  stat: 'statistics',
  stats: 'statistics',
  phil: 'philippine',
  phlippine: 'philippine',
  philiosophy: 'philosophy',
  cititzenship: 'citizenship',
  bio: 'biology',
  chem: 'chemistry',
  phys: 'physics',
  calc: 'calculus',
  bus: 'business',
  buisness: 'business',
  acctg: 'accounting',
  acct: 'accounting',
  org: 'organization',
  mgmt: 'management',
  mgt: 'management',
  comp: 'computer',
  prog: 'programming',
  tech: 'technologies',
  contemp: 'contemporary',
  fin: 'finite',
  gen: 'general',
  hrg: 'homeroom guidance',
  hrguide: 'homeroom guidance',
  ncii: 'nc 2',
  nciii: 'nc 3',
  ii: '2',
  iii: '3',
  iv: '4',
};

// Explicit shorthand/code aliases from TSHS teacher timetable sheets
const EXPLICIT_ALIASES = {
  creativecomposition: 'Creative Composition 1',
  creativecomposition1: 'Creative Composition 1',
  creativecomposition2: 'Creative Composition 2',
  phlippinegovernance: 'Philippine Governance',
  philippinegovernance: 'Philippine Governance',
  introductiontothephilosophy: 'Introduction to the Philosophy of the Human Person',
  introductiontothephiliosophyofthehumanperson: 'Introduction to the Philosophy of the Human Person',
  lifeandcareerskills: 'Life and Career Skills',
  peandhealth: 'Physical Education and Health',
  peandhealth1: 'Physical Education and Health',
  peandhealth2: 'Physical Education and Health 2',
  communityengagementsolidarityandcititzenship: 'Community Engagement, Solidarity, and Citizenship',
  fundamentalsofaccountancybusinessandmanagement2: 'Fundamentals of Accountancy, Business and Management 2',
  bakeryoperationsncii: 'Bakery Operation NC II',
  bakeryoperationncii: 'Bakery Operation NC II',
  cookeryncii: 'Cookery',
  cookery: 'Cookery',
  bio1: 'Biology 1',
  bio2: 'Biology 2',
  bio3: 'Biology 3',
  finmath1: 'Finite Mathematics 1',
  finmath2: 'Finite Mathematics 2',
  precalc: 'Pre-Calculus',
  effcomm: 'Effective Communication',
  mabkom: 'Mabisang Komunikasyon',
  genmath: 'General Mathematics',
  gensci: 'General Science',
  pklp: 'Pag-aaral ng Kasaysayan at Lipunang Pilipino',
  iom: 'Introduction to Organization and Management',
  contempmarketing: 'Contemporary Marketing',
  basicaccounting: 'Business 1 - Basic Accounting',
  bus1: 'Business 1 - Basic Accounting',
};

function compactAlphaNum(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Returns true if the subject is Institutional / Non-Academic (e.g. Homeroom Guidance)
 * and therefore NOT counted in the 8 graded academic subjects or GWA.
 */
function isNonGradedSubject(subject) {
  if (!subject) return false;
  const cls = String(subject.classification || subject.category || '').toLowerCase();
  if (cls.includes('institutional') || cls.includes('non-academic') || cls.includes('non academic')) {
    return true;
  }
  const code = String(subject.code || subject.subjectCode || '').toLowerCase().trim();
  const name = String(subject.name || subject.subject || '').toLowerCase().trim();
  if (
    code === 'hrguide' ||
    code === 'hrg' ||
    /^hrg\d*$/.test(code) ||
    name.includes('homeroom guidance') ||
    name === 'homeroom'
  ) {
    return true;
  }
  return false;
}

/**
 * Normalizes a subject name for accurate comparison across formatting, punctuation,
 * '&' vs 'and', Roman numerals, and common DepEd abbreviations.
 */
function normalizeSubjectName(raw) {
  if (!raw) return '';
  let s = String(raw)
    .toLowerCase()
    .replace(/p\.\s*e\./g, 'physical education')
    .replace(/&/g, ' and ')
    .replace(/[–—\-\/,:;.()\[\]]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) return '';

  // Convert trailing Roman numeral " i" (e.g. "physics i" -> "physics 1")
  s = s.replace(/\bi$/g, '1');

  const tokens = s.split(' ').flatMap((tok) => {
    if (WORD_EXPANSIONS[tok]) {
      return WORD_EXPANSIONS[tok].split(' ');
    }
    // Handle combined token like "bio1" or "math2"
    const alphaNum = tok.match(/^([a-z]+)(\d+)$/);
    if (alphaNum && WORD_EXPANSIONS[alphaNum[1]]) {
      return [...WORD_EXPANSIONS[alphaNum[1]].split(' '), alphaNum[2]];
    }
    return [tok];
  });

  // Deduplicate adjacent identical tokens (e.g. "homeroom guidance guidance")
  const deduped = [];
  for (const t of tokens) {
    if (t && deduped[deduped.length - 1] !== t) {
      deduped.push(t);
    }
  }
  return deduped.join(' ').trim();
}

/**
 * Extracts course sequence numbers (1, 2, 3, 4) while ignoring grade-level markers (11, 12).
 */
function extractCourseNumbers(normalizedName) {
  const nums = String(normalizedName || '').match(/\b\d+\b/g) || [];
  return nums.filter((n) => n !== '11' && n !== '12');
}

function isHomeroomNormalized(norm) {
  return norm.startsWith('homeroom guidance') || norm === 'homeroom';
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (!la) return lb;
  if (!lb) return la;

  let prev = new Array(lb + 1);
  let curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[lb];
}

/**
 * Compares two subject names and determines if they refer to the same / nearly identical subject.
 * Preserves course numbers so "Biology 1" and "Biology 2" are NEVER marked as similar duplicates.
 */
function areSubjectsSimilar(nameA, nameB) {
  const na = normalizeSubjectName(nameA);
  const nb = normalizeSubjectName(nameB);
  if (!na || !nb) return { similar: false, score: 0, reason: null };

  // Homeroom Guidance variants (e.g. "Homeroom Guidance" vs "Homeroom Guidance 11")
  if (isHomeroomNormalized(na) && isHomeroomNormalized(nb)) {
    return { similar: true, score: 0.98, reason: 'homeroom_equivalent' };
  }

  // Exact normalized equality
  if (na === nb || na.replace(/\s+/g, '') === nb.replace(/\s+/g, '')) {
    return { similar: true, score: 1.0, reason: 'exact_normalized' };
  }

  // Course sequence number guard (e.g., Biology 1 vs Biology 2, Practical Research 1 vs 2)
  const numsA = extractCourseNumbers(na);
  const numsB = extractCourseNumbers(nb);
  if (numsA.join(',') !== numsB.join(',')) {
    // Allow "PE and Health" vs "PE and Health 1" ONLY if one has no number and the other is "1" AND base is identical
    const baseA = na.replace(/\b1\b/g, '').replace(/\s+/g, ' ').trim();
    const baseB = nb.replace(/\b1\b/g, '').replace(/\s+/g, ' ').trim();
    const isImplicitOne =
      ((numsA.length === 0 && numsB.length === 1 && numsB[0] === '1') ||
        (numsB.length === 0 && numsA.length === 1 && numsA[0] === '1')) &&
      baseA === baseB;
    if (!isImplicitOne) {
      return { similar: false, score: 0, reason: null };
    }
    return { similar: true, score: 0.96, reason: 'implicit_level_1' };
  }

  const tokensA = na.split(' ').filter((t) => t && !STOPWORDS.has(t));
  const tokensB = nb.split(' ').filter((t) => t && !STOPWORDS.has(t));
  if (!tokensA.length || !tokensB.length) return { similar: false, score: 0, reason: null };

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection++;
  }
  const union = new Set([...setA, ...setB]).size;
  const jaccard = union ? intersection / union : 0;

  const maxLen = Math.max(na.length, nb.length);
  const levSim = maxLen ? 1 - levenshtein(na, nb) / maxLen : 0;

  // High token overlap OR very close spelling (typo) with solid token agreement
  if (jaccard >= 0.80 || (levSim >= 0.88 && jaccard >= 0.60)) {
    return {
      similar: true,
      score: Math.round(Math.max(jaccard, levSim) * 100) / 100,
      reason: 'high_similarity',
    };
  }

  return { similar: false, score: Math.round(Math.max(jaccard, levSim) * 100) / 100, reason: null };
}

function scopesOverlap(cand, existing) {
  const gA = cand.grade_level != null ? Number(cand.grade_level) : 0;
  const gB = existing.grade_level != null ? Number(existing.grade_level) : 0;
  const gradeOverlaps = gA === 0 || gB === 0 || gA === gB;
  if (!gradeOverlaps) return false;

  const sA = String(cand.strand || 'Common').trim().toUpperCase();
  const sB = String(existing.strand || 'Common').trim().toUpperCase();
  const isCommonA = !sA || sA === 'COMMON' || sA === 'ALL';
  const isCommonB = !sB || sB === 'COMMON' || sB === 'ALL';
  return isCommonA || isCommonB || sA === sB;
}

/**
 * Checks whether a candidate subject (from Admin Subject Management) duplicates or closely
 * resembles an already-registered subject.
 */
function findDuplicateOrSimilarSubject(candidate, existingSubjects, excludeId = null) {
  const candCode = String(candidate.code || '').trim().toUpperCase();
  const candName = String(candidate.name || '').trim();

  for (const sub of existingSubjects) {
    if (excludeId != null && String(sub.id) === String(excludeId)) continue;

    // 1. Exact code match (global uniqueness)
    if (candCode && String(sub.code || '').trim().toUpperCase() === candCode) {
      return {
        conflict: true,
        type: 'code',
        existing: sub,
        message: `A subject with code "${sub.code}" already exists ("${sub.name}"). Please edit the existing subject instead.`,
      };
    }

    // 2. Name / semantic similarity within overlapping Grade Level & Cluster
    if (scopesOverlap(candidate, sub)) {
      const sim = areSubjectsSimilar(candName, sub.name);
      if (sim.similar) {
        return {
          conflict: true,
          type: sim.reason,
          score: sim.score,
          existing: sub,
          message: `A similar or identical subject already exists in Subject Management: "${sub.name}" (${sub.code}). Please reuse or edit that subject instead of adding a duplicate.`,
        };
      }
    }
  }

  return { conflict: false };
}

/**
 * Validates that a registered subject is compatible with a target section's grade level and cluster.
 */
function validateSubjectForSection(subject, section) {
  if (!subject || !section) return { valid: true };
  if (isNonGradedSubject(subject)) return { valid: true };

  const subGrade = subject.grade_level != null ? Number(subject.grade_level) : 0;
  const secGrade = section.grade_level != null ? Number(section.grade_level) : 0;
  if (subGrade > 0 && secGrade > 0 && subGrade !== secGrade) {
    return {
      valid: false,
      reason: `Subject "${subject.name}" (${subject.code}) is configured for Grade ${subGrade}, but target section "${section.name}" is Grade ${secGrade}.`,
    };
  }

  const subStrand = String(subject.strand || 'Common').trim().toUpperCase();
  const secStrand = String(section.strand_code || section.strandCode || '').trim().toUpperCase();
  const isCommon = !subStrand || subStrand === 'COMMON' || subStrand === 'ALL';
  if (!isCommon && secStrand && subStrand !== secStrand) {
    return {
      valid: false,
      reason: `Subject "${subject.name}" (${subject.code}) belongs to cluster ${subStrand}, which does not match section "${section.name}" (${secStrand}).`,
    };
  }

  return { valid: true };
}

/**
 * Strictly resolves a raw subject string from a bulk schedule upload against ONLY the
 * subjects registered in Admin Subject Management. Never guesses unrelated subjects.
 */
function resolveStrictSubjectFromCatalog(rawInput, catalogSubjects, targetSection = null) {
  if (!rawInput || !Array.isArray(catalogSubjects) || !catalogSubjects.length) {
    return { subject: null, matchType: null };
  }

  const rawTrim = String(rawInput).replace(/\s+/g, ' ').trim();
  if (!rawTrim) return { subject: null, matchType: null };

  const rawCompact = compactAlphaNum(rawTrim);
  const rawNorm = normalizeSubjectName(rawTrim);

  function pickBestCandidate(matches) {
    if (!matches.length) return null;
    if (matches.length === 1 || !targetSection) return matches[0];
    // Prefer exact grade + strand match for the target section
    const compatible = matches.filter((m) => validateSubjectForSection(m, targetSection).valid);
    if (compatible.length) {
      const secGrade = Number(targetSection.grade_level || 0);
      const secStrand = String(targetSection.strand_code || targetSection.strandCode || '').toUpperCase();
      compatible.sort((a, b) => {
        const scoreA =
          (Number(a.grade_level) === secGrade ? 2 : 0) +
          (String(a.strand || '').toUpperCase() === secStrand ? 2 : 0);
        const scoreB =
          (Number(b.grade_level) === secGrade ? 2 : 0) +
          (String(b.strand || '').toUpperCase() === secStrand ? 2 : 0);
        return scoreB - scoreA;
      });
      return compatible[0];
    }
    return matches[0];
  }

  // 1. Exact code match (case-insensitive)
  const codeMatches = catalogSubjects.filter(
    (s) => String(s.code || '').trim().toLowerCase() === rawTrim.toLowerCase() || compactAlphaNum(s.code) === rawCompact
  );
  if (codeMatches.length) {
    return { subject: pickBestCandidate(codeMatches), matchType: 'exact_code' };
  }

  // 2. Exact name match (case-insensitive / alphanumeric)
  const exactNameMatches = catalogSubjects.filter(
    (s) => String(s.name || '').trim().toLowerCase() === rawTrim.toLowerCase() || compactAlphaNum(s.name) === rawCompact
  );
  if (exactNameMatches.length) {
    return { subject: pickBestCandidate(exactNameMatches), matchType: 'exact_name' };
  }

  // 3. Explicit alias (only succeeds if that canonical subject actually exists in catalog)
  if (EXPLICIT_ALIASES[rawCompact]) {
    const aliasTarget = normalizeSubjectName(EXPLICIT_ALIASES[rawCompact]);
    const aliasMatches = catalogSubjects.filter((s) => normalizeSubjectName(s.name) === aliasTarget);
    if (aliasMatches.length) {
      return { subject: pickBestCandidate(aliasMatches), matchType: 'alias' };
    }
  }

  // 4. Exact normalized name match (handles '&' vs 'and', 'I/II' vs '1/2', 'PE' vs 'Physical Education')
  const normMatches = catalogSubjects.filter((s) => normalizeSubjectName(s.name) === rawNorm);
  if (normMatches.length) {
    return { subject: pickBestCandidate(normMatches), matchType: 'normalized' };
  }

  // 5. High-confidence typo tolerance (>= 0.90 similarity ONLY, preserving course numbers)
  const scored = [];
  for (const s of catalogSubjects) {
    const sim = areSubjectsSimilar(rawTrim, s.name);
    if (sim.similar && sim.score >= 0.90) {
      scored.push({ subject: s, score: sim.score });
    }
  }
  if (scored.length) {
    scored.sort((a, b) => b.score - a.score);
    const topScore = scored[0].score;
    const topCandidates = scored.filter((x) => x.score >= topScore - 0.02).map((x) => x.subject);
    return { subject: pickBestCandidate(topCandidates), matchType: 'high_similarity' };
  }

  return { subject: null, matchType: null };
}

module.exports = {
  isNonGradedSubject,
  normalizeSubjectName,
  areSubjectsSimilar,
  findDuplicateOrSimilarSubject,
  validateSubjectForSection,
  resolveStrictSubjectFromCatalog,
  MAX_ACADEMIC_SUBJECTS_PER_TERM: 8,
};
