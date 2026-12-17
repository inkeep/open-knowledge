import { knownWorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import type { KnownWorkspace } from '@/lib/data/settings-reads';
import type { PlanOffers } from '@/lib/plan-offers';

export type StorageRemedy = 'upgrade' | 'talk-to-sales' | 'none';

type WorkspaceOnPlan = Pick<KnownWorkspace, 'kind' | 'plan'>;

export function storageRemedy(
  workspace: WorkspaceOnPlan | undefined,
  plans: PlanOffers | undefined,
): StorageRemedy {
  if (workspace === undefined || plans === undefined) return 'none';
  const kind = knownWorkspaceKind(workspace.kind);
  if (kind === undefined) return 'none';
  const paid = plans[kind].paid;
  if (workspace.plan.id !== paid.id) return paid.prices.length > 0 ? 'upgrade' : 'none';
  return kind === 'team' ? 'talk-to-sales' : 'none';
}
