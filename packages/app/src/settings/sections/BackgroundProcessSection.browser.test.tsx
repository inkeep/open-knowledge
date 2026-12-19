import type {
  BackgroundHostIconPlace,
  BackgroundHostStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { StartAtLogin, StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import { createSettingsReader, DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { BackgroundProcessMessage } from '@/cloud-web/desktop-window/background-process-message';
import { DEVICE_BACKGROUND_PROCESS_SECTION } from '@/cloud-web/settings-sections';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { toast } from '@/lib/toast';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { failedDeviceSettingsReadResponse } from '@/settings/root/device-settings-response.test-helper';
import { inSettingsSearch } from '@/settings/search/settings-search-scope.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BackgroundProcessSection } from './BackgroundProcessSection';

function render(ui: ReactElement) {
  return renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>{ui}</TooltipProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  toast.clearAll();
  focusManager.setFocused(undefined);
  delete (window as unknown as { okDesktop?: unknown }).okDesktop;
});

const statusApi = (status: BackgroundHostStatus | null = 'running') => ({
  iconPlace: async () => 'menu-bar' as const,
  status: async () => status,
  onStatus: () => () => undefined,
  addresses: async () => null,
});

const readNote = 'OpenKnowledge could not read these settings. Try again in a moment.';
const runningNotice = 'Folder sync and AI tools are running';

const visibleText = (text: string) =>
  screen.getByText(text, { ignore: 'script, style, [role="status"] *' });

const expectNotice = async (text: string) => {
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain(text));
  expect(visibleText(text)).toBeVisible();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText('Loading')).toBeNull();
  expect(screen.queryByText('Unknown')).toBeNull();
  expect(screen.queryByText(readNote)).toBeNull();
};

function recordAnnouncements(region: HTMLElement) {
  const messages: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const nodes = record.type === 'characterData' ? [record.target] : record.addedNodes;
      for (const node of nodes) {
        if (node.textContent) messages.push(node.textContent);
      }
    }
  });
  observer.observe(region, { childList: true, characterData: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return messages;
}

let emitHostStatus: (status: BackgroundHostStatus) => void = () => undefined;

function installHostBridge(
  initial: BackgroundHostStatus,
  options: {
    cliCommandName?: string;
    failStart?: string;
    beforeConnecting?: () => Promise<void> | undefined;
    whileConnecting?: Promise<void>;
    outcome?: 'running' | 'could-not-start';
    addresses?: () => Promise<never>;
  } = {},
) {
  let current = initial;
  let listener: ((status: BackgroundHostStatus) => void) | undefined;
  const calls: string[] = [];
  const move = (next: BackgroundHostStatus) => {
    current = next;
    listener?.(next);
    return next;
  };
  emitHostStatus = move;
  (window as unknown as { okDesktop: unknown }).okDesktop = {
    platform: 'darwin',
    cliCommandName: options.cliCommandName ?? 'openknowledge-cloud',
    cloud: {
      backgroundHost: {
        iconPlace: async () => 'menu-bar' as const,
        status: async () => current,
        onStatus: (next: (status: BackgroundHostStatus) => void) => {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        start: async () => {
          calls.push('start');
          await options.beforeConnecting?.();
          if (options.failStart) throw new Error(options.failStart);
          move('connecting');
          await options.whileConnecting;
          return move(options.outcome ?? 'running');
        },
        showLog: async (...args: []) => {
          calls.push(`show-log ${JSON.stringify(args)}`);
        },
        addresses: async () => {
          if (options.addresses) return options.addresses();
          return {
            localMcpUrl: 'http://127.0.0.1:24819/mcp',
            cloudMcpUrl: 'https://app.openknowledge.com/mcp',
            logPath: '/Users/me/.openknowledge-cloud/logs/background-host.log',
          };
        },
        openLoginItemsSettings: async () => {
          calls.push('open-login-items');
        },
      },
    },
  };
  return calls;
}

function installBridge(
  platform = 'darwin',
  options: {
    cliCommandName?: string;
    status?: BackgroundHostStatus | null;
    iconPlace?: () => Promise<BackgroundHostIconPlace | null>;
  } = {},
) {
  (window as unknown as { okDesktop: unknown }).okDesktop = {
    platform,
    cliCommandName: options.cliCommandName ?? 'openknowledge-cloud',
    cloud: {
      backgroundHost: {
        ...statusApi(options.status),
        iconPlace: options.iconPlace ?? statusApi().iconPlace,
      },
    },
  };
}

type StartupDevice = ReturnType<typeof createDeviceSettingsFixture>;

const LOGIN = 'Start at login';

function answerStartAtLogin(
  device: StartupDevice,
  initial: StartAtLogin = { chosen: 'app', system: 'registered' },
) {
  let stored = initial;
  const asked: StartAtLoginChoice[] = [];
  let change = (
    chosen: StartAtLoginChoice,
  ): StartAtLogin | Response | Promise<StartAtLogin | Response> => {
    stored = { chosen, system: chosen === 'off' ? 'not_registered' : 'registered' };
    return stored;
  };
  device.endpoint.answerLocal('device.startAtLogin.get', () => stored);
  device.endpoint.answerLocal('device.startAtLogin.replace', async (request) => {
    const { chosen } = (await request.json()) as { readonly chosen: StartAtLoginChoice };
    asked.push(chosen);
    return change(chosen);
  });
  return {
    asked,
    store(next: StartAtLogin) {
      stored = next;
    },
    answerChanges(next: typeof change) {
      change = next;
    },
  };
}

function startupDevice(initial?: StartAtLogin) {
  const device = createDeviceSettingsFixture();
  return Object.assign(device, { startAtLogin: answerStartAtLogin(device, initial) });
}

const START_AT_LOGIN_REFUSALS = {
  icon_off: 'START_AT_LOGIN_ICON_OFF',
  system_refused: 'START_AT_LOGIN_SYSTEM_REFUSED',
} as const;

function refusal(reason: keyof typeof START_AT_LOGIN_REFUSALS): Response {
  const envelope = publicApiErrorEnvelope(
    START_AT_LOGIN_REFUSALS[reason],
    'Start at login was not changed.',
  );
  return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
}

const loginControl = () => page.getByRole('combobox', { name: LOGIN });

async function choose(label: string, typed: string) {
  const trigger = await screen.findByRole('combobox', { name: LOGIN });
  trigger.focus();
  await userEvent.keyboard('{ArrowDown}');
  const option = page.getByRole('option', { name: label });
  await expect.element(option).toBeVisible();
  await userEvent.keyboard(typed);
  await expect.element(option).toHaveAttribute('data-highlighted');
  await userEvent.keyboard('{Enter}');
}

function watchSavedCheck(): () => Promise<void> {
  let shown = false;
  const look = () => {
    if (document.querySelector('[data-slot="settings-saved-check"][data-shown]')) shown = true;
  };
  const observer = new MutationObserver(look);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-shown'],
  });
  onTestFinished(() => observer.disconnect());
  return () => vi.waitFor(() => expect(shown).toBe(true));
}

