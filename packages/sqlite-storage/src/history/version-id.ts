import { Buffer } from 'node:buffer';
import {
  formatDocumentVersion,
  isUrlPathSafeVersionId,
  parseDocumentVersion,
} from '@inkeep/openknowledge-core';
import { DocumentEpochSchema } from '@inkeep/openknowledge-core/resource-ids';

export interface WorkspaceVersionPosition {
  readonly epoch: string;
  readonly seq: number;
}

export function encodeSqliteVersionId(epoch: string, seq: number): string {
  return formatDocumentVersion(epoch, seq);
}

const RENAME_VERSION_PREFIX = 'r.';
const ENCODED_RENAME_VERSION_PREFIX = 'r~.';

export function encodeRenameVersionId(eventId: string): string {
  const version = `${RENAME_VERSION_PREFIX}${eventId}`;
  if (isUrlPathSafeVersionId(version)) return version;
  return `${ENCODED_RENAME_VERSION_PREFIX}${Buffer.from(JSON.stringify(eventId)).toString('base64url')}`;
}

export function decodeRenameVersionId(version: string): string | null {
  if (version.startsWith(RENAME_VERSION_PREFIX)) return version.slice(RENAME_VERSION_PREFIX.length);
  if (!version.startsWith(ENCODED_RENAME_VERSION_PREFIX)) return null;
  try {
    const encoded = version.slice(ENCODED_RENAME_VERSION_PREFIX.length);
    const eventId: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return typeof eventId === 'string' && encodeRenameVersionId(eventId) === version
      ? eventId
      : null;
  } catch {
    return null;
  }
}

const ARTIFACT_VERSION_PREFIX = 'a.';

export function encodeArtifactVersionId(captureId: string): string {
  return `${ARTIFACT_VERSION_PREFIX}${captureId}`;
}

export function decodeArtifactVersionId(version: string): string | null {
  return version.startsWith(ARTIFACT_VERSION_PREFIX)
    ? version.slice(ARTIFACT_VERSION_PREFIX.length)
    : null;
}

export function decodeSqliteVersionId(version: string): WorkspaceVersionPosition | null {
  const position = parseDocumentVersion(version);
  if (
    position === undefined ||
    !DocumentEpochSchema.safeParse(position.epoch).success ||
    position.seq < 1
  )
    return null;
  return position;
}
