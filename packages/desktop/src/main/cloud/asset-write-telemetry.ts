import type { CloudAssetWriteRefusal } from '@inkeep/openknowledge-core/desktop-bridge';
import type { AssetRootKind } from '@inkeep/openknowledge-daemon/bindings';
import { getMeter, getTracer } from '@inkeep/openknowledge-server';

export type WriteToLinkOutcome = 'created' | 'fallback-timeout' | 'refused' | 'deduped';

let refusalCounterCache: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null = null;

function refusalCounter() {
  refusalCounterCache ||= getMeter().createCounter('ok.cloud.asset_write.refusals', {
    description: 'Count of Desktop cloud asset write-call refusals, labeled by reason',
  });
  return refusalCounterCache;
}

export function recordAssetWriteRefusal(reason: CloudAssetWriteRefusal): void {
  refusalCounter().add(1, { 'ok.cloud.asset_write.reason': reason });
}

let stagedCounterCache: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null = null;

function stagedCounter() {
  stagedCounterCache ||= getMeter().createCounter('ok.cloud.asset_write.staged', {
    description:
      'Count of Desktop cloud drops published to disk for the daemon to upload, labeled by root kind',
  });
  return stagedCounterCache;
}

export function recordAssetStaged(root: AssetRootKind): void {
  stagedCounter().add(1, { 'ok.cloud.asset_write.root': root });
}

export function recordWriteToLink(
  startedAtMs: number,
  endedAtMs: number,
  outcome: WriteToLinkOutcome,
): void {
  getTracer()
    .startSpan('desktop.cloud.asset_write.write_to_link', {
      root: true,
      startTime: startedAtMs,
      attributes: { 'ok.cloud.asset_write.link_outcome': outcome },
    })
    .end(endedAtMs);
}
