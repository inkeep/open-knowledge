import type { PostHog } from 'posthog-js/dist/module.no-external';
import { previewTelemetry } from '@/telemetry-debug';
import { withoutPagePaths } from './analytics-event';
import { pathOnThisComputer } from './this-computer-paths';

const projectToken = import.meta.env.VITE_POSTHOG_PROJECT_TOKEN?.trim();
const apiHost = import.meta.env.VITE_POSTHOG_HOST?.trim();
export const posthogConfigured = Boolean(projectToken);

// precedent #project-scope-as-one-unit app-wide: one PostHog client per page, owned by the signed-in account, not a project
let initializedPostHog: PostHog | undefined;
// precedent #project-scope-as-one-unit app-wide: the SDK download is shared by every project
let posthogImport: Promise<typeof import('posthog-js/dist/module.no-external')> | undefined;
// precedent #project-scope-as-one-unit app-wide: the verified account outlives project switches
let signedInAccountId: string | null = null;
// precedent #project-scope-as-one-unit app-wide: this window's pause, which other windows sharing the consent store never see
let capturePaused = false;

function captureHeld(): boolean {
  return capturePaused || pathOnThisComputer(window.location.pathname);
}

export function setPostHogCapturePaused(paused: boolean): void {
  capturePaused = paused;
  if (!paused && initializedPostHog) startAccountCapture(initializedPostHog);
}

function startAccountCapture(posthog: Pick<PostHog, 'identify' | 'opt_in_capturing'>): void {
  if (signedInAccountId === null || captureHeld()) return;
  posthog.identify(signedInAccountId);
  posthog.opt_in_capturing({ captureEventName: false });
}

export async function setPostHogAccount(accountId: string | null): Promise<void> {
  if (!projectToken) return;
  if (accountId === signedInAccountId && (accountId === null || initializedPostHog)) return;
  signedInAccountId = null;
  if (initializedPostHog) {
    initializedPostHog.opt_out_capturing();
    initializedPostHog.reset();
  }
  signedInAccountId = accountId;
  if (accountId === null) return;
  if (initializedPostHog) {
    startAccountCapture(initializedPostHog);
    return;
  }
  let imported: typeof import('posthog-js/dist/module.no-external');
  try {
    posthogImport ??= import('posthog-js/dist/module.no-external');
    imported = await posthogImport;
  } catch (error) {
    posthogImport = undefined;
    if (signedInAccountId === accountId) signedInAccountId = null;
    console.warn('[posthog] The analytics SDK could not be loaded', error);
    return;
  }
  if (signedInAccountId !== accountId || captureHeld()) return;
  if (initializedPostHog) return;
  const posthog = imported.default;
  posthog.init(projectToken, {
    defaults: '2026-08-30',
    ...(apiHost && { api_host: apiHost }),
    opt_out_capturing_by_default: true,
    opt_out_persistence_by_default: true,
    disable_session_recording: true,
    disable_external_dependency_loading: true,
    advanced_disable_flags: true,
    save_campaign_params: false,
    save_referrer: false,
    mask_all_text: true,
    mask_all_element_attributes: true,
    before_send: (event) =>
      !captureHeld() &&
      signedInAccountId !== null &&
      event.properties.distinct_id === signedInAccountId
        ? previewTelemetry('posthog', withoutPagePaths(event, window.location.origin))
        : null,
    loaded: (client) => {
      client.reset();
      startAccountCapture(client);
    },
  });
  initializedPostHog = posthog;
}
