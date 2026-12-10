import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gitCleanEnv } from '../../scripts/git-clean-env.mjs';

const RELEASE_LINE_FILE = new URL('../release-line.json', import.meta.url);

const RELEASE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(-beta\.(\d+))?$/;
const DIST_TAG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SEMVER_RANGE_RE = /^v*(?:\d+|x)$/;
const LINE_KEYS = ['major', 'npmDistTags'];
const CHANNELS = ['stable', 'beta'];

function parseReleaseTag(ref) {
  const match = RELEASE_TAG_RE.exec(
    String(ref ?? '')
      .trim()
      .replace(/^refs\/tags\//, ''),
  );
  return match ? { major: Number(match[1]), beta: match[4] !== undefined } : null;
}

export function releaseTagMajor(ref) {
  return parseReleaseTag(ref)?.major ?? null;
}

export function isStableTagOf(tag, major) {
  const parsed = parseReleaseTag(tag);
  return parsed !== null && !parsed.beta && parsed.major === major;
}

export function isBetaTagOf(tag, major) {
  const parsed = parseReleaseTag(tag);
  return parsed !== null && parsed.beta && parsed.major === major;
}

function isNpmDistTag(name) {
  return (
    typeof name === 'string' &&
    DIST_TAG_RE.test(name) &&
    !SEMVER_RANGE_RE.test(name)
  );
}

function parseReleaseLine(text, source = 'release-line.json') {
  let line;
  try {
    line = JSON.parse(text);
  } catch (err) {
    throw new Error(`${source} is not JSON: ${err.message}`);
  }
  if (line === null || typeof line !== 'object' || Array.isArray(line)) {
    throw new Error(`${source} must hold a JSON object`);
  }
  const unknown = Object.keys(line).filter((key) => !LINE_KEYS.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${source} has keys this reader does not know: ${unknown.join(', ')}`);
  }
  if (!Number.isSafeInteger(line.major) || line.major < 0) {
    throw new Error(
      `${source} major is ${JSON.stringify(line.major)}, not a non-negative integer`,
    );
  }
  const tags = line.npmDistTags;
  if (tags === null || typeof tags !== 'object' || Array.isArray(tags)) {
    throw new Error(`${source} npmDistTags must map stable and beta to npm dist-tag names`);
  }
  for (const channel of CHANNELS) {
    if (!isNpmDistTag(tags[channel])) {
      throw new Error(
        `${source} npmDistTags.${channel} is ${JSON.stringify(tags[channel])}, not an npm dist-tag name npm accepts`,
      );
    }
  }
  const extraChannels = Object.keys(tags).filter((key) => !CHANNELS.includes(key));
  if (extraChannels.length > 0) {
    throw new Error(`${source} npmDistTags has channels this reader does not know: ${extraChannels.join(', ')}`);
  }
  if (tags.stable === tags.beta) {
    throw new Error(`${source} names ${tags.stable} as both the stable and the beta dist-tag`);
  }
  return { major: line.major, npmDistTags: { stable: tags.stable, beta: tags.beta } };
}

export function lineMajor(file = RELEASE_LINE_FILE) {
  return parseReleaseLine(readFileSync(file, 'utf8'), String(file)).major;
}

function readTags(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitCleanEnv() });
}

export function lineTagsNewestFirst({ major, cwd, read = readTags }) {
  if (!Number.isSafeInteger(major) || major < 0) {
    throw new Error(`a release line's major must be a non-negative integer, not ${JSON.stringify(major)}`);
  }
  const tags = read(['tag', '--list', `v${major}.*`, '--sort=-version:refname'], cwd)
    .split('\n')
    .map((line) => line.trim());
  return {
    stable: tags.filter((tag) => isStableTagOf(tag, major)),
    beta: tags.filter((tag) => isBetaTagOf(tag, major)),
  };
}
