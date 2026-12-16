import { basename } from 'node:path';
import type { Page } from '@playwright/test';
import {
  acpCatalogBody,
  contrastRatioOf,
  expect,
  readContrastPair,
  settledHeaderFit,
  settleFrames,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const APP_HEADER_PX = 44;

async function measureShell(page: Page) {
  return await page.evaluate(() => {
    const rectOf = (selector: string) => {
      const el = document.querySelector(selector);
      if (el == null) throw new Error(`measureShell: ${selector} is not in the document`);
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, right: r.right, height: r.height };
    };
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
      clientHeight: document.documentElement.clientHeight,
      header: rectOf('header[data-app-header]'),
      shell: rectOf('[data-slot="sidebar-wrapper"]'),
      fileList: rectOf('[data-slot="sidebar-container"]'),
      editorCard: rectOf('[data-slot="pane-card"][data-pane="editor"]'),
      tabRow: rectOf('header[data-editor-header]'),
      filesCover: document.querySelector('[data-files-cover]')
        ? rectOf('[data-files-cover]')
        : null,
    };
  });
}

async function expectHeaderClaimsTheTop(page: Page, filesPresentation: 'cover' | 'none') {
  const m = await measureShell(page);
  expect(m.header).toMatchObject({ top: 0, height: APP_HEADER_PX, right: m.innerWidth });
  expect(m.shell.top).toBe(APP_HEADER_PX);
  expect(m.shell.bottom).toBe(m.innerHeight);
  expect(m.editorCard.top).toBe(APP_HEADER_PX);
  if (filesPresentation === 'none') {
    expect(m.filesCover).toBeNull();
    expect(m.fileList.top).toBe(APP_HEADER_PX);
    expect(m.fileList.bottom).toBe(m.editorCard.bottom);
  } else {
    expect(m.filesCover).toEqual(m.editorCard);
  }
  expect(m.editorCard.bottom).toBeLessThanOrEqual(m.innerHeight);
  expect(m.tabRow.top).toBe(APP_HEADER_PX);
  expect(m.scrollHeight).toBeLessThanOrEqual(m.clientHeight);
}

async function toggleFileList(page: Page) {
  const sidebar = page.locator('[data-slot="sidebar"]').first();
  const before = await sidebar.getAttribute('data-state');
  const filesCover = page.locator('[data-files-cover]');
  if ((await filesCover.count()) > 0) await filesCover.locator('[data-files-back]').click();
  else await page.locator('[data-sidebar="trigger"]').first().click();
  await expect(sidebar).not.toHaveAttribute('data-state', before ?? '');
}

test.beforeEach(async ({ page }) => {
  await page.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({ json: acpCatalogBody([]) }),
  );
});
for (const viewport of [
  { width: 1280, height: 800, filesSteps: ['none', 'none', 'none'] as const },
  { width: 393, height: 852, filesSteps: ['none', 'cover', 'none'] as const },
]) {
  test(`the application header sits above the file list and the tab row at ${viewport.width}x${viewport.height}, with nothing overflowing`, async ({
    page,
    api,
  }) => {
    const name = `app-header-layout-${viewport.width}`;
    await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(`/#/${name}.md`);
    await waitForActiveProviderSynced(page);
    await expect(page.getByRole('banner', { name: 'Application' })).toBeVisible();

    await expectHeaderClaimsTheTop(page, viewport.filesSteps[0]);
    await toggleFileList(page);
    await expectHeaderClaimsTheTop(page, viewport.filesSteps[1]);
    await toggleFileList(page);
    await expectHeaderClaimsTheTop(page, viewport.filesSteps[2]);
  });
}

