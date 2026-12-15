import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { cleanup, waitFor } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { expect, vi } from 'vitest';
import { createShellRouter } from '@/cloud-web/router';
import { resetWatchedCreationsForTests } from '@/components/launcher/creation-watch';
import { stopPendingBrainFollowersForTests } from '@/components/launcher/pending-brain-follower';
import { stopCreationFollowersForTests } from '@/components/launcher/web-launcher-data';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { resetPendingBrainsForTests } from '@/lib/pending-brain-record';
import { toast } from '@/lib/toast';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { resetBrainSwitchForTests } from './brain-switch';
import type { ShellWindowKind } from './router-context';
import { installShellClients, resetShellAccountExitForTests } from './shell-data';
import { resetTopBarJoinForTests } from './top-bar-join';
import { resetReopeningBrainsForTests } from './use-reopening-brains';

export type UnroutedAnswer = (url: URL, init: RequestInit) => Promise<Response> | undefined;

let installed: SettingsApiFake | undefined;
let cloudWebMark: HTMLMetaElement | undefined;

export function markPageAsCloudWeb(): HTMLMetaElement {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.prepend(meta);
  return meta;
}

export function prepareCloudWebPage(): void {
  cloudWebMark ??= markPageAsCloudWeb();
  installShellClients();
}

export function renderCloudWebAt(
  path: string,
  { themeProvider, ...options }: SettingsApiOptions & { readonly themeProvider?: boolean },
  unrouted?: UnroutedAnswer,
  prepare?: (fake: SettingsApiFake) => void,
  shell: { readonly windowKind?: ShellWindowKind } = {},
) {
  cloudWebMark ??= markPageAsCloudWeb();
  const notifications = installNotificationsApi();
  if (unrouted !== undefined) {
    const network = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        return unrouted(url, init) ?? network(input, init);
      }),
    );
  }
  const fake = installSettingsApi(options);
  installed = fake;
  prepare?.(fake);
  const router = createShellRouter({
    clients: clients(),
    history: createMemoryHistory({ initialEntries: [path] }),
    windowKind: shell.windowKind,
  });
  const page = (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>
  );
  renderWithI18n(
    themeProvider ? (
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="ok-theme-v1">
        {page}
      </ThemeProvider>
    ) : (
      page
    ),
  );
  const shownAt = (pathname: string) =>
    waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe(pathname));
  return { router, fake, notifications, shownAt };
}

export function cleanupCloudWeb(): void {
  cleanup();
  toast.clearAll();
  stopCreationFollowersForTests();
  stopPendingBrainFollowersForTests();
  localStorage.clear();
  resetPendingBrainsForTests();
  resetWatchedCreationsForTests();
  switchBrainScope({ brainPath: null });
  resetBrainSwitchForTests();
  resetShellAccountExitForTests();
  resetReopeningBrainsForTests();
  resetTopBarJoinForTests();
  queryClient.clear();
  const fake = installed;
  installed = undefined;
  try {
    fake?.uninstall();
  } finally {
    cloudWebMark?.remove();
    cloudWebMark = undefined;
    vi.unstubAllGlobals();
  }
}
