import { cloudPageRoute } from '@inkeep/openknowledge-core/cloud-page-route';
import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import {
  addIntegration,
  browserTracingIntegration,
  getActiveSpan,
  setMeasurement,
} from '@sentry/react';
import { onFirstContent } from '@/lib/perf/startup-marks';

function hiddenBeforeTracing(): boolean {
  return (
    document.visibilityState === 'hidden' ||
    performance.getEntriesByType('visibility-state').some((entry) => entry.name === 'hidden')
  );
}

function opensPage(hash: string): boolean {
  const route = parseDocRoute(hash);
  return (
    route?.kind === 'doc' ||
    route?.kind === 'artifact' ||
    (route?.kind === 'skills' && route.documentPath !== undefined)
  );
}

function afterBufferedEntries(run: () => void): void {
  requestAnimationFrame(() => setTimeout(run));
}

export function tracePageLoad(): void {
  if (hiddenBeforeTracing()) return;
  const addressesPage = opensPage(location.hash);
  addIntegration(
    browserTracingIntegration({
      instrumentNavigation: false,
      instrumentBfcacheRestore: false,
      traceFetch: false,
      traceXHR: false,
      enableReportPageLoaded: addressesPage,
      beforeStartSpan: (options) => ({ ...options, name: cloudPageRoute(location.pathname) }),
      // WARN: INP spans bypass scrubEvent in sentry-scrub.ts and are named from the interacted element; enabling INP needs a scrub for standalone spans.
      webVitals: { ignore: ['inp'] },
    }),
  );
  const pageLoad = getActiveSpan();
  if (!addressesPage || !pageLoad) return;
  onFirstContent(({ pageListReadyMs, firstContentMs }) => {
    afterBufferedEntries(() => {
      const since = (epochMs: number) => epochMs - performance.timeOrigin;
      setMeasurement('ok.startup.page_list_ready', since(pageListReadyMs), 'millisecond', pageLoad);
      setMeasurement('ok.startup.first_content', since(firstContentMs), 'millisecond', pageLoad);
      pageLoad.end(firstContentMs / 1000);
    });
  });
}
