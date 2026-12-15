import { resolveBrain } from '../shared/brain.ts';
import type { FederatedBrains } from './types.ts';

export async function resolveFederated(
  brains: FederatedBrains,
  selector: string | undefined,
  options?: { readonly exactIdMissing?: true; readonly purpose?: 'delete' },
) {
  const invalid = selector === undefined ? undefined : brains.selectorError?.(selector);
  if (invalid) return { ok: false as const, error: invalid };
  const exact =
    selector !== undefined && !options?.exactIdMissing
      ? await brains.findById?.(selector)
      : undefined;
  if (exact !== undefined && exact !== 'list') return exact;
  const early = await brains.resolve?.(selector, options?.purpose);
  if (early) return early;
  if (selector === undefined && brains.defaultProject) return brains.defaultProject();
  const direct = selector?.includes('/') ? await brains.qualified?.(selector) : undefined;
  if (direct !== undefined && direct !== 'list') return direct;
  const current = selector === undefined ? await brains.current?.() : undefined;
  const fallback =
    options?.exactIdMissing || exact === 'list' || direct === 'list' ? 'after-lookup' : undefined;
  const missingId = options?.exactIdMissing || brains.findById !== undefined ? selector : undefined;
  const list = async (fresh: boolean) => {
    const reachable = await brains.list({ fresh, fallback });
    return missingId === undefined
      ? reachable
      : reachable.filter((brain) => brain.id !== missingId && brain.projectId !== missingId);
  };
  const cached = resolveBrain(selector, await list(false), current);
  if (cached.ok || selector === undefined || cached.error.code !== 'unknown-brain') return cached;
  const fresh = resolveBrain(selector, await list(true));
  if (fresh.ok || fresh.error.code !== 'unknown-brain') return fresh;
  const former = await brains.formerAlias?.(selector);
  if (former) return { ok: true as const, project: former };
  if (!brains.unknownProjectHint) return fresh;
  return {
    ...fresh,
    error: { ...fresh.error, message: `${fresh.error.message} ${brains.unknownProjectHint}` },
  };
}
