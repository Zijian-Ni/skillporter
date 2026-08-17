/**
 * Porting must be boring and reversible: never write on a dry run, never
 * clobber without being told to, and always back up what it replaces.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { applyPort, backupStamp, describeFileChanges, diffLocations, planPort, planSync } from '../src/port.js';
import { listSkillNames, resolveLocation, UnknownToolError } from '../src/adapters.js';
import { parseFrontmatter, readSkill } from '../src/skill.js';
import { CLEAN_SKILL, makeTree } from './fixtures.js';

const tree = makeTree();
after(() => tree.cleanup());

const loc = (p) => ({ id: 'dir', label: 'Directory', root: p });

describe('planning a port', () => {
  const from = loc(tree.dir('plan-src'));
  const to = loc(tree.dir('plan-dst'));
  tree.skill('plan-src', 'alpha');
  tree.skill('plan-src', 'beta');
  tree.skill('plan-dst', 'beta');

  it('copies what is new and skips what already exists', () => {
    const plan = planPort({ from, to });
    const byName = Object.fromEntries(plan.actions.map((a) => [a.name, a.action]));
    assert.equal(byName.alpha, 'copy');
    assert.equal(byName.beta, 'skip');
  });

  it('replaces an existing skill only when asked', () => {
    const plan = planPort({ from, to, overwrite: true });
    const beta = plan.actions.find((a) => a.name === 'beta');
    assert.equal(beta.action, 'replace');
  });

  it('reports a requested skill that does not exist instead of silently ignoring it', () => {
    const plan = planPort({ from, to, names: ['nope'] });
    assert.equal(plan.actions[0].action, 'missing');
    assert.match(plan.actions[0].reason, /not found/);
  });

  it('plans every skill when no names are given', () => {
    const plan = planPort({ from, to });
    assert.equal(plan.actions.length, 2);
  });
});

describe('applying a port', () => {
  it('writes nothing for a skill that was not allowed', () => {
    const from = loc(tree.dir('apply-src'));
    const to = loc(tree.dir('apply-dst'));
    tree.skill('apply-src', 'allowed');
    tree.skill('apply-src', 'blocked');

    const plan = planPort({ from, to });
    const results = applyPort(plan, { allowedNames: ['allowed'], backupDir: join(tree.root, 'bk1') });

    assert.ok(existsSync(join(to.root, 'allowed', 'SKILL.md')));
    assert.equal(existsSync(join(to.root, 'blocked')), false);
    assert.equal(results.find((r) => r.name === 'blocked').status, 'refused');
  });

  it('backs up the previous version before replacing it', () => {
    const from = loc(tree.dir('bk-src'));
    const to = loc(tree.dir('bk-dst'));
    tree.skill('bk-src', 'thing', CLEAN_SKILL);
    tree.skill('bk-dst', 'thing', CLEAN_SKILL.replace('Changelog entry', 'OLD VERSION'));

    const backupDir = join(tree.root, 'bk2');
    const plan = planPort({ from, to, overwrite: true });
    const results = applyPort(plan, { allowedNames: ['thing'], backupDir });

    const result = results.find((r) => r.name === 'thing');
    assert.equal(result.status, 'ported');
    assert.ok(result.backup, 'a replacement must record where the backup went');

    const backedUp = readFileSync(join(backupDir, 'thing', 'SKILL.md'), 'utf8');
    assert.match(backedUp, /OLD VERSION/, 'the backup must hold the version we replaced');

    const now = readFileSync(join(to.root, 'thing', 'SKILL.md'), 'utf8');
    assert.match(now, /Changelog entry/, 'the target must hold the new version');
  });

  it('copies support files, not just SKILL.md', () => {
    const from = loc(tree.dir('sup-src'));
    const to = loc(tree.dir('sup-dst'));
    tree.skill('sup-src', 'withfiles', CLEAN_SKILL, {
      'scripts/run.sh': 'echo hi\n',
      'references/notes.md': '# notes\n',
    });

    applyPort(planPort({ from, to }), { allowedNames: ['withfiles'], backupDir: join(tree.root, 'bk3') });
    assert.ok(existsSync(join(to.root, 'withfiles', 'scripts', 'run.sh')));
    assert.ok(existsSync(join(to.root, 'withfiles', 'references', 'notes.md')));
  });

  it('creates the target directory when porting into a fresh location', () => {
    const from = loc(tree.dir('fresh-src'));
    const to = loc(join(tree.root, 'does-not-exist-yet'));
    tree.skill('fresh-src', 'solo');
    applyPort(planPort({ from, to }), { allowedNames: ['solo'], backupDir: join(tree.root, 'bk4') });
    assert.ok(existsSync(join(to.root, 'solo', 'SKILL.md')));
  });

  it('keeps going after one skill fails', () => {
    const from = loc(tree.dir('part-src'));
    const to = loc(tree.dir('part-dst'));
    tree.skill('part-src', 'ok-one');
    const plan = planPort({ from, to });
    // Point one action at a source that does not exist to force a failure.
    plan.actions.push({ name: 'ghost', action: 'copy', src: join(tree.root, 'nowhere'), dest: join(to.root, 'ghost') });
    const results = applyPort(plan, { allowedNames: ['ok-one', 'ghost'], backupDir: join(tree.root, 'bk5') });

    assert.equal(results.find((r) => r.name === 'ok-one').status, 'ported');
    assert.equal(results.find((r) => r.name === 'ghost').status, 'failed');
  });
});

describe('file-level dry-run', () => {
  it('lists every path that would be added, updated, removed or kept', () => {
    const src = tree.dir('files-src');
    const dest = tree.dir('files-dst');
    tree.skill('files-src', 'thing', CLEAN_SKILL, {
      'scripts/new.sh': 'echo new\n',
      'scripts/old.sh': 'echo changed\n',
    });
    tree.skill('files-dst', 'thing', CLEAN_SKILL, {
      'scripts/old.sh': 'echo original\n',
      'scripts/gone.sh': 'echo leftover\n',
    });
    const changes = describeFileChanges(join(src, 'thing'), join(dest, 'thing'), 'replace');
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c.change]));
    assert.equal(byPath['SKILL.md'], 'keep');
    assert.equal(byPath['scripts/new.sh'], 'add');
    assert.equal(byPath['scripts/old.sh'], 'update');
    assert.equal(byPath['scripts/gone.sh'], 'remove');
  });

  it('attaches that list to every copy/replace in the plan', () => {
    const from = loc(tree.dir('attach-src'));
    const to = loc(tree.dir('attach-dst'));
    tree.skill('attach-src', 'alpha', CLEAN_SKILL, { 'notes.md': 'hi\n' });
    const plan = planPort({ from, to });
    const alpha = plan.actions.find((a) => a.name === 'alpha');
    assert.ok(Array.isArray(alpha.files));
    assert.ok(alpha.files.some((f) => f.path === 'notes.md' && f.change === 'add'));
    assert.ok(alpha.files.some((f) => f.path === 'SKILL.md' && f.change === 'add'));
  });
});

describe('two-way sync', () => {
  it('copies each unique skill toward the side that is missing it', () => {
    const left = loc(tree.dir('sync-l'));
    const right = loc(tree.dir('sync-r'));
    tree.skill('sync-l', 'only-left');
    tree.skill('sync-r', 'only-right');
    tree.skill('sync-l', 'both');
    tree.skill('sync-r', 'both');

    const plan = planSync({ left, right });
    const byName = Object.fromEntries(plan.actions.map((a) => [a.name, a]));
    assert.equal(byName['only-left'].action, 'copy');
    assert.equal(byName['only-left'].direction, 'left-to-right');
    assert.equal(byName['only-right'].action, 'copy');
    assert.equal(byName['only-right'].direction, 'right-to-left');
    assert.equal(byName.both.action, 'skip');
  });

  it('with --overwrite, a shared name is replaced left → right only', () => {
    const left = loc(tree.dir('sync-ow-l'));
    const right = loc(tree.dir('sync-ow-r'));
    tree.skill('sync-ow-l', 'shared', CLEAN_SKILL.replace('Changelog entry', 'LEFT'));
    tree.skill('sync-ow-r', 'shared', CLEAN_SKILL.replace('Changelog entry', 'RIGHT'));
    const plan = planSync({ left, right, overwrite: true });
    const shared = plan.actions.find((a) => a.name === 'shared');
    assert.equal(shared.action, 'replace');
    assert.equal(shared.direction, 'left-to-right');
    assert.ok(shared.files.some((f) => f.path === 'SKILL.md' && f.change === 'update'));
  });

  it('applies both directions without writing the refused side', () => {
    const left = loc(tree.dir('sync-app-l'));
    const right = loc(tree.dir('sync-app-r'));
    tree.skill('sync-app-l', 'from-left');
    tree.skill('sync-app-r', 'from-right');
    const plan = planSync({ left, right });
    const results = applyPort(plan, {
      allowedNames: ['from-left', 'from-right'],
      backupDir: join(tree.root, 'sync-bk'),
    });
    assert.ok(existsSync(join(right.root, 'from-left', 'SKILL.md')));
    assert.ok(existsSync(join(left.root, 'from-right', 'SKILL.md')));
    assert.equal(results.every((r) => r.status === 'ported'), true);
  });
});

describe('backup naming', () => {
  it('produces a filesystem-safe timestamp', () => {
    const stamp = backupStamp(new Date('2026-08-17T22:07:36.093Z'));
    assert.equal(stamp, '2026-08-17T22-07-36-093Z');
    assert.equal(stamp.includes(':'), false, 'colons break paths on Windows');
  });
});

describe('diffing two locations', () => {
  it('separates what is unique to each side from what they share', () => {
    const a = loc(tree.dir('diff-a'));
    const b = loc(tree.dir('diff-b'));
    tree.skill('diff-a', 'shared');
    tree.skill('diff-a', 'only-a');
    tree.skill('diff-b', 'shared');
    tree.skill('diff-b', 'only-b');

    const d = diffLocations(a, b);
    assert.deepEqual(d.onlyLeft, ['only-a']);
    assert.deepEqual(d.onlyRight, ['only-b']);
    assert.equal(d.both.length, 1);
    assert.equal(d.both[0].name, 'shared');
    assert.equal(d.both[0].sameSize, true);
  });

  it('notices when a shared skill has drifted', () => {
    const a = loc(tree.dir('drift-a'));
    const b = loc(tree.dir('drift-b'));
    tree.skill('drift-a', 'thing', CLEAN_SKILL);
    tree.skill('drift-b', 'thing', CLEAN_SKILL + '\nextra line that changes the size\n');
    const d = diffLocations(a, b);
    assert.equal(d.both[0].sameSize, false);
  });
});

describe('locations', () => {
  it('treats a bare path as a directory location', () => {
    const l = resolveLocation(tree.root);
    assert.equal(l.id, 'dir');
    assert.equal(l.root, tree.root);
  });

  it('accepts tool:path to override a default root', () => {
    const l = resolveLocation(`openclaw:${tree.root}`);
    assert.equal(l.id, 'openclaw');
    assert.equal(l.root, tree.root);
  });

  it('rejects an unknown tool by name', () => {
    assert.throws(() => resolveLocation('not-a-tool'), UnknownToolError);
  });

  it('refuses a missing directory when the caller requires it', () => {
    assert.throws(() => resolveLocation(join(tree.root, 'absent'), { mustExist: true }), /not found/);
  });

  it('only lists directories that actually contain a SKILL.md', () => {
    const root = tree.dir('listing');
    tree.skill('listing', 'real-skill');
    mkdirSync(join(root, 'not-a-skill'), { recursive: true });
    writeFileSync(join(root, 'not-a-skill', 'README.md'), 'hi');
    mkdirSync(join(root, '.hidden'), { recursive: true });
    assert.deepEqual(listSkillNames(root), ['real-skill']);
  });

  it('returns an empty list rather than throwing for a missing root', () => {
    assert.deepEqual(listSkillNames(join(tree.root, 'nope')), []);
  });
});

describe('reading a skill', () => {
  it('pulls name and description out of the frontmatter', () => {
    const dir = tree.skill('read', 'changelog-entry', CLEAN_SKILL);
    const skill = readSkill(dir);
    assert.equal(skill.name, 'changelog-entry');
    assert.match(skill.description, /changelog entry/i);
  });

  it('falls back to the directory name when frontmatter is missing', () => {
    const dir = tree.skill('read', 'nameless', '# no frontmatter here\n');
    assert.equal(readSkill(dir).name, 'nameless');
  });

  it('strips quotes from frontmatter values', () => {
    const { fm } = parseFrontmatter('---\nname: "quoted-name"\ndescription: \'single\'\n---\n\nbody\n');
    assert.equal(fm.name, 'quoted-name');
    assert.equal(fm.description, 'single');
  });

  it('ignores junk directories when listing a skill\'s files', () => {
    const dir = tree.skill('read', 'withjunk', CLEAN_SKILL, { 'scripts/a.sh': 'echo a\n' });
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports={}');
    const skill = readSkill(dir);
    assert.equal(skill.relFiles.some((f) => f.includes('node_modules')), false);
    assert.ok(skill.relFiles.includes('scripts/a.sh'));
  });

  it('counts the bytes it would copy', () => {
    const dir = tree.skill('read', 'sized', CLEAN_SKILL);
    const skill = readSkill(dir);
    const actual = readdirSync(dir).length;
    assert.ok(skill.bytes > 0);
    assert.equal(actual, 1);
  });
});
