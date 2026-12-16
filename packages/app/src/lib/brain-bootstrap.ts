import { isCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import { brainBootstrapPath } from '@inkeep/openknowledge-core/public-api';
import { getBrainDataPath, getBrainScope } from './brain-scope';

export function bootstrapRequestPath(): string {
  const scope = getBrainScope().brainPath;
  if (scope === null) return brainBootstrapPath('local');
  const addressed = getBrainDataPath() ?? scope;
  const [, workspaceId, selectedBrainId] = addressed.split('/');
  if (workspaceId === undefined || selectedBrainId === undefined)
    throw new Error('The brain address has no workspace or brain.');
  return isCloudBrainPath(addressed)
    ? `${addressed}${brainBootstrapPath(selectedBrainId)}`
    : brainBootstrapPath(selectedBrainId, workspaceId);
}
