import type { OkServerRestartOutcome } from '@inkeep/openknowledge-core/desktop-bridge';
import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { OkDesktopWindowKind } from '../../shared/bridge-contract.ts';
import type { AppWindowId } from './registry.ts';

const NOT_RESTARTED: OkServerRestartOutcome = { ok: false, reason: 'other' };

export interface RestartShownServerDeps<W> {
  readonly restartShownBrain: (
    window: AppWindowId,
    brainPath?: string,
  ) => Promise<OkServerRestartOutcome>;
  readonly noteBrain: (window: AppWindowId) => BrainIdentity | undefined;
  readonly showing: (brain: BrainIdentity) => readonly AppWindowId[];
  readonly restartLoneFile: (window: W) => Promise<OkServerRestartOutcome>;
}

export function restartShownServer<W>(
  deps: RestartShownServerDeps<W>,
  asker: { readonly id: AppWindowId; readonly kind: OkDesktopWindowKind; readonly window: W },
  brainPath?: string,
): Promise<OkServerRestartOutcome> {
  switch (asker.kind) {
    case 'main':
      return deps.restartShownBrain(asker.id, brainPath);
    case 'note': {
      const brain = deps.noteBrain(asker.id);
      const [shownIn] = brain === undefined ? [] : deps.showing(brain);
      return shownIn === undefined
        ? Promise.resolve(NOT_RESTARTED)
        : deps.restartShownBrain(shownIn, brainPath);
    }
    case 'lone-file':
      return deps.restartLoneFile(asker.window);
    default:
      return Promise.resolve(NOT_RESTARTED);
  }
}