async function offeredChoices(): Promise<string[]> {
  const trigger = await screen.findByRole('combobox', { name: LOGIN });
  trigger.focus();
  await userEvent.keyboard('{ArrowDown}');
  const list = page.getByRole('listbox');
  await expect.element(list).toBeVisible();
  const labels = within(list.element() as HTMLElement)
    .getAllByRole('option')
    .map((option) => option.textContent ?? '');
  await userEvent.keyboard('{Escape}');
  await expect.element(list).not.toBeInTheDocument();
  return labels;
}

function renderDevicePage(
  device: StartupDevice = startupDevice(),
  after?: ReactElement,
  search?: string,
) {
  const section = <BackgroundProcessSection open={() => {}} />;
  render(
    <device.Wrapper>
      {search === undefined
        ? section
        : inSettingsSearch(search, DEVICE_BACKGROUND_PROCESS_SECTION, section)}
      {after}
    </device.Wrapper>,
  );
  return device;
}

function searchedPage(): HTMLElement {
  const block = document.querySelector<HTMLElement>('[data-slot="settings-search-page"]');
  if (block === null) throw new Error('No settings search page is rendered.');
  return block;
}

function renderWithThisComputersSettings(iconPlace: BackgroundHostIconPlace) {
  installBridge('darwin', { iconPlace: async () => iconPlace });
  return renderDevicePage();
}

test.each([
  ['menu-bar', true, ['Off', 'Menu bar only', 'Open the app']],
  ['tray', true, ['Off', 'System tray only', 'Open the app']],
  ['menu-bar', false, ['Off', 'Open the app']],
  ['tray', false, ['Off', 'Open the app']],
  ['none', true, ['Off', 'Open the app']],
  ['none', false, ['Off', 'Open the app']],
] as const)(
  'where the icon lives in the %s place and its switch is on: %s, Start at login offers %j',
  async (place, iconOn, choices) => {
    installBridge('linux', { iconPlace: async () => place });
    const device = startupDevice();
    await device.settings.update({ set: { 'background.showIcon': iconOn } });
    renderDevicePage(device);
    expect(await offeredChoices()).toEqual(choices);
  },
);

test('a saved Menu bar only start reads Open the app on a desktop with no system tray', async () => {
  installBridge('linux', { iconPlace: async () => 'none' });
  renderDevicePage(startupDevice({ chosen: 'background', system: 'registered' }));
  await expect.element(loginControl()).toHaveTextContent('Open the app');
});

test('turning the icon switch off and on takes the middle choice away and brings it back', async () => {
  installBridge('darwin', { iconPlace: async () => 'menu-bar' });
  const device = startupDevice({ chosen: 'off', system: 'not_registered' });
  await device.settings.update({ set: { 'background.showIcon': true } });
  renderDevicePage(device);
  expect(await offeredChoices()).toEqual(['Off', 'Menu bar only', 'Open the app']);
  const icon = await screen.findByRole('switch', { name: 'Show icon in the menu bar' });
  icon.focus();
  await userEvent.keyboard(' ');
  await waitFor(() => expect(icon).not.toBeChecked());
  expect(await offeredChoices()).toEqual(['Off', 'Open the app']);
  icon.focus();
  await userEvent.keyboard(' ');
  await waitFor(() => expect(icon).toBeChecked());
  expect(await offeredChoices()).toEqual(['Off', 'Menu bar only', 'Open the app']);
});

test('a change waits for the process, and the control then shows its answer rather than the pick', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'off', system: 'not_registered' });
  const answer = Promise.withResolvers<StartAtLogin>();
  device.startAtLogin.answerChanges(async () => {
    const kept = await answer.promise;
    device.startAtLogin.store(kept);
    return kept;
  });
  renderDevicePage(device);
  await choose('Open the app', 'op');
  await expect.element(loginControl()).toHaveFocus();
  await expect.element(loginControl()).toHaveAttribute('aria-readonly', 'true');
  await expect.element(loginControl()).toHaveTextContent('Off');
  expect(device.startAtLogin.asked).toEqual(['app']);
  answer.resolve({ chosen: 'app', system: 'registered' });
  await expect.element(loginControl()).toHaveTextContent('Open the app');
  await expect.element(loginControl()).not.toHaveAttribute('aria-readonly');
  await expect.element(loginControl()).toHaveFocus();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a future login choice still offers the macOS approval action', async () => {
  const calls = installHostBridge('running');
  renderDevicePage(startupDevice({ chosen: 'minimized', system: 'needs_approval' }));
  await expect.element(page.getByText('Unknown')).toBeVisible();
  await page.getByRole('button', { name: 'Open System Settings' }).click();
  await waitFor(() => expect(calls).toEqual(['open-login-items']));
});

