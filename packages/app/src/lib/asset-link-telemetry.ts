import { trace } from '@opentelemetry/api';

const TRACER_NAME = 'openknowledge-app';

export type AssetLinkInsertTarget = 'reserved' | 'local' | 'existing';

export function recordAssetLinkInserted(target: AssetLinkInsertTarget): void {
  try {
    trace
      .getTracer(TRACER_NAME)
      .startSpan('ok.cloud.asset_link.inserted', {
        attributes: { 'ok.cloud.asset_link.target': target },
      })
      .end();
  } catch (err) {
    console.warn(
      '[asset-link-telemetry] span emit failed:',
      err instanceof Error ? err : String(err),
    );
  }
}
