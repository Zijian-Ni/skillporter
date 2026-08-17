/**
 * CLI contract. The exit codes matter as much as the output: CI needs to tell
 * "this skill is dangerous" (2) apart from "the tool broke" (1).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { CLEAN_SKILL, DANGEROUS_SKILL, makeTree } from './fixtures.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const tree = makeTree();
after(() => tree.cleanup());

/** Run the CLI and capture stdout plus the exit code. */
function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    return { code: 0, stdout };
  } catch (err) {
    return { code: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

const src = tree.dir('cli-src');
tree.skill('cli-src', 'clean-one', CLEAN_SKILL);
tree.skill('cli-src', 'nasty-one', DANGEROUS_SKILL);

describe('help and usage', () => {
  it('prints usage with no arguments and exits 0', () => {
    const r = run([]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Usage:/);
  });

  it('exits 1 on an unknown command', () => {
    assert.equal(run(['wat']).code, 1);
  });

  it('exits 1 on a location that does not exist', () => {
    assert.equal(run(['list', join(tree.root, 'absent')]).code, 1);
  });
});

describe('scan', () => {
  it('exits 2 when a high-risk pattern is found', () => {
    const r = run(['scan', src]);
    assert.equal(r.code, 2, 'a dangerous skill must fail a CI gate');
    assert.match(r.stdout, /REFUSE/);
    assert.match(r.stdout, /nasty-one/);
  });

  it('exits 0 when the selected skill is clean', () => {
    const r = run(['scan', src, '--name', 'clean-one']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /CLEAN/);
  });

  it('emits machine-readable JSON on request', () => {
    const r = run(['scan', src, '--json']);
    const parsed = JSON.parse(r.stdout);
    assert.ok(Array.isArray(parsed.reports));
    const nasty = parsed.reports.find((x) => x.name === 'nasty-one');
    assert.equal(nasty.verdict, 'refuse');
    assert.ok(nasty.high > 0);
  });
});

describe('port', () => {
  it('writes nothing without --apply', () => {
    const dst = tree.dir('cli-dry');
    const r = run(['port', src, dst]);
    assert.match(r.stdout, /Dry run/);
    assert.equal(existsSync(join(dst, 'clean-one')), false, 'a dry run must not create anything');
  });

  it('installs the clean skill and refuses the dangerous one', () => {
    const dst = tree.dir('cli-apply');
    const r = run(['port', src, dst, '--apply']);
    assert.equal(r.code, 2, 'a refusal is still reported after a partial port');
    assert.ok(existsSync(join(dst, 'clean-one', 'SKILL.md')));
    assert.equal(existsSync(join(dst, 'nasty-one')), false);
    assert.match(r.stdout, /refused/i);
  });

  it('installs a dangerous skill under --force and says so out loud', () => {
    const dst = tree.dir('cli-force');
    const r = run(['port', src, dst, '--apply', '--force', '--name', 'nasty-one']);
    assert.ok(existsSync(join(dst, 'nasty-one', 'SKILL.md')));
    assert.match(r.stdout, /--force/);
    assert.match(r.stdout, /high-risk/);
  });

  it('does not overwrite an existing skill unless told to', () => {
    const dst = tree.dir('cli-nooverwrite');
    run(['port', src, dst, '--apply', '--name', 'clean-one']);
    const second = run(['port', src, dst, '--apply', '--name', 'clean-one']);
    assert.match(second.stdout, /already exists/);
    assert.match(second.stdout, /Ported 0 skill/);
  });

  it('reports the plan as JSON without applying it', () => {
    const dst = tree.dir('cli-json');
    const r = run(['port', src, dst, '--json']);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.applied, false);
    assert.equal(parsed.results, null);
    const gateNames = parsed.gate.map((g) => g.name).sort();
    assert.deepEqual(gateNames, ['clean-one', 'nasty-one']);
  });

  it('dry-run names every file that would change', () => {
    const dst = tree.dir('cli-files');
    const r = run(['port', src, dst, '--name', 'clean-one']);
    assert.match(r.stdout, /Dry run/);
    assert.match(r.stdout, /\+ SKILL\.md/);
    assert.match(r.stdout, /1 add/);
    assert.equal(existsSync(join(dst, 'clean-one')), false);
  });

  it('rejects --skip-scan instead of installing unsanned', () => {
    const dst = tree.dir('cli-skip');
    const r = run(['port', src, dst, '--apply', '--skip-scan', '--name', 'nasty-one']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /skip-scan/);
    assert.match(r.stderr, /never will be/);
    assert.equal(existsSync(join(dst, 'nasty-one')), false);
  });

  it('rejects --no-scan the same way', () => {
    const r = run(['port', src, tree.dir('cli-noscan'), '--no-scan']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no-scan/);
  });
});

describe('sync', () => {
  it('moves unique skills both ways and still refuses high-risk ones', () => {
    const left = tree.dir('cli-sync-l');
    const right = tree.dir('cli-sync-r');
    tree.skill('cli-sync-l', 'from-left', CLEAN_SKILL);
    tree.skill('cli-sync-r', 'from-right', CLEAN_SKILL);
    tree.skill('cli-sync-l', 'evil-left', DANGEROUS_SKILL);

    const dry = run(['sync', left, right, '--json']);
    const parsed = JSON.parse(dry.stdout);
    assert.equal(parsed.applied, false);
    assert.equal(parsed.mode, 'sync');
    const byName = Object.fromEntries(parsed.plan.map((a) => [a.name, a]));
    assert.equal(byName['from-left'].direction, 'left-to-right');
    assert.equal(byName['from-right'].direction, 'right-to-left');
    assert.equal(existsSync(join(right, 'from-left')), false, 'dry-run must not sync');

    const applied = run(['sync', left, right, '--apply']);
    assert.equal(applied.code, 2);
    assert.ok(existsSync(join(right, 'from-left', 'SKILL.md')));
    assert.ok(existsSync(join(left, 'from-right', 'SKILL.md')));
    assert.equal(existsSync(join(right, 'evil-left')), false);
  });
});

describe('list and diff', () => {
  it('lists skills with their descriptions', () => {
    const r = run(['list', src]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /clean-one/);
  });

  it('diffs two locations', () => {
    const other = tree.dir('cli-other');
    tree.skill('cli-other', 'clean-one', CLEAN_SKILL);
    tree.skill('cli-other', 'unique-there', CLEAN_SKILL);
    const r = run(['diff', src, other, '--json']);
    const parsed = JSON.parse(r.stdout);
    assert.deepEqual(parsed.onlyLeft, ['nasty-one']);
    assert.deepEqual(parsed.onlyRight, ['unique-there']);
  });

  it('detects installed tools without crashing on this machine', () => {
    const r = run(['detect', '--json']);
    assert.equal(r.code, 0);
    assert.ok(Array.isArray(JSON.parse(r.stdout).tools));
  });
});
