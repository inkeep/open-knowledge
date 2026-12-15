import type {
  OkAssetOpenAttempt,
  OkAssetOpenRefusalReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type LoneFileLinkOutcome,
  LoneFileLinkRequestSchema,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { RequestChannels } from '../../shared/ipc-channels.ts';
import type {
  AppWindowHandle,
  AppWindowRegistry,
  AppWindowSender,
} from '../app-windows/registry.ts';
import { LINK_OUTCOME_OF_ASSET_REFUSAL, type StatKind } from '../asset-allowlist.ts';
import type { MarkdownFileOpening } from '../landing/app-links.ts';
import { type LoneFileLinkBlockedReason, resolveLoneFileLinkTarget } from './link-target.ts';

const CHANNEL = 'ok:lone-file:open-link';

type RefusedOutcome = Exclude<LoneFileLinkOutcome, 'opened'>;

type LoneFileLinkRefusal =
  | 'not-a-lone-file-window'
  | 'no-note-folder'
  | 'ambiguous'
  | 'unreadable'
  | LoneFileLinkBlockedReason
  | OkAssetOpenRefusalReason
  | Extract<MarkdownFileOpening, { kind: 'not-opened' }>['reason'];

export interface LoneFileLinkRefusalLog {
  readonly event: 'ipc.error';
  readonly channel: typeof CHANNEL;
  readonly reason: LoneFileLinkRefusal;
  readonly handler: 'openLink';
  readonly details?: { readonly errCode: string };
}

export interface LoneFileLinkOpenerDeps<W extends AppWindowHandle> {
  readonly registry: Pick<AppWindowRegistry<W>, 'windowOf'>;
  readonly noteFolderOf: (window: W) => string | undefined;
  readonly platform: NodeJS.Platform;
  readonly openOutside: (noteFolder: string, relativePath: string) => Promise<OkAssetOpenAttempt>;
  readonly openMarkdownFile: (path: string) => Promise<MarkdownFileOpening>;
  readonly log: (fields: LoneFileLinkRefusalLog) => void;
  readonly statKind?: (path: string) => StatKind;
  readonly listFolder?: (folder: string) => readonly string[];
}

export function loneFileLinkOpener<W extends AppWindowHandle>(
  deps: LoneFileLinkOpenerDeps<W>,
): (
  event: AppWindowSender,
  ...args: RequestChannels[typeof CHANNEL]['args']
) => Promise<LoneFileLinkOutcome> {
  const refuse = (
    reason: LoneFileLinkRefusal,
    outcome: RefusedOutcome,
    details?: LoneFileLinkRefusalLog['details'],
  ): RefusedOutcome => {
    deps.log({
      event: 'ipc.error',
      channel: CHANNEL,
      reason,
      handler: 'openLink',
      ...(details === undefined ? {} : { details }),
    });
    return outcome;
  };

  return async (event, raw) => {
    const appWindow = deps.registry.windowOf(event);
    if (appWindow?.kind !== 'lone-file') return refuse('not-a-lone-file-window', 'blocked');
    const noteFolder = deps.noteFolderOf(appWindow.window);
    if (noteFolder === undefined) return refuse('no-note-folder', 'failed');

    const link = LoneFileLinkRequestSchema.parse(raw);
    const target = resolveLoneFileLinkTarget(link, {
      noteFolder,
      platform: deps.platform,
      statKind: deps.statKind,
      listFolder: deps.listFolder,
    });

    switch (target.kind) {
      case 'blocked':
        return refuse(target.reason, 'blocked');
      case 'ambiguous':
      case 'not-found':
        return refuse(target.kind, target.kind);
      case 'unreadable':
        return refuse('unreadable', 'failed', { errCode: target.errCode });
      case 'markdown-file': {
        const opening = await deps.openMarkdownFile(target.path);
        return opening.kind === 'opened' ? 'opened' : refuse(opening.reason, 'failed');
      }
      case 'other-file': {
        const result = await deps.openOutside(noteFolder, target.relativePath);
        return result.ok
          ? 'opened'
          : refuse(result.reason, LINK_OUTCOME_OF_ASSET_REFUSAL[result.reason]);
      }
    }
  };
}
