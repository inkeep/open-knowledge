import {
  LocalBrainsRequestSchema,
  type LocalBrainsResult,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { IpcMainInvokeEvent } from 'electron';
import type { RequestChannels } from '../../shared/ipc-channels.ts';
import { type ShellWindowRegistry, senderWindow } from '../window-states/registry.ts';
import type { BrainDeletion } from './brain-deletion.ts';
import type { BrainOpener } from './brain-opener.ts';

const CHANNEL = 'ok:local-brains:dispatch';

export interface LocalBrainsDispatchDeps {
  readonly registry: Pick<ShellWindowRegistry, 'windowOf'>;
  readonly opener: BrainOpener;
  readonly deleteBrain: BrainDeletion;
}

export function localBrainsDispatch(
  deps: LocalBrainsDispatchDeps,
): (
  event: IpcMainInvokeEvent,
  ...args: RequestChannels[typeof CHANNEL]['args']
) => Promise<LocalBrainsResult> {
  return async (event, raw) => {
    const window = senderWindow(deps.registry, event, CHANNEL).id;
    const request = LocalBrainsRequestSchema.parse(raw);
    switch (request.kind) {
      case 'open':
        return { kind: 'open', result: await deps.opener.open(window, request) };
      case 'leave':
        deps.opener.end(window, request.waiterId, 'leave');
        return { kind: 'leave', result: null };
      case 'cancel':
        deps.opener.end(window, request.waiterId, 'cancel');
        return { kind: 'cancel', result: null };
      case 'open-folder':
        return { kind: 'open-folder', result: await deps.opener.openFolder(window, request) };
      case 'create-from-folder':
        return {
          kind: 'create-from-folder',
          result: await deps.opener.createFromFolder(window, request),
        };
      case 'create':
        return { kind: 'create', result: await deps.opener.create(window, request) };
      case 'check-create':
        return { kind: 'check-create', result: await deps.opener.checkCreate(request) };
      case 'reveal-folder':
        return {
          kind: 'reveal-folder',
          result: await deps.opener.revealFolder(request.brainId),
        };
      case 'delete':
        return {
          kind: 'delete',
          result: await deps.deleteBrain(window, {
            brainId: request.brainId,
            moveFolderToTrash: request.moveFolderToTrash,
          }),
        };
    }
  };
}
