/**
 * Reading a skill off disk.
 *
 * A skill is a directory containing SKILL.md plus whatever support files it
 * ships (scripts, templates, references). The frontmatter is intentionally
 * parsed with a small hand-written reader rather than a YAML dependency: we
 * only need the flat scalar fields the spec requires, and a zero-dependency
 * tool is much easier to trust when its whole job is to be trusted.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

/** Files we never copy between tools. */
const IGNORED_ENTRIES = new Set(['.git', '.DS_Store', 'node_modules', '.venv', '__pycache__']);

/**
 * Parse the leading `---` frontmatter block.
 * Returns flat string values; nested YAML is out of scope and reported as-is.
 */
export function parseFrontmatter(content) {
  const fm = {};
  if (!content.startsWith('---')) return { fm, body: content };

  const end = content.indexOf('\n---', 3);
  if (end === -1) return { fm, body: content };

  const block = content.slice(3, end);
  const body = content.slice(content.indexOf('\n', end + 1) + 1);

  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1);
    }
    if (key) fm[key] = value;
  }
  return { fm, body };
}

/** Recursively list files in a skill directory, skipping noise. */
export function listSkillFiles(dir) {
  const out = [];
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_ENTRIES.has(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * Read one skill directory.
 * `name` comes from the frontmatter when present, otherwise the directory name,
 * because a skill that fails to declare a name still has to be reportable.
 */
export function readSkill(dir) {
  const skillMd = join(dir, 'SKILL.md');
  const content = readFileSync(skillMd, 'utf8');
  const { fm, body } = parseFrontmatter(content);
  const files = listSkillFiles(dir);
  let bytes = 0;
  for (const f of files) {
    try {
      bytes += statSync(f).size;
    } catch {
      /* a file that vanished mid-scan simply does not count */
    }
  }
  return {
    dir,
    name: (fm.name || basename(dir)).trim(),
    description: (fm.description || '').trim(),
    frontmatter: fm,
    body,
    files,
    relFiles: files.map((f) => relative(dir, f).split(sep).join('/')),
    bytes,
  };
}

/** True when `dir` looks like a skill (i.e. it has a SKILL.md). */
export function isSkillDir(dir) {
  try {
    return statSync(join(dir, 'SKILL.md')).isFile();
  } catch {
    return false;
  }
}