const headerFitProbeCases = [
  {
    name: 'allows overlap inside one presence stack',
    stacks: 'same',
    settingsLeft: 80,
    top: 8,
    overlapping: [],
    outsideRow: [],
  },
  {
    name: 'rejects overlapping ordinary controls',
    stacks: 'none',
    settingsLeft: 80,
    top: 8,
    overlapping: ['first | second'],
    outsideRow: [],
  },
  {
    name: 'rejects overlap between different presence stacks',
    stacks: 'different',
    settingsLeft: 80,
    top: 8,
    overlapping: ['first | second'],
    outsideRow: [],
  },
  {
    name: 'rejects a presence stack overlapping another control',
    stacks: 'same',
    settingsLeft: 40,
    top: 8,
    overlapping: ['second | settings'],
    outsideRow: [],
  },
  {
    name: 'rejects presence avatars outside the header row',
    stacks: 'same',
    settingsLeft: 80,
    top: 32,
    overlapping: [],
    outsideRow: ['first', 'second'],
  },
] as const;

for (const probe of headerFitProbeCases) {
  test(`the header fit probe ${probe.name}`, async ({ page }) => {
    const first = '<button class="avatar" id="first" aria-label="first">A</button>';
    const second = '<button class="avatar" id="second" aria-label="second">B</button>';
    const avatars =
      probe.stacks === 'same'
        ? `<div data-slot="presence-bar">${first}${second}</div>`
        : probe.stacks === 'different'
          ? `<div data-slot="presence-bar">${first}</div><div data-slot="presence-bar">${second}</div>`
          : `${first}${second}`;
    await page.setContent(`<style>
      body { margin: 0; }
      header { position: relative; height: 44px; }
      button { position: absolute; width: 28px; height: 28px; top: 8px; }
      .avatar { top: ${probe.top}px; }
      #first { left: 0; }
      #second { left: 22px; }
      #settings { left: ${probe.settingsLeft}px; }
    </style><header data-app-header>${avatars}<button id="settings" aria-label="settings">S</button></header>`);
    const fit = await settledHeaderFit(page, null);
    expect(fit).toMatchObject({
      top: 0,
      height: APP_HEADER_PX,
      controls: 3,
      overlapping: probe.overlapping,
      outsideRow: probe.outsideRow,
    });
  });
}

const TAB_ROW_PX = 44;

test('the file list starts with its brain row, which lines up with the 44px tab row', async ({
  page,
  api,
}) => {
  const name = 'app-header-project-row';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('[data-sidebar-brain-row]')).toBeVisible();

  const m = await page.evaluate(() => {
    const rectOf = (selector: string) => {
      const el = document.querySelector(selector);
      if (el == null) throw new Error(`project row probe: ${selector} is not in the document`);
      const r = el.getBoundingClientRect();
      return { top: r.top, height: r.height };
    };
    return {
      topBars: document.querySelectorAll(
        '[data-slot="sidebar-container"] [data-slot="sidebar-header"]',
      ).length,
      fileListTop: rectOf('[data-slot="sidebar-inner"]').top,
      brainRow: rectOf('[data-sidebar-brain-row]'),
      tabRow: rectOf('header[data-editor-header]'),
      paneTabs: rectOf('[data-editor-pane-tabs]'),
    };
  });

  expect(m.topBars).toBe(0);
  expect(m.brainRow.top).toBe(m.fileListTop);
  expect(m.brainRow.height).toBe(TAB_ROW_PX);
  expect(m.tabRow.height).toBe(TAB_ROW_PX);
  expect(m.paneTabs.height).toBe(TAB_ROW_PX);
  expect(Math.abs(m.brainRow.top - m.tabRow.top)).toBeLessThanOrEqual(1);
  expect(m.tabRow.top).toBeGreaterThanOrEqual(APP_HEADER_PX);
});

