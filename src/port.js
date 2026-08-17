/**
 * Copying skills between locations.
 *
 * Rules that matter more than speed:
 *   - Nothing is written unless the gate allowed it.
 *   - An existing skill is never silently replaced; the caller must ask.
 *   - When we do replace one, the old copy is backed up first, so a bad port
 *     is always undoable.
 *   - Dry-run is the default at the CLI layer, and dry-run writes nothing at
 *     all -- not a backup, not a directory.
 */
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { listSkillNames } from './adapters.js';
import { readSkill } from './skill.js';

/** Timestamp used for backup directory names. */
export function backupStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * Work out what a port would do, without touching anything.
 * This is what `--dry-run` prints and what `apply` then executes.
 */
export function planPort({ from, to, names, overwrite = false }) {
  const available = listSkillNames(from.root);
  const selected = names?.length ? names : available;
  const existingAtTarget = new Set(listSkillNames(to.root));

  const actions = [];
  for (const name of selected) {
    if (!available.includes(name)) {
      actions.push({ name, action: 'missing', reason: `not found in ${from.label}` });
      continue;
    }
    const src = join(from.root, name);
    const dest = join(to.root, name);
    if (existingAtTarget.has(name) && !overwrite) {
      actions.push({ name, action: 'skip', reason: 'already exists at target (use --overwrite)', src, dest });
      continue;
    }
    actions.push({
      name,
      action: existingAtTarget.has(name) ? 'replace' : 'copy',
      src,
      dest,
    });
  }
  return { from, to, actions };
}

/**
 * Execute a plan. Callers must have run the gate for every action first and
 * passed the allowed subset in `allowedNames`; anything not in that set is
 * dropped here as a second line of defence.
 */
export function applyPort(plan, { allowedNames, backupDir }) {
  const allowed = new Set(allowedNames);
  const results = [];

  for (const action of plan.actions) {
    if (action.action === 'missing' || action.action === 'skip') {
      results.push({ ...action, status: 'skipped' });
      continue;
    }
    if (!allowed.has(action.name)) {
      results.push({ ...action, status: 'refused' });
      continue;
    }

    let backup = null;
    try {
      if (action.action === 'replace' && existsSync(action.dest)) {
        // Back up BEFORE writing anything, so an interrupted port still
        // leaves the previous version recoverable.
        mkdirSync(backupDir, { recursive: true });
        backup = join(backupDir, action.name);
        if (existsSync(backup)) rmSync(backup, { recursive: true, force: true });
        renameSync(action.dest, backup);
      }
      mkdirSync(plan.to.root, { recursive: true });
      cpSync(action.src, action.dest, { recursive: true, errorOnExist: false, force: true });
      results.push({ ...action, status: 'ported', backup });
    } catch (err) {
      // Try to put back what we moved, then report the failure honestly.
      if (backup && !existsSync(action.dest)) {
        try {
          renameSync(backup, action.dest);
        } catch {
          /* the backup stays where it is; the report below names it */
        }
      }
      results.push({ ...action, status: 'failed', error: err.message, backup });
    }
  }
  return results;
}

/** Compare two locations: what is only here, only there, or in both. */
export function diffLocations(a, b) {
  const left = listSkillNames(a.root);
  const right = listSkillNames(b.root);
  const rightSet = new Set(right);
  const leftSet = new Set(left);

  const both = [];
  for (const name of left) {
    if (!rightSet.has(name)) continue;
    const l = safeRead(join(a.root, name));
    const r = safeRead(join(b.root, name));
    both.push({
      name,
      sameSize: l && r ? l.bytes === r.bytes : null,
      leftBytes: l?.bytes ?? null,
      rightBytes: r?.bytes ?? null,
    });
  }
  return {
    onlyLeft: left.filter((n) => !rightSet.has(n)),
    onlyRight: right.filter((n) => !leftSet.has(n)),
    both,
  };
}

function safeRead(dir) {
  try {
    return readSkill(dir);
  } catch {
    return null;
  }
}
