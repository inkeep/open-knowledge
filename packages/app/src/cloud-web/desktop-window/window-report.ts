import { cloudBrainAddressOf } from '@inkeep/openknowledge-core/cloud-desktop-link';
import {
  type CloudAccountRef,
  type CloudPlaceRef,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { WindowReport, WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { BrainAccessClassification } from '../brain-access';
import type { ShellPlace } from '../shell-place-state';

export type Lookup<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'known'; readonly value: T };

export interface WindowReportFacts {
  readonly place: ShellPlace;
  readonly account: CloudAccountRef | null;
  readonly workspaceId: Lookup<string | null>;
  readonly workspaceName?: string | null;
  readonly brain: Lookup<{ readonly brainId: string; readonly name: string } | null>;
  readonly localBrainName: string | null;
  readonly currentPath?: string;
  readonly presentsBrain: boolean;
  readonly waitsForFile: boolean;
}

export function presentsBrainContent(
  access: BrainAccessClassification | null,
  fileShown: boolean,
): boolean {
  if (access?.kind === 'file') return fileShown;
  return (
    access !== null &&
    access.kind !== 'none' &&
    access.kind !== 'signed-out' &&
    access.kind !== 'unavailable'
  );
}

const OTHER_NOWHERE: WindowView = { kind: 'other', place: null };

function cloudPlace(facts: WindowReportFacts): Lookup<CloudPlaceRef | null> {
  if (facts.account === null) return { kind: 'known', value: null };
  if (facts.workspaceId.kind === 'loading') return facts.workspaceId;
  const workspaceId = facts.workspaceId.value;
  return {
    kind: 'known',
    value: workspaceId === null ? null : { host: 'cloud', account: facts.account, workspaceId },
  };
}

function arrivalWithoutBrain(server: string | null, path = ''): WindowView {
  const waitsForBrain = cloudBrainAddressOf({ server: server ?? '', path });
  return waitsForBrain === undefined
    ? OTHER_NOWHERE
    : { kind: 'other', place: null, waitsForBrain };
}

function fileAddressView(
  place: CloudPlaceRef | null,
  server: string | null,
  brainPath: string | null,
  facts: Pick<WindowReportFacts, 'presentsBrain' | 'waitsForFile'>,
): WindowView {
  const address =
    server === null || brainPath === null
      ? undefined
      : cloudBrainAddressOf({ server, path: brainPath });
  if (address !== undefined && facts.presentsBrain)
    return { kind: 'other', place, showsBrainAt: address };
  if (address !== undefined && facts.waitsForFile)
    return { kind: 'other', place, waitsForBrain: address };
  return { kind: 'other', place };
}

function guestView(facts: WindowReportFacts, place: ShellPlace): WindowView {
  const brainPath = place.kind === 'project' ? place.brainPath : null;
  return fileAddressView(null, facts.account?.server ?? null, brainPath, facts);
}

function viewOf(facts: WindowReportFacts, workspace: CloudPlaceRef | null): Lookup<WindowView> {
  const { place, currentPath } = facts;
  switch (place.kind) {
    case 'this-computer-home':
      return { kind: 'known', value: { kind: 'home', place: { host: 'device' } } };
    case 'local-brain': {
      const brainId = parseDeviceBrainId(place.brainId);
      return {
        kind: 'known',
        value:
          brainId === undefined
            ? OTHER_NOWHERE
            : { kind: 'brain', brain: { host: 'device', brainId }, name: facts.localBrainName },
      };
    }
    case 'home':
      return {
        kind: 'known',
        value:
          workspace === null
            ? OTHER_NOWHERE
            : facts.workspaceName
              ? { kind: 'home', place: workspace, name: facts.workspaceName }
              : { kind: 'home', place: workspace },
      };
    case 'project': {
      if (workspace === null) return { kind: 'known', value: guestView(facts, place) };
      if (facts.brain.kind === 'loading') return facts.brain;
      const brain = facts.brain.value;
      const brainId = brain === null ? undefined : parseCloudBrainId(brain.brainId);
      return {
        kind: 'known',
        value:
          brain === null || brainId === undefined
            ? fileAddressView(workspace, workspace.account.server, place.brainPath, facts)
            : {
                kind: 'brain',
                brain: { ...workspace, brainId },
                name: brain.name,
                path: place.brainPath,
                ...(currentPath === undefined ? {} : { currentPath }),
              },
      };
    }
    case 'workspace-settings':
      return { kind: 'known', value: { kind: 'other', place: workspace, settings: true } };
    case 'cloud-brain-by-identity': {
      const server = place.server === null ? undefined : parseCloudServer(place.server);
      const brainId = place.brainId === null ? undefined : parseCloudBrainId(place.brainId);
      return {
        kind: 'known',
        value:
          server === undefined || brainId === undefined
            ? arrivalWithoutBrain(place.server, place.path)
            : { kind: 'signed-out-cloud-brain', brain: { host: 'cloud', server, brainId } },
      };
    }
    case 'account-settings':
      return { kind: 'known', value: { kind: 'other', place: null, settings: true } };
    case 'frameless':
      return { kind: 'known', value: OTHER_NOWHERE };
  }
}

function showsWorkspace(place: ShellPlace): boolean {
  return place.kind === 'home' || place.kind === 'project' || place.kind === 'workspace-settings';
}

export function windowReportOf(facts: WindowReportFacts): WindowReport | null {
  const workspace = showsWorkspace(facts.place)
    ? cloudPlace(facts)
    : ({ kind: 'known', value: null } as const);
  if (workspace.kind === 'loading') return null;
  const view = viewOf(facts, workspace.value);
  if (view.kind === 'loading') return null;
  return { view: view.value, toasts: workspace.value };
}
