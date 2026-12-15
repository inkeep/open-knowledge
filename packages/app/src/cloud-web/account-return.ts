import { type RegisteredRouter, type RouteIds, useRouterState } from '@tanstack/react-router';
import { z } from 'zod';

export const ACCOUNT_PAGE_PATH = '/~/account';
export const ACCOUNT_PROFILE_PATH = '/~/account/profile';
export const ACCOUNT_AGENT_CONNECTIONS_PATH = '/~/account/agent-connections';
export const ACCOUNT_WORKSPACES_PATH = '/~/account/workspaces';
export const ACCOUNT_DIAGNOSTICS_PATH = '/~/account/diagnostics';

export const ACCOUNT_BACKGROUND_PROCESS_PATH = '/~/account/background-process';
export const ACCOUNT_LOCAL_DIAGNOSTICS_PATH = '/~/account/local-diagnostics';
export const ACCOUNT_SPELLING_PATH = '/~/account/spelling';
export const ACCOUNT_ABOUT_PATH = '/~/account/about';
export const ACCOUNT_PLUGINS_PATH = '/~/account/plugins';
export const ACCOUNT_HOTKEYS_PATH = '/~/account/hotkeys';

export type AccountPagePath =
  | typeof ACCOUNT_LOCAL_DIAGNOSTICS_PATH
  | typeof ACCOUNT_SPELLING_PATH
  | typeof ACCOUNT_ABOUT_PATH
  | typeof ACCOUNT_PLUGINS_PATH
  | typeof ACCOUNT_BACKGROUND_PROCESS_PATH
  | typeof ACCOUNT_HOTKEYS_PATH
  | typeof ACCOUNT_PAGE_PATH
  | typeof ACCOUNT_PROFILE_PATH
  | typeof ACCOUNT_AGENT_CONNECTIONS_PATH
  | typeof ACCOUNT_WORKSPACES_PATH
  | typeof ACCOUNT_DIAGNOSTICS_PATH;

type AccountRouteId = RouteIds<RegisteredRouter['routeTree']>;

export const ACCOUNT_PAGE_ROUTES = {
  [ACCOUNT_BACKGROUND_PROCESS_PATH]: '/~/account_/background-process',
  [ACCOUNT_LOCAL_DIAGNOSTICS_PATH]: '/~/account_/local-diagnostics',
  [ACCOUNT_SPELLING_PATH]: '/~/account_/spelling',
  [ACCOUNT_ABOUT_PATH]: '/~/account_/about',
  [ACCOUNT_PLUGINS_PATH]: '/~/account_/plugins',
  [ACCOUNT_HOTKEYS_PATH]: '/~/account_/hotkeys',
  [ACCOUNT_PAGE_PATH]: '/~/account',
  [ACCOUNT_PROFILE_PATH]: '/~/account_/profile',
  [ACCOUNT_AGENT_CONNECTIONS_PATH]: '/~/account_/agent-connections',
  [ACCOUNT_WORKSPACES_PATH]: '/~/account_/workspaces',
  [ACCOUNT_DIAGNOSTICS_PATH]: '/~/account_/diagnostics',
} as const satisfies Record<AccountPagePath, AccountRouteId>;

export function isAccountPageRoute(routeId: AccountRouteId): boolean {
  return Object.values(ACCOUNT_PAGE_ROUTES).some((candidate) => candidate === routeId);
}

const AccountReturnSchema = z.object({
  workspace: z.string().min(1),
  workspaceName: z.string().optional(),
  project: z.string().min(1).optional(),
  projectName: z.string().optional(),
});

export type AccountReturn = z.output<typeof AccountReturnSchema>;

export function accountReturnState(origin: AccountReturn | null | undefined): {
  readonly accountReturn?: AccountReturn;
} {
  return origin === null || origin === undefined ? {} : { accountReturn: origin };
}

declare module '@tanstack/react-router' {
  interface HistoryState {
    readonly accountReturn?: AccountReturn;
  }
}

interface AccountOrigin {
  readonly workspaceAlias: string | null;
  readonly workspaceName: string | null;
  readonly brainAlias: string | null;
  readonly brainName: string | null;
}

export function accountReturnFrom(origin: AccountOrigin): AccountReturn | undefined {
  if (origin.workspaceAlias === null) return undefined;
  const workspace: AccountReturn = {
    workspace: origin.workspaceAlias,
    ...(origin.workspaceName === null ? {} : { workspaceName: origin.workspaceName }),
  };
  if (origin.brainAlias === null) return workspace;
  return {
    ...workspace,
    project: origin.brainAlias,
    ...(origin.brainName === null ? {} : { projectName: origin.brainName }),
  };
}

export function useAccountReturn(origin?: AccountOrigin): AccountReturn | null {
  const carried = useRouterState({
    select: (state) => {
      const accountMatch = state.matches.find((match) => isAccountPageRoute(match.routeId));
      const leavingAccount =
        accountMatch !== undefined && state.location.pathname !== accountMatch.pathname;
      const location = leavingAccount ? state.resolvedLocation : state.location;
      return location?.state.accountReturn;
    },
  });
  const parsed = AccountReturnSchema.safeParse(carried);
  if (parsed.success) return parsed.data;
  return origin === undefined ? null : (accountReturnFrom(origin) ?? null);
}
