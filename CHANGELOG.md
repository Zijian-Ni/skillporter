# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] — 2026-08-17

### Added

- `sync <left> <right>`: two-way port. Unique skills copy toward the side that
  is missing them; a name on both sides is skipped unless `--overwrite`
  (left replaces right). Both directions go through the same install gate.
- File-level dry-run. `port` / `sync` without `--apply` lists every path that
  would be added, updated or removed, not just the skill name.
- Explicit rejection of `--skip-scan`, `--no-scan` and `--unsafe` (exit 1,
  nothing written). The gate is not optional.

### Changed

- README is now bilingual (EN + 中文).
- Issue templates describe Skillporter, not a different project.

## [0.1.0] — 2026-08-17

### Added

- `detect`, `list`, `scan`, `diff` and `port` commands.
- Adapters for Claude Code, OpenClaw and Cursor, plus arbitrary directories.
- An install gate: every port is scanned first, and a high-risk finding refuses
  the install. `--force` overrides the refusal but never the verdict, and still
  reports what it overrode.
- Support-file scanning. The vendored scanner reads `SKILL.md`; Skillporter
  additionally reads every shell, Python, JS and config file it would copy, so a
  clean `SKILL.md` cannot hide a hostile `scripts/setup.sh`.
- Dry run by default. `port` writes nothing without `--apply`.
- Backups: a replaced skill is moved to `~/.skillporter/backups/<timestamp>/`
  before the new version is written.
- Exit code 2 for a refusal, distinct from 1 for a tool error, so CI can tell
  the two apart.
- `--json` output for every command.
- 51 tests.
