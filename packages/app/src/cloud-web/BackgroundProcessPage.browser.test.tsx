import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { resetPageAccountForTests } from '@/lib/page-account';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanupCloudWeb();
  resetPageAccountForTests();
});

const path = '/~/account/background-process';

test.each([
  { signedIn: true, platform: 'win32', device: 'This PC' },
  { signedIn: false, platform: 'linux', device: 'This computer' },
] as const)(
  'the Settings sidebar opens Startup and background on $device (signed in: $signedIn)',
  async ({ signedIn, platform, device }) => {
    const opened = await act(() =>
      openDesktopWindow({
        windowKind: 'main',
        startAddress: '/~/account/hotkeys',
        members: { platform },
        prepare: (endpoint) => answerDesktopAccount(endpoint, () => signedIn),
      }),
    );
    const personal = await screen.findByRole('list', { name: 'You' });
    const group = screen.getByRole('list', { name: device });
    expect(personal.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'This Mac' })).toBeNull();
    const link = within(group).getByRole('link', { name: 'Startup and background' });
    link.focus();
    await userEvent.keyboard('{Enter}');
    await opened.shownAt(path);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Startup and background' }),
    ).toBeVisible();
    const section = await screen.findByRole('group', { name: 'Startup and background' });
    expect(within(section).getByText('Loading').closest('[aria-busy="true"]')).toBeVisible();
    expect(within(section).queryByRole('switch')).toBeNull();
  },
);

test.each([true, false])(
  'the native Settings address opens Startup and background on this Mac (signed in: %s)',
  async (signedIn) => {
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startTarget: { kind: 'settings', section: 'background-process' },
      prepare: (endpoint) => answerDesktopAccount(endpoint, () => signedIn),
    });
    await opened.shownAt(path);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Startup and background' }),
    ).toBeVisible();
    const device = await screen.findByRole('list', { name: 'This Mac' });
    expect(within(device).getByRole('link', { name: 'Startup and background' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  },
);

test('Agent connections is first in This Mac and uses the agents pane glyph', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'settings', section: 'background-process' },
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => false),
  });
  await opened.shownAt(path);
  const device = await screen.findByRole('list', { name: 'This Mac' });
  const agentConnections = within(device).getByRole('link', { name: 'Agent connections' });
  expect(within(device).getAllByRole('link')[0]).toBe(agentConnections);
  expect(agentConnections.querySelector('svg.lucide-sparkles')).toBeVisible();
});

test('the web app redirects the device page to Appearance and editing', async () => {
  const opened = renderCloudWebAt(path, {});
  await opened.shownAt('/~/account');
  await waitFor(() =>
    expect(screen.getByRole('heading', { level: 1, name: 'Appearance and editing' })).toBeVisible(),
  );
  await waitFor(() => expect(screen.getByRole('list', { name: 'You' })).toBeVisible());
  expect(screen.queryByRole('list', { name: /This (computer|Mac|PC)/ })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Startup and background' })).toBeNull();
});
