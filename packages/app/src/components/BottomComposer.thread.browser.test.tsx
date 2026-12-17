import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { echoThread } from '@/components/acp/thread-view-socket.test-helper';
import { BottomComposer } from '@/components/BottomComposer';
import { __resetComposerDraftForTests } from '@/components/composer-draft-store';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { agentCommandsScope, rememberAnnouncedCommands } from '@/lib/acp/agent-commands';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const instruction = 'Summarize these notes';

for (const { scope, composer, text, context } of [
  {
    scope: 'document',
    composer: <BottomComposer documentPath="notes.md" />,
    text: instruction,
    context: /@notes\.md/,
  },
  {
    scope: 'folder',
    composer: <BottomComposer folderPath="research" />,
    text: instruction,
    context: /@research/,
  },
  {
    scope: 'brain',
    composer: <BottomComposer />,
    text: instruction,
    context: /this brain/,
  },
  {
    scope: 'slash command',
    composer: <BottomComposer documentPath="notes.md" />,
    text: '/review notes',
    context: /^\/review notes/,
  },
]) {
  test(`Ask AI sends a ${scope} prompt to the selected in-app agent without a local folder`, async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      setBrowserBrainId(null);
      localStorage.clear();
      reloadRegisteredAgentsFromStorage();
      __resetComposerDraftForTests();
    });
    const fetch = globalThis.fetch;
    const installed = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.origin === location.origin && url.pathname === '/v1/local/agents/installed') {
        return Promise.resolve(Response.json({ claude: false, codex: false, cursor: false }));
      }
      return fetch(input, init);
    });
    onTestFinished(() => installed.mockRestore());
    setBrowserBrainId(TEST_LOCAL_BRAIN_ID);
    const info = echoThread({ availableCommands: [{ name: 'review', description: 'Review' }] });
    registerAgent(info.agent);
    rememberAnnouncedCommands(agentCommandsScope(), [{ previous: undefined, info }]);
    const launches: AgentThreadLaunchDetail[] = [];
    onTestFinished(
      subscribeToAgentThreadLaunchRequests((request) => {
        launches.push(request);
        request.onSettled?.(true);
      }),
    );
    renderWithI18n(
      <TooltipProvider>
        <PageListProvider enabled={false}>
          <ExternalHandoffGateProvider>{composer}</ExternalHandoffGateProvider>
        </PageListProvider>
      </TooltipProvider>,
    );

    const draft = page.getByRole('textbox', { name: 'Ask AI' });
    await draft.fill(text);
    await expect.element(page.getByTestId('ask-ai-send')).toBeEnabled();
    await draft.click();
    await expect.element(draft).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    expect(launches).toMatchObject([
      {
        agent: { source: info.agent.source, id: info.agent.id },
        titleHint: text,
        prompt: expect.stringMatching(context),
      },
    ]);
    expect(launches[0]?.prompt).toContain(text);
  });
}
