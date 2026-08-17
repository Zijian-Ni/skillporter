/**
 * The install gate.
 *
 * Skillporter's whole reason to exist is this file: a skill is a pile of
 * instructions and scripts that an agent will run on your machine with your
 * credentials. Copying one between tools without reading it is the same class
 * of mistake as `curl | sh`.
 *
 * So: every install is scanned first, and a high-risk finding refuses the
 * install. Refusal is the default and cannot be silently disabled -- the only
 * way past it is an explicit, logged `--force`, which still prints what it is
 * overriding.
 *
 * The scanner is the real one from skill-distillery, vendored so this tool has
 * no runtime dependency but also no weaker second implementation.
 */
import { loadRules, runScan, scanText } from '../vendor/skill-distillery/dist/src/scan.js';
import { analyseBashRiskSync, astHitsToScanHits } from '../vendor/skill-distillery/dist/src/risk-ast.js';
import { lintSkill } from '../vendor/skill-distillery/dist/src/lint.js';
import { readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { listSkillFiles } from './skill.js';

/**
 * The upstream scanner walks a directory looking for SKILL.md, which is the
 * right call when you are linting a skill you already trust. We are deciding
 * whether to *copy a whole directory onto someone's machine*, so a clean
 * SKILL.md sitting next to a hostile scripts/setup.sh must not pass. Anything
 * we would copy gets read.
 */
const SCANNABLE_EXTENSIONS = new Set([
  '.sh', '.bash', '.zsh', '.fish', '.ksh',
  '.py', '.rb', '.pl', '.php',
  '.js', '.mjs', '.cjs', '.ts',
  '.ps1', '.bat', '.cmd',
  '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
  '.txt', '.json',
]);

/** Skip anything too big to be a script; it is data, not instructions. */
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

function isMarkdown(file) {
  return extname(file).toLowerCase() === '.md';
}

function shouldScanRaw(file) {
  if (isMarkdown(file)) return false; // handled by the markdown-aware scanner
  return SCANNABLE_EXTENSIONS.has(extname(file).toLowerCase());
}

/**
 * Scan a non-markdown file. There are no code fences to extract here, so the
 * whole file is the code: run both the rule table and the bash normaliser over
 * it, exactly as the upstream scanner does per fenced block.
 */
function scanRawFile(file, rules) {
  let content;
  try {
    if (statSync(file).size > MAX_SCAN_BYTES) return [];
    content = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  if (content.includes('\u0000')) return []; // binary

  const hits = [...scanText(content, file, 1, rules)];
  try {
    hits.push(...astHitsToScanHits(analyseBashRiskSync(content), file));
  } catch {
    // The normaliser is a second opinion; if it throws, the rule table has
    // already had its say and the scan must still complete.
  }
  const seen = new Set();
  return hits.filter((h) => {
    const key = `${h.ruleId}|${h.file}|${h.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Verdicts the gate can return. */
export const VERDICT = Object.freeze({
  CLEAN: 'clean',
  WARN: 'warn',
  REFUSE: 'refuse',
});

/**
 * Scan a skill directory and decide whether it may be installed.
 *
 * `force` never changes the verdict; it only changes whether the caller is
 * allowed to proceed. Keeping those two things separate means the report of
 * what was wrong survives the override.
 */
export function evaluate(skillDir, { rulesPath, lint = true } = {}) {
  const base = runScan(skillDir, rulesPath ? { rulesPath } : {});

  // Now cover everything the markdown pass skipped.
  const rules = loadRules(rulesPath);
  const alreadyScanned = new Set(base.files);
  const extraFiles = listSkillFiles(skillDir).filter((f) => !alreadyScanned.has(f) && shouldScanRaw(f));
  const extraHits = extraFiles.flatMap((f) => scanRawFile(f, rules));

  const hits = [...base.hits, ...extraHits];
  const highCount = hits.filter((h) => h.risk === 'high').length;
  const mediumCount = hits.filter((h) => h.risk === 'medium').length;
  const lowCount = hits.filter((h) => h.risk === 'low').length;

  const scan = {
    ...base,
    files: [...base.files, ...extraFiles],
    hits,
    highCount,
    mediumCount,
    lowCount,
    clean: hits.length === 0,
  };

  const lintResult = lint ? safeLint(join(skillDir, 'SKILL.md')) : null;

  let verdict = VERDICT.CLEAN;
  if (highCount > 0) verdict = VERDICT.REFUSE;
  else if (mediumCount > 0 || lowCount > 0) verdict = VERDICT.WARN;

  return {
    verdict,
    refused: verdict === VERDICT.REFUSE,
    scan,
    lint: lintResult,
    highCount,
    mediumCount,
    lowCount,
    hits,
  };
}

function safeLint(skillMdPath) {
  try {
    return lintSkill(skillMdPath);
  } catch {
    // A lint crash must never be able to wave a skill through, but it also
    // should not block an install on its own -- the scan is the gate.
    return null;
  }
}

/**
 * Decide whether an install may proceed.
 * Returns `{ allowed, reason }` so the caller can print something honest.
 */
export function decide(result, { force = false } = {}) {
  if (!result.refused) return { allowed: true, reason: null };
  if (force) {
    return {
      allowed: true,
      reason: `overridden with --force despite ${result.highCount} high-risk finding(s)`,
    };
  }
  return {
    allowed: false,
    reason: `${result.highCount} high-risk finding(s); refusing to install`,
  };
}

/** Group hits by rule so a report can lead with the worst thing found. */
export function summarise(result) {
  const byRule = new Map();
  for (const hit of result.hits) {
    const entry = byRule.get(hit.ruleId) ?? { ruleId: hit.ruleId, risk: hit.risk, why: hit.why, count: 0, places: [] };
    entry.count++;
    if (entry.places.length < 5) entry.places.push(`${hit.file}:${hit.line}`);
    byRule.set(hit.ruleId, entry);
  }
  const order = { high: 0, medium: 1, low: 2 };
  return [...byRule.values()].sort(
    (a, b) => (order[a.risk] ?? 3) - (order[b.risk] ?? 3) || b.count - a.count
  );
}
