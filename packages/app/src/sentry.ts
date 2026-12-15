import type { RootOptions } from 'react-dom/client';

export const sentryConfigured =
  Boolean(import.meta.env.VITE_SENTRY_DSN?.trim()) && window.okDesktop === undefined;

// precedent #project-scope-as-one-unit app-wide: the Sentry SDK is loaded once per page and serves every project
let loadedSentry: typeof import('./sentry-sdk') | undefined;
// precedent #project-scope-as-one-unit app-wide: follows the signed-in account, which outlives project switches
let accountSignedIn = false;

export function setSentrySignedIn(signedIn: boolean): void {
  accountSignedIn = signedIn;
  if (!sentryConfigured) return;
  if (loadedSentry) {
    loadedSentry.setReportingEnabled(signedIn);
    return;
  }
  if (!signedIn) return;
  import('./sentry-sdk').then(
    (sdk) => {
      loadedSentry = sdk;
      sdk.setReportingEnabled(accountSignedIn);
    },
    (error: unknown) => console.warn('[sentry] The error reporting SDK could not be loaded', error),
  );
}

export const sentryRootOptions: RootOptions | undefined = sentryConfigured
  ? {
      onCaughtError: (error, errorInfo) => {
        if (loadedSentry) loadedSentry.reactErrorHandlers.onCaughtError(error, errorInfo);
        else console.error(error);
      },
      onUncaughtError: (error, errorInfo) => {
        if (loadedSentry) loadedSentry.reactErrorHandlers.onUncaughtError(error, errorInfo);
        else reportError(error);
      },
      onRecoverableError: (error, errorInfo) => {
        if (loadedSentry) loadedSentry.reactErrorHandlers.onRecoverableError(error, errorInfo);
        else reportError(error);
      },
    }
  : undefined;
