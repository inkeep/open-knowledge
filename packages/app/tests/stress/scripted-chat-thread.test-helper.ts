import { randomUUID } from 'node:crypto';
import type { Locator } from '@playwright/test';
import { test as base, expect, stubAgentCatalog, waitForActiveProviderSynced } from './_helpers';
import {
  type ScriptedAgentOptions,
  type ScriptedTurns,
  withScriptedChatAgent,
} from './scripted-chat-agent.test-helper';

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface ScriptedThread {
  readonly surface: Locator;
  readonly threadId: string;
  submit(prompt: string): Promise<void>;
  send(prompt: string): Promise<void>;
  openGate(name: string): void;
  row(title: string): Locator;
  card(title: string): Locator;
  foldedRow(label: string): Locator;
}

type WithScriptedThread = (
  turns: ScriptedTurns,
  use: (thread: ScriptedThread) => Promise<void>,
  options?: ScriptedAgentOptions,
) => Promise<void>;

export const test = base.extend<{ withScriptedThread: WithScriptedThread }>({
  withScriptedThread: async ({ page, api, workerServer }, provide) => {
    await stubAgentCatalog(page);
    await provide(async (turns, use, options) => {
      const documentPath = `scripted-chat-${randomUUID()}`;
      await api.seedDocs([{ name: documentPath, markdown: '# Scripted chat\n' }]);
      await withScriptedChatAgent(
        workerServer,
        turns,
        async (agent) => {
          await page.goto(`/#/${documentPath}.md`);
          await waitForActiveProviderSynced(page);
          await page.getByTestId('header-pane-button-agents').click();
          const surface = page.locator('[data-slot="pane-card"][data-pane="agents"]');
          await surface.locator(`[role="tab"][data-tab-id="${agent.threadId}"]`).click();
          const composer = surface.getByTestId('agent-thread-composer');
          const titled = (title: string) => ({ name: new RegExp(`^${escaped(title)}\\b`) });
          const submit = async (prompt: string): Promise<void> => {
            await expect(surface.getByRole('button', { name: 'Stop' })).toBeHidden();
            await composer.click();
            await page.keyboard.insertText(prompt);
            await surface.getByTestId('agent-thread-send').click();
          };
          await use({
            surface,
            threadId: agent.threadId,
            submit,
            openGate: agent.openGate,
            row: (title) => surface.getByRole('button', titled(title)),
            card: (title) =>
              surface
                .getByTestId('agent-thread-tool-call')
                .filter({ has: page.getByRole('button', titled(title)) }),
            foldedRow: (label) =>
              surface
                .getByTestId('agent-thread-tool-group-expand')
                .and(surface.getByRole('button', titled(label))),
            send: async (prompt) => {
              await submit(prompt);
              await expect(
                surface.getByTestId('agent-thread-user-message').filter({ hasText: prompt }),
              ).toBeVisible();
            },
          });
        },
        options,
      );
    });
  },
});
