import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Textarea } from '@/components/ui/textarea';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { CONVERT_STATUS_POLL_MS } from '@/lib/cloud-convert';
import type { CloudConvertPreview, CloudConvertStatus } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AddToCloudArrival } from './AddToCloudArrival';
import { LazyAddToCloudDialog } from './LazyAddToCloudDialog';

const ORIGIN = 'https://cloud.example';
const CLOUD_SERVER = parseCloudServer(ORIGIN);
const MOVED_BRAIN = parseCloudBrainId('3f1c2b7a-9d4e-4c61-8a2f-5b6d7e8f9a01');
const OTHER_BRAIN = parseCloudBrainId('7a2e4c19-0b3d-4f58-9c6e-1d2f3a4b5c6d');
const LOCAL_BRAIN = parseDeviceBrainId('9b2d3c4e-5f60-4a7b-8c9d-0e1f2a3b4c5d');

beforeAll(async () => {
  await LazyAddToCloudDialog.preload();
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
});

function arriveAt(brainId: typeof MOVED_BRAIN): void {
  if (CLOUD_SERVER === undefined || brainId === undefined)
    throw new Error('a fixture value was refused');
  act(() => {
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: CLOUD_SERVER, accountId: 'account-a' },
        workspaceId: 'workspace',
        brainId,
      },
      name: 'Team Notes',
    });
  });
}

function showLocalBrain(): void {
  if (LOCAL_BRAIN === undefined) throw new Error('a fixture value was refused');
  act(() => {
    enterBrain({
      brain: { host: 'device', brainId: LOCAL_BRAIN },
      server: 'http://127.0.0.1:54321',
    });
  });
}

function leaveBrain(): void {
  act(() => {
    switchBrainScope({ brainPath: null });
  });
}

function moveInto(brainId: typeof MOVED_BRAIN, stage: CloudConvertStatus['stage']) {
  if (brainId === undefined) throw new Error('a fixture value was refused');
  const status: { current: CloudConvertStatus } = {
    current: {
      attemptId: crypto.randomUUID(),
      stage,
      progress: null,
      problem: null,
      planLimit: null,
      message: null,
      projectUrl: cloudBrainBaseUrl(ORIGIN, brainId),
      canStop: false,
      waiting: [],
    },
  };
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(
        async (): Promise<CloudConvertPreview> => ({
          ok: false,
          reason: 'converting',
        }),
      ),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: status.current.attemptId })),
      convertStatus: vi.fn(async (): Promise<CloudConvertStatus | null> => status.current),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => {}),
    },
  };
  return { bridge, status };
}

async function readsSettled(bridge: ReturnType<typeof moveInto>['bridge']) {
  await act(async () => {
    await Promise.all(bridge.cloud.convertStatus.mock.results.map((result) => result.value));
  });
}

async function statusAnswered(bridge: ReturnType<typeof moveInto>['bridge']) {
  expect(bridge.cloud.convertStatus).toHaveBeenCalled();
  await readsSettled(bridge);
}

function expectNoMoveShown(): void {
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
}

test('a window that reaches the cloud brain its move created after the move finished shows that it is done, not again once closed when its host mounts again, and still shows its next move', async () => {
  const { bridge, status } = moveInto(MOVED_BRAIN, 'ready');
  arriveAt(MOVED_BRAIN);
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);

  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('This brain is now in the cloud');
  await userEvent.click(within(dialog).getByTestId('add-to-cloud-close'));
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  cleanup();
  bridge.cloud.convertStatus.mockClear();
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await statusAnswered(bridge);

  expectNoMoveShown();

  status.current = { ...status.current, attemptId: crypto.randomUUID(), stage: 'uploading' };
  showLocalBrain();
  leaveBrain();

  await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
});

test('a move still running shows again when the window host mounts again before its dialog was closed', async () => {
  const { bridge } = moveInto(MOVED_BRAIN, 'uploading');
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });

  cleanup();
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);

  const dialog = await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  expect(within(dialog).getByTestId('add-to-cloud-stage-uploading').dataset.state).toBe('current');
});

test('a dialog the window opens for a running move starts on that move, not on setup', async () => {
  const { bridge, status } = moveInto(MOVED_BRAIN, 'uploading');
  bridge.cloud.convertStatus
    .mockImplementation(() => new Promise<CloudConvertStatus | null>(() => {}))
    .mockResolvedValueOnce(status.current);
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);

  const dialog = await screen.findByRole('dialog');

  expect(screen.getByRole('dialog', { name: 'Moving this brain to the cloud' })).toBe(dialog);
});

test('a window whose local brain page goes away mid-move keeps showing the move, through the switch to the cloud brain', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { bridge, status } = moveInto(MOVED_BRAIN, 'uploading');
  showLocalBrain();
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await readsSettled(bridge);
  expectNoMoveShown();

  leaveBrain();

  const dialog = await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  expect(within(dialog).getByTestId('add-to-cloud-stage-uploading').dataset.state).toBe('current');
  status.current = { ...status.current, stage: 'connecting' };
  arriveAt(MOVED_BRAIN);
  status.current = { ...status.current, stage: 'ready' };
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));

  await waitFor(() => {
    expect(dialog.textContent).toContain('This brain is now in the cloud');
  });
  expect(dialog.isConnected).toBe(true);
});

test('a window that lands on any other cloud brain shows no move', async () => {
  const { bridge } = moveInto(MOVED_BRAIN, 'ready');
  arriveAt(OTHER_BRAIN);
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await statusAnswered(bridge);

  expectNoMoveShown();

  arriveAt(MOVED_BRAIN);
  await screen.findByRole('dialog');
});

test('hiding a move the window opened over a note puts the caret back in the note', async () => {
  const { bridge } = moveInto(MOVED_BRAIN, 'uploading');
  showLocalBrain();
  renderWithI18n(
    <>
      <Textarea aria-label="Note" />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  const note = screen.getByRole('textbox', { name: 'Note' });
  await userEvent.click(note);
  expect(document.activeElement).toBe(note);

  leaveBrain();
  const dialog = await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  await waitFor(() => {
    expect(dialog.contains(document.activeElement)).toBe(true);
  });
  await userEvent.click(within(dialog).getByTestId('add-to-cloud-hide'));

  await waitFor(() => {
    expect(document.activeElement).toBe(note);
  });
});
