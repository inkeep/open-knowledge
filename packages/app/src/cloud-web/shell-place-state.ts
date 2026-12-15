import type { RegisteredRouter, RouteIds } from '@tanstack/react-router';
import { brainScopeFromPath } from '@/lib/brain-scope';
import { isAccountPageRoute } from './account-return';
import type { SettingsView } from './settings-sections';
import { shellBrainPath, workspaceHomePath } from './shell-paths';
import {
  CLOUD_PAGE_PATH,
  cloudBrainPath,
  localBrainPath,
  THIS_COMPUTER_HOME_PATH,
} from './this-computer-paths';

export type ShellRouteId = RouteIds<RegisteredRouter['routeTree']>;

export type ShellPlace =
  | { readonly kind: 'frameless' }
  | { readonly kind: 'home'; readonly workspace: string }
  | { readonly kind: 'project'; readonly workspace: string; readonly brainPath: string }
  | { readonly kind: 'account-settings'; readonly pagePath: string }
  | {
      readonly kind: 'workspace-settings';
      readonly workspace: string;
      readonly section: string | null;
    }
  | { readonly kind: 'this-computer-home' }
  | { readonly kind: 'local-brain'; readonly brainId: string; readonly brainPath: string }
  | {
      readonly kind: 'cloud-brain-by-identity';
      readonly brainId: string | null;
      readonly server: string | null;
      readonly path?: string;
      readonly pagePath: string;
    };

export interface ShellRoute {
  readonly workspace: string | null;
  readonly brain: string | null;
  readonly settingsView: SettingsView | null;
  readonly accountPagePath: string | null;
  readonly section: string | null;
  readonly thisComputer?: { readonly brainId: string | null };
  readonly cloudBrain?: {
    readonly brainId: string | null;
    readonly server: string | null;
    readonly path?: string;
  };
}

const SETTINGS_ROUTES: Readonly<Partial<Record<ShellRouteId, SettingsView>>> = {
  '/$workspace/~/settings/$': 'workspace',
};

export function isThisComputerRoute(routeId: ShellRouteId): boolean {
  return (
    routeId === `${THIS_COMPUTER_HOME_PATH}/` || routeId.startsWith(`${THIS_COMPUTER_HOME_PATH}/$`)
  );
}

export function settingsViewOf(routeIds: readonly ShellRouteId[]): SettingsView | null {
  for (const routeId of routeIds) {
    if (isAccountPageRoute(routeId)) return 'account';
    const view = SETTINGS_ROUTES[routeId];
    if (view !== undefined) return view;
  }
  return null;
}

function routeBrainPath(workspace: string | null, brain: string | null): string | null {
  if (workspace === null || brain === null) return null;
  return brainScopeFromPath(`${shellBrainPath(workspace, brain)}/`).brainPath;
}

function thisComputerPlace(brainId: string | null): ShellPlace {
  if (brainId === null) return { kind: 'this-computer-home' };
  return { kind: 'local-brain', brainId, brainPath: localBrainPath(brainId) };
}

export function deriveShellPlace(route: ShellRoute): ShellPlace {
  const { workspace, settingsView, accountPagePath, section } = route;
  if (route.cloudBrain !== undefined)
    return {
      kind: 'cloud-brain-by-identity',
      ...route.cloudBrain,
      pagePath:
        route.cloudBrain.brainId === null
          ? CLOUD_PAGE_PATH
          : cloudBrainPath(route.cloudBrain.brainId),
    };
  if (route.thisComputer !== undefined) return thisComputerPlace(route.thisComputer.brainId);
  const brainPath = routeBrainPath(workspace, route.brain);
  if (settingsView === 'account' && accountPagePath !== null)
    return { kind: 'account-settings', pagePath: accountPagePath };
  if (workspace === null) return { kind: 'frameless' };
  if (settingsView === 'workspace') return { kind: 'workspace-settings', workspace, section };
  if (brainPath !== null) return { kind: 'project', workspace, brainPath };
  return { kind: 'home', workspace };
}

export function shellPlacePagePath(place: ShellPlace): string | null {
  switch (place.kind) {
    case 'frameless':
      return null;
    case 'account-settings':
      return place.pagePath;
    case 'project':
      return place.brainPath;
    case 'home':
    case 'workspace-settings':
      return workspaceHomePath(place.workspace);
    case 'this-computer-home':
      return THIS_COMPUTER_HOME_PATH;
    case 'local-brain':
      return place.brainPath;
    case 'cloud-brain-by-identity':
      return place.pagePath;
    default:
      return assertNeverShellPlace(place);
  }
}

export function shellPlaceBrainPath(place: ShellPlace): string | null {
  switch (place.kind) {
    case 'project':
    case 'local-brain':
      return place.brainPath;
    case 'frameless':
    case 'home':
    case 'account-settings':
    case 'workspace-settings':
    case 'this-computer-home':
    case 'cloud-brain-by-identity':
      return null;
    default:
      return assertNeverShellPlace(place);
  }
}

export function shellPlaceSettingsView(place: ShellPlace): SettingsView | null {
  switch (place.kind) {
    case 'account-settings':
      return 'account';
    case 'workspace-settings':
      return 'workspace';
    case 'frameless':
    case 'home':
    case 'project':
    case 'this-computer-home':
    case 'local-brain':
    case 'cloud-brain-by-identity':
      return null;
    default:
      return assertNeverShellPlace(place);
  }
}

function assertNeverShellPlace(place: never): never {
  throw new Error(`Unhandled shell place: ${JSON.stringify(place)}`);
}
