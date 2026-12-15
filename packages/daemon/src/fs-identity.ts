import { type BigIntStats, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { statMtimeMs } from '@inkeep/openknowledge-core/server';
import { folderVolumeUuid } from '@inkeep/openknowledge-native-config';
import { type FileId, fileIdOf } from './file-id.ts';
import { getDaemonLogger } from './logger.ts';

export interface FsIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly birth?: string;
  readonly volume?: string;
}

export type FsIdentityProbe =
  | { readonly kind: 'present'; readonly identity: FsIdentity; readonly isDirectory: boolean }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly code: string };

const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

export function probeFsIdentity(absPath: string): FsIdentityProbe {
  try {
    const info = statSync(absPath, { bigint: true });
    return { kind: 'present', identity: fsIdentityOf(info), isDirectory: info.isDirectory() };
  } catch (error) {
    const code = errorCode(error);
    if (ABSENT_CODES.has(code)) return { kind: 'absent' };
    return { kind: 'unreadable', code };
  }
}

export function probeRootIdentity(absPath: string): FsIdentityProbe {
  try {
    const info = statSync(absPath, { bigint: true });
    return {
      kind: 'present',
      identity: rootIdentityOf(absPath, info),
      isDirectory: info.isDirectory(),
    };
  } catch (error) {
    const code = errorCode(error);
    if (ABSENT_CODES.has(code)) return { kind: 'absent' };
    return { kind: 'unreadable', code };
  }
}

export function rootIdentityOf(
  absPath: string,
  info: Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs' | 'ctimeNs'>,
  platform: NodeJS.Platform = process.platform,
  volumeOf: (absPath: string) => string | null = volumeUuidOf,
): FsIdentity {
  const identity = fsIdentityOf(info, platform);
  const birth =
    identity.birth ??
    (platform !== 'linux' && info.birthtimeNs > 0n ? info.birthtimeNs.toString() : undefined);
  const volume = platform === 'darwin' ? volumeOf(absPath) : null;
  return {
    ...identity,
    ...(birth === undefined ? {} : { birth }),
    ...(volume === null ? {} : { volume }),
  };
}

const NO_VOLUME = '00000000-0000-0000-0000-000000000000';

function volumeUuidOf(absPath: string): string | null {
  try {
    const volume = folderVolumeUuid(absPath).toLowerCase();
    return volume === NO_VOLUME ? null : volume;
  } catch {
    return null;
  }
}

export function fsIdentityOf(
  info: Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs' | 'ctimeNs'>,
  platform: NodeJS.Platform = process.platform,
  birthsKept?: boolean,
): FsIdentity {
  const identity = { dev: info.dev.toString(), ino: info.ino.toString() };
  if (platform !== 'linux' || info.birthtimeNs <= 0n || !(birthsKept ?? statKeepsBirthTimes(info)))
    return identity;
  return { ...identity, birth: info.birthtimeNs.toString() };
}

type BirthSample = readonly [name: string, sample: () => BirthEvidence];

export function birthEvidenceFrom(samples: readonly BirthSample[]): string | null {
  return samples.find(([, sample]) => showsBirthIn(sample))?.[0] ?? null;
}

function showsBirthIn(sample: () => BirthEvidence): boolean {
  try {
    return showsBirthBeforeChange(sample());
  } catch {
    return false;
  }
}

const BIRTH_SAMPLE_FOLDERS: readonly (readonly [name: string, folder: () => string])[] = [
  ['home', homedir],
  ['temp', tmpdir],
  ['root', () => '/'],
];

function birthSamples(): BirthSample[] {
  return BIRTH_SAMPLE_FOLDERS.map(([name, folder]) => {
    const path = folder();
    return [name, () => statSync(path, { bigint: true })];
  });
}

export function statKeepsBirthTimesNow(): boolean {
  return birthEvidenceFrom(birthSamples()) !== null;
}

let birthWitness: BirthSample | null | undefined;
let birthSeen = false;

function statKeepsBirthTimes(stat: BirthEvidence): boolean {
  if (showsBirthBeforeChange(stat)) {
    birthSeen = true;
    return true;
  }
  if (birthWitness === undefined) {
    birthWitness = birthSamples().find(([, sample]) => showsBirthIn(sample)) ?? null;
    if (birthWitness === null && birthSeen) reportBirthTimesLost(null);
    else
      getDaemonLogger('fs-identity').info(
        { birthTimesKept: birthWitness !== null, evidence: birthWitness?.[0] ?? null },
        'chose whether directory identities carry birth times',
      );
  }
  if (birthWitness === null) return false;
  const [evidence, sample] = birthWitness;
  let witness: BirthEvidence;
  try {
    witness = sample();
  } catch {
    return statKeepsBirthTimesNow();
  }
  if (showsBirthBeforeChange(witness)) return true;
  if (witness.birthtimeNs !== witness.ctimeNs) return false;
  birthWitness = null;
  reportBirthTimesLost(evidence);
  return false;
}

