import type { BrainIdentity, BrainRef } from '@inkeep/openknowledge-core/names';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import type { OkDesktopWindowKind } from '../../../shared/bridge-contract.ts';
import type { AppWindowId } from '../../app-windows/registry.ts';
import { type AppLink, cloudBrainOfUrl } from '../../url-scheme.ts';
import type { DesktopConvertInput } from './desktop-convert.ts';

const CLOSE_GRACE_MS = 3_000;

export interface ClosableWindow {
  close(): void;
  destroy(): void;
  isDestroyed(): boolean;
  once(event: 'closed', listener: () => void): unknown;
}

interface MoveWindow<W extends ClosableWindow> {
  readonly id: AppWindowId;
  readonly kind: OkDesktopWindowKind;
  readonly window: W;
}

export interface MoveWindowsDeps<W extends ClosableWindow> {
  readonly windowByContents: (webContentsId: number) => MoveWindow<W> | undefined;
  readonly shownBrainFolder: (
    id: AppWindowId,
  ) => { readonly brain: BrainRef; readonly folder: string | null } | null;
  readonly brainFolder: (brain: BrainIdentity) => string | null;
  readonly recentBrains: () => readonly { readonly brain: BrainIdentity }[];
  readonly land: (target: WindowTarget) => void;
  readonly landIn: (window: AppWindowId, target: WindowTarget) => void;
  readonly routeLink: (link: AppLink) => void;
  readonly forgetBrain: (brain: BrainIdentity) => void;
}

export type MoveWindows = Pick<
  DesktopConvertInput,
  'localWindow' | 'openCloudBrain' | 'closeWindow' | 'openLocalBrain' | 'forgetLocalRecent'
>;

function closeWithin<W extends ClosableWindow>(window: W): Promise<void> {
  if (window.isDestroyed()) return Promise.resolve();
  return new Promise((closed) => {
    const timer = setTimeout(() => {
      if (!window.isDestroyed()) window.destroy();
      closed();
    }, CLOSE_GRACE_MS);
    window.once('closed', () => {
      clearTimeout(timer);
      closed();
    });
    window.close();
  });
}

export function createMoveWindows<W extends ClosableWindow>(deps: MoveWindowsDeps<W>): MoveWindows {
  return {
    localWindow: (webContentsId) => {
      const entry = deps.windowByContents(webContentsId);
      if (entry?.kind !== 'main') return null;
      const shown = deps.shownBrainFolder(entry.id);
      return shown?.brain.host === 'device' && shown.folder !== null
        ? { projectPath: shown.folder, brainId: shown.brain.brainId }
        : null;
    },
    openCloudBrain: async (brainUrl, movingWebContentsId) => {
      const brain = cloudBrainOfUrl(brainUrl);
      if (brain === null) {
        return { ok: false, reason: 'invalid-link', message: 'That is not a cloud brain link.' };
      }
      const target: WindowTarget = { kind: 'brain', brain };
      const moving = deps.windowByContents(movingWebContentsId);
      if (moving !== undefined) deps.landIn(moving.id, target);
      else deps.land(target);
      return { ok: true, projectUrl: brainUrl };
    },
    closeWindow: (webContentsId) => {
      const entry = deps.windowByContents(webContentsId);
      return entry === undefined ? Promise.resolve() : closeWithin(entry.window);
    },
    openLocalBrain: async (brainPath, origin) => {
      if (origin !== undefined) {
        const moving = deps.windowByContents(origin.windowId);
        if (moving !== undefined && !moving.window.isDestroyed()) {
          deps.landIn(moving.id, {
            kind: 'brain',
            brain: { host: 'device', brainId: origin.brainId },
            reopenAfterMove: true,
          });
          return;
        }
      }
      deps.routeLink({ kind: 'folder', folder: brainPath });
    },
    forgetLocalRecent: (brainPath) => {
      for (const { brain } of deps.recentBrains()) {
        if (brain.host === 'device' && deps.brainFolder(brain) === brainPath) {
          deps.forgetBrain(brain);
        }
      }
    },
  };
}
