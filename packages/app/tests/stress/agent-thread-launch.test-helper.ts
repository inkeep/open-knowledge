import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { Page } from '@playwright/test';
import type { AgentCatalog } from '@/lib/acp/catalog';

export async function hideRegistryAgents(page: Page): Promise<void> {
  await page.route('**/v1/local/agents/catalog', async (route) => {
    const response = await route.fetch();
    const catalog = (await response.json()) as AgentCatalog;
    await route.fulfill({
      response,
      json: { ...catalog, agents: catalog.agents.filter((agent) => agent.source !== 'registry') },
    });
  });
}

export interface AgentThreadLaunch {
  readonly sender: string;
  readonly agentId: string | null;
  readonly prompt?: string | null;
  readonly documentPath?: string | null;
  readonly newChatSettings?: ResolvedNewChatSettings;
}

export async function sendAgentThreadLaunches(
  page: Page,
  launches: readonly AgentThreadLaunch[],
): Promise<void> {
  await page.evaluate((sent) => {
    const recorder = window as unknown as { launchOutcomes?: string[] };
    recorder.launchOutcomes ??= [];
    for (const { sender, agentId, prompt, documentPath, newChatSettings } of sent) {
      window.dispatchEvent(
        new CustomEvent('openknowledge:agent-thread-launch', {
          detail: {
            agent: agentId === null ? null : { source: 'custom', id: agentId },
            prompt: prompt ?? null,
            documentPath: documentPath ?? null,
            titleHint: null,
            attachments: null,
            ...(newChatSettings === undefined ? {} : { newChatSettings }),
            onSettled: (started: unknown) =>
              recorder.launchOutcomes?.push(`${sender}: ${String(started)}`),
          },
        }),
      );
    }
  }, launches);
}

export function launchOutcomes(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as { launchOutcomes?: string[] }).launchOutcomes ?? [],
  );
}
