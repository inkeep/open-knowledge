import type { CommentWriter } from '@inkeep/openknowledge-core/comments-api';
import type { WriterActor } from '@inkeep/openknowledge-server/storage-runtime';

export class MissingWriterPrincipalError extends Error {
  constructor() {
    super('A write that names its writer must name the person it was made for.');
    this.name = 'MissingWriterPrincipalError';
  }
}

export function writerColumns(
  writer: WriterActor | CommentWriter | undefined,
): readonly [string | null, string | null, string | null, string | null, string | null] {
  if (writer === undefined) return [null, null, null, null, null];
  if (writer.principalId.trim() === '') throw new MissingWriterPrincipalError();
  return [
    writer.principalId,
    writer.clientId,
    writer.connectionType,
    writer.sessionId,
    writer.sessionName,
  ];
}
