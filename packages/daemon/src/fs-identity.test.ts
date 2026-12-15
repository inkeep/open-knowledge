import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import { fileIdOf } from './file-id.ts';
import {
  birthEvidenceFrom,
  birthsAgree,
  bornTogether,
  decodeFsIdentity,
  directoryIdentity,
  encodeFsIdentity,
  fileBirthAt,
  fileStatHints,
  fsIdentityOf,
  knownBirth,
  probeFsIdentity,
  sameEncodedFsIdentity,
  sameFsIdentity,
} from './fs-identity.ts';

describe('fs identity', () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'ok-fs-identity-'));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('reports a directory as present with a stable identity', () => {
    const dir = join(base, 'root');
    mkdirSync(dir);
    const first = probeFsIdentity(dir);
    const second = probeFsIdentity(dir);
    expect(first.kind).toBe('present');
    expect(second.kind).toBe('present');
    if (first.kind !== 'present' || second.kind !== 'present') return;
    expect(first.isDirectory).toBe(true);
    expect(sameFsIdentity(first.identity, second.identity)).toBe(true);
  });

  it('distinguishes a replacement directory at the same path', () => {
    const dir = join(base, 'root');
    mkdirSync(dir);
    const original = directoryIdentity(dir);
    renameSync(dir, join(base, 'moved'));
    mkdirSync(dir);
    const replacement = directoryIdentity(dir);
    expect(original).not.toBeNull();
    expect(replacement).not.toBeNull();
    if (!original || !replacement) return;
    expect(sameFsIdentity(original, replacement)).toBe(false);
  });

  it('reports a missing path as absent rather than unreadable', () => {
    expect(probeFsIdentity(join(base, 'missing'))).toEqual({ kind: 'absent' });
    const file = join(base, 'file');
    writeFileSync(file, 'x');
    expect(probeFsIdentity(join(file, 'child'))).toEqual({ kind: 'absent' });
  });

  it('returns null directory identity for a file', () => {
    const file = join(base, 'file');
    writeFileSync(file, 'x');
    expect(directoryIdentity(file)).toBeNull();
  });

  it('round-trips the encoded form and rejects malformed input', () => {
    const identity = { dev: '18446744073709551615', ino: '9007199254740993' };
    expect(decodeFsIdentity(encodeFsIdentity(identity))).toEqual(identity);
    const born = { ...identity, birth: '1792613526487274405' };
    expect(decodeFsIdentity(encodeFsIdentity(born))).toEqual(born);
    expect(decodeFsIdentity('1:')).toBeNull();
    expect(decodeFsIdentity('a:b')).toBeNull();
    expect(decodeFsIdentity('1:2:')).toBeNull();
    expect(decodeFsIdentity('1:2:3:4')).toBeNull();
  });

  it('on Linux a directory recreated on a reused inode is a different directory, by its birth time', () => {
    const original = fsIdentityOf(
      { dev: 7n, ino: 153120n, birthtimeNs: 1_000n, ctimeNs: 9_000n },
      'linux',
      true,
    );
    const recreated = fsIdentityOf(
      { dev: 7n, ino: 153120n, birthtimeNs: 2_000n, ctimeNs: 9_000n },
      'linux',
      true,
    );
    const again = fsIdentityOf(
      { dev: 7n, ino: 153120n, birthtimeNs: 1_000n, ctimeNs: 9_000n },
      'linux',
      true,
    );
    expect(sameFsIdentity(original, recreated)).toBe(false);
    expect(sameFsIdentity(original, again)).toBe(true);
  });

  it('on Linux where stat reports no birth times, a directory keeps its identity when entries inside it change', () => {
    const before = fsIdentityOf(
      { dev: 7n, ino: 9n, birthtimeNs: 1_000n, ctimeNs: 9_000n },
      'linux',
      false,
    );
    const after = fsIdentityOf(
      { dev: 7n, ino: 9n, birthtimeNs: 2_000n, ctimeNs: 9_000n },
      'linux',
      false,
    );
    expect(sameFsIdentity(before, after)).toBe(true);
    expect(encodeFsIdentity(before)).toBe(encodeFsIdentity(after));
    const replaced = fsIdentityOf(
      { dev: 7n, ino: 10n, birthtimeNs: 2_000n, ctimeNs: 9_000n },
      'linux',
      false,
    );
    expect(sameFsIdentity(before, replaced)).toBe(false);
  });

  it('keeps birth times only when a sample shows one earlier than its last change', () => {
    const unchanged = { dev: 1n, birthtimeNs: 30n, ctimeNs: 30n };
    const unknown = { dev: 1n, birthtimeNs: 0n, ctimeNs: 30n };
    const changedAfterBirth = { dev: 1n, birthtimeNs: 10n, ctimeNs: 30n };
    const refused: Array<readonly [string, () => typeof unchanged]> = [
      ['home', () => unchanged],
      [
        'temp',
        () => {
          throw new Error('uv_os_homedir returned ENOENT');
        },
      ],
      ['root', () => unknown],
    ];
    expect(birthEvidenceFrom(refused)).toBeNull();
    expect(birthEvidenceFrom([...refused, ['other', () => changedAfterBirth]])).toBe('other');
  });

  it('compares encoded identities as identities, so a birth recorded on one side only is no change', () => {
    expect(sameEncodedFsIdentity('7:9:1000', '7:9')).toBe(true);
    expect(sameEncodedFsIdentity('7:9', '7:9:1000')).toBe(true);
    expect(sameEncodedFsIdentity('7:9:1000', '7:9:2000')).toBe(false);
    expect(sameEncodedFsIdentity('7:9:1000', '7:10:1000')).toBe(false);
    expect(sameEncodedFsIdentity('unknown', 'unknown')).toBe(true);
    expect(sameEncodedFsIdentity('unknown', '7:9')).toBe(false);
  });

  it('compares inode alone where the birth time is unknown, unrecorded or not used', () => {
    const unknown = fsIdentityOf(
      { dev: 7n, ino: 9n, birthtimeNs: 0n, ctimeNs: 9_000n },
      'linux',
      true,
    );
    expect(unknown).toEqual({ dev: '7', ino: '9' });
    const born = fsIdentityOf(
      { dev: 7n, ino: 9n, birthtimeNs: 5n, ctimeNs: 9_000n },
      'linux',
      true,
    );
    expect(sameFsIdentity(unknown, born)).toBe(true);
    expect(sameFsIdentity(decodeFsIdentity('7:9') ?? unknown, born)).toBe(true);
    expect(fsIdentityOf({ dev: 7n, ino: 9n, birthtimeNs: 5n, ctimeNs: 9_000n }, 'darwin')).toEqual({
      dev: '7',
      ino: '9',
    });
    expect(
      sameFsIdentity(
        born,
        fsIdentityOf({ dev: 7n, ino: 10n, birthtimeNs: 5n, ctimeNs: 9_000n }, 'linux', true),
      ),
    ).toBe(false);
  });
});