async function measureTabsAgainstEditorColumn(page: Page) {
  return await page.evaluate(() => {
    const find = (selector: string) => {
      const el = document.querySelector<HTMLElement>(selector);
      if (el == null) throw new Error(`tabs probe: ${selector} is not in the document`);
      return el;
    };
    const column = find('[data-editor-workspace-column]').getBoundingClientRect();
    const host = find('[data-editor-header-tabs]').getBoundingClientRect();
    const strips = Array.from(document.querySelectorAll<HTMLElement>('[data-editor-pane-tabs]'));
    const visibleStrip = strips.find((strip) =>
      strip.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
    );
    if (visibleStrip == null) throw new Error('tabs probe: no editor tab strip is visible');
    const toggleElement = visibleStrip.querySelector<HTMLElement>('[data-sidebar="trigger"]');
    const firstTab = visibleStrip.querySelector<HTMLElement>('[data-editor-tab-sortable]');
    if (toggleElement == null || firstTab == null) {
      throw new Error('tabs probe: the visible strip has no Files toggle or tab');
    }
    const toggle = toggleElement.getBoundingClientRect();
    const chat = document.querySelector('[data-agents-panel-mount]')?.getBoundingClientRect();
    const probeX = column.right + 4;
    const hitPastColumn =
      probeX < window.innerWidth
        ? document.elementFromPoint(probeX, host.top + host.height / 2)
        : null;
    return {
      columnLeft: column.left,
      columnRight: column.right,
      columnWidth: column.width,
      property: Number.parseFloat(
        find('[data-editor-area-header]').style.getPropertyValue('--editor-header-tabs-width'),
      ),
      hostRight: host.right,
      stripCount: strips.length,
      tabsPaintPastColumn: hitPastColumn?.closest('[data-editor-header-tabs]') != null,
      toggleRight: toggle.right,
      firstTabLeft: firstTab.getBoundingClientRect().left,
      chatLeft: chat && chat.width > 0 ? chat.left : null,
    };
  });
}

function expectTabsInsideEditorColumn(
  m: Awaited<ReturnType<typeof measureTabsAgainstEditorColumn>>,
) {
  expect(Math.abs(m.property - m.columnWidth)).toBeLessThanOrEqual(1);
  expect(m.hostRight).toBeLessThanOrEqual(m.columnRight + 1);
  expect(m.tabsPaintPastColumn).toBe(false);
  expect(m.firstTabLeft).toBeGreaterThanOrEqual(m.toggleRight);
  if (m.chatLeft !== null) expect(m.hostRight).toBeLessThanOrEqual(m.chatLeft + 1);
}

test('the tabs stop at the editor column edge with the chat panel open and with the editor split', async ({
  page,
  api,
}) => {
  const first = 'app-header-tabs-bound-a';
  const second = 'app-header-tabs-bound-b';
  await api.seedDocs([
    { name: first, markdown: `# ${first}\n\nbody\n` },
    { name: second, markdown: `# ${second}\n\nbody\n` },
  ]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#/${first}.md`);
  await waitForActiveProviderSynced(page);

  const chat = page.locator('[data-agents-panel-mount]');
  const agentsButton = page.getByTestId('header-pane-button-agents');
  await expect(agentsButton).toBeVisible({ timeout: 30_000 });
  if ((await agentsButton.getAttribute('aria-pressed')) !== 'true') await agentsButton.click();
  await expect(agentsButton).toHaveAttribute('aria-pressed', 'true');
  await expect(chat).toBeVisible({ timeout: 30_000 });
  await settleFrames(page);

  const withChat = await measureTabsAgainstEditorColumn(page);
  expect(withChat.chatLeft).not.toBeNull();
  expectTabsInsideEditorColumn(withChat);

  await page
    .locator('[data-editor-pane-focused] [data-editor-pane-tabs]')
    .getByTestId('editor-new-tab-button')
    .click();
  await page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: `${second}.md`, exact: true })
    .click();
  await waitForActiveProviderSynced(page);
  const secondTab = page.locator(
    `[data-editor-pane-focused] [data-editor-tab-sortable][data-editor-tab-id="${second}.md"]`,
  );
  if ((await secondTab.getAttribute('data-preview-tab')) === 'true') {
    await secondTab.click({ button: 'right' });
    await page.getByTestId('editor-tab-context-keep-open').click();
  }
  await secondTab.focus();
  await secondTab.press('Shift+F10');
  await page.getByTestId('editor-tab-context-split-right').click();
  await expect(page.locator('[data-editor-pane-tabs]')).toHaveCount(2);
  await settleFrames(page);

  const split = await measureTabsAgainstEditorColumn(page);
  expect(split.stripCount).toBe(2);
  expectTabsInsideEditorColumn(split);
  await expect(
    page.locator('[data-editor-pane-tabs] [data-sidebar="trigger"]'),
    'only the first pane tab row carries the file list toggle',
  ).toHaveCount(1);

  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(async () => {
    expectTabsInsideEditorColumn(await measureTabsAgainstEditorColumn(page));
  }).toPass({ timeout: 5_000 });
});

