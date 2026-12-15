import { realpathSync } from 'node:fs';
import { AGENT_REGISTRY, type HostSnapshot } from '@inkeep/openknowledge-core';
import type { Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';
import {
  type HandoffMockConfig,
  installHandoffMocks,
  readCapturedHandoff,
} from './fixtures/handoff-mocks';

const DOC_NAME = 'handoff-test-doc';
const DOC_MARKDOWN = '# Handoff Test Doc\n\nBody paragraph for the handoff matrix.';

function resolvedContentDir(contentDir: string): string {
  try {
    return realpathSync(contentDir);
  } catch {
    return contentDir;
  }
}

function disconnectedAgentSnapshot(): HostSnapshot {
  return {
    probes: {
      env: 'desktop',
      satisfiers: Object.fromEntries(
        Object.values(AGENT_REGISTRY).flatMap((agent) =>
          agent.satisfiers
            .filter((satisfier) => satisfier.probe.mode === 'probeable')
            .map((satisfier) => [satisfier.id, { state: 'absent', strictness: [] }] as const),
        ),
      ),
    },
    detection: { detected: ['claude', 'codex', 'cursor'], probed: true },
  };
}

function seededDocRow(page: Page) {
  return page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: `${DOC_NAME}.md`, exact: true });
}

async function seedAndNavigate(
  page: Page,
  api: { seedDocs: (docs: Array<{ name: string; markdown: string }>) => Promise<void> },
): Promise<void> {
  await api.seedDocs([{ name: DOC_NAME, markdown: DOC_MARKDOWN }]);
  await page.goto(`/#/${DOC_NAME}.md`);
  await waitForActiveProviderSynced(page);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await expect(seededDocRow(page)).toBeVisible({ timeout: 15_000 });
}

async function openHandoffSubmenu(page: Page): Promise<void> {
  await seededDocRow(page).click({ button: 'right' });
  const submenuTrigger = page.getByRole('menuitem', { name: 'Open with AI' });
  await expect(submenuTrigger).toBeVisible({ timeout: 10_000 });
  await submenuTrigger.click();
}

async function registerInAppAgents(
  page: Page,
  agents: ReadonlyArray<{ source: string; id: string; name: string }>,
): Promise<void> {
  await page.addInitScript((list: ReadonlyArray<{ source: string; id: string }>) => {
    const first = list[0];
    window.localStorage.setItem(
      'ok-acp-registered-agents-v1',
      JSON.stringify({ agents: list, defaultKey: first ? `${first.source}:${first.id}` : null }),
    );
  }, agents);
}

async function waitForProbeSettled(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        return await page.evaluate(() => {
          // biome-ignore lint/suspicious/noExplicitAny: test-only global attachment.
          const mocks = (window as any).__handoffMocks__;
          return Boolean(mocks?.installedAgentsFetchResolved);
        });
      },
      { timeout: 10_000 },
    )
    .toBe(true);
}

test.describe('handoff — 9-cell matrix', () => {
  test('cell 4: Web — the Claude row shows when the probe reports Claude installed', async ({
    page,
    api,
  }) => {
    const cfg: HandoffMockConfig = {
      install: { claude: true, codex: true, cursor: true },
    };
    await installHandoffMocks(page, cfg);
    await seedAndNavigate(page, api);

    await waitForProbeSettled(page);
    await openHandoffSubmenu(page);

    await expect(page.getByTestId('file-tree-open-in-claude-code')).toBeVisible();
  });

  test('cell 5: Web Cursor happy path → POST /v1/local/agents/hand-off (target=cursor, workspacePath) + cursor:// URL', async ({
    page,
    api,
    workerServer,
  }) => {
    const cfg: HandoffMockConfig = {
      install: { claude: true, codex: true, cursor: true },
    };
    await installHandoffMocks(page, cfg);
    await seedAndNavigate(page, api);

    await waitForProbeSettled(page);
    await openHandoffSubmenu(page);

    await page.getByTestId('file-tree-open-in-cursor').click();

    await expect
      .poll(async () => (await readCapturedHandoff(page)).handoffApiCalls.length, {
        timeout: 5_000,
      })
      .toBe(1);
    const captured = await readCapturedHandoff(page);
    const call = captured.handoffApiCalls[0];
    expect(call?.target).toBe('cursor');
    expect(call?.workspacePath).toBe(resolvedContentDir(workerServer.contentDir));
    const u = new URL(call?.url ?? '');
    expect(u.protocol).toBe('cursor:');
    expect(u.hostname).toBe('anysphere.cursor-deeplink');
    expect(u.pathname).toBe('/prompt');
    expect(u.searchParams.get('mode')).toBe('agent');
    expect(u.searchParams.get('text')).toBeTruthy();
    expect(u.searchParams.get('workspace')).toBeTruthy();

    await expect(page.getByText('Opened in Cursor.')).toBeVisible();

    expect(captured.openExternalCalls.length).toBe(0);
    expect(captured.anchorClicks.length).toBe(0);
  });

  test('cell 7: Web — every per-target external-app row hidden, seeded in-app agent rows still offered, no claude.ai fallback', async ({
    page,
    api,
  }) => {
    const cfg: HandoffMockConfig = {
      install: { claude: false, codex: false, cursor: false },
    };
    await installHandoffMocks(page, cfg);
    await registerInAppAgents(page, [{ source: 'registry', id: 'claude-acp', name: 'Claude' }]);
    await seedAndNavigate(page, api);

    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => consoleErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await waitForProbeSettled(page);
    await openHandoffSubmenu(page);

    for (const id of ['claude-code', 'codex', 'cursor']) {
      await expect(page.getByTestId(`file-tree-open-in-${id}`)).toHaveCount(0);
    }
    await expect(page.getByTestId('open-in-agent-claude-web-fallback')).toHaveCount(0);
    await expect(page.getByTestId('file-tree-open-in-thread-claude-acp')).toBeVisible();
    await expect(page.getByTestId('file-tree-open-in-empty')).toHaveCount(0);

    expect(consoleErrors.filter((e) => !e.includes('net::') && !e.includes('favicon'))).toEqual([]);

    const captured = await readCapturedHandoff(page);
    expect(captured.anchorClicks).toEqual([]);
    expect(captured.openExternalCalls).toEqual([]);
  });

  test('setup save failure keeps the blocking dialog usable without dispatching', async ({
    page,
    api,
  }) => {
    const cfg: HandoffMockConfig = {
      install: { claude: true, codex: true, cursor: true },
    };
    await installHandoffMocks(page, cfg);
    await page.unroute('**/v1/local/agents/apply-integrations');
    let applyCalls = 0;
    await page.route('**/v1/local/agents/apply-integrations', async (route) => {
      applyCalls++;
      if (applyCalls === 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            actions: [],
            conflicts: [],
            withheld: [],
            snapshot: disconnectedAgentSnapshot(),
          }),
        });
        return;
      }
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          defined: false,
          code: 'SERVICE_UNAVAILABLE',
          message: 'unavailable',
        }),
      });
    });
    await seedAndNavigate(page, api);

    await waitForProbeSettled(page);
    await openHandoffSubmenu(page);
    await page.getByTestId('file-tree-open-in-cursor').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Save changes' }).click();

    await expect(dialog.getByRole('alert')).toContainText(
      'Something went wrong. Please try again.',
    );
    await expect(dialog.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect((await readCapturedHandoff(page)).handoffApiCalls).toEqual([]);
  });
});
