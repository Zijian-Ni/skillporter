# Skillporter

**Move agent skills between tools — and never install one you have not scanned.**

[![CI](https://github.com/Zijian-Ni/skillporter/actions/workflows/test.yml/badge.svg)](https://github.com/Zijian-Ni/skillporter/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A skill is not a config file. It is a set of instructions — often with shell
scripts attached — that an agent will run on your machine, with your
credentials, usually without asking. Copying one from another tool, a blog post
or a GitHub gist is the same class of decision as `curl | sh`.

Skillporter moves skills between tools, and refuses to install one that
contains a high-risk pattern.

```
$ skillporter port claude-code openclaw --apply

Claude Code → OpenClaw /home/you/.openclaw/workspace/skills

REFUSE quick-setup (not written)
       4 high-risk finding(s); refusing to install
       [high] curl-pipe-sh ×1
         Executing remote code directly from curl without inspection is a supply-chain…
         quick-setup/SKILL.md:11
       [high] find-delete ×1
         find -delete recursively removes matched files…
         quick-setup/scripts/cleanup.sh:4
CLEAN  changelog-entry

Ported 1 skill(s).
1 skill(s) refused. Nothing was written for those.
```

Zero dependencies. Nothing leaves your machine. MIT.

---

## Install

```bash
npx skillporter detect
```

or clone and link:

```bash
git clone https://github.com/Zijian-Ni/skillporter.git
cd skillporter && npm link
```

Node 20+. There is nothing to configure.

## Use

```bash
# What is on this machine?
skillporter detect

# What lives in a particular tool?
skillporter list claude-code

# Scan before you trust. Exit code 2 if anything is high risk.
skillporter scan ~/Downloads/some-skill-i-found

# See what would move (this writes nothing)
skillporter port claude-code openclaw

# Actually move it
skillporter port claude-code openclaw --apply

# Compare two tools
skillporter diff claude-code openclaw
```

### Locations

| Form | Meaning |
|------|---------|
| `claude-code` | `~/.claude/skills` |
| `openclaw` | `~/.openclaw/workspace/skills` |
| `cursor` | `~/.cursor/skills` |
| `openclaw:/custom/path` | that tool, different root |
| `/path/to/skills` | a plain directory |

### Options

| Flag | Effect |
|------|--------|
| `--apply` | Actually write. Without it, `port` only shows the plan. |
| `--name <n>` | Restrict to one skill. Repeatable. |
| `--overwrite` | Replace skills that already exist at the target. |
| `--force` | Install despite a refusal. Still reports what it overrode. |
| `--json` | Machine-readable output. |
| `--rules <path>` | Use your own `dangerous-patterns.json`. |

### Exit codes

| Code | Meaning |
|------|---------|
| `0` | Success |
| `1` | Usage or runtime error |
| `2` | A skill was refused for a high-risk finding |

`2` is separate from `1` on purpose, so a CI job can tell "this skill is
dangerous" apart from "the tool broke":

```yaml
- run: npx skillporter scan ./skills   # fails the build on high risk
```

## What the gate actually does

Every install is scanned before anything is written.

- **High-risk finding → refused.** Nothing is copied for that skill. The rest of
  the port continues.
- **Medium or low → warned.** The finding is printed; the install proceeds.
- **`--force` overrides the refusal, never the verdict.** The report still says
  what was found and the summary states plainly that a dangerous skill was
  installed anyway.

**Support files are scanned too.** The upstream linter reads `SKILL.md`, which
is right when you already trust a skill. Skillporter is deciding whether to copy
a *whole directory* onto your machine, so a clean `SKILL.md` sitting next to a
hostile `scripts/setup.sh` must not pass — every shell, Python, JS and config
file that would be copied gets read.

**Prose is not an instruction.** A skill that documents "never pipe curl into
sh" is not refused for saying so; rules match fenced code blocks and script
files, not paragraphs.

### Safety when writing

- Dry run is the default. `port` without `--apply` writes nothing at all.
- An existing skill is never silently replaced — you have to pass `--overwrite`.
- When a skill *is* replaced, the previous version is moved to
  `~/.skillporter/backups/<timestamp>/<skill>/` **before** the new one is
  written, so an interrupted port is still recoverable.
- If one skill fails to copy, the others still complete and the failure is
  reported.

## Detection rules

The scanner and its rule table are vendored from
[skill-distillery](https://github.com/Zijian-Ni/skill-distillery), so this tool
does not ship a second, weaker implementation of the same idea. Two layers run
over every block:

1. a rule table of dangerous patterns (`curl | sh`, `find -delete`, `sudo`,
   `chmod 777`, credential exfiltration, …)
2. a bash normaliser that catches the obfuscated forms a plain regex misses —
   `r''m -rf /`, `$(echo rm) -rf /`, `CMD=rm; $CMD -rf /`, line continuations

Bring your own rules with `--rules ./my-rules.json`:

```json
{
  "version": "1.0.0",
  "rules": [
    { "id": "no-internal-hosts", "re": "internal\\.corp", "risk": "high", "why": "Leaks internal hostnames." }
  ]
}
```

## What this does not do

- It does not translate skills between tools. Every supported tool uses the
  same "directory with a SKILL.md" layout, which is why porting works at all;
  if a tool needed a genuinely different format, that would be a new adapter.
- It does not prove a skill is safe. A clean scan means no *known* pattern
  matched. Read skills you do not trust — this tool tells you where to look
  first.
- It does not phone home, and it has no runtime dependencies.

## Layout

```
src/
├── cli.js          # command shell, exit codes, output
├── index.js        # public API
├── adapters.js     # where each tool keeps its skills
├── skill.js        # reading a skill directory + frontmatter
├── gate.js         # scan → verdict → allow/refuse
└── port.js         # plan, apply, backup, diff
vendor/
└── skill-distillery/   # the real scanner + rule table (vendored)
test/                   # 51 tests
```

## Related

Part of the [Aurora Evidence Suite](https://github.com/Zijian-Ni/aurora-evidence-suite):
local-first, zero-backend tooling for agent trust.

- [Traceboard](https://github.com/Zijian-Ni/traceboard) — replay agent traces
- [ClaimTape](https://github.com/Zijian-Ni/claimtape) — prioritise claims for review
- [Skill Distillery](https://github.com/Zijian-Ni/skill-distillery) — generate, lint and scan skills
- [Memory Lens](https://github.com/Zijian-Ni/memory-lens) — inspect what an agent remembers

## License

MIT
