import { readCloudRelease } from '@inkeep/openknowledge-core/cloud-constants';
import { cloudWebShellBuild } from '@inkeep/openknowledge-core/launcher-shell';
import { msg } from '@lingui/core/macro';
import { BROWSER_RUNTIME_VERSION } from '@/lib/client-version';
import { watchCloudRelease } from '@/lib/cloud-release-watch';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import {
  installStaleTabReloadPrompt,
  watchForSavedWork,
} from '@/lib/install-stale-tab-reload-prompt';
import { getOpenBrainSavedWork, waitForOpenBrainSavedWork } from '@/lib/open-brain-saved-work';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';

const SAVE_BEFORE_RELOAD_TIMEOUT_MS = 10_000;

const RELOAD_NEEDED = msg`OpenKnowledge has been updated, and this tab needs a reload to keep working.`;

export function installCloudStaleBuildPrompt(): void {
  installStaleTabReloadPrompt({
    bridge: window.okDesktop,
    notices: (listener) =>
      watchCloudRelease({
        appVersion: BROWSER_RUNTIME_VERSION,
        loadedBuild: cloudWebShellBuild(document),
        readRelease: (signal) => readCloudRelease(configuredClients().cloudServer, { signal }),
        unreadableAnswers: subscribeUnreadablePublicApiAnswers,
        onReloadNeeded: () => listener({ drifted: true, body: RELOAD_NEEDED }),
      }),
    waitForSavedWork: () => waitForOpenBrainSavedWork(SAVE_BEFORE_RELOAD_TIMEOUT_MS),
    watchForSavedWork: (onSaved) => {
      const brain = getOpenBrainSavedWork();
      if (brain !== null) return watchForSavedWork(brain, onSaved);
      onSaved();
      return () => {};
    },
    documentPathsToOpen: () => getOpenBrainSavedWork()?.documentPathsToOpenForSaving() ?? [],
    unsavedWorkReport: () =>
      getOpenBrainSavedWork()?.unsavedWorkReport() ?? { sources: [], documentPaths: [] },
    reload: () => window.location.reload(),
  });
}
