export const PUBLICATION_ABSENCE_OP_ID = 'ok:publication-absence:v1';

export interface PublicationAbsence {
  readonly publicationId: string;
  readonly relPath: string;
}

export function encodePublicationAbsence(observation: PublicationAbsence): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ version: 1, ...observation }));
}

export function decodePublicationAbsence(bytes: Uint8Array): PublicationAbsence {
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    value.version !== 1 ||
    !('publicationId' in value) ||
    typeof value.publicationId !== 'string' ||
    value.publicationId === '' ||
    !('relPath' in value) ||
    typeof value.relPath !== 'string' ||
    value.relPath === ''
  )
    throw new Error('Invalid publication absence custody');
  return { publicationId: value.publicationId, relPath: value.relPath };
}
