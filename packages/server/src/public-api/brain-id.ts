import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';

export interface BrainIdOptions {
  readonly projectId: string;
  readonly acceptLocalAlias?: boolean;
}

export function brainIdMatcher(options: BrainIdOptions): (requested: string) => boolean {
  return (requested) =>
    requested === options.projectId ||
    (options.acceptLocalAlias === true && requested === LOCAL_BRAIN_ALIAS);
}
