import { screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConnectingBanner } from './ConnectingBanner';
import { BaseToaster } from './ui/base-toast';

const collab = vi.hoisted(() => ({
  lastError: { kind: 'error', code: 'network' } as
    | { kind: 'error'; code: 'network' }
    | { kind: 'null-collab' },
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: null,
    collabTerminal: true,
    collabLastError: collab.lastError,
    retryCollab: () => {},
  }),
  useOpenBlobRunner: () => null,
}));

function setDesktopBridge(value: { cliCommandName: string } | undefined): void {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value });
}

function renderBanner(): void {
  renderWithI18n(
    <>
      <ConnectingBanner />
      <BaseToaster />
    </>,
  );
}

async function errorBannerText(): Promise<string> {
  const card = await screen.findByRole('dialog', { name: /collab server/i });
  expect(card).toHaveAttribute('data-type', 'error');
  return card.textContent;
}

afterEach(() => {
  collab.lastError = { kind: 'error', code: 'network' };
  setDesktopBridge(undefined);
});

describe('ConnectingBanner when the collab server cannot be reached', () => {
  test.each([
    ['openknowledge', 'OpenKnowledge'],
    ['openknowledge-beta', 'OpenKnowledge Beta'],
    ['openknowledge-cloud', 'OpenKnowledge Cloud'],
  ])(
    'the %s desktop app suggests reopening %s or collecting a diagnostic bundle',
    async (command, productName) => {
      setDesktopBridge({ cliCommandName: command });
      renderBanner();
      expect(await errorBannerText()).toContain(
        `Couldn't reach collab server — network error. Try quitting and reopening ${productName}, or collect logs with ${command} diagnose bundle.`,
      );
    },
  );

  test('a browser tab suggests retrying or collecting a diagnostic bundle', async () => {
    renderBanner();
    expect(await errorBannerText()).toContain(
      "Couldn't reach collab server — network error. Try again, or collect logs with openknowledge diagnose bundle.",
    );
  });
});

test.each(['browser', 'openknowledge', 'openknowledge-beta', 'openknowledge-cloud'])(
  'a missing collab server in %s suggests reopening the brain',
  async (cliCommandName) => {
    if (cliCommandName !== 'browser') setDesktopBridge({ cliCommandName });
    collab.lastError = { kind: 'null-collab' };
    renderBanner();
    expect(await errorBannerText()).toContain(
      'No collab server for this worktree. Reopen the brain.',
    );
  },
);
