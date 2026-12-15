import { resolveBrain } from '../shared/brain.ts';
import type { FederatedBrains } from './types.ts';

export async function resolveFederated(
  brains: FederatedBrains,
  selector: string | undefined,
  options?: { readonly exactIdMissing: true },
) {
  const invalid = selector === undefined ? undefined : brains.selectorError?.(selector);
  if (invalid) return { ok: false as const, error: invalid };
  if (selector !== undefined && !options?.exactIdMissing) {
    const exact = await brains.findById?.(selector);
    if (exact !== undefined) return exact;
  }
  const early = await brains.resolve?.(selector);
  if (early) return early;
  if (selector === undefined && brains.defaultProject) return brains.defaultProject();
  if (selector?.includes('/') && brains.qualified) {
    const direct = await brains.qualified(selector);
    if (direct !== undefined) return direct;
  }
  const current = selector === undefined ? await brains.current?.() : undefined;
  const list = async (fresh: boolean) => {
    const reachable = await brains.list({ fresh });
    return selector !== undefined && (options?.exactIdMissing || brains.findById !== undefined)
      ? reachable.filter((brain) => brain.id !== selector && brain.projectId !== selector)
      : reachable;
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
