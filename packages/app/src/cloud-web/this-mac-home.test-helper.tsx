import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { CloudBrainIdentitySchema } from '@inkeep/openknowledge-core/names';
import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { onTestFinished, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellDirection } from './ShellDirection';
import { ThisMacHome } from './ThisMacHome';
import type { OpenFolder, RevealBrainFolder, ThisMacHomeInputs } from './this-mac-home-inputs';

export const THIS_MAC_HOME_PATH = '/this-device';

export function thisMacHomeInputs(overrides: Partial<ThisMacHomeInputs> = {}): ThisMacHomeInputs {
  return {
    brains: [],
    personName: null,
    homePath: THIS_MAC_HOME_PATH,
    homeDirectory: '/Users/ana',
    platform: 'darwin',
    arrival: null,
    dismissArrival: vi.fn<() => void>(),
    openBrain: vi.fn<(brainId: string) => void>(),
    openBrainSettings: vi.fn<(brainId: string) => void>(),
    deleteMissingBrain: vi.fn<(brainId: string) => void>(),
    revealBrainFolder: vi.fn<RevealBrainFolder>(async () => 'revealed'),
    openInNewWindow: vi.fn<(brainId: string) => void>(),
    newFileIn: vi.fn<(brainId: string) => void>(),
    askIn: vi.fn<(brainId: string) => void>(),
    newBrain: vi.fn<() => void>(),
    openFolder: vi.fn<OpenFolder>(),
    openFile: vi.fn<() => void>(),
    ...overrides,
  };
}

export const ATLAS_FOLDER = '/Users/ana/Documents/Atlas';

export function folderArrival(
  kind: 'folder-not-a-brain' | 'folder-unreadable',
  folder: string = ATLAS_FOLDER,
): ThisMacArrival {
  return { kind, folder };
}

export const SYNCED_BRAIN = {
  host: 'cloud',
  server: 'https://cloud.example',
  id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  brainId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
} as const;

export function syncedFolderArrival(folder: string = ATLAS_FOLDER): ThisMacArrival {
  return {
    kind: 'folder-needs-sign-in',
    folder,
    brain: CloudBrainIdentitySchema.parse(SYNCED_BRAIN),
  };
}

export function localBrain(
  brainId: string,
  name: string,
  overrides: Partial<LocalListedBrain> = {},
): LocalListedBrain {
  return {
    name,
    description: '',
    lastOpenedAt: null,
    createdAt: null,
    folder: `/Users/ana/Documents/${brainId}`,
    availability: { kind: 'available' },
    ...overrides,
    id: overrides.id ?? brainId,
  };
}

export function renderThisMacHome(initial: ThisMacHomeInputs) {
  onTestFinished(() => {
    toast.clearAll();
  });
  let inputs = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  function RoutedHome() {
    return <ThisMacHome {...useSyncExternalStore(subscribe, () => inputs)} />;
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: RoutedHome }),
    history: createMemoryHistory({ initialEntries: [initial.homePath] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
  });
  const view = renderWithI18n(
    <ShellDirection>
      <TooltipProvider>
        <RouterProvider router={router} />
        <BaseToaster />
      </TooltipProvider>
    </ShellDirection>,
  );
  return {
    ...view,
    router,
    update(next: Partial<ThisMacHomeInputs>) {
      act(() => {
        inputs = { ...inputs, ...next };
        for (const listener of listeners) listener();
      });
    },
  };
}