test('a login start macOS holds for approval shows Off with no way to change it here, opens Login Items, and shows the choice once approved and the window is back', async () => {
  const calls = installHostBridge('running');
  const device = startupDevice({ chosen: 'app', system: 'needs_approval' });
  renderDevicePage(device);
  await expect.element(loginControl()).toHaveTextContent('Off');
  await expect.element(loginControl()).toBeDisabled();
  await expect.element(page.getByText('Needs approval in System Settings')).toBeVisible();
  const open = page.getByRole('button', { name: 'Open System Settings' });
  (open.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(calls).toEqual(['open-login-items']));
  device.startAtLogin.store({ chosen: 'app', system: 'registered' });
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await expect.element(loginControl()).toHaveTextContent('Open the app');
  await expect.element(loginControl()).toBeEnabled();
  expect(screen.queryByText('Needs approval in System Settings')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Open System Settings' })).toBeNull();
  await expect.element(loginControl()).toHaveFocus();
});

test('a saved start the system has turned off reads Off and says choosing again turns it back on', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'app', system: 'not_registered' });
  renderDevicePage(device);
  const sentence =
    'This device turned off Start at login for OpenKnowledge Cloud. Choose an option to turn it back on.';
  await expect.element(loginControl()).toHaveTextContent('Off');
  await expect.element(loginControl()).toBeEnabled();
  await expect.element(loginControl()).toHaveAccessibleDescription(sentence);
  await choose('Open the app', 'op');
  await expect.element(loginControl()).toHaveTextContent('Open the app');
  expect(device.startAtLogin.asked).toEqual(['app']);
  expect(screen.queryByText(sentence)).toBeNull();
});

test.each([
  [
    'icon_off',
    'Menu bar only',
    'me',
    "Couldn't change Start at login while the icon is off. Turn on the icon first.",
  ],
  [
    'system_refused',
    'Open the app',
    'op',
    "Couldn't change Start at login. This device didn't allow it. Try again.",
  ],
] as const)(
  'a change the process refuses with %s says why in place and keeps showing what it last answered',
  async (reason, label, typed, sentence) => {
    installBridge('darwin', { iconPlace: async () => 'menu-bar' });
    const device = startupDevice({ chosen: 'off', system: 'not_registered' });
    await device.settings.update({ set: { 'background.showIcon': true } });
    device.startAtLogin.answerChanges(() => refusal(reason));
    renderDevicePage(device);
    await choose(label, typed);
    await expect.element(page.getByRole('alert')).toHaveTextContent(sentence);
    await expect.element(loginControl()).toHaveTextContent('Off');
    expect(device.startAtLogin.asked).toHaveLength(1);
  },
);

test.each([
  ['not made', { chosen: 'app', system: 'registered' }, 'Open the app', true],
  ['made', { chosen: 'off', system: 'not_registered' }, 'Off', false],
] as const)(
  'a change whose reply never came reads again, and when the read shows it %s the control shows that read',
  async (_made, afterwards, shown, unconfirmed) => {
    installBridge();
    const device = startupDevice({ chosen: 'app', system: 'registered' });
    device.startAtLogin.answerChanges(() => {
      device.startAtLogin.store(afterwards);
      return new Response('not json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    renderDevicePage(device);
    await choose('Off', 'of');
    await expect.element(loginControl()).toHaveTextContent(shown);
    await expect.element(loginControl()).toBeEnabled();
    const sentence = "Couldn't confirm the change to Start at login. Try again.";
    if (unconfirmed) await expect.element(page.getByRole('alert')).toHaveTextContent(sentence);
    else expect(screen.queryByText(sentence)).toBeNull();
    expect(screen.queryByText(/didn't allow/)).toBeNull();
  },
);

test('a change the process failed to answer is not confirmed when the read shows the device still has Start at login turned off', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'app', system: 'not_registered' });
  device.startAtLogin.answerChanges(() => {
    const envelope = publicApiErrorEnvelope(
      'INTERNAL_SERVER_ERROR',
      'Start at login could not be read or changed.',
    );
    return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
  });
  renderDevicePage(device);
  await choose('Open the app', 'op');
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent("Couldn't confirm the change to Start at login. Try again.");
  await expect.element(loginControl()).toHaveTextContent('Off');
  await expect.element(loginControl()).toBeEnabled();
  expect(device.startAtLogin.asked).toEqual(['app']);
});

test('a change the process failed to answer counts as made when the read shows macOS holding it for approval', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'off', system: 'not_registered' });
  device.startAtLogin.answerChanges((chosen) => {
    device.startAtLogin.store({ chosen, system: 'needs_approval' });
    const envelope = publicApiErrorEnvelope(
      'INTERNAL_SERVER_ERROR',
      'Start at login could not be read or changed.',
    );
    return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
  });
  renderDevicePage(device);
  const savedCheck = watchSavedCheck();
  await choose('Open the app', 'op');
  await savedCheck();
  await expect.element(page.getByText('Needs approval in System Settings')).toBeVisible();
  await expect.element(loginControl()).toHaveTextContent('Off');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(device.startAtLogin.asked).toEqual(['app']);
});

const notifications = () => page.getByRole('region', { name: 'Notifications', exact: true });

const unanswered = () => {
  const envelope = publicApiErrorEnvelope(
    'INTERNAL_SERVER_ERROR',
    'Start at login could not be read or changed.',
  );
  return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
};

test('a confirmed change is announced once as a notice naming the setting and the choice shown', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'off', system: 'not_registered' });
  renderDevicePage(device, <BaseToaster />);
  await choose('Open the app', 'op');
  await expect
    .element(notifications().getByRole('dialog', { name: 'Start at login set to Open the app' }))
    .toBeVisible();
  expect(notifications().getByRole('dialog').elements()).toHaveLength(1);
  await expect.element(loginControl()).toHaveTextContent('Open the app');
  expect(device.startAtLogin.asked).toEqual(['app']);
});

test.each([
  [
    'a change macOS holds for approval',
    (chosen: StartAtLoginChoice): StartAtLogin => ({ chosen, system: 'needs_approval' }),
  ],
  [
    'an unanswered change the read finds held for approval',
    (_chosen: StartAtLoginChoice) => unanswered(),
  ],
] as const)('%s shows its held line and no success notice', async (_case, answer) => {
  installBridge();
  const device = startupDevice({ chosen: 'off', system: 'not_registered' });
  device.startAtLogin.answerChanges((chosen) => {
    device.startAtLogin.store({ chosen, system: 'needs_approval' });
    return answer(chosen);
  });
  renderDevicePage(device, <BaseToaster />);
  const savedCheck = watchSavedCheck();
  await choose('Open the app', 'op');
  await savedCheck();
  await expect.element(page.getByText('Needs approval in System Settings')).toBeVisible();
  await expect.element(notifications()).toBeInTheDocument();
  expect(notifications().getByRole('dialog').elements()).toHaveLength(0);
  expect(device.startAtLogin.asked).toEqual(['app']);
});

