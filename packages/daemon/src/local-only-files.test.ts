import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
import { LOCAL_ONLY_FILE, readLocalOnlyFiles, writeLocalOnlyFiles } from './local-only-files.ts';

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

test('an older binding covers a warning only for the exact file the move kept local', () => {
  const bytes = new TextEncoder().encode('text pretending to be a picture');
  writeFileSync(join(folder, 'media/fake.png'), bytes);
  writeFileSync(join(folder, 'media/empty.png'), '');
  const empty = statSync(join(folder, 'media/empty.png'), { bigint: true });
  writeFileSync(
    join(stateDir, LOCAL_ONLY_FILE),
    JSON.stringify({
      version: 1,
      files: [
        { relPath: 'media/fake.png', size: bytes.length, mtimeMs: 1, sha256: sha256Bytes(bytes) },
        { relPath: 'media/empty.png', size: 0, mtimeMs: statMtimeMs(empty), sha256: null },
      ],
    }),
  );
  const localOnly = readLocalOnlyFiles(stateDir);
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

test('an older binding excludes the path of an oversized file independently of its fingerprint', () => {
  const sha256 = sha256Bytes(new TextEncoder().encode('original'));
  writeFileSync(
    join(stateDir, LOCAL_ONLY_FILE),
    JSON.stringify({
      version: 1,
      files: [{ relPath: 'media/Big.zip', size: 20 * 1024 * 1024 + 1, mtimeMs: 1, sha256 }],
      kept: ['media/other.png'],
    }),
  );
  const localOnly = readLocalOnlyFiles(stateDir);
  expect(localOnly.keeps('media/big.zip')).toBe(true);
  expect(localOnly.keeps('media/other.png')).toBe(true);
  expect(localOnly.keeps('other/Big.zip')).toBe(false);
  expect(
    localOnly.covers(hold('media/Big.zip', 'unsupported-file', { kind: 'bytes', sha256 })),
  ).toBe(true);
  expect(
    localOnly.covers(
      hold('media/Big.zip', 'too-large', { kind: 'bytes', sha256: 'e'.repeat(64) as Sha256Hex }),
    ),
  ).toBe(false);
});

test('an attachment the user kept on this computer is kept by path, whatever its contents', () => {
  writeFileSync(join(folder, 'media/caf\u00e9.png'), 'first');
  writeLocalOnlyFiles(stateDir, ['media/Caf\u00e9.png'], []);
  writeFileSync(join(folder, 'media/caf\u00e9.png'), 'edited later');
  const localOnly = readLocalOnlyFiles(stateDir);

  expect(localOnly.keeps('media/Caf\u00e9.png')).toBe(true);
  expect(localOnly.keeps('media/caf\u00e9.png')).toBe(true);
  expect(localOnly.keeps('media/cafe\u0301.png')).toBe(true);
  expect(localOnly.keeps('media/other.png')).toBe(false);
  expect(localOnly.keeps('caf\u00e9.png')).toBe(false);
});

test('an empty list written before kept attachments existed keeps nothing', () => {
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