test('a connection banner shows as a toast before the first session, leaving the top of the window to the page, and goes once the application header shows', async ({
  page,
  api,
}) => {
  const name = 'app-header-layout-banner';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route('**/v1/brains/*/bootstrap*', (route) =>
    route.fulfill({ status: 503, body: 'down' }),
  );
  await page.goto(`/#/${name}.md`);

  const banner = page
    .locator('[data-slot="toast-viewport"] [data-slot="notice-card"]')
    .filter({ hasText: 'waiting for collab server' });
  const header = page.locator('header[data-app-header]');
  await expect(banner).toBeVisible();
  await expect(header).toHaveCount(0);
  const bannerBox = await banner.boundingBox();
  expect(bannerBox?.y ?? 0).toBeGreaterThan(400);

  await page.unroute('**/v1/brains/*/bootstrap*');
  await expect(header).toBeVisible({ timeout: 30_000 });
  await expect(banner).toHaveCount(0);
  expect((await header.boundingBox())?.y).toBe(0);
});

test('the application header takes the shell chrome surface on web and under Electron vibrancy', async ({
  page,
  api,
}) => {
  const name = 'app-header-layout-surface';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const surfaces = () =>
    page.evaluate(() => {
      const bg = (selector: string) => {
        const el = document.querySelector(selector);
        if (el == null) throw new Error(`surfaces: ${selector} is not in the document`);
        return getComputedStyle(el).backgroundColor;
      };
      return {
        header: bg('header[data-app-header]'),
        shell: bg('[data-slot="sidebar-wrapper"]'),
      };
    });

  const web = await surfaces();
  expect(web.header).toBe(web.shell);

  await page.evaluate(() => document.documentElement.classList.add('electron-mode'));
  const electron = await surfaces();
  expect(electron.header).toBe(electron.shell);
  expect(electron.header).not.toBe(web.header);
});

test('every application header control is hit-testable at its own top edge', async ({
  page,
  api,
}) => {
  const name = 'app-header-layout-hit-test';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.getByRole('banner').getByRole('button', { name: 'Search' })).toBeVisible();

  const probes = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        'header[data-app-header] :is(button:not(:disabled), a[href])',
      ),
    ).map((control) => {
      const rect = control.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 0.5);
      return {
        name: control.getAttribute('aria-label') ?? control.textContent ?? '',
        hitsItself: hit !== null && control.contains(hit),
      };
    }),
  );

  expect(probes.length).toBeGreaterThan(0);
  expect(probes.filter((probe) => !probe.hitsItself)).toEqual([]);
});

test('keyboard focus reaches the application header before the file list and the tabs', async ({
  page,
  api,
}) => {
  const name = 'app-header-layout-tab-order';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.getByRole('banner').getByRole('button', { name: 'Search' })).toBeVisible();

  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
  const zones: string[] = [];
  for (let press = 0; press < 40; press += 1) {
    await page.keyboard.press('Tab');
    zones.push(
      await page.evaluate(() => {
        const focused = document.activeElement;
        if (focused == null || focused === document.body) return 'none';
        if (focused.closest('header[data-app-header]')) return 'app-header';
        if (focused.closest('[data-slot="sidebar"]')) return 'file-list';
        if (focused.closest('header[data-editor-header]')) return 'tab-row';
        return 'other';
      }),
    );
    if (zones.includes('file-list') && zones.includes('tab-row')) break;
  }

  const firstHeader = zones.indexOf('app-header');
  const lastHeader = zones.lastIndexOf('app-header');
  expect(firstHeader).toBe(0);
  expect(zones.indexOf('file-list')).toBeGreaterThan(lastHeader);
  expect(zones.indexOf('tab-row')).toBeGreaterThan(lastHeader);
});

