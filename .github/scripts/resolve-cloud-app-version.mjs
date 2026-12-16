import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  bumpSemver,
  isReleaseChangeset,
  loadChangesets,
  maxBumpType,
  maxReleaseType,
} from '../../scripts/changeset-versions.mjs';

export const PUBLIC_RELEASE_REMOTE = 'https://github.com/inkeep/openknowledge.git';
const STABLE_TAG = /^refs\/tags\/v(\d+)\.(\d+)\.(\d+)$/;
const TAG_LIST_TIMEOUT_MS = 120_000;
const RELEASED_TAG_FETCH_ATTEMPTS = 2;
const NAMED_RAISING_CHANGESETS = 5;
const CLOUD_BUILD_NUMBER_OFFSET = 10_000;
const CLOUD_VERSION = /^(\d+\.\d+\.\d+)-cloud\.\d+$/;
const CLOUD_TAG = /^refs\/tags\/v(\d+)\.(\d+)\.(\d+)-cloud\.\d+$/;
const HELD_BUILD_NUMBER = 0;
const CHANGESET_DIR = fileURLToPath(new URL('../../.changeset/', import.meta.url));

function compareVersions(left, right) {
  for (let index = 0; index < left.length; index += 1) {
    const difference = left[index] - right[index];
    if (difference !== 0) return difference;
  }
  return 0;
}

function parseRunNumber(runNumber) {
  if (
    !/^\d+$/.test(String(runNumber)) ||
    !Number.isSafeInteger(Number(runNumber)) ||
    Number(runNumber) < 1
  )
    throw new Error(`GITHUB_RUN_NUMBER must be a positive integer, got '${runNumber}'`);
  return Number(runNumber);
}

function stableVersions(tagListing) {
  const stable = [];
  for (const line of String(tagListing ?? '').split('\n')) {
    const ref = line.split('\t')[1];
    const match = ref === undefined ? null : STABLE_TAG.exec(ref);
    if (match !== null) stable.push(match.slice(1).map(Number));
  }
  return stable.sort(compareVersions);
}

function newestStableVersion(tagListing) {
  return stableVersions(tagListing).at(-1) ?? null;
}

function newestCloudVersion(tagListing) {
  const versions = [];
  for (const line of String(tagListing ?? '').split('\n')) {
    const match = CLOUD_TAG.exec(line.split('\t')[1] ?? '');
    if (match !== null) versions.push(match.slice(1).map(Number));
  }
  return versions.sort(compareVersions).at(-1) ?? null;
}

function newestStableOrFail(tagListing) {
  const newest = newestStableVersion(tagListing);
  if (newest === null)
    throw new Error('The public mirror has no vX.Y.Z stable tag to number this Cloud build from.');
  return newest;
}

export function resolveCloudAppVersion(tagListing, runNumber, bump = 'patch') {
  const parsedRunNumber = parseRunNumber(runNumber);
  let next = bumpSemver(newestStableOrFail(tagListing).join('.'), bump).split('.').map(Number);
  const published = newestCloudVersion(tagListing);
  if (published !== null && compareVersions(published, next) > 0) next = published;
  return `${next.join('.')}-cloud.${CLOUD_BUILD_NUMBER_OFFSET + parsedRunNumber}`;
}

