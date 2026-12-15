import { createHash } from 'node:crypto';
import { type BigIntStats, constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import { sep } from 'node:path';
import { ATOMIC_TEMP_INFIX } from '@inkeep/openknowledge-core/server';

export class PublicationFileError extends Error {
  readonly kind: 'not-regular-file' | 'changed-during-read';

  constructor(kind: PublicationFileError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface FileObservation {
  readonly fileIdentity: string;
  readonly size: number;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

export interface PublishedFile extends FileObservation {
  readonly bytes: Uint8Array;
}

export interface AcknowledgedFile extends FileObservation {
  readonly seq: number;
}

const PUBLICATION_PHASES = ['prepared', 'captured', 'published', 'held'] as const;
const PUBLICATION_HOLD_REASONS = [
  'unaccounted-file',
  'destination-recreated',
  'retained-file-changed',
  'recovery-required',
] as const;

type PublicationPhase = (typeof PUBLICATION_PHASES)[number];
export type PublicationHoldReason = (typeof PUBLICATION_HOLD_REASONS)[number];

export interface PublicationSourceRemoval {
  readonly relPath: string;
  readonly expected: PublishedFile | null;
  readonly completed: boolean;
}

export interface PublicationAccounting {
  readonly publicationId: string;
  readonly versions: readonly (Uint8Array | null)[];
  readonly destination: PublishedFile | null;
}

interface PublicationFields {
  readonly version: 2;
  readonly id: string;
  readonly seq: number;
  readonly relPath: string;
  readonly accountedBytes: Uint8Array | null;
  readonly incomingBytes: Uint8Array;
  readonly displacedBytes: Uint8Array | null;
  readonly localBytes: Uint8Array | null;
  readonly stagedIdentity: string | null;
  readonly publicationSucceeded: boolean;
  readonly acknowledgedDestination: {
    readonly baseSeq: number;
    readonly file: PublishedFile;
  } | null;
  readonly displacedIdentity: string | null;
  readonly sourceRemoval: PublicationSourceRemoval | null;
  readonly executable?: boolean;
  readonly shortArtifactNames?: boolean;
}

export type PublicationRecord = PublicationFields &
  (
    | { readonly phase: 'held'; readonly holdReason: PublicationHoldReason }
    | {
        readonly phase: Exclude<PublicationPhase, 'held'>;
        readonly holdReason: PublicationHoldReason | null;
      }
  );

export const PUBLICATION_OP_ID = 'ok:publication:v1';
export const ACKNOWLEDGED_FILE_OP_ID = 'ok:acknowledged-file:v1';

export type PublicationArtifactSource = 'draft' | 'stage' | 'capture' | 'aside';

const MAX_NAME_UTF16_UNITS = 255;

export function publicationArtifactPath(
  target: string,
  publication: Pick<PublicationRecord, 'id' | 'shortArtifactNames'>,
  source: PublicationArtifactSource,
): string {
  const folderEnd = Math.max(target.lastIndexOf('/'), target.lastIndexOf(sep)) + 1;
  const fileName = target.slice(folderEnd);
  const namedAfterFile = `${fileName}.publication-${source}${ATOMIC_TEMP_INFIX}${publication.id}`;
  if (publication.shortArtifactNames !== true && namedAfterFile.length <= MAX_NAME_UTF16_UNITS)
    return `${target.slice(0, folderEnd)}${namedAfterFile}`;
  const fileDigest = createHash('sha256').update(fileName, 'utf8').digest('hex').slice(0, 16);
  return `${target.slice(0, folderEnd)}.ok-${fileDigest}.publication-${source}${ATOMIC_TEMP_INFIX}${publication.id}`;
}

export function equalPublicationBytes(left: Uint8Array | null, right: Uint8Array | null): boolean {
  return left === null || right === null ? left === right : Buffer.from(left).equals(right);
}

export function equalPublishedFiles(
  left: PublishedFile | null,
  right: PublishedFile | null,
): boolean {
  return left === null || right === null
    ? left === right
    : left.fileIdentity === right.fileIdentity &&
        left.size === right.size &&
        left.mtimeNs === right.mtimeNs &&
        left.ctimeNs === right.ctimeNs &&
        equalPublicationBytes(left.bytes, right.bytes);
}

export function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function sameStat(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

export async function readPublicationFile(
  path: string,
  assertAdmitted?: () => void,
): Promise<PublishedFile | null> {
  let named: BigIntStats;
  try {
    named = await lstat(path, { bigint: true });
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
  if (!named.isFile())
    throw new PublicationFileError('not-regular-file', 'Publication target is not a regular file');
  let handle: FileHandle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile())
      throw new PublicationFileError(
        'not-regular-file',
        'Publication target is not a regular file',
      );
    if (!sameStat(named, before))
      throw new PublicationFileError(
        'changed-during-read',
        'Publication file changed before being read',
      );
    assertAdmitted?.();
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    let current: BigIntStats;
    try {
      current = await lstat(path, { bigint: true });
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
    if (!sameStat(named, before) || !sameStat(before, after) || !sameStat(after, current))
      throw new PublicationFileError(
        'changed-during-read',
        'Publication file changed while being read',
      );
    return {
      bytes: Uint8Array.from(bytes),
      fileIdentity: `${after.dev}:${after.ino}`,
      size: Number(after.size),
      mtimeNs: after.mtimeNs.toString(),
      ctimeNs: after.ctimeNs.toString(),
    };
  } finally {
    await handle.close();
  }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Invalid publication custody record');
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid publication custody text');
  return value;
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Invalid publication custody boolean');
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid publication custody integer');
  return value;
}

function bytes(value: unknown): Uint8Array {
  const encoded = string(value);
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.toString('base64') !== encoded) throw new Error('Invalid publication custody bytes');
  return Uint8Array.from(decoded);
}

function nullableBytes(value: unknown): Uint8Array | null {
  return value === null ? null : bytes(value);
}

function literal<T extends string>(value: unknown, values: readonly T[], message: string): T {
  const found = values.find((candidate) => candidate === value);
  if (found === undefined) throw new Error(message);
  return found;
}

function encodedBytes(value: Uint8Array | null): string | null {
  return value === null ? null : Buffer.from(value).toString('base64');
}

export function encodePublication(record: PublicationRecord): Uint8Array {
  return Buffer.from(
    JSON.stringify({
      ...record,
      accountedBytes: encodedBytes(record.accountedBytes),
      incomingBytes: encodedBytes(record.incomingBytes),
      displacedBytes: encodedBytes(record.displacedBytes),
      localBytes: encodedBytes(record.localBytes),
      acknowledgedDestination:
        record.acknowledgedDestination === null
          ? null
          : {
              baseSeq: record.acknowledgedDestination.baseSeq,
              file: {
                ...record.acknowledgedDestination.file,
                bytes: encodedBytes(record.acknowledgedDestination.file.bytes),
              },
            },
      sourceRemoval:
        record.sourceRemoval === null
          ? null
          : {
              ...record.sourceRemoval,
              expected:
                record.sourceRemoval.expected === null
                  ? null
                  : {
                      ...record.sourceRemoval.expected,
                      bytes: encodedBytes(record.sourceRemoval.expected.bytes),
                    },
            },
    }),
  );
}

export function decodePublication(payload: Uint8Array): PublicationRecord {
  const value = object(JSON.parse(Buffer.from(payload).toString('utf8')));
  const id = string(value.id);
  // oxlint-disable-next-line ok/no-raw-uuid-validator -- a publication custody record ID is a daemon-local token, never sent as a Cloud resource ID
  if (value.version !== 2 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
    throw new Error('Invalid publication custody version or identity');
  const phase = literal(value.phase, PUBLICATION_PHASES, 'Invalid publication custody phase');
  const reason =
    value.holdReason === null
      ? null
      : literal(value.holdReason, PUBLICATION_HOLD_REASONS, 'Invalid publication custody hold');
  const acknowledgment =
    value.acknowledgedDestination == null ? null : object(value.acknowledgedDestination);
  const acknowledgedFile = acknowledgment === null ? null : object(acknowledgment.file);
  const removal = value.sourceRemoval === null ? null : object(value.sourceRemoval);
  const expected = removal === null || removal.expected === null ? null : object(removal.expected);
  const stagedIdentity = value.stagedIdentity === null ? null : string(value.stagedIdentity);
  const publicationSucceeded =
    value.publicationSucceeded === undefined
      ? phase === 'published' && stagedIdentity !== null
      : boolean(value.publicationSucceeded);
  if (
    publicationSucceeded &&
    (stagedIdentity === null || (phase !== 'published' && phase !== 'held'))
  )
    throw new Error('Invalid publication success receipt');
  const fields: PublicationFields = {
    version: 2,
    id,
    seq: integer(value.seq),
    relPath: string(value.relPath),
    accountedBytes: nullableBytes(value.accountedBytes),
    incomingBytes: bytes(value.incomingBytes),
    displacedBytes: nullableBytes(value.displacedBytes),
    localBytes: nullableBytes(value.localBytes),
    stagedIdentity,
    publicationSucceeded,
    acknowledgedDestination:
      acknowledgment === null || acknowledgedFile === null
        ? null
        : {
            baseSeq: integer(acknowledgment.baseSeq),
            file: {
              fileIdentity: string(acknowledgedFile.fileIdentity),
              size: integer(acknowledgedFile.size),
              mtimeNs: string(acknowledgedFile.mtimeNs),
              ctimeNs: string(acknowledgedFile.ctimeNs),
              bytes: bytes(acknowledgedFile.bytes),
            },
          },
    displacedIdentity: value.displacedIdentity === null ? null : string(value.displacedIdentity),
    sourceRemoval:
      removal === null
        ? null
        : {
            relPath: string(removal.relPath),
            expected:
              expected === null
                ? null
                : {
                    fileIdentity: string(expected.fileIdentity),
                    size: integer(expected.size),
                    mtimeNs: string(expected.mtimeNs),
                    ctimeNs: string(expected.ctimeNs),
                    bytes: bytes(expected.bytes),
                  },
            completed: boolean(removal.completed),
          },
    ...(value.executable == null ? {} : { executable: boolean(value.executable) }),
    ...(value.shortArtifactNames == null
      ? {}
      : { shortArtifactNames: boolean(value.shortArtifactNames) }),
  };
  return phase === 'held'
    ? { ...fields, phase, holdReason: reason ?? 'recovery-required' }
    : { ...fields, phase, holdReason: reason };
}

export function encodeFileObservation(file: FileObservation): Uint8Array {
  return Buffer.from(
    JSON.stringify({
      fileIdentity: file.fileIdentity,
      size: file.size,
      mtimeNs: file.mtimeNs,
      ctimeNs: file.ctimeNs,
    }),
  );
}

export function decodeFileObservation(payload: Uint8Array): FileObservation {
  const value = object(JSON.parse(Buffer.from(payload).toString('utf8')));
  return {
    fileIdentity: string(value.fileIdentity),
    size: integer(value.size),
    mtimeNs: string(value.mtimeNs),
    ctimeNs: string(value.ctimeNs),
  };
}
