import { exportReleaseVersion } from '@inkeep/openknowledge-core/brain-discovery';

export function exportOwnReleaseAtStart(): void {
  exportReleaseVersion(process.env, undefined, process.resourcesPath);
}
