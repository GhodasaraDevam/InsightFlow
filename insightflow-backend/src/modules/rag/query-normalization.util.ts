/**
 * Topic-preserving query normalization, short-query expansion,
 * multi-question detection, and vague follow-up classification utilities.
 */

const PROTECTED_ENTITY_TOKENS = new Set([
  "hsc", "ssc", "xii", "x", "12th", "10th", "cgpa", "gpa", "sgpa",
  "mba", "btech", "b.tech", "mtech", "m.tech", "bca", "mca", "bsc", "msc",
  "rag", "sse", "llm", "api", "apis", "sql", "nosql", "aws", "gcp", "azure",
  "ci", "cd", "pr", "ui", "ux", "html", "html5", "css", "css3", "js", "ts",
  "react", "node", "vite", "next", "nextjs", "mongodb", "express", "tailwind",
  "charusat", "gseb", "cbse", "icse", "sih", "leetcode", "codechef", "github",
  "insightflow", "devpulse", "apiforge",
]);

const EXPLICIT_TYPO_MAP: Record<string, string> = {
  stuing: "studying",
  studing: "studying",
  studyng: "studying",
  studynig: "studying",
  univeristy: "university",
  univercity: "university",
  univrsity: "university",
  educaton: "education",
  educatin: "education",
  achievment: "achievement",
  achievments: "achievements",
  acheivement: "achievement",
  acheivements: "achievements",
  techonlogies: "technologies",
  technologys: "technologies",
  technolgies: "technologies",
  frontnd: "frontend",
  forntend: "frontend",
  backnd: "backend",
  bakcend: "backend",
  skils: "skills",
  skilss: "skills",
  projcet: "project",
  projcets: "projects",
  proejct: "project",
  proejcts: "projects",
  percntage: "percentage",
  percentge: "percentage",
  certifcate: "certificate",
  certifcates: "certificates",
  certfication: "certification",
  certfications: "certifications",
};

const SAFE_TYPO_DICTIONARY: readonly string[] = [
  "studying", "university", "college", "institute", "education",
  "percentage", "skills", "frontend", "backend", "fullstack",
  "technologies", "technology", "frameworks", "projects", "project",
  "achievements", "achievement", "certifications", "experience", "internship",
];

const SAFE_DICT_SET = new Set(SAFE_TYPO_DICTIONARY);

const COMMON_ENGLISH_ALLOWLIST = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her",
  "was", "one", "our", "out", "has", "his", "how", "man", "new", "now", "old",
  "see", "two", "way", "boy", "did", "its", "let", "put", "say", "she", "too",
  "use", "have", "with", "this", "that", "from", "they", "will", "would", "there",
  "their", "been", "were", "said", "each", "tell", "does", "more", "some", "very",
  "much", "many", "most", "such", "only", "also", "back", "just", "over", "even",
  "list", "name", "names", "give", "show", "find", "info", "information", "document",
  "documents", "file", "files", "section", "sections", "mentioned", "listed", "else",
  "work", "working", "worked", "year", "years", "time", "date", "dates", "high",
  "class", "board", "stream", "science", "computer", "engineering", "coding",
  "contract", "result", "results", "governing", "termination", "warranty", "damage",
  "notice", "agreement", "clause", "clauses", "party", "parties", "answers", "answer",
  "other", "others", "another", "where", "what", "which", "when", "currently",
]);

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 2) return 3;

  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > 2) return 3;
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }

  return prev[n];
}

/**
 * Normalizes obvious typos in user queries against a bounded safe domain dictionary
 * without altering acronyms, proper nouns, numbers, or the user's intended topic.
 */
export function normalizeQueryTypos(query: string): {
  normalizedQuery: string;
  changed: boolean;
} {
  if (!query || typeof query !== "string") {
    return { normalizedQuery: "", changed: false };
  }

  let changed = false;
  const normalizedQuery = query.replace(/\b([A-Za-z]{4,})\b/g, (word) => {
    const lower = word.toLowerCase();

    if (
      PROTECTED_ENTITY_TOKENS.has(lower) ||
      SAFE_DICT_SET.has(lower) ||
      COMMON_ENGLISH_ALLOWLIST.has(lower)
    ) {
      return word;
    }

    // Do not alter PascalCase / ALLCAPS / CamelCase proper nouns (e.g. "InsightFlow", "CHARUSAT")
    const isAllUpper = word === word.toUpperCase();
    const hasInternalUpper = /[A-Z]/.test(word.slice(1));
    if (isAllUpper || hasInternalUpper) {
      return word;
    }

    if (EXPLICIT_TYPO_MAP[lower]) {
      const mapped = EXPLICIT_TYPO_MAP[lower];
      changed = true;
      if (word[0] === word[0].toUpperCase() && word[0] !== word[0].toLowerCase()) {
        return mapped[0].toUpperCase() + mapped.slice(1);
      }
      return mapped;
    }

    let bestCandidate: string | null = null;
    let bestDistance = 2;
    let tie = false;

    for (const candidate of SAFE_TYPO_DICTIONARY) {
      const dist = levenshteinDistance(lower, candidate);
      if (dist > 1) continue;

      if (dist < bestDistance) {
        bestDistance = dist;
        bestCandidate = candidate;
        tie = false;
      } else if (dist === bestDistance) {
        tie = true;
      }
    }

    if (bestCandidate && !tie) {
      changed = true;
      // Preserve leading capitalization if original word was capitalized
      if (word[0] === word[0].toUpperCase() && word[0] !== word[0].toLowerCase()) {
        return bestCandidate[0].toUpperCase() + bestCandidate.slice(1);
      }
      return bestCandidate;
    }

    return word;
  });

  return { normalizedQuery, changed };
}

