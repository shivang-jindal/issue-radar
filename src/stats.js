// Applied-issues log → stats (scans, applications, merges).
// Log format: JSON array of { repo, number, appliedAt, merged?, mergedAt? }.

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseTimestamp } from './util.js';

export function loadAppliedLog(file) {
  if (!file || !existsSync(file)) return { entries: [], missing: true, error: null };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return { entries: [], missing: false, error: `invalid JSON in ${file}: ${err.message}` };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.entries)
      ? parsed.entries
      : null;
  if (!list) {
    return { entries: [], missing: false, error: `${file} must be a JSON array of applications` };
  }
  const entries = [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || !e.repo || !Number.isFinite(Number(e.number))) continue;
    entries.push({
      repo: String(e.repo),
      number: Number(e.number),
      appliedAt: parseTimestamp(e.appliedAt),
      merged: Boolean(e.merged),
      mergedAt: parseTimestamp(e.mergedAt),
    });
  }
  return { entries, missing: false, error: null };
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const v = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(v * 10) / 10;
}

export function computeStats(entries) {
  const applications = entries.length;
  // A merge is a merge even when the log has no dates for it: only the
  // days-to-merge median needs both timestamps.
  const merged = entries.filter((e) => e.merged);
  const merges = merged.length;
  const dated = merged.filter((e) => Number.isFinite(e.appliedAt) && Number.isFinite(e.mergedAt));
  const days = dated.map((e) => (e.mergedAt - e.appliedAt) / 86_400_000);

  const byRepoMap = new Map();
  for (const e of entries) {
    if (!byRepoMap.has(e.repo)) byRepoMap.set(e.repo, []);
    byRepoMap.get(e.repo).push(e);
  }
  const byRepo = [...byRepoMap.entries()]
    .map(([repo, list]) => {
      const m = list.filter((e) => e.merged);
      const md = m.filter((e) => Number.isFinite(e.appliedAt) && Number.isFinite(e.mergedAt));
      return {
        repo,
        applications: list.length,
        merges: m.length,
        medianDaysToMerge: median(md.map((e) => (e.mergedAt - e.appliedAt) / 86_400_000)),
      };
    })
    .sort((a, b) => b.applications - a.applications || (a.repo < b.repo ? -1 : 1));

  return {
    applications,
    merges,
    mergeRate: applications ? Math.round((merges / applications) * 100) : 0,
    medianDaysToMerge: median(days),
    byRepo,
  };
}

/** Parse an `owner/repo#number` reference. Returns null when malformed. */
export function parseIssueRef(ref) {
  const m = /^([^/\s#]+)\/([^/\s#]+)#(\d+)$/.exec(String(ref ?? '').trim());
  if (!m) return null;
  const number = Number(m[3]);
  if (!Number.isInteger(number) || number <= 0) return null;
  return { repo: `${m[1]}/${m[2]}`, number };
}

/**
 * Record an application (and optionally its merge) in the applied-issues log.
 * Upserts by repo#number, keeps unknown fields of existing entries, and writes
 * atomically (temp file + rename) so a crash cannot corrupt the history.
 * Returns { entry, created, updated, path }.
 */
export function recordApplication(
  file,
  { repo, number, merged = false },
  { now = () => new Date() } = {},
) {
  let raw = [];
  if (existsSync(file)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`invalid JSON in ${file}: ${err.message}`);
    }
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : null;
    if (!list) throw new Error(`${file} must be a JSON array of applications`);
    raw = list.filter((e) => e && typeof e === 'object');
  }
  const iso = now().toISOString();
  const idx = raw.findIndex((e) => String(e.repo) === repo && Number(e.number) === number);
  let entry;
  let created = false;
  let updated = false;
  if (idx === -1) {
    entry = { repo, number, appliedAt: iso, merged: Boolean(merged), mergedAt: merged ? iso : null };
    raw.push(entry);
    created = true;
  } else {
    entry = { ...raw[idx] };
    if (!entry.appliedAt) {
      entry.appliedAt = iso;
      updated = true;
    }
    if (merged && !entry.merged) {
      entry.merged = true;
      entry.mergedAt = iso;
      updated = true;
    }
    raw[idx] = entry;
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
  return { entry, created, updated, path: file };
}
