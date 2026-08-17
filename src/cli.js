#!/usr/bin/env node
/**
 * skillporter CLI.
 *
 * Exit codes:
 *   0  success
 *   1  usage / runtime error
 *   2  an install was refused because the scanner found a high-risk pattern
 *
 * Code 2 is deliberately distinct so CI can tell "this skill is dangerous"
 * apart from "the tool broke".
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ADAPTER_IDS,
  applyPort,
  backupStamp,
  decide,
  detectInstalled,
  diffLocations,
  evaluate,
  listSkillNames,
  planPort,
  planSync,
  readSkill,
  resolveLocation,
  summarise,
  VERDICT,
} from './index.js';

const C = process.stdout.isTTY
  ? { red: '\x1b[31m', yellow: '\x1b[33m', green: '\x1b[32m', dim: '\x1b[2m', bold: '\x1b[1m', off: '\x1b[0m' }
  : { red: '', yellow: '', green: '', dim: '', bold: '', off: '' };

const USAGE = `skillporter — move agent skills between tools, safely.

Usage:
  skillporter list [<location>]              List skills at a location
  skillporter detect                         Show which tools are installed here
  skillporter scan <location> [--name N...]  Scan skills; exit 2 on high risk
  skillporter diff <from> <to>               Compare two locations
  skillporter port <from> <to> [options]     Copy skills (scanned first)
  skillporter sync <left> <right> [options]  Two-way port (scanned first)

Locations:
  ${ADAPTER_IDS.join(', ')}
  openclaw:/custom/path      a tool with an explicit root
  /path/to/skills            a plain directory

Options:
  --name <n>       Restrict to one skill (repeatable)
  --apply          Actually write. Without it, port/sync only shows the plan.
  --overwrite      Replace skills that already exist at the target
  --force          Install even if the scanner refuses (still reported)
                   There is no --skip-scan. The gate always runs.
  --json           Machine-readable output
  --rules <path>   Use a custom dangerous-patterns.json
  -h, --help       This message

Every port is scanned before anything is written. A high-risk finding refuses
the install; --force overrides it but still prints what it overrode. Replaced
skills are backed up under ~/.skillporter/backups/<timestamp>/ first.
`;

function parseArgs(argv) {
  const opts = { names: [], flags: new Set(), rules: null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--name') {
      const v = argv[++i];
      if (!v) throw new Error('--name needs a value');
      opts.names.push(v);
    } else if (arg === '--rules') {
      const v = argv[++i];
      if (!v) throw new Error('--rules needs a path');
      opts.rules = v;
    } else if (arg === '--skip-scan' || arg === '--no-scan' || arg === '--unsafe') {
      // These flags must never exist. A tool whose job is the gate cannot
      // ship a quiet way around it. Reject loudly so a copied-from-the-internet
      // command that assumed they existed fails closed.
      throw new Error(
        `'${arg}' is not a flag and never will be. Every install is scanned; ` +
          `the only override is --force, which still prints the findings.`
      );
    } else if (arg.startsWith('--')) {
      opts.flags.add(arg.slice(2));
    } else if (arg === '-h') {
      opts.flags.add('help');
    } else {
      positional.push(arg);
    }
  }
  return { opts, positional };
}

function main(argv) {
  const { opts, positional } = parseArgs(argv);
  const command = positional[0];

  if (!command || opts.flags.has('help')) {
    process.stdout.write(USAGE);
    return 0;
  }

  switch (command) {
    case 'detect':
      return cmdDetect(opts);
    case 'list':
      return cmdList(positional[1], opts);
    case 'scan':
      return cmdScan(positional[1], opts);
    case 'diff':
      return cmdDiff(positional[1], positional[2], opts);
    case 'port':
      return cmdPort(positional[1], positional[2], opts);
    case 'sync':
      return cmdSync(positional[1], positional[2], opts);
    default:
      process.stderr.write(`Unknown command '${command}'.\n\n${USAGE}`);
      return 1;
  }
}

function cmdDetect(opts) {
  const found = detectInstalled();
  if (opts.flags.has('json')) {
    process.stdout.write(JSON.stringify({ tools: found }, null, 2) + '\n');
    return 0;
  }
  if (!found.length) {
    process.stdout.write('No known skill directories found on this machine.\n');
    return 0;
  }
  for (const tool of found) {
    process.stdout.write(`${C.bold}${tool.label}${C.off} ${C.dim}${tool.root}${C.off}\n`);
    process.stdout.write(`  ${tool.skills.length} skill(s)${tool.skills.length ? ': ' + tool.skills.join(', ') : ''}\n`);
  }
  return 0;
}

function cmdList(spec, opts) {
  if (!spec) throw new Error('list needs a location');
  const loc = resolveLocation(spec, { mustExist: true });
  const names = listSkillNames(loc.root);
  if (opts.flags.has('json')) {
    process.stdout.write(JSON.stringify({ location: loc, skills: names }, null, 2) + '\n');
    return 0;
  }
  process.stdout.write(`${C.bold}${loc.label}${C.off} ${C.dim}${loc.root}${C.off}\n`);
  if (!names.length) {
    process.stdout.write('  (no skills)\n');
    return 0;
  }
  for (const name of names) {
    let desc = '';
    try {
      desc = readSkill(join(loc.root, name)).description;
    } catch {
      desc = '(unreadable)';
    }
    process.stdout.write(`  ${name}${desc ? ` ${C.dim}— ${truncate(desc, 60)}${C.off}` : ''}\n`);
  }
  return 0;
}

function cmdScan(spec, opts) {
  if (!spec) throw new Error('scan needs a location');
  const loc = resolveLocation(spec, { mustExist: true });
  const names = opts.names.length ? opts.names : listSkillNames(loc.root);
  const reports = [];
  let worstExit = 0;

  for (const name of names) {
    const dir = join(loc.root, name);
    const result = evaluate(dir, { rulesPath: opts.rules });
    reports.push({ name, verdict: result.verdict, high: result.highCount, medium: result.mediumCount, low: result.lowCount, rules: summarise(result) });
    if (result.refused) worstExit = 2;
  }

  if (opts.flags.has('json')) {
    process.stdout.write(JSON.stringify({ location: loc, reports }, null, 2) + '\n');
    return worstExit;
  }
  for (const r of reports) printReport(r);
  if (worstExit === 2) {
    process.stdout.write(`\n${C.red}High-risk patterns found.${C.off} These skills would be refused on install.\n`);
  }
  return worstExit;
}

function cmdDiff(fromSpec, toSpec, opts) {
  if (!fromSpec || !toSpec) throw new Error('diff needs <from> and <to>');
  const from = resolveLocation(fromSpec, { mustExist: true });
  const to = resolveLocation(toSpec);
  const d = diffLocations(from, to);

  if (opts.flags.has('json')) {
    process.stdout.write(JSON.stringify({ from, to, ...d }, null, 2) + '\n');
    return 0;
  }
  process.stdout.write(`${C.bold}${from.label}${C.off} → ${C.bold}${to.label}${C.off}\n`);
  section(`only in ${from.label}`, d.onlyLeft);
  section(`only in ${to.label}`, d.onlyRight);
  if (d.both.length) {
    process.stdout.write(`  in both (${d.both.length}):\n`);
    for (const b of d.both) {
      const mark = b.sameSize === true ? `${C.dim}same size${C.off}` : `${C.yellow}differs${C.off}`;
      process.stdout.write(`    ${b.name} ${mark}\n`);
    }
  }
  return 0;

  function section(title, items) {
    process.stdout.write(`  ${title} (${items.length}):\n`);
    for (const i of items) process.stdout.write(`    ${i}\n`);
  }
}

function gatePlan(plan, { force, rules }) {
  const gated = [];
  const allowedNames = [];
  for (const action of plan.actions) {
    if (action.action === 'missing' || action.action === 'skip') continue;
    const result = evaluate(action.src, { rulesPath: rules });
    const verdict = decide(result, { force });
    gated.push({
      name: action.name,
      action: action.action,
      direction: action.direction ?? 'left-to-right',
      verdict: result.verdict,
      allowed: verdict.allowed,
      reason: verdict.reason,
      high: result.highCount,
      medium: result.mediumCount,
      low: result.lowCount,
      rules: summarise(result),
      files: action.files ?? [],
    });
    if (verdict.allowed) allowedNames.push(action.name);
  }
  return { gated, allowedNames };
}

function printFilePlan(action) {
  const files = action.files ?? [];
  if (!files.length) return;
  const interesting = files.filter((f) => f.change !== 'keep');
  const kept = files.length - interesting.length;
  const rows = interesting.length ? interesting : files.slice(0, 3);
  for (const f of rows) {
    const mark =
      f.change === 'add'
        ? `${C.green}+${C.off}`
        : f.change === 'update'
          ? `${C.yellow}~${C.off}`
          : f.change === 'remove'
            ? `${C.red}-${C.off}`
            : `${C.dim}=${C.off}`;
    process.stdout.write(`         ${mark} ${f.path}\n`);
  }
  if (kept && interesting.length) {
    process.stdout.write(`         ${C.dim}= ${kept} unchanged${C.off}\n`);
  }
}

function printPlanActions(plan) {
  for (const action of plan.actions) {
    if (action.action === 'skip') {
      process.stdout.write(`${C.dim}skip${C.off}   ${action.name} — ${action.reason}\n`);
      printFilePlan(action);
    }
    if (action.action === 'missing') {
      process.stdout.write(`${C.yellow}missing${C.off} ${action.name} — ${action.reason}\n`);
    }
  }
}

function finishMove({ from, to, plan, gated, allowedNames, apply, json, verb }) {
  const refusedCount = gated.filter((g) => !g.allowed).length;
  const forcedCount = gated.filter((g) => g.allowed && g.verdict === VERDICT.REFUSE).length;

  let results = null;
  let backupDir = null;
  if (apply && allowedNames.length) {
    backupDir = join(homedir(), '.skillporter', 'backups', backupStamp());
    results = applyPort(plan, { allowedNames, backupDir });
  }

  if (json) {
    process.stdout.write(
      JSON.stringify({ from, to, applied: apply, mode: plan.mode ?? 'port', plan: plan.actions, gate: gated, results, backupDir }, null, 2) + '\n'
    );
    return refusedCount ? 2 : 0;
  }

  const arrow = plan.mode === 'sync' ? ' ↔ ' : ' → ';
  process.stdout.write(`${C.bold}${from.label}${C.off}${arrow}${C.bold}${to.label}${C.off} ${C.dim}${to.root}${C.off}\n\n`);
  for (const g of gated) {
    printReport(g, { showAction: true });
    if (g.allowed) printFilePlan(g);
  }
  printPlanActions(plan);

  if (!apply) {
    const would = gated.filter((g) => g.allowed);
    const fileAdds = would.flatMap((g) => (g.files ?? []).filter((f) => f.change === 'add'));
    const fileUpdates = would.flatMap((g) => (g.files ?? []).filter((f) => f.change === 'update'));
    const fileRemoves = would.flatMap((g) => (g.files ?? []).filter((f) => f.change === 'remove'));
    process.stdout.write(
      `\n${C.bold}Dry run.${C.off} Would write ${would.length} skill(s)` +
        ` (${fileAdds.length} add, ${fileUpdates.length} update, ${fileRemoves.length} remove)` +
        (refusedCount ? `, ${C.red}${refusedCount} refused${C.off}` : '') +
        `. Re-run with --apply to write.\n`
    );
    return refusedCount ? 2 : 0;
  }

  const ported = (results ?? []).filter((r) => r.status === 'ported');
  const failed = (results ?? []).filter((r) => r.status === 'failed');
  process.stdout.write(`\n${C.green}${verb} ${ported.length} skill(s).${C.off}\n`);
  if (backupDir && ported.some((r) => r.backup)) {
    process.stdout.write(`Replaced skills backed up to ${backupDir}\n`);
  }
  if (forcedCount) {
    process.stdout.write(`${C.red}${forcedCount} skill(s) installed with --force despite high-risk findings.${C.off}\n`);
  }
  if (refusedCount) {
    process.stdout.write(`${C.red}${refusedCount} skill(s) refused.${C.off} Nothing was written for those.\n`);
  }
  for (const f of failed) {
    process.stdout.write(`${C.red}failed${C.off} ${f.name}: ${f.error}\n`);
  }
  return refusedCount ? 2 : failed.length ? 1 : 0;
}

function cmdPort(fromSpec, toSpec, opts) {
  if (!fromSpec || !toSpec) throw new Error('port needs <from> and <to>');
  const from = resolveLocation(fromSpec, { mustExist: true });
  const to = resolveLocation(toSpec);
  const plan = planPort({ from, to, names: opts.names, overwrite: opts.flags.has('overwrite') });
  const { gated, allowedNames } = gatePlan(plan, { force: opts.flags.has('force'), rules: opts.rules });
  return finishMove({
    from,
    to,
    plan,
    gated,
    allowedNames,
    apply: opts.flags.has('apply'),
    json: opts.flags.has('json'),
    verb: 'Ported',
  });
}

function cmdSync(leftSpec, rightSpec, opts) {
  if (!leftSpec || !rightSpec) throw new Error('sync needs <left> and <right>');
  const left = resolveLocation(leftSpec, { mustExist: true });
  const right = resolveLocation(rightSpec);
  const plan = planSync({ left, right, names: opts.names, overwrite: opts.flags.has('overwrite') });
  const { gated, allowedNames } = gatePlan(plan, { force: opts.flags.has('force'), rules: opts.rules });
  return finishMove({
    from: left,
    to: right,
    plan,
    gated,
    allowedNames,
    apply: opts.flags.has('apply'),
    json: opts.flags.has('json'),
    verb: 'Synced',
  });
}

function printReport(r, { showAction = false } = {}) {
  const tag =
    r.verdict === VERDICT.REFUSE
      ? `${C.red}REFUSE${C.off}`
      : r.verdict === VERDICT.WARN
        ? `${C.yellow}WARN  ${C.off}`
        : `${C.green}CLEAN ${C.off}`;
  const suffix = showAction && r.allowed === false ? ` ${C.dim}(not written)${C.off}` : '';
  process.stdout.write(`${tag} ${r.name}${suffix}\n`);
  if (r.reason) process.stdout.write(`       ${C.dim}${r.reason}${C.off}\n`);
  for (const rule of r.rules ?? []) {
    const colour = rule.risk === 'high' ? C.red : rule.risk === 'medium' ? C.yellow : C.dim;
    process.stdout.write(`       ${colour}[${rule.risk}]${C.off} ${rule.ruleId} ×${rule.count}\n`);
    if (rule.why) process.stdout.write(`         ${C.dim}${truncate(rule.why, 88)}${C.off}\n`);
    for (const place of rule.places) process.stdout.write(`         ${C.dim}${place}${C.off}\n`);
  }
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`${C.red}error:${C.off} ${err.message}\n`);
  process.exitCode = 1;
}
