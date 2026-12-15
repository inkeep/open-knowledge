import { homedir } from 'node:os';
import { isManagedArtifactDoc } from './cc1-broadcast.ts';
import { displayPathFor } from './display-path.ts';
import type { NoticeFile } from './doc-notices.ts';
import { managedArtifactAbsPath } from './managed-artifact-persistence.ts';

export interface HostDocumentLocation {
  readonly projectDir: string;
  readonly homedirOverride?: string;
}

export function resolveHostDocumentFile(
  docName: string,
  location: HostDocumentLocation,
): NoticeFile | null {
  if (!isManagedArtifactDoc(docName)) return null;
  const abs = managedArtifactAbsPath(docName, location);
  return {
    abs,
    display: displayPathFor(abs, location.projectDir, location.homedirOverride ?? homedir()),
  };
}
