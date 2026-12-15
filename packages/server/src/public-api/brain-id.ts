import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import { isSameResourceId } from '@inkeep/openknowledge-core/resource-ids';

export interface BrainIdOptions {
  readonly projectId: string;
  readonly acceptLocalAlias?: boolean;
}

export function brainIdMatcher(options: BrainIdOptions): (requested: string) => boolean {
  return (requested) =>
    isSameResourceId('brain', requested, options.projectId) ||
    (options.acceptLocalAlias === true && requested === LOCAL_BRAIN_ALIAS);
}
