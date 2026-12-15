import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';
import {
  createBrowserHistory,
  createRouter,
  type HistoryLocation,
  type RouterHistory,
} from '@tanstack/react-router';
import { openBrainRootByOneForm } from '@/cloud-web/brain-entry';
import type { Clients } from '@/lib/data/clients/clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { routeTree } from '@/routeTree.gen';
import type { ShellWindowKind } from './router-context';

export interface ShellRouterInputs {
  readonly clients: Clients;
  readonly history: RouterHistory;
  readonly windowKind?: ShellWindowKind;
}

export function createShellRouter({ clients, history, windowKind }: ShellRouterInputs) {
  return createRouter({
    routeTree,
    context: windowKind === undefined ? { clients } : { clients, windowKind },
    history: withoutArrivalHashScroll(history),
    trailingSlash: 'preserve',
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
  });
}

function withoutArrivalHashScroll(history: RouterHistory): RouterHistory {
  const quieted = new WeakMap<HistoryLocation, HistoryLocation>();
  return new Proxy(history, {
    get(target, property, receiver) {
      if (property !== 'location') return Reflect.get(target, property, receiver);
      const location = target.location;
      if (location.state.__hashScrollIntoViewOptions !== undefined) return location;
      let quiet = quieted.get(location);
      if (quiet === undefined) {
        quiet = { ...location, state: { ...location.state, __hashScrollIntoViewOptions: false } };
        quieted.set(location, quiet);
      }
      return quiet;
    },
  });
}

export type ShellRouter = ReturnType<typeof createShellRouter>;

export function createCloudWebRouter(): ShellRouter {
  openBrainRootByOneForm();
  return createShellRouter({ clients: clients(), history: createBrowserHistory() });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ShellRouter;
  }
  interface HistoryState {
    readonly thisMacArrival?: ThisMacArrival;
    readonly switchAttempt?: string;
    readonly brainSettingsOpenedHere?: boolean;
  }
}
