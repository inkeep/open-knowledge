import { i18n } from '@lingui/core';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { subscribeToAskAiBoxRequests } from '@/components/handoff/ask-ai-selection-events';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { AskAiBubbleButton } from './AskAiBubbleButton';

i18n.load('en', {});
i18n.activate('en');

function renderButton() {
  return render(
    <TooltipProvider>
      <AskAiBubbleButton />
    </TooltipProvider>,
  );
}

function hostAgentsInTheCloudDesktopApp(): void {
  setBrainRuntime(true);
  (window as { okDesktop?: unknown }).okDesktop = {
    config: { mcpLauncher: 'cloud' },
    agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
  };
}

afterEach(() => {
  cleanup();
  setBrainRuntime(false);
  Reflect.deleteProperty(window, 'okDesktop');
  __resetServerCapabilitiesStoreForTests();
});

describe('Ask AI on the selection toolbar', () => {
  test('in the Cloud desktop app, pressing it opens the Ask AI box for the selection', () => {
    hostAgentsInTheCloudDesktopApp();
    const requests: number[] = [];
    const stop = subscribeToAskAiBoxRequests(() => {
      requests.push(1);
      return true;
    });
    renderButton();

    fireEvent.click(screen.getByRole('button', { name: 'Ask AI' }));
    stop();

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
