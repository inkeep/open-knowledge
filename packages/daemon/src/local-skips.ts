import { createHash } from 'node:crypto';
import { pathFold } from './asset-model.ts';

const LOCAL_SKIP_PREFIX = '/local-skip/';

const INBOUND_FLOOR_PREFIX = '/inbound-floor/';

const UNSUPPORTED_NAME_PREFIX = '/unsupported-name/';

function pathSubject(prefix: string, relPath: string): string {
  return `${prefix}${createHash('sha256').update(pathFold(relPath)).digest('hex')}`;
}

export function localSkipSubject(relPath: string): string {
  return pathSubject(LOCAL_SKIP_PREFIX, relPath);
}

export function isLocalSkipSubject(docId: string): boolean {
  return docId.startsWith(LOCAL_SKIP_PREFIX);
}

export function inboundFloorSubject(relPath: string): string {
  return pathSubject(INBOUND_FLOOR_PREFIX, relPath);
}

export function unsupportedNameSubject(relPath: string): string {
  return pathSubject(UNSUPPORTED_NAME_PREFIX, relPath);
}

export function isInboundRefusalSubject(docId: string): boolean {
  return docId.startsWith(INBOUND_FLOOR_PREFIX) || docId.startsWith(UNSUPPORTED_NAME_PREFIX);
}
