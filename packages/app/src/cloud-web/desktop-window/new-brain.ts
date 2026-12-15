import {
  CreateBrainError,
  type InsideBrain,
  type NewLocalBrainInput,
} from '@/components/CreateBrainDialog';
import type { ShellRouter } from '../router';
import { brainOpenFailureMessage } from './brain-open-failure-copy';
import { classifyCloudBrain } from './brain-route';
import { goToBrain } from './go-to-brain';
import { goToThisComputerHome, switchToLocalBrain } from './local-brain-navigation';
import { localBrainsBridge, newWaiterId } from './window-bridge';

export function createBrainInWindow(router: ShellRouter, input: NewLocalBrainInput): Promise<void> {
  const localBrains = localBrainsBridge();
  const waiterId = newWaiterId();
  return new Promise<void>((resolve, reject) => {
    let went = false;
    const goTo = (brainId: string) => {
      if (went) return;
      went = true;
      resolve();
      void switchToLocalBrain(router, { brainId, focus: 'heading' });
    };
    const stopEvents = localBrains.onOpenEvent((event) => {
      if (event.waiterId !== waiterId || event.kind !== 'identified') return;
      void localBrains.leave({ waiterId });
      goTo(event.brainId);
    });
    localBrains
      .create({
        waiterId,
        parent: input.parent,
        name: input.name,
        initialName: input.initialName,
        editors: [...input.editors],
      })
      .then(
        (answer) => {
          stopEvents();
          switch (answer.kind) {
            case 'ready':
              goTo(answer.brainId);
              return;
            case 'create-failed':
              reject(
                new CreateBrainError({
                  kind: 'refused',
                  reason: answer.reason,
                  message: answer.message,
                }),
              );
              return;
            case 'failed':
              if (!went)
                reject(
                  new CreateBrainError({
                    kind: 'not-opened',
                    message: brainOpenFailureMessage(answer.failure),
                  }),
                );
              return;
            case 'stopped-waiting':
              resolve();
              return;
          }
        },
        (error: unknown) => {
          stopEvents();
          if (!went) reject(error);
        },
      );
  });
}

export async function openBrainInside(router: ShellRouter, inside: InsideBrain): Promise<void> {
  const { brain, folder } = inside;
  if (brain.host === 'cloud' && (await classifyCloudBrain(brain)).kind === 'signed-out') {
    await goToThisComputerHome(router, { kind: 'folder-needs-sign-in', folder, brain });
    return;
  }
  await goToBrain(router, brain, { focus: 'heading' });
}
