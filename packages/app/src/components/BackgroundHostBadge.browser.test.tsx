import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BackgroundProcessMessage } from '@/cloud-web/desktop-window/background-process-message';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BackgroundHostBadge } from './BackgroundHostBadge';

const LOG_PATH = '/synthetic/.openknowledge-cloud/logs/background-host.log';

afterEach(() => {
  cleanup();
  delete (window as unknown as { okDesktop?: unknown }).okDesktop;
});

function installBridge(
  initial: BackgroundHostStatus,
  start: (emit: (status: BackgroundHostStatus) => void) => Promise<BackgroundHostStatus> = async (
    emit,
  ) => {
    emit('connecting');
    emit('running');
    return 'running';
  },
) {
  let listener: ((status: BackgroundHostStatus) => void) | undefined;
  const emit = (status: BackgroundHostStatus) => listener?.(status);
  const calls = { starts: 0, logsShown: [] as unknown[][] };
  (window as unknown as { okDesktop: unknown }).okDesktop = {
    cloud: {
      backgroundHost: {
        status: async () => initial,
        addresses: async () => ({ localMcpUrl: null, cloudMcpUrl: null, logPath: LOG_PATH }),
        start: () => {
          calls.starts += 1;
          return start(emit);
        },
        showLog: async (...args: unknown[]) => {
          calls.logsShown.push(args);
        },
        onStatus: (next: (status: BackgroundHostStatus) => void) => {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
      },
    },
  };
  return { calls, emit: (status: BackgroundHostStatus) => act(() => emit(status)) };
}

function textsAddedTo(region: HTMLElement, change: () => void): string[] {
  const observer = new MutationObserver(() => undefined);
  observer.observe(region, { childList: true, subtree: true, characterData: true });
  change();
  const records = observer.takeRecords();
  observer.disconnect();
  return records.flatMap((record) =>
    record.type === 'characterData'
      ? [record.target.textContent ?? '']
      : Array.from(record.addedNodes, (node) => node.textContent ?? ''),
  );
}

test('nothing shows while folder sync and AI tools run or are starting', async () => {
  const bridge = installBridge('running');
  renderWithI18n(<BackgroundHostBadge />);
  await act(async () => {});
  expect(screen.queryByTestId('background-host-badge')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('');
  bridge.emit('connecting');
  expect(screen.queryByTestId('background-host-badge')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('');
});

test('when OpenKnowledge could not start, the badge says what is off and offers Try again and Show log, not Start', async () => {
  installBridge('could-not-start');
  renderWithI18n(<BackgroundHostBadge />);
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe("Folder sync and AI tools aren't running"),
  );
  expect(screen.getByTestId('background-host-badge').textContent).toContain(
    "Folder sync and AI tools aren't running",
  );
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Show log' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
});

test('Try again starts OpenKnowledge again, and the badge goes once it runs', async () => {
  const bridge = installBridge('could-not-start');
  renderWithI18n(<BackgroundHostBadge />);
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByTestId('background-host-badge')).toBeNull());
  expect(bridge.calls.starts).toBe(1);
  expect(bridge.calls.logsShown).toEqual([]);
});

test('Show log asks the app to reveal the log, passing no path', async () => {
  const bridge = installBridge('could-not-start');
  renderWithI18n(<BackgroundHostBadge />);
  await userEvent.click(await screen.findByRole('button', { name: 'Show log' }));
  await waitFor(() => expect(bridge.calls.logsShown).toEqual([[]]));
  expect(bridge.calls.starts).toBe(0);
  expect(screen.getByTestId('background-host-badge')).toBeTruthy();
});

test('when OpenKnowledge stops being able to start while the window is open, the badge appears and a status region already there announces it', async () => {
  const bridge = installBridge('running');
  renderWithI18n(<BackgroundHostBadge />);
  await act(async () => {});
  expect(screen.queryByTestId('background-host-badge')).toBeNull();
  const region = screen.getByRole('status');
  expect(region.textContent).toBe('');
  bridge.emit('could-not-start');
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
  await waitFor(() => expect(region.textContent).toBe("Folder sync and AI tools aren't running"));
  expect(screen.getByRole('status')).toBe(region);
  expect(screen.getByTestId('background-host-badge').contains(region)).toBe(false);
});

test('while Try again runs the badge says it is starting and the button reads as unavailable', async () => {
  let finish: (status: BackgroundHostStatus) => void = () => undefined;
  const bridge = installBridge('could-not-start', () => {
    const { promise, resolve } = Promise.withResolvers<BackgroundHostStatus>();
    finish = resolve;
    return promise;
  });
  renderWithI18n(<BackgroundHostBadge />);
  const tryAgain = await screen.findByRole('button', { name: 'Try again' });
  await userEvent.click(tryAgain);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Starting'));
  expect(tryAgain.getAttribute('aria-disabled')).toBe('true');
  expect(bridge.calls.starts).toBe(1);
  await act(async () => finish('could-not-start'));
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe("Folder sync and AI tools aren't running"),
  );
});

test('when Try again fails after the badge went, the status region says only that folder sync and AI tools are not running, not Starting', async () => {
  let finish: (status: BackgroundHostStatus) => void = () => undefined;
  const bridge = installBridge('could-not-start', () => {
    const { promise, resolve } = Promise.withResolvers<BackgroundHostStatus>();
    finish = resolve;
    return promise;
  });
  renderWithI18n(<BackgroundHostBadge />);
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  const region = screen.getByRole('status');
  await waitFor(() => expect(region.textContent).toBe('Starting'));
  bridge.emit('connecting');
  await act(async () => finish('connecting'));
  expect(region.textContent).toBe('');
  expect(textsAddedTo(region, () => bridge.emit('could-not-start'))).toEqual([
    "Folder sync and AI tools aren't running",
  ]);
  expect(screen.getByRole('status')).toBe(region);
});

