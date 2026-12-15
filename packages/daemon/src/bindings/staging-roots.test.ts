import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { outsideTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import { createStagingRoots, stagingRootFor } from './staging-roots.ts';

const BRAIN_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const BRAIN_B = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';
const OTHER_ORIGIN_A = 'https://other.example/projects/11111111-1111-4111-8111-111111111111';

describe('staging roots', () => {
  let base: string;

  beforeEach(() => {
    base = join(realpathSync(mkdtempSync(join(tmpdir(), 'ok-staging-roots-'))), 'cloud-staging');
  });

  afterEach(() => {
    rmSync(join(base, '..'), { recursive: true, force: true });
  });

  test('a recorded root and every folder above it up to the base are owner-only, even when another process created them first', () => {
    const root = stagingRootFor(base, BRAIN_A, 'principal-a');
    mkdirSync(root.folder, { recursive: true, mode: 0o755 });
    createStagingRoots(base).record(root);
    for (const folder of [base, join(base, root.account), root.root, root.folder])
      expect(statSync(folder).mode & 0o777).toBe(0o700);
  });

  test('each account gets its own root per brain under the base, keyed by short hashed segments that name no account or brain', () => {
    const mine = stagingRootFor(base, BRAIN_A, 'principal-a');
    const theirs = stagingRootFor(base, BRAIN_A, 'principal-b');
    const myOtherBrain = stagingRootFor(base, BRAIN_B, 'principal-a');
    const sameIdElsewhere = stagingRootFor(base, OTHER_ORIGIN_A, 'principal-a');

    const segments = relative(base, mine.root).split(sep);
    expect(segments).toHaveLength(2);
    for (const segment of segments) expect(segment).toMatch(/^[0-9a-f]{16}$/);
    expect(mine.folder.startsWith(`${mine.root}${sep}`)).toBe(true);
    expect(theirs.root).not.toBe(mine.root);
    expect(theirs.account).not.toBe(mine.account);
    expect(myOtherBrain.account).toBe(mine.account);
    expect(myOtherBrain.root).not.toBe(mine.root);
    expect(sameIdElsewhere.account).not.toBe(mine.account);
    expect(outsideTempDir(mine.root)).not.toContain('principal-a');
    expect(stagingRootFor(base, BRAIN_A, 'principal-a')).toEqual(mine);
  });

  test('recording a root creates its empty folder and a manifest beside it, and listing finds the root by brain and account', () => {
    const roots = createStagingRoots(base);
    const mine = roots.locate(BRAIN_A, 'principal-a');
    const theirs = roots.locate(BRAIN_B, 'principal-b');

    roots.record(mine);
    roots.record(theirs);

    expect(readdirSync(mine.folder)).toEqual([]);
    expect(readdirSync(mine.root).sort()).toEqual(['files', 'staging.json']);
    expect(
      [...roots.list()].sort((left, right) => left.projectUrl.localeCompare(right.projectUrl)),
    ).toEqual([mine, theirs]);
  });

  test('recording a root again keeps one manifest and leaves no temporary file behind', () => {
    const roots = createStagingRoots(base);
    const mine = roots.locate(BRAIN_A, 'principal-a');

    roots.record(mine);
    roots.record(mine);

    expect(readdirSync(mine.root).sort()).toEqual(['files', 'staging.json']);
    expect(roots.list()).toEqual([mine]);
  });

  test('a root is recorded once its manifest is written, and forgetting it removes the manifest so launch no longer lists it while its staged files stay', () => {
    const roots = createStagingRoots(base);
    const mine = roots.locate(BRAIN_A, 'principal-a');
    const theirs = roots.locate(BRAIN_A, 'principal-b');
    expect(roots.recorded(mine)).toBe(false);

    roots.record(mine);
    roots.record(theirs);
    writeFileSync(join(mine.folder, 'kept.png'), 'bytes');
    expect(roots.recorded(mine)).toBe(true);

    roots.forget(mine);
    roots.forget(mine);

    expect(roots.recorded(mine)).toBe(false);
    expect(roots.recorded(theirs)).toBe(true);
    expect(roots.list()).toEqual([theirs]);
    expect(readdirSync(mine.folder)).toEqual(['kept.png']);
    roots.record(mine);
    expect(roots.recorded(mine)).toBe(true);
  });

  test('listing skips a root with no manifest, an unreadable manifest, or a manifest that names another place, and an absent base lists nothing', () => {
    const roots = createStagingRoots(base);
    const kept = roots.locate(BRAIN_A, 'principal-a');
    roots.record(kept);
    const bare = roots.locate(BRAIN_B, 'principal-a');
    mkdirSync(bare.folder, { recursive: true });
    const corrupt = roots.locate(BRAIN_B, 'principal-b');
    roots.record(corrupt);
    writeFileSync(join(corrupt.root, 'staging.json'), '{"version":1,"projectUrl":');
    const moved = roots.locate(OTHER_ORIGIN_A, 'principal-c');
    mkdirSync(moved.folder, { recursive: true });
    writeFileSync(
      join(moved.root, 'staging.json'),
      JSON.stringify({ version: 1, projectUrl: BRAIN_A, account: kept.account }),
    );

    expect(roots.list()).toEqual([kept]);
    expect(createStagingRoots(join(base, 'never-created')).list()).toEqual([]);
  });

  test('a root and its staged files an earlier build recorded under the /projects/ address are found under the /brains/ address', () => {
    const earlierRoot = join(base, '53bfb36a0d8126cf', '62949f993a9f4fc3');
    mkdirSync(join(earlierRoot, 'files'), { recursive: true });
    writeFileSync(join(earlierRoot, 'files', 'waiting.png'), 'bytes');
    writeFileSync(
      join(earlierRoot, 'staging.json'),
      JSON.stringify({ version: 1, projectUrl: BRAIN_A, account: '53bfb36a0d8126cf' }),
    );
    const roots = createStagingRoots(base);
    const brainAddress = BRAIN_A.replace('/projects/', '/brains/');

    const located = roots.locate(brainAddress, 'principal-a');
    expect(located).toEqual({
      projectUrl: brainAddress,
      account: '53bfb36a0d8126cf',
      root: earlierRoot,
      folder: join(earlierRoot, 'files'),
    });
    expect(roots.recorded(located)).toBe(true);
    expect(readdirSync(located.folder)).toEqual(['waiting.png']);
    expect(roots.list()).toEqual([located]);

    roots.record(located);
    expect(JSON.parse(readFileSync(join(earlierRoot, 'staging.json'), 'utf8'))).toEqual({
      version: 1,
      projectUrl: BRAIN_A,
      account: '53bfb36a0d8126cf',
    });
  });
});
