import { correctionPickerHref, resolveTargetFromParams } from '@/lib/download-targets';
import { ISOLATED } from '@/lib/site';
import { attribution, captureServerEvent, isPrefetchRequest, resolveDistinctId } from '@/lib/track';

export const dynamic = 'force-dynamic';

export function GET(request: Request): Response {
  if (ISOLATED) return new Response(null, { status: 404 });
  const params = new URL(request.url).searchParams;
  const target = resolveTargetFromParams(params);

  if (target && !isPrefetchRequest(request)) {
    captureServerEvent({
      event: 'dmg_downloaded',
      distinctId: resolveDistinctId(request),
      properties: {
        channel: 'stable',
        os: target.os,
        arch: target.arch,
        format: target.format,
        ...attribution(request),
      },
    });
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: target ? target.assetUrl : correctionPickerHref(params),
      'cache-control': 'no-store',
    },
  });
}