describe('file birth time', () => {
  it('is known when it is earlier than a change, on the file or on its folder', () => {
    const folderChangedAfterBirth = { dev: 1n, birthtimeNs: 10n, ctimeNs: 50n };
    const folderUnchanged = { dev: 1n, birthtimeNs: 50n, ctimeNs: 50n };
    expect(knownBirth({ dev: 1n, birthtimeNs: 20n, ctimeNs: 30n }, folderUnchanged)).toBe('20');
    expect(knownBirth({ dev: 1n, birthtimeNs: 30n, ctimeNs: 30n }, folderChangedAfterBirth)).toBe(
      '30',
    );
  });

  it('is unknown on a filesystem that keeps none, or reports its change time in place of one', () => {
    const folderChangedAfterBirth = { dev: 1n, birthtimeNs: 10n, ctimeNs: 50n };
    const folderEchoingChange = { dev: 1n, birthtimeNs: 50n, ctimeNs: 50n };
    expect(
      knownBirth({ dev: 1n, birthtimeNs: 0n, ctimeNs: 30n }, folderChangedAfterBirth),
    ).toBeNull();
    expect(knownBirth({ dev: 1n, birthtimeNs: 30n, ctimeNs: 30n }, folderEchoingChange)).toBeNull();
    expect(
      knownBirth({ dev: 2n, birthtimeNs: 30n, ctimeNs: 30n }, folderChangedAfterBirth),
    ).toBeNull();
    expect(
      knownBirth({ dev: 1n, birthtimeNs: 40n, ctimeNs: 30n }, folderChangedAfterBirth),
    ).toBeNull();
  });

  it('agrees when both are equal or either is unknown, and disagrees only when both are known and differ', () => {
    expect(birthsAgree('20', '20')).toBe(true);
    expect(birthsAgree('20', null)).toBe(true);
    expect(birthsAgree(null, '20')).toBe(true);
    expect(birthsAgree(undefined, '20')).toBe(true);
    expect(birthsAgree('20', '30')).toBe(false);
  });

  it('counts two files as born together only when both births are known and equal', () => {
    expect(bornTogether('20', '20')).toBe(true);
    expect(bornTogether('20', '30')).toBe(false);
    expect(bornTogether('20', null)).toBe(false);
    expect(bornTogether(null, '20')).toBe(false);
    expect(bornTogether(null, null)).toBe(false);
    expect(bornTogether(undefined, undefined)).toBe(false);
  });

  it('reads no file birth once the path holds another inode or nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-file-birth-'));
    try {
      const file = join(dir, 'note.md');
      writeFileSync(file, 'a');
      await changeAfterBirth(file);
      const { ino } = statSync(file, { bigint: true });
      expect(fileBirthAt(file, `${ino + 1n}`)).toBeNull();
      expect(fileBirthAt(join(dir, 'gone.md'), `${ino}`)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the birth of a file changed after it was made', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-file-birth-'));
    try {
      const file = join(dir, 'note.md');
      writeFileSync(file, 'a');
      await changeAfterBirth(file);
      const stat = statSync(file, { bigint: true });
      expect(fileBirthAt(file, fileIdOf(stat))).toBe(String(stat.birthtimeNs));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives the exact file ID a bigint stat gives, and the size, modification time and mode a plain stat gives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-file-hints-'));
    try {
      const file = join(dir, 'note.md');
      writeFileSync(file, 'some bytes');
      const plain = statSync(file);
      expect(fileStatHints(file)).toMatchObject({
        inode: `${statSync(file, { bigint: true }).ino}`,
        size: plain.size,
        mtimeMs: plain.mtimeMs,
        mode: plain.mode,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