test('a change that could not be confirmed shows no success notice', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'app', system: 'not_registered' });
  device.startAtLogin.answerChanges(() => unanswered());
  renderDevicePage(device, <BaseToaster />);
  await choose('Open the app', 'op');
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent("Couldn't confirm the change to Start at login. Try again.");
  await expect.element(notifications()).toBeInTheDocument();
  expect(notifications().getByRole('dialog').elements()).toHaveLength(0);
});

test('a change answer that arrives after a newer read does not replace that read', async () => {
  installBridge('darwin', { iconPlace: async () => 'menu-bar' });
  const device = startupDevice({ chosen: 'app', system: 'registered' });
  await device.settings.update({ set: { 'background.showIcon': true } });
  const reply = Promise.withResolvers<StartAtLogin>();
  device.startAtLogin.answerChanges((chosen) => {
    device.startAtLogin.store({ chosen, system: 'not_registered' });
    return reply.promise;
  });
  renderDevicePage(device);
  await expect.element(loginControl()).toHaveTextContent('Open the app');
  await vi.waitFor(() =>
    expect(device.endpoint.connections.some((connection) => connection.state === 'open')).toBe(
      true,
    ),
  );
  await choose('Off', 'of');
  await vi.waitFor(() => expect(device.startAtLogin.asked).toEqual(['off']));
  device.startAtLogin.store({ chosen: 'background', system: 'registered' });
  act(() => device.endpoint.sendEvent('settings'));
  await expect.element(loginControl()).toHaveTextContent('Menu bar only');
  reply.resolve({ chosen: 'off', system: 'not_registered' });
  await expect.element(loginControl()).toBeEnabled();
  await expect.element(loginControl()).toHaveTextContent('Menu bar only');
});

test('an unfamiliar login choice stays unselected and unchanged', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'minimized', system: 'not_registered' });
  renderDevicePage(device);
  await expect.element(page.getByText('Unknown')).toBeVisible();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(device.startAtLogin.asked).toEqual([]);
});

test('an answer whose system part could not be read shows Unknown with the note', async () => {
  installBridge();
  renderDevicePage(startupDevice({ chosen: 'app', system: 'unknown' }));
  await expect.element(page.getByText(readNote)).toBeVisible();
  expect(screen.getByText('Unknown')).toBeVisible();
  expect(screen.queryByRole('combobox')).toBeNull();
});

test.each([
  [
    'an answered change',
    (chosen: StartAtLoginChoice): StartAtLogin | Response => ({ chosen, system: 'registered' }),
  ],
  ['an unanswered change', (_chosen: StartAtLoginChoice): StartAtLogin | Response => unanswered()],
] as const)(
  '%s made by keyboard whose read back is unknown moves focus from the leaving control to the section',
  async (_case, answer) => {
    installBridge();
    const device = startupDevice({ chosen: 'off', system: 'not_registered' });
    const reply = Promise.withResolvers<void>();
    device.startAtLogin.answerChanges(async (chosen) => {
      await reply.promise;
      device.startAtLogin.store({ chosen, system: 'unknown' });
      return answer(chosen);
    });
    renderDevicePage(device);
    await choose('Open the app', 'op');
    await expect.element(loginControl()).toHaveFocus();
    reply.resolve();
    await expect.element(page.getByText('Unknown')).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('group', { name: 'Startup and background' })).toHaveFocus();
    expect(device.startAtLogin.asked).toEqual(['app']);
  },
);

test('a change made by keyboard that macOS holds for approval moves focus from the disabled control to Open System Settings', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'off', system: 'not_registered' });
  const reply = Promise.withResolvers<void>();
  device.startAtLogin.answerChanges(async (chosen) => {
    await reply.promise;
    const held: StartAtLogin = { chosen, system: 'needs_approval' };
    device.startAtLogin.store(held);
    return held;
  });
  renderDevicePage(device);
  await choose('Open the app', 'op');
  await expect.element(loginControl()).toHaveFocus();
  reply.resolve();
  await expect.element(loginControl()).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Open System Settings' })).toHaveFocus();
  expect(device.startAtLogin.asked).toEqual(['app']);
});

test('a settings event that reads unknown while the Start at login list holds focus moves focus to the section', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'off', system: 'not_registered' });
  renderDevicePage(device);
  await vi.waitFor(() =>
    expect(device.endpoint.connections.some((connection) => connection.state === 'open')).toBe(
      true,
    ),
  );
  const trigger = await screen.findByRole('combobox', { name: LOGIN });
  trigger.focus();
  await userEvent.keyboard('{ArrowDown}');
  const list = page.getByRole('listbox');
  await expect.element(list).toBeVisible();
  await expect
    .poll(() => (list.element() as HTMLElement).contains(document.activeElement))
    .toBe(true);
  device.startAtLogin.store({ chosen: 'off', system: 'unknown' });
  act(() => device.endpoint.sendEvent('settings'));
  await expect.element(page.getByText('Unknown')).toBeVisible();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByRole('group', { name: 'Startup and background' })).toHaveFocus();
});

