import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statMtimeMs } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  type AssetHold,
  type HoldReason,
  pathFold,
  type RelPath,
  type Sha256Hex,
  sha256Bytes,
} from './asset-model.ts';
import { fileIdOf } from './file-id.ts';
import {
  describeLocalOnlyFiles,
  LOCAL_ONLY_FILE,
  readLocalOnlyFiles,
  writeLocalOnlyFiles,
} from './local-only-files.ts';

let root: string;
let folder: string;
let stateDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-local-only-'));
  folder = join(root, 'folder');
  stateDir = join(root, 'state');
  mkdirSync(join(folder, 'media'), { recursive: true });
  mkdirSync(stateDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function hold(
  relPath: string,
  reason: HoldReason,
  fingerprint: AssetHold['fingerprint'],
): AssetHold {
  return {
    subject: { kind: 'path', fold: pathFold(relPath) },
    relPath: relPath as RelPath,
    reason,
    fingerprint,
    firstSeenMs: 0,
  };
}

test('a held file is covered only while it is the exact file the move kept local', async () => {
  const bytes = new TextEncoder().encode('text pretending to be a picture');
  writeFileSync(join(folder, 'media/fake.png'), bytes);
  writeFileSync(join(folder, 'media/empty.png'), '');
  writeLocalOnlyFiles(
    stateDir,
    await describeLocalOnlyFiles(folder, ['media/fake.png', 'media/empty.png', 'media/gone.zip']),
  );
  const localOnly = readLocalOnlyFiles(stateDir);
  const empty = statSync(join(folder, 'media/empty.png'), { bigint: true });

  expect(
    localOnly.covers(
      hold('media/fake.png', 'unsupported-file', { kind: 'bytes', sha256: sha256Bytes(bytes) }),
    ),
  ).toBe(true);
  expect(
    localOnly.covers(
      hold('media/fake.png', 'unsupported-file', {
        kind: 'bytes',
        sha256: 'f'.repeat(64) as Sha256Hex,
      }),
    ),
  ).toBe(false);
  expect(
    localOnly.covers(
      hold('media/empty.png', 'empty-file', {
        kind: 'stat',
        hints: { ino: fileIdOf(empty), size: 0, mtimeMs: statMtimeMs(empty) },
      }),
    ),
  ).toBe(true);
  expect(
    localOnly.covers(
      hold('media/empty.png', 'empty-file', {
        kind: 'stat',
        hints: { ino: fileIdOf(empty), size: 0, mtimeMs: statMtimeMs(empty) + 1 },
      }),
    ),
  ).toBe(false);
  expect(
    localOnly.covers(
      hold('media/fake.png', 'permission', { kind: 'bytes', sha256: sha256Bytes(bytes) }),
    ),
  ).toBe(false);
});

test('a kept-local file above twenty mebibytes is identified by its bytes, so a refusal of those bytes is covered', async () => {
  const head = Buffer.from('not an archive the cloud admits');
  const size = 20 * 1024 * 1024 + 1;
  writeFileSync(join(folder, 'media/big.zip'), head);
  truncateSync(join(folder, 'media/big.zip'), size);
  const sha256 = createHash('sha256')
    .update(head)
    .update(Buffer.alloc(size - head.byteLength))
    .digest('hex') as Sha256Hex;

  const [described] = await describeLocalOnlyFiles(folder, ['media/big.zip']);
  expect(described).toMatchObject({ relPath: 'media/big.zip', size, sha256 });
  writeLocalOnlyFiles(stateDir, described === undefined ? [] : [described]);

  const localOnly = readLocalOnlyFiles(stateDir);
  expect(
    localOnly.covers(hold('media/big.zip', 'unsupported-file', { kind: 'bytes', sha256 })),
  ).toBe(true);
  expect(
    localOnly.covers(
      hold('media/big.zip', 'too-large', { kind: 'bytes', sha256: 'e'.repeat(64) as Sha256Hex }),
    ),
  ).toBe(false);
});

test('an attachment the user kept on this computer is kept by path, whatever its contents', async () => {
  writeFileSync(join(folder, 'media/caf\u00e9.png'), 'first');
  writeLocalOnlyFiles(stateDir, await describeLocalOnlyFiles(folder, []), ['media/Caf\u00e9.png']);
  writeFileSync(join(folder, 'media/caf\u00e9.png'), 'edited later');
  const localOnly = readLocalOnlyFiles(stateDir);

  expect(localOnly.keeps('media/Caf\u00e9.png')).toBe(true);
  expect(localOnly.keeps('media/caf\u00e9.png')).toBe(true);
  expect(localOnly.keeps('media/cafe\u0301.png')).toBe(true);
  expect(localOnly.keeps('media/other.png')).toBe(false);
  expect(localOnly.keeps('caf\u00e9.png')).toBe(false);
});

test('a list written before kept attachments existed keeps nothing', () => {
  writeFileSync(join(stateDir, LOCAL_ONLY_FILE), JSON.stringify({ version: 1, files: [] }));
  expect(readLocalOnlyFiles(stateDir).keeps('media/a.png')).toBe(false);
});

test('a missing or unreadable list covers nothing', () => {
  expect(
    readLocalOnlyFiles(stateDir).covers(
      hold('media/a.zip', 'too-large', {
        kind: 'stat',
        hints: { ino: '1', size: 1, mtimeMs: 1 },
      }),
    ),
  ).toBe(false);
  writeFileSync(join(stateDir, LOCAL_ONLY_FILE), '{ not json');
  expect(
    readLocalOnlyFiles(stateDir).covers(
      hold('media/a.zip', 'too-large', {
        kind: 'stat',
        hints: { ino: '1', size: 1, mtimeMs: 1 },
      }),
    ),
  ).toBe(false);
  expect(readLocalOnlyFiles(stateDir).keeps('media/a.zip')).toBe(false);
});
