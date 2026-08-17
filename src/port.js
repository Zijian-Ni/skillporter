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
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { listSkillNames } from './adapters.js';
import { listSkillFiles, readSkill } from './skill.js';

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
      actions.push({
        name,
        action: 'skip',
        reason: 'already exists at target (use --overwrite)',
        src,
        dest,
        files: describeFileChanges(src, dest, 'replace'),
      });
      continue;
    }
    const kind = existingAtTarget.has(name) ? 'replace' : 'copy';
    actions.push({
      name,
      action: kind,
      src,
      dest,
      files: describeFileChanges(src, dest, kind),
    });
  }
  return { from, to, actions };
}

function relInside(root, file) {
  return relative(root, file).split(sep).join('/');
}

function fileBytes(path) {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

/**
 * Exact file-level preview of what a copy/replace would do.
 * Dry-run prints this list so the operator can see every path before anything
 * is written — not just "skill X would be ported".
 */
export function describeFileChanges(src, dest, kind) {
  const srcFiles = listSkillFiles(src);
  const destExists = existsSync(dest);
  const destFiles = destExists ? listSkillFiles(dest) : [];
  const destByRel = new Map(destFiles.map((f) => [relInside(dest, f), f]));

  const changes = [];
  const seen = new Set();

  for (const file of srcFiles) {
    const rel = relInside(src, file);
    seen.add(rel);
    const counterpart = destByRel.get(rel);
    if (!counterpart) {
      changes.push({ path: rel, change: 'add' });
      continue;
    }
    const a = fileBytes(file);
    const b = fileBytes(counterpart);
    if (a && b && a.equals(b)) {
      changes.push({ path: rel, change: 'keep' });
    } else {
      changes.push({ path: rel, change: 'update' });
    }
  }

  if (kind === 'replace') {
    for (const file of destFiles) {
      const rel = relInside(dest, file);
      if (seen.has(rel)) continue;
      changes.push({ path: rel, change: 'remove' });
    }
  }

  const order = { add: 0, update: 1, remove: 2, keep: 3 };
  return changes.sort((a, b) => (order[a.change] ?? 9) - (order[b.change] ?? 9) || a.path.localeCompare(b.path));
}

/**
 * Two-way sync plan: A→B then B→A, same skip/overwrite rules as a one-way port.
 * A skill that exists on both sides is a conflict unless overwrite is set;
 * overwrite copies left→right then right→left only for names unique to one side.
 */
export function planSync({ left, right, names, overwrite = false }) {
  const leftNames = listSkillNames(left.root);
  const rightNames = listSkillNames(right.root);
  const union = names?.length
    ? names
    : [...new Set([...leftNames, ...rightNames])].sort();

  const leftSet = new Set(leftNames);
  const rightSet = new Set(rightNames);
  const actions = [];

  for (const name of union) {
    const onLeft = leftSet.has(name);
    const onRight = rightSet.has(name);
    if (!onLeft && !onRight) {
      actions.push({ name, action: 'missing', reason: `not found in ${left.label} or ${right.label}` });
      continue;
    }
    if (onLeft && !onRight) {
      const src = join(left.root, name);
      const dest = join(right.root, name);
      actions.push({
        name,
        action: 'copy',
        direction: 'left-to-right',
        src,
        dest,
        files: describeFileChanges(src, dest, 'copy'),
      });
      continue;
    }
    if (!onLeft && onRight) {
      const src = join(right.root, name);
      const dest = join(left.root, name);
      actions.push({
        name,
        action: 'copy',
        direction: 'right-to-left',
        src,
        dest,
        files: describeFileChanges(src, dest, 'copy'),
      });
      continue;
    }
    // Present on both sides.
    if (!overwrite) {
      actions.push({
        name,
        action: 'skip',
        reason: 'exists on both sides (use --overwrite to replace the right-hand copy)',
        src: join(left.root, name),
        dest: join(right.root, name),
        files: describeFileChanges(join(left.root, name), join(right.root, name), 'replace'),
      });
      continue;
    }
    const src = join(left.root, name);
    const dest = join(right.root, name);
    actions.push({
      name,
      action: 'replace',
      direction: 'left-to-right',
      src,
      dest,
      files: describeFileChanges(src, dest, 'replace'),
    });
  }
  return { from: left, to: right, mode: 'sync', actions };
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
      mkdirSync(dirname(action.dest), { recursive: true });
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