test('on web the editor footer does not show the brain name, with the file list open and closed', async ({
  page,
  api,
  workerServer,
}) => {
  const name = 'app-header-footer-web';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  const brainName = basename(workerServer.contentDir);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);

  const footer = page.getByRole('region', { name: 'Document statistics' });
  const states: Array<string | null> = [];
  for (let pass = 0; pass < 2; pass += 1) {
    states.push(await page.locator('[data-slot="sidebar"]').first().getAttribute('data-state'));
    await expect(footer).toBeVisible();
    await expect(footer).not.toContainText(brainName);
    await toggleFileList(page);
  }
  expect(new Set(states)).toEqual(new Set(['expanded', 'collapsed']));
});

test('on web the trailing group holds settings, resources, the divider and the pane buttons in that order, and the tab row holds none of them', async ({
  page,
  api,
}) => {
  const name = 'app-header-trailing-order-web';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);

  const trailing = page.locator('header[data-app-header] [data-app-header-trailing]');
  const controls = [
    trailing.getByTestId('header-settings-button'),
    trailing.getByRole('button', { name: 'Resources' }),
    trailing.getByTestId('header-pane-divider'),
    trailing.getByTestId('header-pane-button-agents'),
  ];
  const lefts: number[] = [];
  for (const control of controls) {
    await expect(control).toBeVisible();
    lefts.push((await control.boundingBox())?.x ?? Number.NaN);
  }
  expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
  expect(new Set(lefts).size).toBe(lefts.length);
  await expect(page.getByTestId('header-pane-button-terminal')).toHaveCount(0);

  const tabRow = page.locator('header[data-editor-header]');
  await expect(tabRow.getByTestId('header-settings-button')).toHaveCount(0);
  await expect(tabRow.getByRole('button', { name: 'Resources' })).toHaveCount(0);
  await expect(tabRow.locator('[data-slot="presence-bar"]')).toHaveCount(0);
  await expect(tabRow.getByTestId('header-overflow-actions-trigger')).toHaveCount(0);
  await expect(tabRow.locator('[data-testid^="header-pane-"]')).toHaveCount(0);
});

test('on the web, narrowing from 1280px to 240px keeps the divider and the Agents button in the one-row header, outside More actions and clear of every other control', async ({
  page,
  api,
}) => {
  const name = 'app-header-web-sweep';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const header = page.locator('header[data-app-header]');
  const trigger = header.getByTestId('header-overflow-actions-trigger');
  const panel = page.locator('[data-header-overflow-actions]');
  await expect(header.getByTestId('header-pane-button-agents')).toBeVisible();
  await expect(trigger).toHaveCount(0);

  for (let width = 1280; width >= 240; width -= 20) {
    await page.setViewportSize({ width, height: 800 });
    const fit = await settledHeaderFit(page, null);
    expect(fit, `${width}px`).toMatchObject({
      top: 0,
      height: APP_HEADER_PX,
      outsideRow: [],
      overlapping: [],
    });
    await expect(header.getByTestId('header-pane-divider')).toBeVisible();
    await expect(header.getByTestId('header-pane-button-agents')).toBeVisible();
    await expect(page.getByTestId('header-pane-button-terminal')).toHaveCount(0);
    if ((await trigger.count()) === 0) continue;

    await trigger.click();
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('header-settings-button')).toBeVisible();
    await expect(panel.locator('[data-testid^="header-pane-"]')).toHaveCount(0);
    await trigger.click();
    await expect(panel).toHaveCount(0);
  }
});

