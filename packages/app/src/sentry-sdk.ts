import * as Sentry from '@sentry/react';
import type { RootOptions } from 'react-dom/client';
import { isExpectedDocumentRefusal } from './editor/document-refusals';
import { isChunkLoadError } from './lib/chunk-load-error';
import { scrubBreadcrumb, scrubEvent } from './sentry-scrub';
import { previewTelemetry } from './telemetry-debug';

const tracesSampleRate = Number(import.meta.env.VITE_SENTRY_TRACES_SAMPLE_RATE?.trim() || '0.1');

// precedent #project-scope-as-one-unit app-wide: follows the signed-in account, which outlives project switches
let reportingEnabled = false;

export function setReportingEnabled(enabled: boolean): void {
  reportingEnabled = enabled;
}

function afterLoad(run: () => void): void {
  if (document.readyState === 'complete') setTimeout(run);
  else window.addEventListener('load', () => setTimeout(run), { once: true });
}

const client = Sentry.init({
  dsn: import.meta.env.VITE_SENTRY_DSN?.trim(),
  environment: import.meta.env.VITE_SENTRY_ENVIRONMENT,
  release: import.meta.env.VITE_SENTRY_RELEASE,
  initialScope: { tags: { service: 'web' } },
  tracesSampleRate,
  tracePropagationTargets: [],
  traceLifecycle: 'static',
  ignoreSpans: [{ op: /^resource\.(?!(?:script|link|css)$)/ }],
  beforeSend: (event, hint) => (reportingEnabled ? scrubEvent(event, hint) : null),
  beforeBreadcrumb: (breadcrumb, hint) =>
    reportingEnabled ? scrubBreadcrumb(breadcrumb, hint) : null,
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: { request: { allow: ['user-agent'] }, response: false },
    httpBodies: [],
    urlQueryParams: false,
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
  },
});
Sentry.addEventProcessor((event) => {
  if (event.type !== 'transaction') return event;
  return reportingEnabled ? scrubEvent(event) : null;
});
if (import.meta.env.DEV) {
  client?.on('beforeEnvelope', ([, items]) => {
    for (const [{ type }, payload] of items) {
      if (type === 'event' || type === 'transaction') previewTelemetry('sentry', payload);
    }
  });
}
if (tracesSampleRate > 0) {
  afterLoad(() => {
    void import('./sentry-page-load').then(
      ({ tracePageLoad }) => {
        try {
          tracePageLoad();
        } catch (error) {
          Sentry.captureException(error);
        }
      },
      (error: unknown) => console.warn('[sentry] Page-load tracing could not load', error),
    );
  });
}

const reportCaughtError = Sentry.reactErrorHandler((error) => console.error(error));

function isAssetLoadFailure(error: unknown): boolean {
  if (!isChunkLoadError(error)) return false;
  const prototype: unknown = Object.getPrototypeOf(error);
  return prototype === Error.prototype || prototype === TypeError.prototype;
}

export const reactErrorHandlers = {
  onCaughtError: (error, errorInfo) => {
    if (isExpectedDocumentRefusal(error)) console.error(error);
    else if (isAssetLoadFailure(error)) {
      Sentry.withScope((scope) => {
        scope.setFingerprint(['chunk-load-error']);
        scope.setTag('failure', 'chunk-load');
        reportCaughtError(error, errorInfo);
      });
    } else reportCaughtError(error, errorInfo);
  },
  onUncaughtError: Sentry.reactErrorHandler((error) => reportError(error)),
  onRecoverableError: Sentry.reactErrorHandler((error) => reportError(error)),
} satisfies RootOptions;
