import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { computeStats, loadAppliedLog, parseIssueRef, recordApplication } from '../src/stats.js';
import { fileURLToPath } from 'node:url';

const fixturePath = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

test('loadAppliedLog reads the fixture log and normalizes entries', () => {
  const { entries, error, missing } = loadAppliedLog(fixturePath('applied-log.json'));
  assert.equal(error, null);
  assert.equal(missing, false);
  assert.equal(entries.length, 4);
  assert.equal(entries[0].repo, 'acme/widgets');
  assert.equal(entries[0].merged, true);
  assert.ok(Number.isFinite(entries[0].appliedAt));
  assert.equal(entries[1].merged, false);
});

test('loadAppliedLog: missing file is not an error; junk file is', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-stats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const absent = loadAppliedLog(join(dir, 'nope.json'));
  assert.equal(absent.missing, true);
  assert.equal(absent.entries.length, 0);

  const junk = join(dir, 'junk.json');
  writeFileSync(junk, '{not json', 'utf8');
  const bad = loadAppliedLog(junk);
  assert.match(bad.error, /invalid JSON/);

  writeFileSync(junk, '{"nope": true}', 'utf8');
  assert.match(loadAppliedLog(junk).error, /must be a JSON array/);

  writeFileSync(junk, JSON.stringify([{ repo: 'a/b', number: 1 }, 'garbage', null]), 'utf8');
  assert.equal(loadAppliedLog(junk).entries.length, 1, 'malformed rows are skipped');
});

test('computeStats: merge rate and median days to merge', () => {
  const { entries } = loadAppliedLog(fixturePath('applied-log.json'));
  const stats = computeStats(entries);
  assert.equal(stats.applications, 4);
  assert.equal(stats.merges, 2);
  assert.equal(stats.mergeRate, 50);
  // merged spans: 3 days and 12 days → median 7.5
  assert.equal(stats.medianDaysToMerge, 7.5);
  assert.equal(stats.byRepo.length, 2);
  assert.deepEqual(stats.byRepo.map((r) => r.repo), ['acme/widgets', 'beta/kit'], 'sorted by applications');
  assert.equal(stats.byRepo[0].medianDaysToMerge, 3);
  assert.equal(stats.byRepo[1].medianDaysToMerge, 12);
});

test('computeStats handles empty and unmerged-only logs', () => {
  const empty = computeStats([]);
  assert.equal(empty.applications, 0);
  assert.equal(empty.mergeRate, 0);
  assert.equal(empty.medianDaysToMerge, null);
  assert.deepEqual(empty.byRepo, []);

  const noMerges = computeStats([
    { repo: 'a/b', number: 1, appliedAt: 1000, merged: false, mergedAt: null },
  ]);
  assert.equal(noMerges.mergeRate, 0);
  assert.equal(noMerges.medianDaysToMerge, null, 'unmerged rows contribute no duration');
});

test('parseIssueRef: strict owner/repo#number', () => {
  assert.deepEqual(parseIssueRef('acme/widgets#12'), { repo: 'acme/widgets', number: 12 });
  assert.deepEqual(parseIssueRef('  a/b#1  '), { repo: 'a/b', number: 1 });
  for (const bad of ['acme/widgets', 'acme#12', 'acme/widgets#', 'acme/widgets#0', 'acme/widgets#x', '', null]) {
    assert.equal(parseIssueRef(bad), null, `must reject ${String(bad)}`);
  }
});

test('recordApplication: creates, upserts and merges without corrupting the log', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-applied-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'nested', 'applied.json');
  const clock = (iso) => ({ now: () => new Date(iso) });

  const first = recordApplication(file, { repo: 'acme/widgets', number: 7 }, clock('2026-01-01T00:00:00Z'));
  assert.equal(first.created, true);
  assert.equal(first.entry.appliedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(first.entry.merged, false);

  // Re-applying keeps appliedAt; merging stamps mergedAt once.
  const again = recordApplication(file, { repo: 'acme/widgets', number: 7 }, clock('2026-01-02T00:00:00Z'));
  assert.equal(again.created, false);
  assert.equal(again.updated, false);
  assert.equal(again.entry.appliedAt, '2026-01-01T00:00:00.000Z');

  const merged = recordApplication(file, { repo: 'acme/widgets', number: 7, merged: true }, clock('2026-01-03T00:00:00Z'));
  assert.equal(merged.updated, true);
  assert.equal(merged.entry.mergedAt, '2026-01-03T00:00:00.000Z');
  const secondMerge = recordApplication(file, { repo: 'acme/widgets', number: 7, merged: true }, clock('2026-01-04T00:00:00Z'));
  assert.equal(secondMerge.updated, false, 'mergedAt is never moved');
  assert.equal(secondMerge.entry.mergedAt, '2026-01-03T00:00:00.000Z');

  // The file stays a plain array the stats command can read.
  const { entries, error } = loadAppliedLog(file);
  assert.equal(error, null);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].merged, true);
});

test('recordApplication: refuses to overwrite a malformed log', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-applied-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'applied.json');
  writeFileSync(file, '{not json', 'utf8');
  assert.throws(() => recordApplication(file, { repo: 'a/b', number: 1 }), /invalid JSON/);
  assert.equal(readFileSync(file, 'utf8'), '{not json', 'the original bytes survive');
});

test('computeStats: a merge without dates counts for the rate but not the median', () => {
  const stats = computeStats([
    { repo: 'a/b', number: 1, appliedAt: 0, merged: true, mergedAt: 86_400_000 },
    { repo: 'a/b', number: 2, appliedAt: 0, merged: true, mergedAt: null },
    { repo: 'a/b', number: 3, appliedAt: 0, merged: false, mergedAt: null },
  ]);
  assert.equal(stats.merges, 2);
  assert.equal(stats.mergeRate, 67);
  assert.equal(stats.medianDaysToMerge, 1, 'median uses only dated merges');
});
