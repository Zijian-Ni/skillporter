# Skillporter

**Move agent skills between tools — and never install one you have not scanned.**

跨工具同步 agent skill，装之前必须先扫。扫描不可跳过。

[![CI](https://github.com/Zijian-Ni/skillporter/actions/workflows/test.yml/badge.svg)](https://github.com/Zijian-Ni/skillporter/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero telemetry](https://img.shields.io/badge/telemetry-none-violet.svg)](#privacy)

A skill is not a config file. It is a set of instructions — often with shell
scripts attached — that an agent will run on your machine, with your
credentials, usually without asking. Copying one from another tool, a blog post
or a GitHub gist is the same class of decision as `curl | sh`.

Skillporter moves skills between tools, and **refuses to install one that
contains a high-risk pattern**. There is no `--skip-scan`.

```
$ skillporter port claude-code openclaw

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
         + SKILL.md
         + references/style.md

Dry run. Would write 1 skill(s) (2 add, 0 update, 0 remove), 1 refused.
Re-run with --apply to write.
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

# See exactly what would move (this writes nothing)
skillporter port claude-code openclaw

# Actually move it
skillporter port claude-code openclaw --apply

# Two-way: copy each unique skill toward the side that is missing it
skillporter sync claude-code openclaw
skillporter sync claude-code openclaw --apply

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
| `--apply` | Actually write. Without it, `port` / `sync` only shows the plan. |
| `--name <n>` | Restrict to one skill. Repeatable. |
| `--overwrite` | Replace skills that already exist at the target. |
| `--force` | Install despite a refusal. Still reports what it overrode. |
| `--json` | Machine-readable output. |
| `--rules <path>` | Use your own `dangerous-patterns.json`. |

There is **no** `--skip-scan`, `--no-scan` or `--unsafe`. Those flags are
rejected with exit 1 and nothing is written. The only override is `--force`,
which still prints the findings.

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

- Dry run is the default. `port` / `sync` without `--apply` writes nothing at all.
- A dry run lists **every file** that would be added, updated or removed — not
  just the skill name.
- An existing skill is never silently replaced — you have to pass `--overwrite`.
- When a skill *is* replaced, the previous version is moved to
  `~/.skillporter/backups/<timestamp>/<skill>/` **before** the new one is
  written, so an interrupted port is still recoverable.
- If one skill fails to copy, the others still complete and the failure is
  reported.

### Sync

`sync A B` is two one-way ports, not a merge:

- only on A → copy A→B
- only on B → copy B→A
- on both → skip (or, with `--overwrite`, replace the right-hand copy with the left)

Each direction still goes through the same gate. A high-risk skill on either
side is refused and never written.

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

## Privacy

No telemetry, no accounts, no cloud. The CLI makes **zero network requests**.
It only reads and writes skill directories you pointed it at, plus optional
backups under `~/.skillporter/backups/`.

## Layout

```
src/
├── cli.js          # command shell, exit codes, output
├── index.js        # public API
├── adapters.js     # where each tool keeps its skills
├── skill.js        # reading a skill directory + frontmatter
├── gate.js         # scan → verdict → allow/refuse
└── port.js         # plan, apply, backup, sync, file-level dry-run
vendor/
└── skill-distillery/   # the real scanner + rule table (vendored)
test/
```

## Related

Part of the [Aurora Evidence Suite](https://github.com/Zijian-Ni/aurora-evidence-suite):
local-first, zero-backend tooling for agent trust.

- [Traceboard](https://github.com/Zijian-Ni/traceboard) — replay agent traces
- [ClaimTape](https://github.com/Zijian-Ni/claimtape) — prioritise claims for review
- [Skill Distillery](https://github.com/Zijian-Ni/skill-distillery) — generate, lint and scan skills
- [Agent Inbox](https://github.com/Zijian-Ni/agent-inbox) — approve before, not audit after
- [Memory Lens](https://github.com/Zijian-Ni/memory-lens) — inspect what an agent remembers

---

## 中文说明

**Skillporter = 跨工具搬 skill，装之前必须先扫。扫描不能关。**

Skill 不是配置文件。它是一套指令，常常还带着脚本，agent 会用你的凭证在你的机器上执行。从另一个工具、博客或 gist 拷过来，和 `curl | sh` 是同一类决定。

**闸门规则：**

- 每次写入前都扫描。没有 `--skip-scan` / `--no-scan` / `--unsafe`；写了会直接报错退出，什么都不写。
- 高风险命中 → **拒绝安装**，该 skill 一个文件都不会落到目标目录。
- 中/低风险 → 警告后继续。
- `--force` 只能覆盖「拒绝」，不能覆盖「判定」。报告里仍然会写清楚扫到了什么。
- 不只扫 `SKILL.md`。旁边的 `scripts/setup.sh` 有毒，干净的说明文档也过不了。
- 默认 dry-run。`port` / `sync` 不加 `--apply` 什么都不写，并且会列出**每一个**将要新增 / 更新 / 删除的文件路径。
- 已存在的 skill 不会被悄悄覆盖，必须显式 `--overwrite`；覆盖前会先备份到 `~/.skillporter/backups/`。

`sync A B` 是双向搬运，不是三路合并：只在 A 的拷到 B，只在 B 的拷到 A，两边都有的默认跳过（`--overwrite` 时用左边覆盖右边）。两个方向都过同一道闸。

**诚实的边界**：干净的扫描只代表没有命中已知规则，不代表这个 skill 是安全的。不信任的 skill 请自己读。本工具零依赖、零遥测、不联网。

---

## License

MIT