test.each(['reduce', 'no-preference'] as const)(
  'a keyboard change whose unknown read back arrives while the closing list still holds focus moves focus to the section, with reduced motion %s',
  async (motion) => {
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: motion }],
    });
    onTestFinished(() => cdp().send('Emulation.setEmulatedMedia', { features: [] }));
    expect(matchMedia(`(prefers-reduced-motion: ${motion})`).matches).toBe(true);
    installBridge();
    const device = startupDevice({ chosen: 'off', system: 'not_registered' });
    const reply = Promise.withResolvers<void>();
    device.startAtLogin.answerChanges(async (chosen) => {
      await reply.promise;
      device.startAtLogin.store({ chosen, system: 'unknown' });
      return { chosen, system: 'registered' };
    });
    renderDevicePage(device);
    const trigger = await screen.findByRole('combobox', { name: LOGIN });
    trigger.focus();
    await userEvent.keyboard('{ArrowDown}');
    const option = page.getByRole('option', { name: 'Open the app' });
    await expect.element(option).toBeVisible();
    await userEvent.keyboard('op');
    await expect.element(option).toHaveAttribute('data-highlighted');
    const popup = (option.element() as HTMLElement).closest<HTMLElement>(
      '[data-slot="select-content"]',
    );
    if (popup === null) throw new Error('The Start at login list is not rendered.');
    const closeHeld = popup.animate([{ opacity: 1 }, { opacity: 1 }], { duration: 1_000 });
    closeHeld.pause();
    onTestFinished(() => closeHeld.finish());
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => popup.hasAttribute('data-closed')).toBe(true);
    expect(popup.contains(document.activeElement)).toBe(true);
    await vi.waitFor(() => expect(device.startAtLogin.asked).toEqual(['app']));
    reply.resolve();
    await expect.element(page.getByText('Unknown')).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('group', { name: 'Startup and background' })).toHaveFocus();
  },
);

test('a held row that reads back unknown while Open System Settings has focus moves focus to the section', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'app', system: 'needs_approval' });
  renderDevicePage(device);
  const open = page.getByRole('button', { name: 'Open System Settings' });
  await expect.element(open).toBeVisible();
  (open.element() as HTMLElement).focus();
  await expect.element(open).toHaveFocus();
  device.startAtLogin.store({ chosen: 'app', system: 'unknown' });
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await expect.element(page.getByText('Unknown')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Open System Settings' })).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByRole('group', { name: 'Startup and background' })).toHaveFocus();
});

test('the row reads again when the process says its settings changed', async () => {
  installBridge();
  const device = startupDevice({ chosen: 'off', system: 'not_registered' });
  renderDevicePage(device);
  await expect.element(loginControl()).toHaveTextContent('Off');
  await vi.waitFor(() =>
    expect(device.endpoint.connections.some((connection) => connection.state === 'open')).toBe(
      true,
    ),
  );
  device.startAtLogin.store({ chosen: 'app', system: 'registered' });
  act(() => device.endpoint.sendEvent('settings'));
  await expect.element(loginControl()).toHaveTextContent('Open the app');
});

test.each([
  ['menu-bar', 'Show icon in the menu bar'],
  ['tray', 'Show icon in the system tray'],
  ['none', 'Keep running in the background'],
] as const)(
  'the %s icon switch "%s" describes where to find a visible menu bar icon',
  async (place, label) => {
    renderWithThisComputersSettings(place);
    const toggle = await screen.findByRole('switch', { name: label });
    const hint = 'If hidden on macOS 26+, check System Settings > Menu Bar';
    expect(toggle).toHaveAccessibleDescription(/^Keeps folders syncing after you close the app/);
    expect(screen.queryByText(hint)).toBeNull();
    toggle.focus();
    await userEvent.keyboard(' ');
    await waitFor(() => expect(toggle).toBeChecked());
    if (place === 'menu-bar') {
      expect(await screen.findByText(hint)).toBeVisible();
      expect(toggle).toHaveAccessibleDescription(
        /Keeps folders syncing after you close the app.*If hidden on macOS 26\+, check System Settings > Menu Bar/,
      );
      await userEvent.keyboard(' ');
      await waitFor(() => expect(toggle).not.toBeChecked());
    }
    expect(toggle).not.toHaveAccessibleDescription(/System Settings/);
    expect(screen.queryByText(hint)).toBeNull();
  },
);

test('the icon switch reads the icon setting kept on this computer and changes it there', async () => {
  const device = renderWithThisComputersSettings('menu-bar');
  const toggle = await screen.findByRole('switch', { name: 'Show icon in the menu bar' });
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
  await userEvent.click(toggle);
  await waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['background.showIcon']?.value).toBe(
      true,
    ),
  );
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  await userEvent.click(toggle);
  await waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['background.showIcon']?.value).toBe(
      false,
    ),
  );
});

test('an older read that answers last does not undo a newer one', async () => {
  installBridge();
  const device = startupDevice();
  const reads: PromiseWithResolvers<StartAtLogin>[] = [];
  device.endpoint.answerLocal('device.startAtLogin.get', () => {
    const read = Promise.withResolvers<StartAtLogin>();
    reads.push(read);
    return read.promise;
  });
  renderDevicePage(device);
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  reads[0]?.resolve({ chosen: 'app', system: 'registered' });
  await expect.element(loginControl()).toHaveTextContent('Open the app');
  await vi.waitFor(() =>
    expect(device.endpoint.connections.some((connection) => connection.state === 'open')).toBe(
      true,
    ),
  );
  act(() => device.endpoint.sendEvent('settings'));
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  act(() => device.endpoint.sendEvent('settings'));
  await vi.waitFor(() => expect(reads).toHaveLength(3));
  reads[2]?.resolve({ chosen: 'off', system: 'not_registered' });
  await expect.element(loginControl()).toHaveTextContent('Off');
  reads[1]?.resolve({ chosen: 'app', system: 'registered' });
  await expect.element(loginControl()).toHaveTextContent('Off');
});

test('settings that could not be read show as unknown, not off, and say why', async () => {
  installBridge();
  const device = startupDevice();
  device.endpoint.answerLocal('device.startAtLogin.get', () => new Response(null, { status: 500 }));
  renderDevicePage(device);
  await expect.element(page.getByText(readNote)).toBeVisible();
  expect(screen.queryByRole('combobox', { name: LOGIN })).toBeNull();
  expect(screen.getAllByText('Unknown')).toHaveLength(1);
});