function changesetIds(fileNames) {
  return fileNames
    .map((name) => name.replace(/^\.changeset\//, ''))
    .filter(isReleaseChangeset)
    .map((name) => name.slice(0, -'.md'.length));
}

export function pendingBump(changesetDir, releasedIds) {
  const { parse } = loadChangesets();
  const pending = changesetIds(readdirSync(changesetDir))
    .filter((id) => !releasedIds.has(id))
    .map((id) => ({
      id,
      type: maxReleaseType(parse(readFileSync(join(changesetDir, `${id}.md`), 'utf8')).releases),
    }));
  const type = maxBumpType(pending.map((changeset) => changeset.type));
  return {
    type,
    raisedBy:
      type === 'patch'
        ? []
        : pending.filter((changeset) => changeset.type === type).map(({ id }) => id),
  };
}

function gitOutcome(result) {
  if (result.error?.code === 'ETIMEDOUT') return `timed out after ${TAG_LIST_TIMEOUT_MS / 1000} s`;
  if (result.error) return `failed: ${result.error.message}`;
  return result.signal ? `was stopped by ${result.signal}` : `exited ${result.status}`;
}

function releasedChangesetIds(tags, spawnSyncImpl, log) {
  const repo = mkdtempSync(join(tmpdir(), 'ok-cloud-stable-changesets-'));
  const git = (args, input, attempts = 1) => {
    const failures = [];
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const result = spawnSyncImpl('git', ['-C', repo, ...args], {
        encoding: 'utf8',
        input,
        timeout: TAG_LIST_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      });
      if (!result.error && result.status === 0) return result.stdout;
      const stderr = String(result.stderr ?? '').trim();
      failures.push(`${gitOutcome(result)}${stderr ? `: ${stderr}` : ''}`);
      if (attempt < attempts)
        log(
          `Retrying git ${args[0]} of the released versions: attempt ${attempt} of ${attempts} ${failures.at(-1)}`,
        );
    }
    throw new Error(
      `Could not read the changesets of the released versions: git ${args[0]} ${attempts > 1 ? `failed on all ${attempts} attempts: ${failures.join(', then ')}` : failures[0]}`,
    );
  };
  try {
    git(['init', '--bare', '-q']);
    git(
      ['fetch', '-q', '--depth=1', '--filter=blob:none', '--stdin', PUBLIC_RELEASE_REMOTE],
      tags.map((tag) => `refs/tags/${tag}:refs/tags/${tag}\n`).join(''),
      RELEASED_TAG_FETCH_ATTEMPTS,
    );
    return new Set(
      tags.flatMap((tag) =>
        changesetIds(git(['ls-tree', '--name-only', tag, '.changeset/']).split('\n')),
      ),
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

export function releasedAppMajor(tagListing) {
  const newest = newestStableVersion(tagListing);
  if (newest === null)
    throw new Error(
      'The public mirror has no vX.Y.Z stable tag to read the released app major from.',
    );
  return { major: newest[0], tag: `v${newest.join('.')}` };
}

export function holdCloudBuildNumber(version) {
  const match = CLOUD_VERSION.exec(version);
  if (match === null)
    throw new Error(`Expected a Cloud version such as 0.87.11-cloud.14412, got '${version}'`);
  return `${match[1]}-cloud.${HELD_BUILD_NUMBER}`;
}

export function readCloudAppVersion(
  runNumber = process.env.GITHUB_RUN_NUMBER,
  spawnSyncImpl = spawnSync,
  changesetDir = CHANGESET_DIR,
  log = (line) => process.stderr.write(`${line}\n`),
) {
  const parsedRunNumber = parseRunNumber(runNumber);
  const listing = listPublicReleaseTags(spawnSyncImpl);
  newestStableOrFail(listing);
  const tags = stableVersions(listing).map((version) => `v${version.join('.')}`);
  const { type: bump, raisedBy } = pendingBump(
    changesetDir,
    releasedChangesetIds(tags, spawnSyncImpl, log),
  );
  const version = resolveCloudAppVersion(listing, parsedRunNumber, bump);
  const published = newestCloudVersion(listing);
  const bumped = bumpSemver(tags.at(-1).slice(1), bump);
  const named = raisedBy
    .slice(0, NAMED_RAISING_CHANGESETS)
    .map((id) => `${id}.md`)
    .join(', ');
  const unnamed = raisedBy.length - NAMED_RAISING_CHANGESETS;
  const why =
    raisedBy.length === 0
      ? 'a patch bump (no pending changeset asks for more)'
      : `a ${bump} bump (from the pending changesets ${named}${unnamed > 0 ? ` and ${unnamed} more` : ''})`;
  const rule = !version.startsWith(`${bumped}-cloud.`)
    ? `the newest Cloud release, ${published.join('.')}, decides it, since a build is never numbered below it`
    : published === null
      ? 'the bump decides it, since no Cloud release is tagged'
      : `the bump decides it, since the newest Cloud release, ${published.join('.')}, is not above ${bumped}`;
  log(
    `Cloud version ${version}: newest stable tag ${tags.at(-1)} with ${why} gives ${bumped}; ${rule}.`,
  );
  return version;
}

export function readReleasedAppMajor(spawnSyncImpl = spawnSync) {
  return releasedAppMajor(listPublicReleaseTags(spawnSyncImpl));
}

function listPublicReleaseTags(spawnSyncImpl) {
  const result = spawnSyncImpl(
    'git',
    ['ls-remote', '--tags', '--refs', PUBLIC_RELEASE_REMOTE, 'refs/tags/v*'],
    { encoding: 'utf8', timeout: TAG_LIST_TIMEOUT_MS },
  );
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? String(result.stderr || '').trim();
    throw new Error(`Could not list public stable release tags: ${detail}`);
  }
  return result.stdout;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { 'hold-build-number': { type: 'string' } } });
    const held = values['hold-build-number'];
    process.stdout.write(
      `${held === undefined ? readCloudAppVersion() : holdCloudBuildNumber(held)}\n`,
    );
  } catch (error) {
    process.stderr.write(`::error::resolve-cloud-app-version: ${error.message}\n`);
    process.exitCode = 1;
  }
}
