import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { resetPageAccountForTests } from '@/lib/page-account';
import { unreadableDeviceSettingsResponse } from '@/settings/root/device-settings-response.test-helper';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';
import { terminalPaneAnswers } from './terminal-pane-answers.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

beforeEach(resetPageAccountForTests);

afterEach(() => {
  cleanup();
  queryClient.clear();
  window.history.replaceState(null, '', '/');
});

function installUpdateCheck(): void {
  Object.defineProperty(window.okDesktop, 'onUpdateManualCheck', { value: () => () => {} });
}

test('a desktop account page lists its personal pages, and the Settings menu opens Profile', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/workspaces',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
    },
  });
  await opened.shownAt('/~/account/workspaces');

  const pages = await screen.findByRole('list', { name: 'You' });
  expect(
    within(pages)
      .getAllByRole('link')
      .map((link) => link.textContent),
  ).toEqual(['Profile', 'Appearance and editing', 'Hotkeys', 'Workspaces']);
  await userEvent.click(screen.getByRole('button', { name: 'Account menu for Sam' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));

  await opened.shownAt('/~/account/profile');
  expect(await screen.findByRole('heading', { name: 'Profile', level: 1 })).toBeVisible();
});

test('the signed-in desktop redirects the Diagnostics page to Appearance and editing', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/diagnostics',
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
  });

  await opened.shownAt('/~/account');
  expect(
    await screen.findByRole('heading', { name: 'Appearance and editing', level: 1 }),
  ).toBeVisible();
});

test('Agent connections is a This Mac page and Open returns to it after a refused change', async () => {
  const write = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/agent-connections',
    terminal: { ...terminalPaneAnswers(), cliInstalledMap: async () => ({ codex: true }) },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('device.settings.update', () => {
        started.resolve();
        return write.promise;
      });
      endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
    },
  });

  await opened.shownAt('/~/account/agent-connections');
  expect(await screen.findByRole('heading', { name: 'Agent connections', level: 1 })).toBeVisible();
  const pages = await screen.findByRole('list', { name: 'You' });
  expect(
    within(pages)
      .getAllByRole('link')
      .map((link) => link.textContent),
  ).toEqual(['Profile', 'Appearance and editing', 'Hotkeys', 'Workspaces']);
  const device = await screen.findByRole('list', { name: 'This Mac' });
  expect(within(device).getByRole('link', { name: 'Agent connections' })).toHaveAttribute(
    'aria-current',
    'page',
  );

  const toggle = page.getByRole('switch', { name: 'Codex CLI' });
  try {
    await toggle.click();
    await started.promise;
    await userEvent.click(within(pages).getByRole('link', { name: 'Profile' }));
    await opened.shownAt('/~/account/profile');
    await expect.element(toggle).not.toBeInTheDocument();
  } finally {
    write.resolve(unreadableDeviceSettingsResponse('The device settings could not be changed.'));
  }
  const failure = page.getByRole('dialog', { name: 'Not saved', exact: true });
  const open = failure.getByRole('button', { name: 'Open', exact: true });
  await expect.element(open).toBeVisible();
  expect(open.element().querySelector('svg.lucide-chevron-right')).toHaveAttribute(
    'aria-hidden',
    'true',
  );
  await open.click();
  await opened.shownAt('/~/account/agent-connections');
  await expect.element(toggle).toBeChecked();
});

test('a Settings request reaches a device page while a desktop brain is opening', async () => {
  const address = '/this-device/3f2504e0-4f89-41d3-9a0c-0305e82c3301/';
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: address,
    answers: { open: () => new Promise(() => {}) },
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
  });
  opened.bridge.sendTarget({ kind: 'settings', section: 'agent-connections' });
  await opened.shownAt('/~/account/agent-connections');
  expect(await screen.findByRole('heading', { name: 'Agent connections', level: 1 })).toBeVisible();
});

test.each([
  { signedIn: true, landing: '/~/account/profile' },
  { signedIn: false, landing: '/~/account/agent-connections' },
])(
  'bare Settings without a brain reaches an available destination (signed in: $signedIn)',
  async ({ signedIn, landing }) => {
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startTarget: { kind: 'settings' },
      prepare: (endpoint) => {
        answerDesktopAccount(endpoint, () => signedIn);
        endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
        endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
        endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
      },
      beforeStart: () => {
        installUpdateCheck();
        Object.defineProperty(window.okDesktop?.config, 'mcpLauncher', { value: 'cloud' });
        const host = window.okDesktop?.cloud?.backgroundHost;
        if (!host) throw new Error('Desktop Settings requires a background host');
        Object.assign(host, { addresses: async () => null });
      },
    });
    await opened.shownAt(landing);
    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: signedIn ? 'Profile' : 'Agent connections',
      }),
    ).toBeVisible();
  },
);

test.each([
  { signedIn: true, landing: '/~/account/profile', heading: 'Profile' },
  { signedIn: false, landing: '/~/account/agent-connections', heading: 'Agent connections' },
])(
  'bare Settings sent to a shown window lands on the first offered page (signed in: $signedIn)',
  async ({ signedIn, landing, heading }) => {
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startAddress: '/this-device/',
      prepare: (endpoint) => {
        answerDesktopAccount(endpoint, () => signedIn);
        endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
        endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
        endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
      },
      beforeStart: () => {
        installUpdateCheck();
        Object.defineProperty(window.okDesktop?.config, 'mcpLauncher', { value: 'cloud' });
        const host = window.okDesktop?.cloud?.backgroundHost;
        if (!host) throw new Error('Desktop Settings requires a background host');
        Object.assign(host, { addresses: async () => null });
      },
    });
    await opened.shownAt('/this-device/');
    opened.bridge.sendTarget({ kind: 'settings' });
    await opened.shownAt(landing);
    expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeVisible();
  },
);

test('a desktop settings address for agent-connections opens the This Mac page, not the dialog', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'settings', section: 'agent-connections' },
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
    beforeStart: installUpdateCheck,
  });

  await opened.shownAt('/~/account/agent-connections');
  expect(await screen.findByRole('heading', { name: 'Agent connections', level: 1 })).toBeVisible();
  expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
});

test('a desktop window on /~/account/profile goes Home when its account leaves', async () => {
  let signedIn = true;
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/profile',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => signedIn);
      endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
    },
  });
  await opened.shownAt('/~/account/profile');
  await screen.findByRole('heading', { name: 'Profile', level: 1 });

  await act(async () => {
    signedIn = false;
    opened.endpoint.sendEvent('account');
  });

  await opened.shownAt('/this-device/');
  expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
});
