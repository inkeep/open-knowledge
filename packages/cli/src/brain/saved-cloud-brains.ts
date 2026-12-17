import type { DesktopProduct } from '@inkeep/openknowledge-core';
import { readFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { cloudBrain, type FederatedBrain } from '@inkeep/openknowledge-server/brain-forwarding';
import { cachedDiscoveryCatalog } from '../integrations/discovery-catalog.ts';
import { brainCliProduct } from './running-product.ts';
import { catalogAccount } from './token-subject.ts';

export function savedCloudBrains(
  home: string,
  product: DesktopProduct = brainCliProduct(),
  account?: string,
): FederatedBrain[] | undefined {
  const pointer = readFederatedMcpPointer(home);
  if (pointer === undefined || product.discoverySkillDirName === 'openknowledge-oss')
    return undefined;
  const saved = cachedDiscoveryCatalog(home, product);
  if (
    saved.kind !== 'complete' ||
    (account !== undefined && saved.account !== account) ||
    !saved.account.startsWith(catalogAccount(pointer, undefined))
  )
    return undefined;
  return saved.projects.flatMap(({ id, qualifiedName }) =>
    qualifiedName !== undefined && qualifiedName.indexOf('/') > 0
      ? [{ ...cloudBrain(qualifiedName), ...(id === undefined ? {} : { projectId: id }) }]
      : [],
  );
}