test('settings that fail to load read as unknown instead of leaving the section waiting', async () => {
  installBridge();
  const device = startupDevice();
  device.endpoint.answerLocal(
    'device.startAtLogin.get',
    () =>
      new Response('{"chosen":"sometimes"}', { headers: { 'content-type': 'application/json' } }),
  );
  renderDevicePage(device);
  await expect.element(page.getByText(readNote)).toBeVisible();
  expect(screen.getByText('Unknown')).toBeVisible();
});

function expectLoading() {
  expect(screen.getByText('Loading').closest('[aria-busy="true"]')).toBeVisible();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText('Unknown')).toBeNull();
  expect(screen.queryByText(readNote)).toBeNull();
}

test('a held Start at login read keeps both rows loading, including after reconnecting', async () => {
  installHostBridge('running');
  const device = startupDevice();
  let held = Promise.withResolvers<StartAtLogin>();
  device.endpoint.answerLocal('device.startAtLogin.get', () => held.promise);
  const answer = await device.settings.get(undefined);
  let served = 0;
  device.endpoint.answerLocal('device.settings.get', () => {
    served += 1;
    return answer;
  });
  renderDevicePage(device);
  await waitFor(() => expect(served).toBeGreaterThan(0));
  await act(async () => {});
  expectLoading();
  await act(async () => held.resolve({ chosen: 'app', system: 'registered' }));
  await expect.element(loginControl()).toHaveTextContent('Open the app');
  act(() => emitHostStatus('connecting'));
  await expectNotice('Starting');
  held = Promise.withResolvers<StartAtLogin>();
  await act(async () => emitHostStatus('running'));
  await act(async () => {});
  expectLoading();
  await act(async () => held.resolve({ chosen: 'off', system: 'not_registered' }));
  await expect.element(loginControl()).toHaveTextContent('Off');
});

test('the login row waits for the icon location to answer', async () => {
  const place = Promise.withResolvers<BackgroundHostIconPlace>();
  installBridge('darwin', { iconPlace: () => place.promise });
  await act(async () => {
    renderDevicePage();
  });
  expectLoading();
  await act(async () => place.resolve('menu-bar'));
  const icon = await screen.findByRole('switch', { name: 'Show icon in the menu bar' });
  const login = screen.getByRole('combobox', { name: LOGIN });
  expect(icon.compareDocumentPosition(login) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(login).not.toHaveAccessibleDescription();
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  expect(screen.queryByText('Status')).toBeNull();
  expect(screen.queryByText('Running')).toBeNull();
});

test('after a failed icon location read the Start at login row reads Unknown with the note', async () => {
  installBridge('darwin', {
    iconPlace: async () => {
      throw new Error('IPC refused');
    },
  });
  renderDevicePage();
  await expect.element(page.getByText(readNote)).toBeVisible();
  expect(screen.getByText('Unknown')).toBeVisible();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();
});

test('an unreadable device file explains the view-only icon value after both rows load', async () => {
  installBridge();
  const device = startupDevice();
  const read = Promise.withResolvers<void>();
  const reader = createSettingsReader({
    settings: DEVICE_SETTINGS,
    source: {
      load: async () => {
        await read.promise;
        return {
          kind: 'unreadable',
          unreadable: { file: 'settings.yml', message: 'Invalid YAML', line: null, column: null },
        };
      },
    },
  });
  device.endpoint.answerLocal('device.settings.get', () => reader.read());
  await act(async () => {
    renderDevicePage(device);
  });
  expectLoading();
  await act(async () => read.resolve());
  const notice = await screen.findByText("This device's settings file can't be read");
  expect(notice).toBeVisible();
  expect(screen.getByRole('group', { name: 'Startup and background' }).textContent).toContain(
    'The defaults are in effect. Fix or delete settings.yml.',
  );
  const icon = screen.getByRole('group', { name: 'Show icon in the menu bar' });
  expect(notice.compareDocumentPosition(icon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(icon).getByText('Off')).toBeVisible();
  expect(within(icon).queryByRole('switch')).toBeNull();
  expect(screen.getByRole('combobox', { name: LOGIN })).toBeVisible();
});

test('retrying the section load restores both settings', async () => {
  installBridge();
  const device = startupDevice();
  const answer = await device.settings.get(undefined);
  device.endpoint.answerLocal('device.settings.get', failedDeviceSettingsReadResponse);
  renderDevicePage(device);
  await expect.element(page.getByText("This section couldn't be loaded.")).toBeVisible();
  expect(screen.queryByRole('switch')).toBeNull();
  device.endpoint.answerLocal('device.settings.get', () => answer);
  screen.getByRole('button', { name: 'Try again' }).focus();
  await userEvent.keyboard('{Enter}');
  await screen.findByRole('combobox', { name: LOGIN });
  expect(screen.getByRole('switch', { name: 'Show icon in the menu bar' })).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('group', { name: 'Startup and background' })).toHaveFocus();
});

test('a refusal shown while running is gone after the background process stops and runs again', async () => {
  installHostBridge('running');
  const device = startupDevice({ chosen: 'off', system: 'not_registered' });
  device.startAtLogin.answerChanges(() => refusal('system_refused'));
  renderDevicePage(device);
  await choose('Open the app', 'op');
  await expect.element(page.getByRole('alert')).toBeVisible();
  act(() => emitHostStatus('could-not-start'));
  await expectNotice("Folder sync and AI tools aren't running");
  act(() => emitHostStatus('running'));
  await expect.element(loginControl()).toHaveTextContent('Off');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a newer background process asks for an app update instead of claiming it is not running', async () => {
  installBridge('darwin', { status: 'newer-host' });
  render(<BackgroundProcessSection open={() => {}} />);
  await expectNotice(
    'A newer version of OpenKnowledge Cloud is running. Update this app to use it.',
  );
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('combobox', { name: LOGIN })).toBeNull();
});

test('in settings search results the background process notice stays out of the matches', async () => {
  installBridge('darwin', { status: 'newer-host' });
  const notice = 'A newer version of OpenKnowledge Cloud is running. Update this app to use it.';
  render(
    <>
      <BackgroundProcessSection open={() => {}} />
      {inSettingsSearch(
        'newer',
        DEVICE_BACKGROUND_PROCESS_SECTION,
        <BackgroundProcessSection open={() => {}} />,
      )}
    </>,
  );

  const shown = { ignore: 'script, style, [role="status"] *' };
  expect(await screen.findByText(notice, shown)).toBeVisible();
  await vi.waitFor(() => expect(searchedPage().getAttribute('aria-busy')).toBeNull());

  expect(screen.getAllByText(notice, shown)).toHaveLength(1);
});

