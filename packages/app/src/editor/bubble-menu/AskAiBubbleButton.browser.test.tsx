import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { subscribeToAskAiBoxRequests } from '@/components/handoff/ask-ai-selection-events';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AskAiBubbleButton } from './AskAiBubbleButton';

function renderButton() {
  return renderWithI18n(
    <TooltipProvider>
      <AskAiBubbleButton />
    </TooltipProvider>,
  );
}

function hostAgentsInTheCloudDesktopApp(): void {
  setBrainRuntime(true);
  vi.stubGlobal('okDesktop', {
    config: { mcpLauncher: 'cloud' },
    agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
  });
}

afterEach(() => {
  cleanup();
  setBrainRuntime(false);
  vi.unstubAllGlobals();
  __resetServerCapabilitiesStoreForTests();
});

describe('Ask AI on the selection toolbar', () => {
  test('in the Cloud desktop app, pressing it opens the Ask AI box for the selection', async ({
    onTestFinished,
  }) => {
    hostAgentsInTheCloudDesktopApp();
    const requests: number[] = [];
    const stop = subscribeToAskAiBoxRequests(() => {
      requests.push(1);
      return true;
    });
    onTestFinished(stop);
    renderButton();

    await page.getByRole('button', { name: 'Ask AI' }).click();

    expect(requests).toHaveLength(1);
  });

  test('a local project, where agents always run, shows it', () => {
    renderButton();
    expect(screen.getByRole('button', { name: 'Ask AI' })).toBeTruthy();
  });

  test('a cloud project in the browser, where nothing can run an agent, hides it', () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: false });
    renderButton();
    expect(screen.queryByTestId('ask-ai-bubble-button')).toBeNull();
  });

  test('a store-backed folder whose server runs agents shows it', () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: true });
    renderButton();
    expect(screen.getByRole('button', { name: 'Ask AI' })).toBeTruthy();
  });
});