function reportBirthTimesLost(evidence: string | null): void {
  getDaemonLogger('fs-identity').warn(
    { evidence },
    'stat stopped reporting birth times, so directory identities no longer carry them',
  );
}

export function directoryIdentity(absPath: string): FsIdentity | null {
  const probe = probeFsIdentity(absPath);
  return probe.kind === 'present' && probe.isDirectory ? probe.identity : null;
}

type BirthEvidence = Pick<BigIntStats, 'dev' | 'birthtimeNs' | 'ctimeNs'>;

function showsBirthBeforeChange(stat: BirthEvidence): boolean {
  return stat.birthtimeNs > 0n && stat.birthtimeNs < stat.ctimeNs;
}

export function knownBirth(file: BirthEvidence, folder: BirthEvidence): string | null {
  if (file.birthtimeNs <= 0n || file.birthtimeNs > file.ctimeNs) return null;
  if (showsBirthBeforeChange(file) || (folder.dev === file.dev && showsBirthBeforeChange(folder)))
    return String(file.birthtimeNs);
  return null;
}

export function birthsAgree(a: string | null | undefined, b: string | null | undefined): boolean {
  return a === null || a === undefined || b === null || b === undefined || a === b;
}

export function bornTogether(a: string | null | undefined, b: string | null | undefined): boolean {
  return a !== null && a !== undefined && a === b;
}

export interface FileStatHints {
  readonly inode: FileId;
  readonly fileBirth: string | null;
  readonly size: number;
  readonly mtimeMs: number;
  readonly mode: number;
}

export function fileBirthFrom(absPath: string, file: BirthEvidence): string | null {
  if (showsBirthBeforeChange(file)) return String(file.birthtimeNs);
  let folder: BirthEvidence;
  try {
    folder = statSync(dirname(absPath), { bigint: true });
  } catch {
    return null;
  }
  return knownBirth(file, folder);
}

export function fileStatHints(absPath: string): FileStatHints {
  const file = statSync(absPath, { bigint: true });
  return {
    inode: fileIdOf(file),
    fileBirth: fileBirthFrom(absPath, file),
    size: Number(file.size),
    mtimeMs: statMtimeMs(file),
    mode: Number(file.mode),
  };
}

export function fileBirthAt(absPath: string, ino: FileId): string | null {
  let file: BigIntStats;
  try {
    file = statSync(absPath, { bigint: true });
  } catch (error) {
    if (ABSENT_CODES.has(errorCode(error))) return null;
    throw error;
  }
  return fileIdOf(file) === ino ? fileBirthFrom(absPath, file) : null;
}

export function sameFsIdentity(a: FsIdentity, b: FsIdentity): boolean {
  if (a.dev !== b.dev || a.ino !== b.ino) return false;
  return (
    birthsAgree(a.birth, b.birth) &&
    (a.volume === undefined || b.volume === undefined || a.volume === b.volume)
  );
}

export function sameFolderAnywhere(
  recorded: FsIdentity,
  found: FsIdentity,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (recorded.ino !== found.ino || recorded.birth === undefined || recorded.birth !== found.birth)
    return false;
  return platform === 'darwin'
    ? recorded.volume !== undefined && recorded.volume === found.volume
    : recorded.dev === found.dev;
}

export function sameFolderAtPath(
  recorded: FsIdentity,
  found: FsIdentity,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return sameFsIdentity(recorded, found) || sameFolderAnywhere(recorded, found, platform);
}

export function sameEncodedFsIdentity(a: string, b: string): boolean {
  const left = decodeFsIdentity(a);
  const right = decodeFsIdentity(b);
  return left === null || right === null ? a === b : sameFsIdentity(left, right);
}

export function encodeFsIdentity(identity: FsIdentity): string {
  const base = `${identity.dev}:${identity.ino}`;
  const born = identity.birth === undefined ? base : `${base}:${identity.birth}`;
  return identity.volume === undefined ? born : `${born}@${identity.volume}`;
}

export function decodeFsIdentity(encoded: string): FsIdentity | null {
  const match = /^(\d+):(\d+)(?::(\d+))?(?:@([0-9a-f-]{1,64}))?$/.exec(encoded);
  if (!match) return null;
  const [, dev, ino, birth, volume] = match;
  if (dev === undefined || ino === undefined) return null;
  return {
    dev,
    ino,
    ...(birth === undefined ? {} : { birth }),
    ...(volume === undefined ? {} : { volume }),
  };
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}
