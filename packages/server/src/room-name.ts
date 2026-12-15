import {
  isManagedArtifactDocName,
  isStoredFileSessionName,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';

export type ReservedRoom =
  | { readonly kind: 'system'; readonly name: typeof SYSTEM_DOC_NAME }
  | { readonly kind: 'managed-artifact'; readonly name: string }
  | { readonly kind: 'stored-file'; readonly name: string };

export interface DocumentRoom {
  readonly kind: 'document';
  readonly name: DocumentPath;
}

export type Room = DocumentRoom | ReservedRoom;

export function parseRoomName(name: string): Room {
  if (name === SYSTEM_DOC_NAME) return { kind: 'system', name: SYSTEM_DOC_NAME };
  if (isManagedArtifactDocName(name)) return { kind: 'managed-artifact', name };
  if (isStoredFileSessionName(name)) return { kind: 'stored-file', name };
  return { kind: 'document', name: storedDocumentPath(name) };
}

export function documentPathOfRoom(name: string): DocumentPath | undefined {
  const room = parseRoomName(name);
  return room.kind === 'document' ? room.name : undefined;
}
