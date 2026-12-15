import { randomUUID } from 'node:crypto';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type {
  BrainCreateAnswer,
  BrainCreateRequest,
  BrainOpenAnswer,
  FolderOpenAnswer,
  FolderOpenRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { Page } from '@playwright/test';

const PICKED_PATH_SEPARATOR = '\x1f';

export type NewBrain = Omit<BrainCreateRequest, 'waiterId'>;

export function pickedFoldersEnv(
  first: string,
  ...later: readonly string[]
): { readonly OK_DESKTOP_TEST_PICKED_PATH: string } {
  return { OK_DESKTOP_TEST_PICKED_PATH: [first, ...later].join(PICKED_PATH_SEPARATOR) };
}

export function openBrainById(page: Page, brainId: DeviceBrainId): Promise<BrainOpenAnswer> {
  return page.evaluate(
    async (request) => {
      const localBrains = window.okDesktop?.localBrains;
      if (localBrains === undefined) throw new Error('This page has no local brains bridge');
      return localBrains.open(request);
    },
    { waiterId: randomUUID(), brainId },
  );
}

type WithoutWaiter<T> = T extends unknown ? Omit<T, 'waiterId'> : never;

function requestFolder(
  page: Page,
  request: WithoutWaiter<FolderOpenRequest>,
): Promise<FolderOpenAnswer> {
  return page.evaluate(
    async (request) => {
      const localBrains = window.okDesktop?.localBrains;
      if (localBrains === undefined) throw new Error('This page has no local brains bridge');
      return localBrains.openFolder(request);
    },
    { waiterId: randomUUID(), ...request },
  );
}

export async function openFolderAsBrain(
  page: Page,
  options: { readonly startAt?: string } = {},
): Promise<FolderOpenAnswer> {
  const picked = await requestFolder(page, options);
  if (picked.kind !== 'selected') return picked;
  return requestFolder(page, { selection: { id: picked.id } });
}

export function createBrain(page: Page, brain: NewBrain): Promise<BrainCreateAnswer> {
  return page.evaluate(
    async (request) => {
      const localBrains = window.okDesktop?.localBrains;
      if (localBrains === undefined) throw new Error('This page has no local brains bridge');
      return localBrains.create(request);
    },
    { waiterId: randomUUID(), ...brain },
  );
}