test('in settings search a host that answers no status leaves no page waiting', async () => {
  installBridge('darwin', { status: null });
  render(
    inSettingsSearch(
      'qqzz',
      DEVICE_BACKGROUND_PROCESS_SECTION,
      <BackgroundProcessSection open={() => {}} />,
    ),
  );

  await vi.waitFor(() => expect(searchedPage().getAttribute('aria-busy')).toBeNull());
});

test('in settings search a Start at login match shows why its value is unknown', async () => {
  installBridge();
  const device = startupDevice();
  device.endpoint.answerLocal('device.startAtLogin.get', () => new Response(null, { status: 500 }));
  renderDevicePage(device, undefined, 'start at login');

  await vi.waitFor(() =>
    expect(within(searchedPage()).getByRole('group', { name: 'Start at login' })).toBeVisible(),
  );
  expect(within(searchedPage()).getByText(readNote)).toBeVisible();
});

test('the running settings leave the MCP address and copy action on Agent connections', async () => {
  installHostBridge('running');
  await act(async () => {
    renderDevicePage();
  });
  await screen.findByRole('combobox', { name: LOGIN });
  expect(screen.queryByRole('button', { name: 'Copy MCP URL' })).toBeNull();
  expect(screen.queryByText('MCP URL for HTTP clients')).toBeNull();
});

test.each(['running', 'could-not-start'] as const)(
  'a keyboard retry goes through Starting to %s and keeps focus on the section',
  async (outcome) => {
    const begin = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const calls = installHostBridge('could-not-start', {
      beforeConnecting: () => begin.promise,
      whileConnecting: finish.promise,
      outcome,
    });
    renderDevicePage();
    const down = "Folder sync and AI tools aren't running";
    await expectNotice(down);
    const section = screen.getByRole('group', { name: 'Startup and background' });
    const region = within(section).getByRole('status');
    const announcements = recordAnnouncements(region);
    const again = screen.getByRole('button', { name: 'Try again' });
    again.focus();
    await userEvent.keyboard('{Enter}');
    expect(again).toHaveAttribute('aria-disabled', 'true');
    expect(again).toHaveFocus();
    await userEvent.keyboard('{Enter}{Tab}{Enter}');
    expect(screen.getByRole('button', { name: 'Show log' })).toHaveFocus();
    expect(calls).toEqual(['start', 'show-log []']);
    await userEvent.tab({ shift: true });
    expect(again).toHaveFocus();
    await act(async () => begin.resolve());
    await expectNotice('Starting');
    expect(screen.queryByRole('button')).toBeNull();
    expect(section).toHaveFocus();
    expect(section.matches(':focus-visible')).toBe(true);
    expect(section.getBoundingClientRect().height).toBeGreaterThan(1);
    expect(section.getBoundingClientRect().width).toBeGreaterThan(1);
    expect(getComputedStyle(section).boxShadow).not.toBe('none');
    await act(async () => finish.resolve());
    if (outcome === 'running') {
      await screen.findByRole('combobox', { name: LOGIN });
      expect(screen.queryByText(down)).toBeNull();
      expect(announcements).toEqual(['Starting', runningNotice]);
      expect(region).toContainElement(screen.getByText(runningNotice));
    } else {
      await expectNotice(down);
      expect(screen.queryByRole('alert')).toBeNull();
    }
    expect(section).toHaveFocus();
    if (outcome === 'could-not-start') {
      await userEvent.keyboard('{Tab}');
      const returned = screen.getByRole('button', { name: 'Try again' });
      expect(returned).toHaveFocus();
      expect(returned.getAttribute('aria-disabled')).toBe('false');
      await userEvent.keyboard('{Enter}');
      expect(calls).toEqual(['start', 'show-log []', 'start']);
      await expectNotice(down);
    }
  },
);

test('reopening the tab while folder sync and AI tools are already running is silent', async () => {
  installHostBridge('could-not-start');
  const device = renderDevicePage();
  await expectNotice("Folder sync and AI tools aren't running");
  await act(async () => emitHostStatus('running'));
  expect(screen.getByRole('status').textContent).toBe(runningNotice);

  cleanup();
  renderDevicePage(device);
  const region = screen.getByRole('status');
  const announcements = recordAnnouncements(region);
  await screen.findByRole('combobox', { name: LOGIN });
  expect(region).toBeEmptyDOMElement();
  expect(announcements).toEqual([]);
});

test('starting at launch shows only a polite Starting notice', async () => {
  installHostBridge('connecting');
  render(<BackgroundProcessSection open={() => {}} />);
  await expectNotice('Starting');
  expect(screen.queryByRole('button')).toBeNull();
});

test.each([
  ['could-not-start', ["Folder sync and AI tools aren't running"]],
  ['newer-host', ['A newer version of OpenKnowledge Cloud is running. Update this app to use it.']],
  [
    'unverified',
    [
      "Couldn't verify folder sync and AI tools",
      "Don't force OpenKnowledge to quit, which can lose unsaved edits.",
    ],
  ],
  [
    'shutdown-unconfirmed',
    [
      "Couldn't restart folder sync and AI tools",
      "Don't force OpenKnowledge to quit, which can lose unsaved edits.",
    ],
  ],
] as const)(
  'moving from Starting to %s changes the text of the one polite region already on the tab',
  async (status, sentences) => {
    installHostBridge('connecting');
    render(<BackgroundProcessSection open={() => {}} />);
    const section = screen.getByRole('group', { name: 'Startup and background' });
    await waitFor(() => expect(within(section).getByRole('status')).toHaveTextContent('Starting'));
    const region = within(section).getByRole('status');
    act(() => emitHostStatus(status));
    for (const sentence of sentences) {
      await waitFor(() => expect(region.textContent).toContain(sentence));
    }
    expect(region.isConnected).toBe(true);
    expect(within(section).getAllByRole('status')).toEqual([region]);
    for (const button of within(section).queryAllByRole('button')) {
      expect(region).not.toContainElement(button);
    }
  },
);

