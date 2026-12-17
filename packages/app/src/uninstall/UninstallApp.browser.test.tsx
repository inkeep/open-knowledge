import type {
  OkUninstallBridge,
  UninstallDispatchResult,
  UninstallScreenSpec,
} from '@inkeep/openknowledge-core';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { advanceTime, useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallApp } from './UninstallApp';

afterEach(() => {
  cleanup();
  window.okUninstall = undefined;
});

function stubBridge(ready: () => Promise<UninstallDispatchResult>): void {
  window.okUninstall = {
    ready,
    send: (): Promise<UninstallDispatchResult> => Promise.resolve({ kind: 'accepted' }),
  } satisfies OkUninstallBridge;
}

const sendsScreen = (spec: UninstallScreenSpec) => (): Promise<UninstallDispatchResult> =>
  Promise.resolve({ kind: 'screen', screen: spec });

describe('UninstallApp routing', () => {
  test('mounts the picker for a picker screen', async () => {
    stubBridge(sendsScreen({ kind: 'picker', projects: [] }));
    renderWithI18n(<UninstallApp />);
    expect(await screen.findByRole('heading', { name: 'Uninstall OpenKnowledge?' })).toBeDefined();
  });

  test('mounts the survey for a survey screen', async () => {
    stubBridge(sendsScreen({ kind: 'survey' }));
    renderWithI18n(<UninstallApp />);
    expect(await screen.findByText('Before you go, mind sharing why?')).toBeDefined();
  });

  test('mounts the progress screen for a progress screen', async () => {
    stubBridge(sendsScreen({ kind: 'progress' }));
    renderWithI18n(<UninstallApp />);
    expect(
      await screen.findByRole('heading', { name: 'Removing OpenKnowledge files…' }),
    ).toBeDefined();
  });

  test('keeps progress mounted until cleanup supplies a result, then replaces it', async () => {
    let complete = false;
    const send = vi.fn(async (): Promise<UninstallDispatchResult> => ({ kind: 'accepted' }));
    window.okUninstall = {
      ready: async () => ({
        kind: 'screen',
        screen: complete
          ? {
              kind: 'notice',
              notice: {
                title: 'Cleanup didn’t finish',
                paragraphs: ['State retained.'],
                confirmLabel: 'Close',
              },
            }
          : { kind: 'progress', awaitResult: true },
      }),
      send,
    };
    renderWithI18n(<UninstallApp />);
    expect(await screen.findByRole('status')).toBeDefined();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ kind: 'progress-shown' }));
    expect(screen.queryByText('State retained.')).toBeNull();
    complete = true;
    expect(await screen.findByText('State retained.')).toBeDefined();
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('mounts a notice for a notice screen', async () => {
    stubBridge(
      sendsScreen({
        kind: 'notice',
        notice: { title: 'All done', paragraphs: ['Cleanup finished.'], confirmLabel: 'Close' },
      }),
    );
    renderWithI18n(<UninstallApp />);
    expect(await screen.findByText('Cleanup finished.')).toBeDefined();
  });

  test('shows a terminal notice when main refuses', async () => {
    stubBridge(() => Promise.resolve({ kind: 'refused', reason: 'unknown-window' }));
    renderWithI18n(<UninstallApp />);
    expect(await screen.findByText('Unable to show the cleanup result')).toBeDefined();
  });

  test('shows a terminal notice when the ready invoke rejects', async () => {
    stubBridge(() => Promise.reject(new Error('ipc channel closed')));
    renderWithI18n(<UninstallApp />);
    expect(await screen.findByText('Unable to show the cleanup result')).toBeDefined();
  });
});

test('a failed progress bridge becomes dismissible without claiming cleanup finished', async ({
  onTestFinished,
}) => {
  const close = vi.spyOn(window, 'close').mockImplementation(() => {});
  onTestFinished(() => close.mockRestore());
  const ready = vi
    .fn<() => Promise<UninstallDispatchResult>>()
    .mockResolvedValueOnce({ kind: 'screen', screen: { kind: 'progress', awaitResult: true } })
    .mockResolvedValue({ kind: 'refused', reason: 'unknown-window' });
  stubBridge(ready);
  renderWithI18n(<UninstallApp />);
  expect(await screen.findByText('Unable to show the cleanup result')).toBeDefined();
  expect(screen.queryByRole('status')).toBeNull();
  await userEvent.click(page.getByRole('button', { name: 'Close' }));
  expect(close).toHaveBeenCalledOnce();
});

