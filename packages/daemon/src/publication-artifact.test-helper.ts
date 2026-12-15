import { ATOMIC_TEMP_INFIX, ATOMIC_TEMP_PATH_RE } from '@inkeep/openknowledge-core/server';
import { type PublicationArtifactSource, publicationArtifactPath } from './publication.ts';

const ARTIFACT_SOURCES: readonly PublicationArtifactSource[] = [
  'draft',
  'stage',
  'capture',
  'aside',
];

export function publicationArtifactPrefix(
  target: string,
  source: PublicationArtifactSource,
): string {
  return publicationArtifactPath(target, { id: '', shortArtifactNames: true }, source);
}

export function isPublicationArtifactOf(path: string, target: string): boolean {
  return ARTIFACT_SOURCES.some((source) =>
    path.startsWith(publicationArtifactPrefix(target, source)),
  );
}

function isPublicationArtifactName(name: string): boolean {
  return (
    ATOMIC_TEMP_PATH_RE.test(name) &&
    ARTIFACT_SOURCES.some((source) => name.includes(`.publication-${source}${ATOMIC_TEMP_INFIX}`))
  );
}

export function isUnhiddenOrPublicationArtifact(name: string): boolean {
  return !name.startsWith('.') || isPublicationArtifactName(name);
}