const SHORT_TOPIC_EXPANSIONS: Record<string, string> = {
  frontend: "frontend technologies frameworks skills libraries React TypeScript",
  backend: "backend technologies frameworks skills databases APIs Node Express",
  fullstack: "fullstack frontend backend technologies skills frameworks",
  skills: "technical skills frontend backend technologies tools languages",
  skill: "technical skills frontend backend technologies tools languages",
  achievement: "achievements awards honors hackathons competitions",
  achievements: "achievements awards honors hackathons competitions",
  education: "education university college institute degree studying CGPA HSC SSC",
  studying: "studying university college institute education degree",
  study: "studying university college institute education degree",
  university: "university college institute education studying degree",
  college: "college university institute education studying degree",
  projects: "projects built developed architecture",
  project: "project built developed architecture",
  cgpa: "CGPA GPA university degree education",
};

const INTENT_EXPANSION_RULES: Array<{ pattern: RegExp; expansion: string }> = [
  {
    pattern: /\b(studying|study|university|college|institute|school|education|degree)\b/i,
    expansion: "education university college institute degree",
  },
  {
    pattern: /\b(frontend|front-end)\b/i,
    expansion: "frontend technical skills technologies frameworks",
  },
  {
    pattern: /\b(backend|back-end)\b/i,
    expansion: "backend technical skills technologies databases",
  },
  {
    pattern: /\b(skills?|tech\s*stack|technologies)\b/i,
    expansion: "technical skills technologies",
  },
  {
    pattern: /\b(achievements?|awards?|honors?)\b/i,
    expansion: "achievements awards honors",
  },
];

/**
 * Detects whether a query is a short topical keyword query (1-2 non-stop words).
 */
export function isShortTopicQuery(query: string): boolean {
  const tokens = query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  return tokens.length >= 1 && tokens.length <= 2;
}

/**
 * Expands a query ONLY for retrieval (vector + BM25 + rerank) while preserving
 * the original query for LLM answering and user display.
 */
export function buildRetrievalQuery(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return trimmed;

  const lower = trimmed.toLowerCase().replace(/[?!.,;:]+$/g, "").trim();
  if (SHORT_TOPIC_EXPANSIONS[lower]) {
    return SHORT_TOPIC_EXPANSIONS[lower];
  }

  for (const rule of INTENT_EXPANSION_RULES) {
    if (rule.pattern.test(trimmed)) {
      return `${trimmed} ${rule.expansion}`;
    }
  }

  return trimmed;
}

/**
 * Splits a multi-question message into independently identifiable sub-questions.
 * Returns [trimmed] if only a single question is detected.
 */
export function extractSubQuestions(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  // 1. Numbered list items: "1. ... 2. ... 3. ..." or "1) ... 2) ..."
  const numberedSplit = trimmed
    .split(/(?:^|\s+)(?=\d+[.)]\s+)/)
    .map((part) => part.replace(/^\d+[.)]\s+/, "").trim())
    .filter((part) => part.length > 0);

  if (numberedSplit.length >= 2) {
    return numberedSplit;
  }

  // 2. Multiple question-mark-delimited questions
  const questionParts = trimmed
    .split(/\?\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => (part.endsWith("?") ? part : `${part}?`));

  // Only treat as multi-question if there are >= 2 distinct '?' marks in the original text
  const qMarkCount = (trimmed.match(/\?/g) ?? []).length;
  if (qMarkCount >= 2 && questionParts.length >= 2) {
    return questionParts;
  }

  return [trimmed];
}

/**
 * Detects vague "what are others answers?" / "what else?" style queries
 * that lack a concrete subject/topic.
 */
export function isVagueOthersQuery(query: string): boolean {
  const normalized = query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .trim();

  return /^(?:what\s+(?:are|is)\s+(?:the\s+)?others?\s+answers?|what\s+else|anything\s+else|other\s+answers?|others?\s+answers?)$/i.test(
    normalized
  );
}
