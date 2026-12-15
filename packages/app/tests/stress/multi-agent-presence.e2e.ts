import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BROADCASTER_EVICTION_MS,
  CONCURRENT_REPLACE_WINDOW_MS,
} from '@inkeep/openknowledge-server';
import {
  expect,
  isConcurrentOverwriteRefusal,
  test,
  waitForActiveProviderSynced,
  waitForSystemProviderSynced,
} from './_helpers';

function agentId(label: string): string {
  return `${label}-${crypto.randomUUID().slice(0, 8)}`;
}

test.describe('multi-agent presence — single-row PresenceBar (FR-9)', () => {
  test('seeding docs publishes no unrequested agent presence', async ({ api, baseURL }) => {
    await api.seedDocs([{ name: 'previous', markdown: '# previous' }]);
    const started = performance.now();
    await api.writeAsAgent('previous', '# earlier edit', {
      agentId: agentId('previous'),
      agentName: 'Claude',
      clientName: 'claude-code',
    });
    const url = `${baseURL}/v1/local/metrics/agent-presence`;
    const before = await fetch(url);
    expect(before.ok).toBe(true);
    expect(Object.values((await before.json()).presence)).toContainEqual(
      expect.objectContaining({ displayName: 'Claude', currentDoc: 'previous.md' }),
    );
    const readPresence = async () => {
      const response = await fetch(url);
      expect(response.ok).toBe(true);
      return response.json();
    };
    const observeReset = async () => {
      await expect
        .poll(readPresence, { timeout: BROADCASTER_EVICTION_MS })
        .toEqual({ presence: {} });
      expect(performance.now() - started).toBeLessThan(BROADCASTER_EVICTION_MS);
    };
    await Promise.all([
      api.seedDocs([{ name: 'seed-presence-contract', markdown: '# seeded' }]),
      observeReset(),
    ]);
    expect(await readPresence()).toEqual({ presence: {} });
  });

  test('seeding docs keeps the project config the caller wrote before seeding', async ({
    api,
    workerServer,
  }) => {
    const configDir = join(workerServer.contentDir, '.openknowledge');
    const configPath = join(configDir, 'config.yml');
    const originalConfig = existsSync(configPath) ? readFileSync(configPath) : null;
    const callerConfig = 'validation:\n  links: off\n';
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, callerConfig, 'utf-8');
    try {
      await api.seedDocs([{ name: 'seed-config-contract', markdown: '# seeded' }]);

      expect(existsSync(configPath)).toBe(true);
      expect(readFileSync(configPath, 'utf-8')).toBe(callerConfig);
    } finally {
      if (originalConfig !== null) writeFileSync(configPath, originalConfig);
      else rmSync(configPath, { force: true });
    }
  });

  test('two distinct agents on the same doc render as two badges (bug-bash repro)', async ({
    page,
    api,
  }) => {
    const docFoo = `doc-mp-foo-${crypto.randomUUID().slice(0, 8)}`;
    await api.seedDocs([{ name: docFoo, markdown: '# foo' }]);

    await page.addInitScript(() => localStorage.setItem('ok-acp-follow-file-v1', '0'));
    await page.goto(`/#/${docFoo}.md`);
    await waitForSystemProviderSynced(page);
    await waitForActiveProviderSynced(page);
    const bar = page.locator('[data-slot="presence-bar"]');

    const claudeId = agentId('claude');
    const cursorId = agentId('cursor');
    await api.writeAsAgent(docFoo, '# Claude was here', {
      agentId: claudeId,
      agentName: 'Claude',
      clientName: 'claude-code',
    });
    await expect
      .poll(
        async () => {
          try {
            await api.writeAsAgent(docFoo, '# Cursor was here', {
              agentId: cursorId,
              agentName: 'Cursor',
              clientName: 'cursor',
            });
            return true;
          } catch (error) {
            if (isConcurrentOverwriteRefusal(error)) return false;
            throw error;
          }
        },
        { timeout: CONCURRENT_REPLACE_WINDOW_MS * 2, intervals: [100, 250, 500] },
      )
      .toBe(true);

    await expect
      .poll(
        async () => ({
          claude: await bar
            .locator('[data-presence-badge="agent"][aria-label="Follow Claude"]')
            .count(),
          cursor: await bar
            .locator('[data-presence-badge="agent"][aria-label="Follow Cursor"]')
            .count(),
        }),
        { timeout: 10_000, intervals: [100, 250, 500] },
      )
      .toEqual({ claude: 1, cursor: 1 });
  });

  test('cross-doc agent renders in the same presence bar, marked cross-doc', async ({
    page,
    api,
  }) => {
    const docFoo = `doc-mp-cross-foo-${crypto.randomUUID().slice(0, 8)}`;
    const docBar = `doc-mp-cross-bar-${crypto.randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      { name: docFoo, markdown: '# foo' },
      { name: docBar, markdown: '# bar' },
    ]);

    await page.goto(`/#/${docFoo}.md`);
    await waitForSystemProviderSynced(page);
    const bar = page.locator('[data-slot="presence-bar"]');

    await api.writeAsAgent(docFoo, '# Claude on foo', {
      agentId: agentId('claude-foo'),
      agentName: 'Claude',
      clientName: 'claude-code',
    });
    await api.writeAsAgent(docBar, '# Cursor on bar', {
      agentId: agentId('cursor-bar'),
      agentName: 'Cursor',
      clientName: 'cursor',
    });

    await expect
      .poll(
        async () => ({
          claude: await bar
            .locator(
              '[data-presence-badge="agent"]:not([data-presence-crossdoc])[aria-label*="Claude"]',
            )
            .count(),
          cursor: await bar
            .locator(
              '[data-presence-badge="agent"][data-presence-crossdoc="true"][aria-label*="Cursor"]',
            )
            .count(),
        }),
        { timeout: 10_000, intervals: [100, 250, 500] },
      )
      .toEqual({ claude: 1, cursor: 1 });
  });

  test('clicking a cross-doc avatar follows the agent to the page it writes next', async ({
    page,
    api,
  }) => {
    const docFoo = `doc-mp-nav-foo-${crypto.randomUUID().slice(0, 8)}`;
    const docBar = `doc-mp-nav-bar-${crypto.randomUUID().slice(0, 8)}`;
    const cursorBarId = agentId('cursor-nav-bar');
    await api.seedDocs([
      { name: docFoo, markdown: '# foo' },
      { name: docBar, markdown: '# bar body' },
    ]);

    await page.addInitScript(() => localStorage.setItem('ok-acp-follow-file-v1', '0'));
    const bar = page.locator('[data-slot="presence-bar"]');
    const crossDocAvatar = bar.locator(
      '[data-presence-badge="agent"][data-presence-crossdoc="true"][aria-label="Follow Cursor"]',
    );
    const releaseListing = Promise.withResolvers<void>();
    let listingHeld = false;
    await page.route(/\/v1\/brains\/[^/]+\/files(?:\?|$)/, async (route) => {
      listingHeld = true;
      await releaseListing.promise;
      await route.continue();
    });
    try {
      await page.goto(`/#/${docFoo}.md`);
      await waitForSystemProviderSynced(page);
      await api.writeAsAgent(docFoo, '# Claude on foo', {
        agentId: agentId('claude-nav-foo'),
        agentName: 'Claude',
        clientName: 'claude-code',
      });
      await api.writeAsAgent(docBar, '# Cursor on bar', {
        agentId: cursorBarId,
        agentName: 'Cursor',
        clientName: 'cursor',
      });

      await expect(crossDocAvatar).toBeVisible({ timeout: 10_000 });
      await expect(crossDocAvatar).toHaveAttribute('data-presence-mode', 'idle');
      await expect.poll(() => listingHeld).toBe(true);
      expect(await page.evaluate(() => Boolean(window.__activeProvider))).toBe(false);
      await crossDocAvatar.click();
    } finally {
      releaseListing.resolve();
      await page.unrouteAll({ behavior: 'wait' });
    }

    expect(page.url()).toContain(`#/${docFoo}.md`);
    await expect(
      bar.getByRole('button', { name: 'Follow Cursor', exact: true, pressed: true }),
    ).toBeVisible();
    await api.writeAsAgent(docBar, '# Cursor on bar, edited again', {
      agentId: cursorBarId,
      agentName: 'Cursor',
      clientName: 'cursor',
    });
    await expect.poll(() => page.url()).toContain(`#/${docBar}.md`);
    await expect(
      page.locator('[data-active-tab="true"][data-preview-tab="true"]').getByRole('button', {
        name: `${docBar}.md`,
        exact: true,
      }),
    ).toBeVisible();
  });

  test('an agent can be followed without a document selected', async ({ page, api }) => {
    const firstPage = `doc-mp-initial-${crypto.randomUUID().slice(0, 8)}`;
    const docBar = `doc-mp-nodoc-bar-${crypto.randomUUID().slice(0, 8)}`;
    const cursorBarId = agentId('cursor-nodoc-bar');
    await api.seedDocs([
      { name: firstPage, markdown: '# initial' },
      { name: docBar, markdown: '# bar body' },
    ]);

    await page.goto('/');
    await waitForSystemProviderSynced(page);
    const bar = page.locator('[data-slot="presence-bar"]');

    expect(page.url()).not.toContain(`#/${docBar}.md`);

    await api.writeAsAgent(firstPage, '# Cursor on the initial page', {
      agentId: cursorBarId,
      agentName: 'Cursor',
      clientName: 'cursor',
    });

    const crossDocAvatar = bar.locator(
      '[data-presence-badge="agent"][data-presence-crossdoc="true"][aria-label="Follow Cursor"]',
    );
    await expect(crossDocAvatar).toBeVisible({ timeout: 10_000 });
    await expect(crossDocAvatar).toHaveAttribute('data-presence-mode', 'idle');
    await crossDocAvatar.click();
    await expect(
      bar.getByRole('button', { name: 'Follow Cursor', exact: true, pressed: true }),
    ).toBeVisible();
    expect(page.url()).not.toContain(`#/${docBar}.md`);
    await api.writeAsAgent(docBar, '# Cursor on the next page', {
      agentId: cursorBarId,
      agentName: 'Cursor',
      clientName: 'cursor',
    });
    await expect.poll(() => page.url()).toContain(`#/${docBar}.md`);
  });
});
