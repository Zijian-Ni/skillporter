# Contributing

Thanks for taking a look.

## Running things

```bash
npm test          # zero dependencies, no install step
node src/cli.js   # usage
```

There is no build step and no install step.

## The one rule that matters

**A change must never make it easier to install a dangerous skill by accident.**

If you touch `src/gate.js` or `src/port.js`, the tests in `test/gate.test.js`
have to keep passing unchanged. In particular:

- a high-risk finding refuses the install
- a refused skill leaves nothing on disk
- `--force` still reports what it overrode
- a dry run writes nothing, and names every file that would change
- `--skip-scan` / `--no-scan` / `--unsafe` are rejected, never accepted

If you believe one of those rules is wrong, open an issue first — that is a
design discussion, not a patch.

## Adding a tool

Add an entry to `ADAPTERS` in `src/adapters.js` with its default skills
directory. If the tool stores skills as "one directory per skill containing
SKILL.md", that is all that is needed.

## Detection rules

The rule table lives in `vendor/skill-distillery/rules/dangerous-patterns.json`
and is vendored from
[skill-distillery](https://github.com/Zijian-Ni/skill-distillery). New rules are
very welcome — please send them upstream so every tool in the suite benefits,
and they will arrive here on the next vendor sync.

## Style

- Zero runtime dependencies. This tool's job is to be trusted; that is much
  easier to argue when there is nothing else in the tree.
- Comments explain *why*, not *what*.
- Tests describe behaviour a user would notice.
