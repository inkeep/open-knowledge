import { createHash } from 'node:crypto';
import { formatUploadEtag } from '@inkeep/openknowledge-core/uploads';

export function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export function documentEtag(documentId: string, source: string): string {
  const digest = createHash('sha256').update(documentId).update('\0').update(source).digest('hex');
  return formatUploadEtag({ kind: 'sha256', value: digest });
}

export class MissingDocumentIdError extends Error {
  constructor(documentPath: string) {
    super(`The brain keeps no ID for the document ${documentPath}, so its content has no etag.`);
    this.name = 'MissingDocumentIdError';
  }
}

export function documentIdOf(
  registry: { idForPath(name: string): string | undefined },
  documentPath: string,
): string {
  const id = registry.idForPath(documentPath);
  if (id === undefined) throw new MissingDocumentIdError(documentPath);
  return id;
}