test('when OpenKnowledge fails to start a second time, the status region says so once', async () => {
  const bridge = installBridge('could-not-start');
  renderWithI18n(<BackgroundHostBadge />);
  const region = screen.getByRole('status');
  await waitFor(() => expect(region.textContent).toBe("Folder sync and AI tools aren't running"));
  bridge.emit('connecting');
  expect(region.textContent).toBe('');
  expect(textsAddedTo(region, () => bridge.emit('could-not-start'))).toEqual([
    "Folder sync and AI tools aren't running",
  ]);
  expect(screen.getByRole('status')).toBe(region);
});

test('after Try again succeeds focus moves to the next header control, past Show log', async () => {
  installBridge('could-not-start');
  renderWithI18n(
    <header>
      <BackgroundHostBadge />
      <Button>Notifications</Button>
    </header>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Notifications' })),
  );
});

test('focus still moves to the next header control when the badge is gone before Try again resolves', async () => {
  let finish: (status: BackgroundHostStatus) => void = () => undefined;
  const bridge = installBridge('could-not-start', () => {
    const { promise, resolve } = Promise.withResolvers<BackgroundHostStatus>();
    finish = resolve;
    return promise;
  });
  renderWithI18n(
    <>
      <Button>Back</Button>
      <header>
        <BackgroundHostBadge />
        <Button>Notifications</Button>
      </header>
    </>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  bridge.emit('connecting');
  await waitFor(() => expect(screen.queryByTestId('background-host-badge')).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Notifications' }));
  await act(async () => finish('running'));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Notifications' }));
});

test('focus moves to the next header control when Try again settles before the badge goes', async () => {
  const bridge = installBridge('could-not-start', async () => 'running');
  renderWithI18n(
    <header>
      <BackgroundHostBadge />
      <Button>Notifications</Button>
    </header>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe("Folder sync and AI tools aren't running"),
  );
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Try again' }));
  bridge.emit('running');
  expect(screen.queryByTestId('background-host-badge')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Notifications' }));
});

test('when the badge goes while Show log has focus, focus moves to the next header control', async () => {
  const bridge = installBridge('could-not-start');
  renderWithI18n(
    <header>
      <BackgroundHostBadge />
      <Button>Notifications</Button>
    </header>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Show log' }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Show log' }));
  bridge.emit('running');
  expect(screen.queryByTestId('background-host-badge')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Notifications' }));
});

test('when the badge goes after focus already moved elsewhere, focus stays where it is', async () => {
  const bridge = installBridge('could-not-start');
  renderWithI18n(
    <>
      <Button>Back</Button>
      <header>
        <BackgroundHostBadge />
        <Button>Notifications</Button>
      </header>
    </>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Show log' }));
  await userEvent.click(screen.getByRole('button', { name: 'Back' }));
  bridge.emit('running');
  expect(screen.queryByTestId('background-host-badge')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back' }));
});

test('a newer version running asks for an app update and offers no Try again', async () => {
  installBridge('newer-host');
  renderWithI18n(<BackgroundHostBadge />);
  const status = (await screen.findByText('Update this app to use the newer version')).closest(
    '[role="status"]',
  ) as HTMLElement;
  expect(status.textContent).toBe('Update this app to use the newer version');
  expect(status.getAttribute('title')).toBe(
    'A newer version of OpenKnowledge is running. Update this app to use it.',
  );
  expect(screen.queryByRole('button')).toBeNull();
});

test.each([
  ['unverified', "Couldn't verify folder sync and AI tools"],
  ['shutdown-unconfirmed', "Couldn't restart folder sync and AI tools"],
] as const)(
  'when it is %s the badge says so, warns against forcing a quit with the log path, and offers no Try again',
  async (state, label) => {
    installBridge(state);
    renderWithI18n(<BackgroundHostBadge />);
    const status = (await screen.findByText(label)).closest('[role="status"]') as HTMLElement;
    expect(status.textContent).toBe(label);
    await waitFor(() =>
      expect(status.getAttribute('title')).toBe(
        `Don't force OpenKnowledge to quit, which can lose unsaved edits. Check the log at ⁦${LOG_PATH}⁩.`,
      ),
    );
    expect(screen.queryByRole('button')).toBeNull();
  },
);

test('while it shows that folder sync and AI tools are not running, the badge says it in place and the lasting notice goes', async () => {
  const notice = "OpenKnowledge can't open a brain on this computer right now.";
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: 'https://cloud.example' as CloudServer,
      ...endpoint.inputs,
    }),
  );
  endpoint.setBackgroundHostStatus('newer-host');
  (window as unknown as { okDesktop: unknown }).okDesktop = {
    cloud: {
      backgroundHost: {
        ...endpoint.inputs.backgroundHost,
        addresses: async () => ({ localMcpUrl: null, cloudMcpUrl: null, logPath: LOG_PATH }),
        start: async () => 'could-not-start',
        showLog: async () => undefined,
      },
    },
  };
  renderWithI18n(
    <>
      <BackgroundHostBadge />
      <BackgroundProcessMessage />
      <BaseToaster />
    </>,
  );
  expect(await screen.findByText('Update this app to use the newer version')).toBeVisible();
  expect(await screen.findByText(notice)).toBeVisible();

  act(() => endpoint.setBackgroundHostStatus('could-not-start'));

  expect(
    within(await screen.findByTestId('background-host-badge')).getByText(
      "Folder sync and AI tools aren't running",
    ),
  ).toBeVisible();
  await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
});
