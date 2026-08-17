/**
 * Tool adapters.
 *
 * Every supported tool keeps its skills as one directory per skill, each
 * holding a SKILL.md. That is the whole contract, which is why porting between
 * them is possible at all. An adapter just knows where that root lives and how
 * the tool is spelled in output.
 *
 * Adding a tool should mean adding an entry here and nothing else.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isSkillDir } from './skill.js';

/** Expand a leading `~` so config-style paths work from anywhere. */
export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export const ADAPTERS = Object.freeze({
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    defaultRoots: ['~/.claude/skills'],
  },
  openclaw: {
    id: 'openclaw',
    label: 'OpenClaw',
    defaultRoots: ['~/.openclaw/workspace/skills', '~/.openclaw/plugin-skills'],
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    defaultRoots: ['~/.cursor/skills'],
  },
  dir: {
    id: 'dir',
    label: 'Directory',
    defaultRoots: [],
  },
});

export const ADAPTER_IDS = Object.freeze(Object.keys(ADAPTERS));

export class UnknownToolError extends Error {
  constructor(id) {
    super(
      `Unknown tool '${id}'. Known tools: ${ADAPTER_IDS.join(', ')}. ` +
        `Use 'dir:/path/to/skills' to point at an arbitrary directory.`
    );
    this.name = 'UnknownToolError';
    this.toolId = id;
  }
}

/**
 * Resolve a location spec into `{ id, label, root }`.
 *
 * Accepted forms:
 *   claude-code                 -> the tool's default root
 *   openclaw:/custom/path       -> that tool, overridden root
 *   dir:/path/to/skills         -> a plain directory
 *   /path/to/skills             -> shorthand for dir:
 */
export function resolveLocation(spec, { mustExist = false } = {}) {
  if (!spec || typeof spec !== 'string') {
    throw new UnknownToolError(String(spec));
  }
  const trimmed = spec.trim();

  // A bare path is a directory location.
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('~')) {
    return finish(ADAPTERS.dir, expandHome(trimmed));
  }

  const colon = trimmed.indexOf(':');
  const id = colon === -1 ? trimmed : trimmed.slice(0, colon);
  const override = colon === -1 ? '' : trimmed.slice(colon + 1);
  const adapter = ADAPTERS[id];
  if (!adapter) throw new UnknownToolError(id);

  if (override) return finish(adapter, expandHome(override));

  if (!adapter.defaultRoots.length) {
    throw new Error(`'${adapter.id}' has no default location. Use '${adapter.id}:/path/to/skills'.`);
  }
  // Prefer a default root that exists; fall back to the first so error
  // messages name a concrete path instead of nothing.
  const found = adapter.defaultRoots.map(expandHome).find((p) => existsSync(p));
  return finish(adapter, found ?? expandHome(adapter.defaultRoots[0]));

  function finish(a, root) {
    const resolved = resolve(root);
    if (mustExist && !existsSync(resolved)) {
      throw new Error(`${a.label} skills directory not found: ${resolved}`);
    }
    return { id: a.id, label: a.label, root: resolved };
  }
}

/** List skill directory names under a location root. */
export function listSkillNames(root) {
  if (!existsSync(root)) return [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => {
      if (e.name.startsWith('.')) return false;
      const full = join(root, e.name);
      try {
        return (e.isDirectory() || statSync(full).isDirectory()) && isSkillDir(full);
      } catch {
        return false;
      }
    })
    .map((e) => e.name)
    .sort();
}

/** Detect which known tools actually have a skills directory on this machine. */
export function detectInstalled() {
  const found = [];
  for (const adapter of Object.values(ADAPTERS)) {
    for (const raw of adapter.defaultRoots) {
      const root = expandHome(raw);
      if (!existsSync(root)) continue;
      found.push({
        id: adapter.id,
        label: adapter.label,
        root: resolve(root),
        skills: listSkillNames(root),
      });
    }
  }
  return found;
}
