# Changelog

All notable changes to `issue-radar` are documented here. Format: Keep a Changelog; versioning: SemVer.

## [Unreleased]

## [0.2.0] - 2026-12-20

### Added

- `radar applied <owner/repo#n> [--merged] [--log <file>] [--json]`: record an application (and optionally its merge) in the local applied-issues log. Upserts by repo#number, keeps the original `appliedAt`, stamps `mergedAt` only once, preserves unknown fields of existing entries, and writes atomically (temp file + rename). `radar stats` finally has a writer, not just a reader.
- REST pagination for issue lists and timelines: scans now follow `per_page`/`page` until a short page instead of silently truncating at 100 items. Fixture replay paginates recorded payloads the same way. 108 tests.

### Fixed

- `radar stats` counted a merged application as a merge only when both timestamps were present, so `{merged: true}` entries without dates were counted as applications but never as merges (under-reporting the merge rate). A merge now counts regardless; the days-to-merge median still uses only dated merges.

### Changed

- Rate limits are classified from headers (`429`, or `403` with `x-ratelimit-remaining: 0`/`retry-after`) and stop the scan after one reported error, with the reset time in the message. A plain `403` stays a permissions error and no longer halts other repos.

## [0.1.0] - 2026-12-04

### Added

- Initial public release: Find the GitHub issue you'll actually merge — issue discovery ranked by merge probability.
- 100 tests covering the CLI, core logic, invalid input and cross-platform paths.
- CI matrix (Node 20/22/24), CONTRIBUTING.md, SECURITY.md with a direct security contact.
- Zero runtime dependencies; Node >= 20; Apache-2.0 licensed.