test('a progress result wait has a deadline even while main keeps answering progress', async () => {
  useControlledTime();
  stubBridge(sendsScreen({ kind: 'progress', awaitResult: true }));
  await act(async () => {
    renderWithI18n(<UninstallApp />);
  });
  await advanceTime(10 * 60_000);
  expect(screen.getByText('Unable to show the cleanup result')).toBeDefined();
  expect(screen.queryByRole('status')).toBeNull();
});

test('does not poll a progress window that will be closed by the original app', async () => {
  useControlledTime();
  const ready = vi.fn(sendsScreen({ kind: 'progress' }));
  stubBridge(ready);
  await act(async () => {
    renderWithI18n(<UninstallApp />);
  });
  await advanceTime(2000);
  expect(ready).toHaveBeenCalledOnce();
});

test('a transient progress timeout retries and still displays the completed result', async () => {
  useControlledTime();
  const ready = vi
    .fn<() => Promise<UninstallDispatchResult>>()
    .mockResolvedValueOnce({ kind: 'screen', screen: { kind: 'progress', awaitResult: true } })
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValue({ kind: 'screen', screen: { kind: 'result', outcome: 'success' } });
  stubBridge(ready);
  await act(async () => {
    renderWithI18n(<UninstallApp />);
  });
  await advanceTime(6000);
  expect(screen.getByRole('heading', { name: 'OpenKnowledge files were removed' })).toBeDefined();
  expect(screen.queryByText('Unable to show the cleanup result')).toBeNull();
});

test('an unavailable result does not instruct the user to use a missing log action', async () => {
  stubBridge(() => Promise.resolve({ kind: 'refused', reason: 'unknown-window' }));
  renderWithI18n(<UninstallApp />);
  expect(await screen.findByText('Cleanup may still be running.')).toBeDefined();
  expect(screen.queryByText(/Check the cleanup log/)).toBeNull();
});

test('successful progress responses reset the transient failure budget', async () => {
  useControlledTime();
  const progress: UninstallDispatchResult = {
    kind: 'screen',
    screen: { kind: 'progress', awaitResult: true },
  };
  const ready = vi
    .fn<() => Promise<UninstallDispatchResult>>()
    .mockResolvedValueOnce(progress)
    .mockRejectedValueOnce(new Error('temporary'))
    .mockRejectedValueOnce(new Error('temporary'))
    .mockResolvedValueOnce(progress)
    .mockRejectedValueOnce(new Error('temporary'))
    .mockRejectedValueOnce(new Error('temporary'))
    .mockResolvedValue({ kind: 'screen', screen: { kind: 'result', outcome: 'success' } });
  stubBridge(ready);
  await act(async () => {
    renderWithI18n(<UninstallApp />);
  });
  await advanceTime(2000);
  expect(screen.getByRole('heading', { name: 'OpenKnowledge files were removed' })).toBeDefined();
});

test('a missing bridge is terminal immediately', async () => {
  window.okUninstall = undefined;
  await act(async () => {
    renderWithI18n(<UninstallApp />);
  });
  expect(screen.getByText('Unable to show the cleanup result')).toBeDefined();
});

test('three consecutive progress failures stop polling', async () => {
  useControlledTime();
  const ready = vi
    .fn<() => Promise<UninstallDispatchResult>>()
    .mockResolvedValueOnce({ kind: 'screen', screen: { kind: 'progress', awaitResult: true } })
    .mockRejectedValue(new Error('channel unavailable'));
  stubBridge(ready);
  await act(async () => {
    renderWithI18n(<UninstallApp />);
  });
  await advanceTime(1000);
  expect(screen.getByText('Unable to show the cleanup result')).toBeDefined();
  expect(ready).toHaveBeenCalledTimes(4);
  await advanceTime(60_000);
  expect(ready).toHaveBeenCalledTimes(4);
});

test('an unexpected protocol response is terminal without retrying', async () => {
  const ready = vi
    .fn<() => Promise<UninstallDispatchResult>>()
    .mockResolvedValue({ kind: 'accepted' });
  stubBridge(ready);
  await act(async () => {
    renderWithI18n(<UninstallApp />);
  });
  expect(screen.getByText('Unable to show the cleanup result')).toBeDefined();
  expect(ready).toHaveBeenCalledOnce();
});