test('on the web, with an agent avatar in the trailing group, narrowing folds settings and Resources into More actions while the divider and the Agents button stay in the row, and widening restores them', async ({
  page,
  api,
  workerServer,
}) => {
  const name = 'app-header-web-fold';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const header = page.locator('header[data-app-header]');
  const trailing = header.locator('[data-app-header-trailing]');
  const trigger = header.getByTestId('header-overflow-actions-trigger');
  const panel = page.locator('[data-header-overflow-actions]');

  const agentId = `app-header-web-fold-${crypto.randomUUID()}`;
  await api.writeAsAgent(name, `# ${name}\n\nan agent was here\n`, {
    agentId,
    agentName: 'fold-probe',
  });
  const keepalive = new WebSocket(
    `ws://127.0.0.1:${workerServer.port}/collab/keepalive?connectionId=${agentId}`,
  );
  try {
    await expect.poll(() => keepalive.readyState).toBe(WebSocket.OPEN);
    await expect(trailing.locator('[data-slot="presence-bar"]')).toBeVisible({ timeout: 30_000 });
    await expect(trigger).toHaveCount(0);
    const avatars = trailing.locator('.presence-stack button');
    await expect(avatars.first()).toBeVisible();

    expect(
      await avatars.evaluateAll(
        (buttons) =>
          buttons.length > 0 &&
          buttons.every((button) => {
            const rect = button.getBoundingClientRect();
            return (
              document
                .elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
                ?.closest('button') === button
            );
          }),
      ),
    ).toBe(true);

    let foldedAt: number | null = null;
    for (let width = 1280; width >= 240; width -= 20) {
      await page.setViewportSize({ width, height: 800 });
      const fit = await settledHeaderFit(page, null);
      expect(fit, `${width}px`).toMatchObject({
        top: 0,
        height: APP_HEADER_PX,
        outsideRow: [],
        overlapping: [],
      });
      await expect(header.getByTestId('header-pane-divider')).toBeVisible();
      await expect(header.getByTestId('header-pane-button-agents')).toBeVisible();
      if ((await trigger.count()) > 0) {
        foldedAt = width;
        break;
      }
    }
    expect(foldedAt, 'the web header never folded down to 240px').not.toBeNull();

    await expect(trailing.getByTestId('header-settings-button')).toHaveCount(0);
    await trigger.click();
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('header-settings-button')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Resources' })).toBeVisible();
    await expect(panel.locator('[data-testid^="header-pane-"]')).toHaveCount(0);
    await trigger.click();
    await expect(panel).toHaveCount(0);

    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(trigger).toHaveCount(0);
    await expect(trailing.getByTestId('header-settings-button')).toBeVisible();
    await expect(trailing.getByRole('button', { name: 'Resources' })).toBeVisible();
  } finally {
    keepalive.close();
    await expect.poll(() => keepalive.readyState).toBe(WebSocket.CLOSED);
  }
});

test('on the web the header centres its search bar and its label stays readable', async ({
  page,
  api,
}) => {
  const name = 'app-header-web-search-centre';
  await api.seedDocs([{ name, markdown: `# ${name}\n\nbody\n` }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/${name}.md`);
  const header = page.locator('header[data-app-header]');
  const search = header.getByRole('button', { name: 'Search' });
  await expect(search).toBeVisible();

  const centred = await search.evaluate((pill) => {
    const bar = pill.closest('header[data-app-header]');
    if (bar === null) throw new Error('search bar probe: missing header');
    const h = bar.getBoundingClientRect();
    const r = pill.getBoundingClientRect();
    return {
      offsetFromCentre: Math.abs((r.left + r.right) / 2 - (h.left + h.right) / 2),
      insideHeader: r.top >= h.top && r.bottom <= h.bottom,
    };
  });
  expect(centred.insideHeader).toBe(true);
  expect(centred.offsetFromCentre).toBeLessThanOrEqual(1);

  const label = search.getByText(/^Search(\s|$)/);
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect
      .poll(async () => contrastRatioOf(await readContrastPair(label, search)), {
        message: `the search label against its ${colorScheme} bar`,
      })
      .toBeGreaterThanOrEqual(4.5);
  }
});
