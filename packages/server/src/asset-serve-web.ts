import type { AssetServePlan } from './asset-serve-plan.ts';
import type { AssetByteRange } from './storage/providers.ts';

export type AssetStreamSource = (
  range: AssetByteRange | undefined,
) => Promise<ReadableStream<Uint8Array>>;

export async function serveAssetResponse(
  plan: AssetServePlan,
  getStream: AssetStreamSource,
): Promise<Response> {
  const init = { status: plan.status, headers: plan.headers };
  if (plan.kind === 'unsatisfiable' || !plan.sendBody) return new Response(null, init);
  const stream = await getStream(plan.kind === 'partial' ? plan.range : undefined);
  return new Response(stream, init);
}