test('a failed retry keeps focus and explains how to recover until the next try or status change', async () => {
  const retry = Promise.withResolvers<void>();
  let next: Promise<void> | undefined;
  const calls = installHostBridge('could-not-start', {
    failStart: 'EACCES: permission denied',
    beforeConnecting: () => next,
  });
  render(<BackgroundProcessSection open={() => {}} />);
  const again = await screen.findByRole('button', { name: 'Try again' });
  again.focus();
  await userEvent.keyboard('{Enter}');
  expect(await screen.findByRole('alert')).toHaveTextContent(
    "OpenKnowledge couldn't start. Try again, or check the log.",
  );
  expect(screen.queryByText(/EACCES/)).toBeNull();
  expect(again).toHaveFocus();
  await expectNotice("Folder sync and AI tools aren't running");
  next = retry.promise;
  await userEvent.keyboard('{Enter}');
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => retry.resolve());
  await screen.findByRole('alert');
  act(() => emitHostStatus('connecting'));
  await expectNotice('Starting');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(calls).toEqual(['start', 'start']);
});

test('a Try again that settles after the user moved on leaves their focus where it is', async () => {
  const begin = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  installHostBridge('could-not-start', {
    beforeConnecting: () => begin.promise,
    whileConnecting: finish.promise,
  });
  renderDevicePage(undefined, <a href="#elsewhere">Elsewhere</a>);
  (await screen.findByRole('button', { name: 'Try again' })).focus();
  await userEvent.keyboard('{Enter}{Tab}{Tab}');
  const elsewhere = screen.getByRole('link', { name: 'Elsewhere' });
  expect(elsewhere).toHaveFocus();
  await act(async () => begin.resolve());
  await expectNotice('Starting');
  expect(elsewhere).toHaveFocus();
  await act(async () => finish.resolve());
  await screen.findByRole('combobox', { name: LOGIN });
  expect(elsewhere).toHaveFocus();
});

test.each([
  ['unverified', "Couldn't verify folder sync and AI tools"],
  ['shutdown-unconfirmed', "Couldn't restart folder sync and AI tools"],
] as const)('%s explains the risk and where to find the log', async (status, message) => {
  installHostBridge(status);
  render(<BackgroundProcessSection open={() => {}} />);
  await expectNotice(message);
  await waitFor(() =>
    expect(screen.getByRole('paragraph').textContent).toBe(
      "Don't force OpenKnowledge to quit, which can lose unsaved edits. Check the log at /Users/me/.openknowledge-cloud/logs/background-host.log.",
    ),
  );
  await act(async () => {});
  expect(screen.getByRole('status').textContent).toBe(
    `${message} Don't force OpenKnowledge to quit, which can lose unsaved edits.`,
  );
  expect(screen.queryByRole('button')).toBeNull();
});

test.each([
  ['openknowledge', 'OpenKnowledge'],
  ['openknowledge-beta', 'OpenKnowledge Beta'],
] as const)(
  'newer-host notice names the running edition (%s -> %s)',
  async (cliCommandName, productName) => {
    installBridge('darwin', { status: 'newer-host', cliCommandName });
    render(<BackgroundProcessSection open={() => {}} />);
    await expectNotice(`A newer version of ${productName} is running. Update this app to use it.`);
  },
);

test('a build that offers no Start at login and has no icon row shows neither row', async () => {
  const place = Promise.withResolvers<null>();
  installBridge('darwin', { cliCommandName: 'openknowledge', iconPlace: () => place.promise });
  const device = createDeviceSettingsFixture();
  device.endpoint.serve({ offersStartAtLogin: false });
  renderDevicePage(device);
  expectLoading();
  await act(async () => place.resolve(null));
  await waitFor(() => expect(screen.queryByText('Loading')).toBeNull());
  expect(screen.queryByText(LOGIN)).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByText('Show icon in the menu bar')).toBeNull();
  expect(screen.queryByText('Keep running in the background')).toBeNull();
  expect(screen.queryByText(readNote)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

test.each(['unverified', 'shutdown-unconfirmed'] as const)(
  '%s keeps the data-loss warning when the log location cannot be loaded',
  async (status) => {
    const lookup = Promise.withResolvers<never>();
    let asked = false;
    installHostBridge(status, {
      addresses: () => {
        asked = true;
        return lookup.promise;
      },
    });
    render(<BackgroundProcessSection open={() => {}} />);
    await waitFor(() => expect(asked).toBe(true));
    await act(async () => lookup.reject(new Error('no addresses')));
    expect(
      screen.getByText("Don't force OpenKnowledge to quit, which can lose unsaved edits."),
    ).toBeVisible();
    expect(screen.queryByText(/Check the log at/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  },
);

test.each([
  ['could-not-start', "Folder sync and AI tools aren't running"],
  ['newer-host', 'A newer version of OpenKnowledge Cloud is running. Update this app to use it.'],
  ['unverified', "Couldn't verify folder sync and AI tools"],
  ['shutdown-unconfirmed', "Couldn't restart folder sync and AI tools"],
] as const)('the %s notice takes the place of the window message', async (status, message) => {
  installHostBridge(status);
  const device = createDeviceSettingsFixture();
  device.endpoint.setBackgroundHostStatus(status);
  render(
    <>
      <BackgroundProcessMessage />
      <BaseToaster />
    </>,
  );
  const lasting = "OpenKnowledge can't open a brain on this computer right now.";
  expect(await screen.findByText(lasting)).toBeVisible();
  const tab = render(<BackgroundProcessSection open={() => {}} />);
  const section = screen.getByRole('group', { name: 'Startup and background' });
  await waitFor(() => expect(within(section).getByRole('status').textContent).toContain(message));
  await waitFor(() => expect(screen.queryByText(lasting)).toBeNull());
  tab.unmount();
  expect(await screen.findByText(lasting)).toBeVisible();
});
