import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { releaseTagMajor } from './release-line.mjs';
import { compareVersions, highestVersion } from './write-back-gate.mjs';

export const STUCK_DRAFT_MAX_AGE_SECONDS = 10800;

const PIPELINE_TAG_RE = /^v\d+\.\d+\.\d+(?:-beta\.\d+)?$/;
const RELEASE_RUN_TITLE_RE = /^Desktop release (v\S+)$/;
export const UNFINISHED_RUN_STATUSES = ['in_progress', 'queued', 'waiting', 'pending', 'requested'];
export const RECENTLY_FINISHED_RUN_SECONDS = 3600;
const BETA_SUFFIX = /-beta\.\d+$/;

export function isPipelineTag(tagName) {
  return PIPELINE_TAG_RE.test(String(tagName ?? '').trim());
}

export function cycleOf(tagName) {
  return String(tagName).replace(/^v/, '').replace(BETA_SUFFIX, '');
}

export function releaseRunTag(title) {
  return RELEASE_RUN_TITLE_RE.exec(String(title ?? '').trim())?.[1] ?? null;
}

function runState(run, nowMs) {
  if (UNFINISHED_RUN_STATUSES.includes(run.status)) return run.status;
  const finishedAgo = (nowMs - Date.parse(run.updatedAt)) / 1000;
  return finishedAgo < RECENTLY_FINISHED_RUN_SECONDS
    ? 'finished within the last hour, before any automatic re-run of its failed jobs'
    : null;
}

function releaseRunHold(releaseRuns, nowMs) {
  if (!Array.isArray(releaseRuns)) {
    return { reason: 'the recent desktop-release.yml runs could not be listed', byTag: new Map() };
  }
  const byTag = new Map();
  for (const run of releaseRuns) {
    const state = runState(run, nowMs);
    if (state === null) continue;
    const tag = releaseRunTag(run.title);
    if (tag === null) {
      return {
        reason: `desktop-release.yml run ${run.id} is ${state} and its title names no release tag`,
        byTag,
      };
    }
    byTag.set(tag, { id: run.id, state });
  }
  return { reason: null, byTag };
}

const inMajor = (tagName, major) => major === undefined || releaseTagMajor(tagName) === major;

export function highestPublishedStable(releases, major) {
  const cycles = [];
  for (const release of releases ?? []) {
    if (release.isDraft || release.isPrerelease) continue;
    if (!isPipelineTag(release.tagName)) continue;
    if (BETA_SUFFIX.test(release.tagName)) continue;
    if (!inMajor(release.tagName, major)) continue;
    cycles.push(cycleOf(release.tagName));
  }
  return highestVersion(cycles);
}

export function highestPublishedBeta(releases, major) {
  const versions = [];
  for (const release of releases ?? []) {
    if (release.isDraft || !release.isPrerelease) continue;
    if (!isPipelineTag(release.tagName)) continue;
    if (!BETA_SUFFIX.test(release.tagName)) continue;
    if (!inMajor(release.tagName, major)) continue;
    versions.push(String(release.tagName).trim().replace(/^v/, ''));
  }
  return highestVersion(versions);
}

export function objectAgeSeconds(release, nowMs) {
  const stamp = release.updatedAt ?? release.publishedAt;
  if (!stamp) return null;
  const ageSeconds = (nowMs - Date.parse(stamp)) / 1000;
  return Number.isFinite(ageSeconds) ? ageSeconds : null;
}

export function selectStuckDrafts({ releases, nowMs, maxAgeSeconds, releaseRuns }) {
  const maxStable = highestPublishedStable(releases);
  if (maxStable === null) {
    return { maxStable: null, maxBeta: null, sweep: [], keep: [] };
  }
  const maxBeta = highestPublishedBeta(releases);
  const hold = releaseRunHold(releaseRuns, nowMs);
  const sweep = [];
  const keep = [];
  for (const release of releases ?? []) {
    if (!release.isDraft) continue;
    if (!isPipelineTag(release.tagName)) {
      keep.push({ tagName: release.tagName, cycle: null, reason: 'unrecognized tag shape' });
      continue;
    }
    const cycle = cycleOf(release.tagName);
    if (hold.reason !== null) {
      keep.push({ tagName: release.tagName, cycle, reason: hold.reason });
      continue;
    }
    const run = hold.byTag.get(String(release.tagName).trim());
    if (run !== undefined) {
      keep.push({
        tagName: release.tagName,
        cycle,
        reason: `its desktop-release.yml run ${run.id} is ${run.state}`,
      });
      continue;
    }
    const ageSeconds = objectAgeSeconds(release, nowMs);
    if (ageSeconds === null) {
      keep.push({ tagName: release.tagName, cycle, reason: 'no usable timestamp' });
      continue;
    }
    if (!(ageSeconds > maxAgeSeconds)) {
      keep.push({ tagName: release.tagName, cycle, reason: 'younger than the age gate' });
      continue;
    }
    const entry = { tagName: release.tagName, cycle };
    const major = releaseTagMajor(release.tagName);
    if (BETA_SUFFIX.test(release.tagName)) {
      const version = String(release.tagName).trim().replace(/^v/, '');
      const lineBeta = highestPublishedBeta(releases, major);
      if (lineBeta !== null && compareVersions(version, lineBeta) < 0) {
        sweep.push({ ...entry, supersededBy: `v${lineBeta}` });
      } else {
        keep.push({ ...entry, reason: 'no newer beta has been published' });
      }
      continue;
    }
    const lineStable = highestPublishedStable(releases, major);
    if (lineStable !== null && compareVersions(cycle, lineStable) <= 0) {
      sweep.push({ ...entry, supersededBy: `v${lineStable}` });
    } else {
      keep.push({ ...entry, reason: 'cycle not yet covered by a published stable' });
    }
  }
  return { maxStable, maxBeta, sweep, keep };
}

function main() {
  const input = readFileSync(0, 'utf8').trim();
  if (input === '') {
    console.error(
      '::error::select-stuck-drafts: no release listing arrived on stdin. Pipe the JSON array of releases into this script; an empty listing is `[]`.',
    );
    process.exitCode = 1;
    return;
  }
  const releases = JSON.parse(input);
  const runsFile = process.env.RELEASE_RUNS_FILE;
  const releaseRuns = runsFile ? JSON.parse(readFileSync(runsFile, 'utf8')) : null;
  const maxAgeSeconds = Number(process.env.MAX_AGE_SECONDS ?? STUCK_DRAFT_MAX_AGE_SECONDS);
  const result = selectStuckDrafts({ releases, nowMs: Date.now(), maxAgeSeconds, releaseRuns });
  if (result.maxStable === null) {
    console.error(
      'No published stable release yet; keeping all drafts (their bodies feed the first stable changelog).',
    );
    return;
  }
  console.error(
    `Highest published stable version: ${result.maxStable}; highest published beta: ${result.maxBeta ?? 'none'}.`,
  );
  for (const { tagName, reason } of result.keep) {
    console.error(`Keeping ${tagName}: ${reason}.`);
  }
  for (const { tagName, supersededBy } of result.sweep) {
    console.error(`Selected ${tagName} for sweeping: published ${supersededBy} supersedes it.`);
  }
  console.log(result.sweep.map((entry) => entry.tagName).join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
