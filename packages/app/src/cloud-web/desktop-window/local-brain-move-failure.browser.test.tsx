import type { BrainOpenAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { pickerBridge, READY_PREVIEW } from '@/components/cloud/convert-destination.test-helper';
import { LazyAddToCloudDialog } from '@/components/cloud/LazyAddToCloudDialog';
import { getShownBrain } from '@/lib/brain-scope';
import type { CloudConvertStatus } from '@/lib/desktop-bridge-types';
import type { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';
import { localBrain } from '../this-mac-home.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';

const DESTINATION = 'https://cloud.example/brains/22222222-2222-4222-8222-222222222222';
const REFUSAL: BrainOpenAnswer = {
  kind: 'failed',
  failure: { kind: 'moved-to-cloud', conversion: { state: 'converting', projectUrl: DESTINATION } },
};

beforeAll(async () => {
  await LazyAddToCloudDialog.preload();
});

afterEach(cleanup);

type MoveEnding = Pick<CloudConvertStatus, 'stage' | 'problem' | 'message'>;

const ANOTHER_IMPORT: MoveEnding = {
  stage: 'failed',
  problem: 'unexpected',
  message: 'Another import attempt is in progress.',
};

async function sourceWindow(ending: MoveEnding = ANOTHER_IMPORT) {
  const source = localBrain(crypto.randomUUID(), READY_PREVIEW.projectName, {
    folder: READY_PREVIEW.folder,
  });
  const sourcePath = `/this-device/${source.id}/`;
  const collabOpened = Promise.withResolvers<FakeCollabSocket>();
  const brain = {
    WebSocket: brainDocumentSocket('Source note', (socket) => {
      if (new URL(socket.url).pathname === '/collab') collabOpened.resolve(socket);
    }),
  };
  serveBrainToThePage(brain);
  const attemptId = crypto.randomUUID();
  let status: CloudConvertStatus | null = null;
  let uploading: CloudConvertStatus = {
    attemptId,
    stage: 'uploading',
    problem: null,
    message: null,
    progress: null,
    planLimit: null,
    projectUrl: DESTINATION,
    canStop: true,
    waiting: [],
  };
  const fail = () => {
    status = { ...uploading, ...ending, canStop: false };
  };
  const convertStatus = vi.fn(async () => status);
  const open = vi
    .fn<() => BrainOpenAnswer>()
    .mockReturnValueOnce({ kind: 'ready', origin: BRAIN_SERVER })
    .mockImplementation(() => {
      fail();
      return REFUSAL;
    });
  const shell = await openDesktopWindow({
    windowKind: 'main',
    startAddress: sourcePath,
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('brains.list', () => ({ items: [source], nextCursor: null }));
      for (const operation of ['me.invitations.list', 'me.joinableWorkspaces.list'] as const) {
        endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
      }
    },
    answers: { open, recentBrains: () => [] },
    beforeStart() {
      const desktop = window.okDesktop;
      if (!desktop) throw new Error('Expected an installed window bridge');
      Object.assign(desktop.config, { mcpLauncher: 'cloud' });
      Object.assign(desktop.cloud, pickerBridge(READY_PREVIEW.workspaces).cloud, {
        convertStatus,
        convertStart: async () => {
          status = uploading;
          return { ok: true, attemptId };
        },
      });
    },
  });
  await shell.shownAt(sourcePath);
  await expect.element(page.getByTestId('local-project-chip')).toBeVisible();
  return {
    async startMove() {
      await page.getByTestId('local-project-chip').click();
      await page.getByTestId('local-project-start-sync').click();
      await expect.element(page.getByTestId('add-to-cloud-review-button')).toBeEnabled();
      await page.getByTestId('add-to-cloud-review-button').click();
      await page.getByRole('button', { name: 'Move to cloud', exact: true }).click();
      await expect.element(page.getByRole('button', { name: 'Stop setup' })).toBeEnabled();
    },
    async retryFromAnotherWindow() {
      status = { ...uploading, stage: 'failed', problem: 'local-busy', canStop: false };
      await expect.element(page.getByTestId('add-to-cloud-failed')).toBeVisible();
      uploading = { ...uploading, attemptId: crypto.randomUUID() };
      status = uploading;
    },
    async refuseReopen() {
      const connection = await collabOpened.promise;
      await act(async () => connection.closeFromServer(1006, ''));
      await expect
        .element(page.getByText('This brain is moving to the cloud', { exact: true }))
        .toBeInTheDocument();
      expect(shell.bridge.requests.open.map((request) => request.brainId)).toEqual([
        source.id,
        source.id,
      ]);
      expect(getShownBrain()).toBeNull();
      expect(shell.router.state.resolvedLocation?.pathname).toBe(sourcePath);
    },
    async goHome() {
      await page.getByTestId('add-to-cloud-hide').click();
      fail();
      shell.bridge.sendTarget({ kind: 'home', place: { host: 'device' } });
      await shell.shownAt('/this-device/');
    },
    async settleStatusReads() {
      await act(async () => {
        await Promise.all(convertStatus.mock.results.map((result) => result.value));
      });
    },
  };
}

test('shows the failure reason and retry action when the move has already failed as the local brain leaves the window', async () => {
  const source = await sourceWindow();
  await source.startMove();
  await source.refuseReopen();
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain("Setup didn't finish");
  expect(dialog.textContent).toContain('Another import attempt is in progress.');
  expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeEnabled();
  expect(within(dialog).getByTestId('add-to-cloud-close')).toBeEnabled();
});

test('the source window keeps its moving page when its first arrival read finds a sealed move that needs attention', async () => {
  const source = await sourceWindow({
    stage: 'needs-attention',
    problem: 'local-busy',
    message: 'The brain folder is locked by another process.',
  });
  await source.startMove();
  await source.refuseReopen();
  await source.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
  await page.getByRole('button', { name: 'Go to Home' }).click();
  await expect.poll(() => location.pathname).toBe('/this-device/');
});

test('going Home from the source leaves Home usable when the same move has failed', async () => {
  const source = await sourceWindow();
  await source.startMove();
  await source.goHome();
  await source.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('going Home from the source leaves Home usable when the same move stops after the cloud brain is sealed', async () => {
  const source = await sourceWindow({
    stage: 'needs-attention',
    problem: 'local-busy',
    message: 'The brain folder is locked by another process.',
  });
  await source.startMove();
  await source.goHome();
  await source.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a second window on the source can use the refused-open page when the move it did not start fails', async () => {
  const other = await sourceWindow();
  await other.refuseReopen();
  await other.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
  await page.getByRole('button', { name: 'Go to Home' }).click();
  await expect.poll(() => location.pathname).toBe('/this-device/');
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('the window that started an earlier move stays on the refused-open page when another window retries the same destination', async () => {
  const source = await sourceWindow();
  await source.startMove();
  await source.retryFromAnotherWindow();
  await source.refuseReopen();
  await source.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
  await page.getByRole('button', { name: 'Go to Home' }).click();
  await expect.poll(() => location.pathname).toBe('/this-device/');
});
