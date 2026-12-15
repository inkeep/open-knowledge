import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { OkDesktopWindowKind } from '../../shared/bridge-contract.ts';
import type { AppWindowId } from '../app-windows/registry.ts';
import type { DeviceBrainIdentity } from '../brain-opening/brain-opener.ts';
import { cloudBrainOfUrl } from '../url-scheme.ts';
import type { CloudWindowSpec } from './types.ts';

export interface ShownCloudWindowsDeps {
  readonly windowByContents: (
    webContentsId: number,
  ) => { readonly id: AppWindowId; readonly kind: OkDesktopWindowKind } | undefined;
  readonly view: (window: AppWindowId) => WindowView | undefined;
  readonly noteBrain: (window: AppWindowId) => BrainIdentity | undefined;
  readonly showing: (brain: BrainIdentity) => readonly AppWindowId[];
}

export interface ShownCloudBrain {
  readonly brain: Extract<BrainIdentity, { readonly host: 'cloud' }>;
  readonly reportedAccountId: string | null;
  readonly name: string;
}

export function showsUnder(
  shown: Pick<ShownCloudBrain, 'reportedAccountId'>,
  accountId: string,
): boolean {
  return shown.reportedAccountId === null || shown.reportedAccountId === accountId;
}

export function shownCloudBrainUnderSignedInAccount(
  shown: ShownCloudBrain | null,
  accountId: string | null,
): ShownCloudBrain | null {
  return shown !== null && accountId !== null && showsUnder(shown, accountId) ? shown : null;
}

export function cloudWindowSpecFor(shown: ShownCloudBrain): CloudWindowSpec {
  return {
    origin: shown.brain.server,
    projectId: shown.brain.brainId,
    projectUrl: cloudBrainBaseUrl(shown.brain.server, shown.brain.brainId),
    projectName: shown.name,
  };
}

export type WindowShownBrain =
  | { readonly host: 'cloud'; readonly cloud: ShownCloudBrain }
  | { readonly host: 'device'; readonly brain: DeviceBrainIdentity };

export interface ShownCloudWindows {
  shown(webContentsId: number | undefined): WindowShownBrain | null;
  brain(webContentsId: number | undefined): ShownCloudBrain | null;
  spec(webContentsId: number | undefined): CloudWindowSpec | null;
  showing(brainUrl: string): readonly AppWindowId[];
}

export function createShownCloudWindows(deps: ShownCloudWindowsDeps): ShownCloudWindows {
  const shown = (webContentsId: number | undefined): WindowShownBrain | null => {
    if (webContentsId === undefined) return null;
    const window = deps.windowByContents(webContentsId);
    switch (window?.kind) {
      case 'main': {
        const view = deps.view(window.id);
        if (view?.kind !== 'brain') return null;
        if (view.brain.host === 'device')
          return { host: 'device', brain: { host: 'device', brainId: view.brain.brainId } };
        const { account, brainId } = view.brain;
        return {
          host: 'cloud',
          cloud: {
            brain: { host: 'cloud', server: account.server, brainId },
            reportedAccountId: account.accountId,
            name: view.name ?? '',
          },
        };
      }
      case 'note': {
        const noteBrain = deps.noteBrain(window.id);
        if (noteBrain === undefined) return null;
        return noteBrain.host === 'cloud'
          ? { host: 'cloud', cloud: { brain: noteBrain, reportedAccountId: null, name: '' } }
          : { host: 'device', brain: noteBrain };
      }
      default:
        return null;
    }
  };
  const brain = (webContentsId: number | undefined): ShownCloudBrain | null => {
    const current = shown(webContentsId);
    return current?.host === 'cloud' ? current.cloud : null;
  };
  return {
    shown,
    brain,
    spec(webContentsId) {
      const shown = brain(webContentsId);
      return shown === null ? null : cloudWindowSpecFor(shown);
    },
    showing(brainUrl) {
      const brain = cloudBrainOfUrl(brainUrl);
      return brain === null ? [] : deps.showing(brain);
    },
  };
}
