import type {
  CreateFromFolderAnswer,
  CreateFromFolderRequest,
  FolderOpenAnswer,
  FolderOpenRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { msg, t } from '@lingui/core/macro';
import { renderEntityName } from '@/components/entity-name';
import { queryClient } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import type { ShellRouter } from '../router';
import { showBackgroundProcessMessage } from './background-process-message';
import { classifyCloudBrain } from './brain-route';
import { goToBrain } from './go-to-brain';
import { goToThisComputerHome, switchToLocalBrain } from './local-brain-navigation';
import { localBrainsBridge, newWaiterId } from './window-bridge';

export type OpenFolderDestination =
  | { readonly kind: 'this-computer' }
  | {
      readonly kind: 'workspace';
      readonly workspaceId: string;
      readonly workspaceName: string;
      readonly workspaceKind: 'personal' | 'team';
    };

async function readListedBrainName(brainId: string): Promise<string | undefined> {
  const brains = await queryClient.query({
    ...thisComputerBrainsReadOptions(),
    staleTime: 'static',
  });
  return brains.find((brain) => brain.id === brainId)?.name;
}

async function followFolderAnswer(
  router: ShellRouter,
  answer: Extract<FolderOpenAnswer, { kind: 'brain' | 'ready' | 'needs-sign-in' }>,
): Promise<void> {
  switch (answer.kind) {
    case 'ready':
      await switchToLocalBrain(router, { brainId: answer.brainId, focus: 'heading' });
      return;
    case 'brain': {
      await goToBrain(router, answer.brain, { focus: 'heading' });
      if (!answer.enclosing) return;
      let name: string | undefined;
      if (answer.brain.host === 'device') {
        const page = router.buildLocation({
          to: '/this-device/$brainId/',
          params: { brainId: answer.brain.brainId },
        });
        name = await readListedBrainName(answer.brain.brainId).catch(() => undefined);
        if (!router.state.location.pathname.startsWith(page.pathname)) return;
      } else {
        const arrival = await classifyCloudBrain(answer.brain);
        if (arrival.kind !== 'shown') return;
        const page = router.buildLocation({
          to: '/$workspace/$brain/',
          params: { workspace: arrival.brain.workspace, brain: arrival.brain.brain },
        });
        if (!router.state.location.pathname.startsWith(page.pathname)) return;
        name = arrival.brain.name;
      }
      toast.show({
        title:
          name === undefined
            ? t`Opened the brain that folder is in.`
            : renderLocalizedMessage(
                msg({ message: 'Opened {name}, the brain that folder is in.' }),
                { name: renderEntityName(name) },
              ),
        tone: 'info',
      });
      return;
    }
    case 'needs-sign-in':
      await goToThisComputerHome(router, {
        kind: 'folder-needs-sign-in',
        folder: answer.folder,
        brain: answer.brain,
      });
      return;
  }
}

type WithoutWaiter<T> = T extends unknown ? Omit<T, 'waiterId'> : never;

export async function requestFolderInWindow(
  router: ShellRouter,
  request: WithoutWaiter<FolderOpenRequest>,
  close: () => void,
  dismissed: AbortSignal,
): Promise<FolderOpenAnswer> {
  const localBrains = localBrainsBridge();
  const waiterId = newWaiterId();
  let wentToBrain = false;
  const stopEvents = localBrains.onOpenEvent((event) => {
    if (
      event.waiterId !== waiterId ||
      event.kind !== 'identified' ||
      wentToBrain ||
      dismissed.aborted
    ) {
      return;
    }
    wentToBrain = true;
    close();
    void localBrains.leave({ waiterId });
    void switchToLocalBrain(router, { brainId: event.brainId, focus: 'heading' });
  });
  const stopWaiting = () => void localBrains.cancel({ waiterId });
  dismissed.addEventListener('abort', stopWaiting, { once: true });
  try {
    const answer = await localBrains.openFolder({ ...request, waiterId });
    if (wentToBrain || dismissed.aborted) return { kind: 'stopped-waiting' };
    if (answer.kind === 'failed' && answer.failure.kind === 'background-process-needs-you') {
      close();
      showBackgroundProcessMessage();
    } else if (
      answer.kind === 'brain' ||
      answer.kind === 'ready' ||
      answer.kind === 'needs-sign-in'
    ) {
      close();
      await followFolderAnswer(router, answer);
    }
    return answer;
  } finally {
    dismissed.removeEventListener('abort', stopWaiting);
    stopEvents();
  }
}

export async function createFromFolderInWindow(
  router: ShellRouter,
  request: Omit<CreateFromFolderRequest, 'waiterId'>,
  close: () => void,
): Promise<CreateFromFolderAnswer> {
  const answer = await localBrainsBridge().createFromFolder({
    ...request,
    waiterId: newWaiterId(),
  });
  if (answer.kind === 'failed' && answer.failure.kind === 'background-process-needs-you') {
    close();
    showBackgroundProcessMessage();
  } else if (answer.kind === 'created') {
    close();
    await goToBrain(router, answer.brain, { focus: 'heading' });
  }
  return answer;
}
