import type { CDPSession, Page } from '@playwright/test';
import { z } from 'zod';
import {
  type ApiHelpers,
  acpCatalogBody,
  expect,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const SIDEBAR_PINS_KEY = 'ok-sidebar-pins-v2';
const SIDEBAR_STATE_COOKIE_NAME = 'sidebar_state';
const FILE_SIDEBAR_SIDE_KEY = 'ok-file-sidebar-side-v1';

const CHROME_VANILLA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const CURSOR_UA = `${CHROME_VANILLA} Cursor/1.2.3`;
const CODEX_UA = `${CHROME_VANILLA} Codex(Dev)/26.513.31313`;
const CLAUDE_UA = `${CHROME_VANILLA} Claude(Canary)/1.0.0`;

const WIDE = { width: 1300, height: 800 } as const;
const NARROW = { width: 800, height: 800 } as const;
const VERY_NARROW = { width: 560, height: 800 } as const;
const ABOVE_1024_BELOW_1280 = { width: 1100, height: 800 } as const;
const PHONE = { width: 411, height: 700 } as const;
const TRANSPARENT = 'rgba(0, 0, 0, 0)';

async function seedSidebarPinsBeforeLoad(page: Page, pins: object) {
  await page.addInitScript(
    ({ key, value }) => {
      localStorage.setItem(key, value);
    },
    { key: SIDEBAR_PINS_KEY, value: JSON.stringify(pins) },
  );
}

async function readPinsFromPage(page: Page) {
  return await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw == null ? null : JSON.parse(raw);
  }, SIDEBAR_PINS_KEY);
}

async function leftSidebarState(page: Page): Promise<'expanded' | 'collapsed'> {
  const trigger = page.locator('[data-sidebar="trigger"]');
  const expanded = await trigger.getAttribute('aria-expanded');
  return expanded === 'true' ? 'expanded' : 'collapsed';
}

async function docPanelOpen(page: Page): Promise<boolean> {
  const toggle = page.locator('[data-doc-panel-toggle]');
  const expanded = await toggle.getAttribute('aria-expanded');
  return expanded === 'true';
}

async function expectEmbeddedHeaderAddsOnlyAgents(page: Page, api: ApiHelpers, slug: string) {
  const name = `${slug}-${test.info().workerIndex}`;
  await seedDoc(api, name);
  await page.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({ json: acpCatalogBody([]) }),
  );
  await page.setViewportSize(WIDE);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
    timeout: 30_000,
  });

  const agents = page.getByTestId('header-pane-button-agents');
  const chat = page.locator('[data-agents-panel-mount]');
  await expect(agents).toBeVisible();
  await expect(agents).toHaveAttribute('aria-pressed', 'false');
  await expect(chat).not.toBeVisible();
  await expect(page.getByTestId('header-pane-button-terminal')).toHaveCount(0);
  await expect(page.getByTestId('bottom-composer')).toHaveCount(0);

  await page.locator('[data-sidebar="trigger"]').click();
  await page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: `${name}.md`, exact: true })
    .click({ button: 'right' });
  await expect(page.getByRole('menuitem').first()).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Open with AI' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem')).toHaveCount(0);

  await agents.click();
  await expect(agents).toHaveAttribute('aria-pressed', 'true');
  await expect(chat).toBeVisible();
}

async function seedDoc(
  api: { seedDocs: (d: Array<{ name: string; markdown: string }>) => Promise<void> },
  name: string,
) {
  await api.seedDocs([
    {
      name,
      markdown: `---
title: "${name}"
---

# ${name}

QA sweep body content for the responsive-sidebar feature. Provides enough
text to verify the editor renders and is not clipped at narrow widths.
`,
    },
  ]);
}

test.describe('non-embedded UA', () => {
  test.use({ userAgent: CHROME_VANILLA, viewport: WIDE });

  test('QA-003a: left sidebar expanded at 1200px (above threshold)', async ({ page, api }) => {
    await seedDoc(api, 'qa-003a');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-003a.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
  });

  test('QA-003b + QA-008b: left sidebar collapsed at 800px with NO flash', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-003b');
    await page.setViewportSize(NARROW);
    await page.goto('/#/qa-003b.md');
    await waitForActiveProviderSynced(page);
    const state = await leftSidebarState(page);
    expect(state, 'left sidebar should be collapsed at narrow width with no pin').toBe('collapsed');
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
      timeout: 10_000,
    });
  });

  test('QA-003c: resize 900px → 1200px expands left sidebar', async ({ page, api }) => {
    await seedDoc(api, 'qa-003c');
    await page.setViewportSize({ width: 900, height: 800 });
    await page.goto('/#/qa-003c.md');
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('collapsed');
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
  });

  test('QA-004: right panel pushes (no Sheet/scrim) at 800px', async ({ page, api }) => {
    await seedDoc(api, 'qa-004');
    await page.setViewportSize({ width: 800, height: 800 });
    await page.goto('/#/qa-004.md');
    await waitForActiveProviderSynced(page);
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    const sheetCount = await page
      .locator(
        '[role="dialog"][data-state="open"], [data-radix-portal] [data-state="open"][role="dialog"]',
      )
      .count();
    expect(sheetCount, 'no Sheet dialog overlay (Sheet branch removed)').toBe(0);
    const docPanelInDialog = await page.locator('[role="dialog"] #doc-panel').count();
    expect(docPanelInDialog, 'doc-panel must not be wrapped in a role=dialog').toBe(0);
    await expect(page.locator('#doc-panel')).toBeVisible();
    const scrimCount = await page
      .locator('[data-state="open"][class*="bg-black"], [data-radix-dismissable-layer]')
      .count();
    expect(scrimCount, 'no Radix scrim / dismissable backdrop layer should exist').toBe(0);
  });

  test('QA-005: explicit collapse persists across reload at the same width', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-005');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-005.md');
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('expanded');
    await page.locator('[data-sidebar="trigger"]').click();
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    const pinsBefore = await readPinsFromPage(page);
    expect(pinsBefore).toEqual({
      left: { above: 'collapsed', below: 'collapsed', embedded: 'collapsed' },
    });
    await page.reload();
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('collapsed');
  });

  test('QA-008a: non-embedded wide first paint — both expanded, no flash', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-008a');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-008a.md');
    const firstFrame = await page.locator('[data-sidebar="trigger"]').getAttribute('aria-expanded');
    await waitForActiveProviderSynced(page);
    const afterSettle = await page
      .locator('[data-sidebar="trigger"]')
      .getAttribute('aria-expanded');
    expect(firstFrame, 'no flash: first-frame state matches settled state').toBe('true');
    expect(afterSettle).toBe('true');
    expect(await docPanelOpen(page)).toBe(true);
  });

  test('QA-012a: left toggle exposes accessible name + aria-expanded reflecting state', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-012a');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-012a.md');
    await waitForActiveProviderSynced(page);
    const trigger = page.locator('[data-sidebar="trigger"]');
    const ariaLabel = await trigger.getAttribute('aria-label');
    expect(ariaLabel, 'left toggle must have an accessible name').toBeTruthy();
    expect(ariaLabel?.toLowerCase()).toMatch(/files|sidebar/);
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  test('QA-012b: right toggle exposes accessible name + aria-expanded', async ({ page, api }) => {
    await seedDoc(api, 'qa-012b');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-012b.md');
    await waitForActiveProviderSynced(page);
    const toggle = page.locator('[data-doc-panel-toggle]');
    const ariaLabel = await toggle.getAttribute('aria-label');
    expect(ariaLabel, 'right toggle accessible name').toBeTruthy();
    expect(ariaLabel?.toLowerCase()).toMatch(/panel|document/);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveAttribute('aria-controls', 'doc-panel');
  });

  test('collapsed doc panel exposes a disabled resize handle; expanded stays interactive', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-doc-handle-collapse');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-doc-handle-collapse.md');
    await waitForActiveProviderSynced(page);

    const docPanelHandle = page.locator('[data-doc-panel-handle]');
    await expect(docPanelHandle).toHaveCount(1);

    expect(await docPanelOpen(page)).toBe(true);
    await expect(docPanelHandle).toHaveAttribute('tabindex', '0');
    await expect(docPanelHandle).not.toHaveAttribute('aria-disabled', 'true');
    await expect(docPanelHandle).not.toHaveCSS('background-color', TRANSPARENT);

    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');

    await expect(docPanelHandle).toHaveAttribute('aria-disabled', 'true');
    await expect(docPanelHandle).not.toHaveAttribute('tabindex', '0');
    await expect(docPanelHandle).toHaveCSS('background-color', TRANSPARENT);

    const box = await docPanelHandle.boundingBox();
    if (box) {
      const startX = box.x + box.width / 2;
      const startY = box.y + box.height / 2;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX - 320, startY, { steps: 10 });
      await page.mouse.up();
    }
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');

    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    await expect(docPanelHandle).toHaveAttribute('tabindex', '0');
    await expect(docPanelHandle).not.toHaveCSS('background-color', TRANSPARENT);
  });

  test('phone width with every panel closed draws no divider at the editor edges', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-phone-edge-dividers');
    await page.setViewportSize(PHONE);
    await page.goto('/#/qa-phone-edge-dividers.md');
    await waitForActiveProviderSynced(page);

    expect(await docPanelOpen(page)).toBe(false);
    const disabledHandles = page.locator(
      '[data-slot="resizable-handle"][data-separator="disabled"]',
    );
    await expect(page.locator('[data-doc-panel-handle]')).toHaveAttribute('aria-disabled', 'true');
    const count = await disabledHandles.count();
    expect(count).toBeGreaterThan(0);
    for (let index = 0; index < count; index++) {
      await expect(disabledHandles.nth(index)).toHaveCSS('background-color', TRANSPARENT);
      await expect(disabledHandles.nth(index)).toHaveCSS('pointer-events', 'none');
    }
  });

  test('QA-013: focus inside left sidebar → too narrow to fit → focus on trigger (FR-9)', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-013');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-013.md');
    await waitForActiveProviderSynced(page);
    const sidebarFirstButton = page.locator('#app-file-sidebar button').first();
    await sidebarFirstButton.focus();
    await page.setViewportSize(VERY_NARROW);
    const trigger = page.locator('[data-sidebar="trigger"]');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    const focusOnTrigger = await page.evaluate(() => {
      const t = document.querySelector('[data-sidebar="trigger"]');
      return t === document.activeElement;
    });
    expect(
      focusOnTrigger,
      'focus must move to the trigger when sidebar collapses with focus inside',
    ).toBe(true);
  });

  test('QA-013 (control): focus outside the left sidebar stays where it is when the sidebar collapses for width', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-013-outside');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-013-outside.md');
    await waitForActiveProviderSynced(page);
    const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
    await editor.click();
    await expect(editor).toBeFocused();
    await page.setViewportSize(VERY_NARROW);
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect(editor).toBeFocused();
  });

  test('QA-015: right panel is non-modal — no Radix focus-trap', async ({ page, api }) => {
    await seedDoc(api, 'qa-015');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-015.md');
    await waitForActiveProviderSynced(page);
    const focusGuards = await page.locator('[data-radix-focus-guard]').count();
    expect(focusGuards, 'no Radix focus-guard sentinels (Sheet→push)').toBe(0);
    const dialogWrappingDocPanel = await page.locator('[role="dialog"] #doc-panel').count();
    expect(dialogWrappingDocPanel, 'doc-panel is not wrapped in role=dialog').toBe(0);
  });

  test('QA-016a: prefers-reduced-motion disables left sidebar transition', async ({
    page,
    api,
    context,
  }) => {
    await context.addInitScript(() => {});
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await seedDoc(api, 'qa-016a');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-016a.md');
    await waitForActiveProviderSynced(page);
    const dur = await page.evaluate(() => {
      const el = document.querySelector('[data-slot="sidebar-container"]') as HTMLElement | null;
      if (!el) return null;
      return getComputedStyle(el).transitionDuration;
    });
    expect(dur, 'transition-duration under prefers-reduced-motion').not.toBeNull();
    expect(dur).toMatch(/0s/);
  });

  test('QA-016b: prefers-reduced-motion disables right panel transition', async ({ page, api }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await seedDoc(api, 'qa-016b');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-016b.md');
    await waitForActiveProviderSynced(page);
    const dur = await page.evaluate(() => {
      const el = document.querySelector('#doc-panel') as HTMLElement | null;
      if (!el) return null;
      return getComputedStyle(el).transitionDuration;
    });
    expect(dur).toMatch(/0s/);
  });

  test('QA-017: ⌥⌘S toggles left sidebar (web, non-Electron)', async ({ page, api }) => {
    await seedDoc(api, 'qa-017');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-017.md');
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('expanded');
    await page.keyboard.press('ControlOrMeta+Alt+KeyS');
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await page.keyboard.press('ControlOrMeta+Alt+KeyS');
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
  });

  test('QA-018: ⌥⌘B toggles right doc-panel (web, non-Electron)', async ({ page, api }) => {
    await seedDoc(api, 'qa-018');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-018.md');
    await waitForActiveProviderSynced(page);
    expect(await docPanelOpen(page)).toBe(true);
    await page.keyboard.press('ControlOrMeta+Alt+KeyB');
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('ControlOrMeta+Alt+KeyB');
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
  });

  test('QA-033: the non-embedded empty state shows the AI handoff', async ({ page, api }) => {
    await page.setViewportSize(WIDE);
    await seedDoc(api, 'qa-033-seed');
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
    await expect(
      page.getByTestId('create-with-agent').or(page.getByTestId('create-no-agents')).first(),
      'empty-state AI surface (composer button or install nudge) visible when non-embedded',
    ).toBeVisible();
  });

  test('QA-021: right panel resizing does not animate', async ({ page, api }) => {
    await seedDoc(api, 'qa-021');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-021.md');
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.locator('#doc-panel')).toBeAttached({ timeout: 10_000 });
    const transitionDuration = await page
      .locator('#doc-panel')
      .evaluate((element) => getComputedStyle(element).transitionDuration);
    expect(transitionDuration).toBe('0s');
  });

  test('QA-022: data-dragging attribute appears during handle drag', async ({ page, api }) => {
    await seedDoc(api, 'qa-022');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-022.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
      timeout: 30_000,
    });
    const handle = page
      .locator('[data-slot="resizable-handle"][aria-orientation="vertical"]')
      .first();
    await expect(handle).toBeVisible({ timeout: 10_000 });
    const box = await handle.boundingBox();
    expect(box).not.toBeNull();
    if (!box) throw new Error('handle.boundingBox returned null');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 20, box.y + box.height / 2, { steps: 5 });
    const draggedRow = handle.locator('xpath=ancestor::*[@data-slot="resizable-panel-group"][1]');
    const dragging = await draggedRow.getAttribute('data-dragging');
    expect(dragging, 'data-dragging while pointer is held on handle').toBeTruthy();
    await page.mouse.up();
    await expect(draggedRow).not.toHaveAttribute('data-dragging', /.+/);
  });

  test('QA-024: no sidebar_state cookie after toggles', async ({ page, context, api }) => {
    await context.clearCookies();
    await seedDoc(api, 'qa-024');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-024.md');
    await waitForActiveProviderSynced(page);
    await page.locator('[data-sidebar="trigger"]').click();
    await page.locator('[data-sidebar="trigger"]').click();
    const cookies = await context.cookies();
    const sidebarState = cookies.find((c) => c.name === SIDEBAR_STATE_COOKIE_NAME);
    expect(sidebarState, 'no sidebar_state cookie written').toBeUndefined();
  });

  test('QA-025: 1100px → left sidebar EXPANDED (1024 threshold, not 1280)', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-025');
    await page.setViewportSize(ABOVE_1024_BELOW_1280);
    await page.goto('/#/qa-025.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
  });

  test('QA-026: right pin persists independently of left', async ({ page, api }) => {
    await seedDoc(api, 'qa-026');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-026.md');
    await waitForActiveProviderSynced(page);
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    const pins = await readPinsFromPage(page);
    expect(pins).toEqual({
      right: { above: 'collapsed', below: 'collapsed', embedded: 'collapsed' },
    });
    await page.reload();
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('expanded');
    expect(await docPanelOpen(page)).toBe(false);
  });

  test('QA-027: pinned-open right docks at 800px and is only suppressed at 560px', async ({
    page,
    api,
  }) => {
    await seedSidebarPinsBeforeLoad(page, { right: { below: 'open' } });
    await seedDoc(api, 'qa-027');
    await page.setViewportSize({ width: 800, height: 800 });
    await page.goto('/#/qa-027.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
      timeout: 30_000,
    });
    const probe800 = await page.evaluate(() => {
      const panel = document.querySelector('#doc-panel') as HTMLElement | null;
      const toggle = document.querySelector('[data-doc-panel-toggle]') as HTMLElement | null;
      return {
        panelWidth: panel ? panel.getBoundingClientRect().width : null,
        toggleAriaExpanded: toggle?.getAttribute('aria-expanded') ?? null,
      };
    });
    expect(probe800.toggleAriaExpanded, '800px aria-expanded').toBe('true');
    expect(probe800.panelWidth, '800px panel ≥ minSize').toBeGreaterThanOrEqual(280);

    await page.setViewportSize(VERY_NARROW);
    await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: 2000 }).toBe(560);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    expect(await readPinsFromPage(page)).toEqual({ right: { below: 'open' } });
    await page.setViewportSize(NARROW);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    await expect
      .poll(() =>
        page.evaluate(
          () => document.querySelector('#doc-panel')?.getBoundingClientRect().width ?? 0,
        ),
      )
      .toBeGreaterThanOrEqual(280);
  });

  test('QA-028: rapid resize across 1024 settles without thrash', async ({ page, api }) => {
    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    await seedDoc(api, 'qa-028');
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.goto('/#/qa-028.md');
    await waitForActiveProviderSynced(page);
    for (let i = 0; i < 6; i++) {
      await page.setViewportSize({ width: 800, height: 800 });
      await page.setViewportSize({ width: 1200, height: 800 });
    }
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
    expect(
      errors.filter((e) => !e.includes('Hocuspocus') && !e.includes('WebSocket')),
      'no console errors from thrash',
    ).toEqual([]);
  });

  test('QA-031: right panel mounts collapsed at 800px with no pin (defaultSize from resolver)', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-031');
    await page.setViewportSize(NARROW);
    await page.goto('/#/qa-031.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator('#doc-panel')).toBeAttached({ timeout: 10_000 });
    expect(await docPanelOpen(page)).toBe(false);
    const sizeProbe = await page.evaluate(() => {
      const panel = document.querySelector('#doc-panel') as HTMLElement | null;
      return {
        dataSize: panel?.getAttribute('data-panel-size') ?? null,
        width: panel ? panel.getBoundingClientRect().width : null,
      };
    });
    console.log('QA-031 size probe:', JSON.stringify(sizeProbe));
    expect(sizeProbe.width, 'doc-panel width is 0 at first paint').toBe(0);
  });

  test('QA-036: ⌥⌘B in folder view does NOT write a spurious right pin', async ({ page, api }) => {
    await api.seedDocs([{ name: 'qa-036-folder/qa-036-doc', markdown: '# qa-036\n\nbody' }]);
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-036-folder');
    await page.waitForLoadState('domcontentloaded');
    await page.keyboard.press('ControlOrMeta+Alt+KeyB');
    await expect
      .poll(() => readPinsFromPage(page), { timeout: 1000, intervals: [200, 200, 200] })
      .toBeNull();
  });

  test('QA-037: toggle accessible names contain spoken accelerator hints', async ({
    page,
    api,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel', configurable: true });
    });
    await seedDoc(api, 'qa-037');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-037.md');
    await waitForActiveProviderSynced(page);
    const leftLabel = await page.locator('[data-sidebar="trigger"]').getAttribute('aria-label');
    expect(leftLabel, 'left toggle aria-label includes spoken Option Command S').toContain(
      'Option Command S',
    );
    const rightLabel = await page.locator('[data-doc-panel-toggle]').getAttribute('aria-label');
    expect(rightLabel, 'right toggle aria-label includes spoken Option Command B').toContain(
      'Option Command B',
    );
    const leftTitle = await page.locator('[data-sidebar="trigger"]').getAttribute('title');
    expect(leftTitle).toBeNull();
  });

  test('QA-039: avatar-click expand still works (docPanelExpandSignal regression)', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-039');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-039.md');
    await waitForActiveProviderSynced(page);
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('ok:doc-panel:request-tab', { detail: 'timeline' }));
    });
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
  });

  test('QA-001: full responsive journey (narrow → hide → reload → widen)', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-001');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-001.md');
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('expanded');
    expect(await docPanelOpen(page)).toBe(true);
    await page.setViewportSize(NARROW);
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    await page.locator('[data-sidebar="trigger"]').click();
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await page.reload();
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('collapsed');
    await page.setViewportSize(WIDE);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible();
  });

  test('QA-041: right doc-panel pixel width sticky as window expands (Q-RIGHT-WIDTH)', async ({
    page,
    api,
  }) => {
    await page.addInitScript((value: string) => {
      localStorage.setItem('ok-doc-panel-width-v1', value);
    }, '340');
    await seedDoc(api, 'qa-041');
    await page.setViewportSize({ width: 1400, height: 800 });
    await page.goto('/#/qa-041.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
      timeout: 30_000,
    });

    const widthAt1400 = await page.evaluate(() => {
      const panel = document.querySelector('#doc-panel') as HTMLElement | null;
      return panel ? panel.getBoundingClientRect().width : null;
    });
    expect(
      widthAt1400,
      '1400px viewport — panel at persisted ~340px (±10 layout slack)',
    ).toBeGreaterThanOrEqual(330);
    expect(widthAt1400 ?? Infinity).toBeLessThanOrEqual(360);

    await page.setViewportSize({ width: 1700, height: 800 });
    await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: 2000 }).toBe(1700);
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const panel = document.querySelector('#doc-panel') as HTMLElement | null;
            return panel ? Math.round(panel.getBoundingClientRect().width) : null;
          }),
        {
          timeout: 3000,
          intervals: [50, 100, 200],
          message: '1700px viewport — panel STILL ~340px (sticky restored, NOT ~432 proportional)',
        },
      )
      .toBeLessThanOrEqual(360);
    const widthAt1700 = await page.evaluate(() => {
      const panel = document.querySelector('#doc-panel') as HTMLElement | null;
      return panel ? panel.getBoundingClientRect().width : null;
    });
    expect(
      widthAt1700 ?? 0,
      'sticky width lower bound (~340, not collapsed below)',
    ).toBeGreaterThanOrEqual(330);

    await page.setViewportSize({ width: 1400, height: 800 });
    await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: 2000 }).toBe(1400);
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const panel = document.querySelector('#doc-panel') as HTMLElement | null;
            return panel ? Math.round(panel.getBoundingClientRect().width) : null;
          }),
        { timeout: 3000, intervals: [50, 100, 200] },
      )
      .toBeLessThanOrEqual(360);

    const handle = page
      .locator('[role="separator"][data-separator][aria-orientation="vertical"]')
      .first();
    const handleBox = await handle.boundingBox();
    if (handleBox == null) throw new Error('right handle not laid out');
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      handleBox.x + handleBox.width / 2 - 100,
      handleBox.y + handleBox.height / 2,
      { steps: 20 },
    );
    await page.mouse.up();
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const panel = document.querySelector('#doc-panel') as HTMLElement | null;
            return panel ? Math.round(panel.getBoundingClientRect().width) : null;
          }),
        {
          timeout: 3000,
          intervals: [50, 100, 200],
          message: 'panel grew to ≥420px after drag',
        },
      )
      .toBeGreaterThanOrEqual(420);
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            Number.parseInt(localStorage.getItem('ok-doc-panel-width-v1') ?? '0', 10),
          ),
        {
          timeout: 3000,
          intervals: [50, 100, 200],
          message: 'drag width persisted to localStorage',
        },
      )
      .toBeGreaterThanOrEqual(420);
  });

  test('QA-044: ESC closes the left sidebar at below-threshold widths (capture-phase handler)', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-044');
    await page.setViewportSize(NARROW);
    await page.goto('/#/qa-044.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await page.locator('[data-sidebar="trigger"]').click();
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
    await page
      .locator('.ProseMirror:not(.composer-prosemirror)')
      .first()
      .click({ position: { x: 10, y: 10 } });
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  test('QA-042: staggered region 1100px — left expanded, right collapsed (NG2)', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-042');
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.goto('/#/qa-042.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
  });

  test('QA-045: an information panel opened wide stays open below 1280px while it fits', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-045');
    await seedSidebarPinsBeforeLoad(page, { right: { above: 'open' } });
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-045.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    await page.setViewportSize(ABOVE_1024_BELOW_1280);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#doc-panel')).toBeVisible();
    expect(await readPinsFromPage(page)).toEqual({ right: { above: 'open' } });
  });

  test('an unpinned information panel reopens when a narrow-start window widens', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-right-unpinned-widen');
    await page.setViewportSize(ABOVE_1024_BELOW_1280);
    await page.goto('/#/qa-right-unpinned-widen.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    expect(await readPinsFromPage(page)).toBeNull();
    await page.setViewportSize(WIDE);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#doc-panel')).toBeVisible();
    expect(await readPinsFromPage(page)).toBeNull();
  });

  test('QA-046: information hidden below 1280px stays hidden after widening', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-046');
    await page.setViewportSize(ABOVE_1024_BELOW_1280);
    await page.goto('/#/qa-046.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    expect(await readPinsFromPage(page)).toEqual({
      right: { above: 'open', below: 'open', embedded: 'open' },
    });
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    const hidden = { right: { above: 'collapsed', below: 'collapsed', embedded: 'collapsed' } };
    expect(await readPinsFromPage(page)).toEqual(hidden);
    await page.setViewportSize(WIDE);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    expect(await readPinsFromPage(page)).toEqual(hidden);
  });

  test('QA-047: information hidden wide stays hidden after narrowing below 1280px', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-047');
    await page.setViewportSize(ABOVE_1024_BELOW_1280);
    await page.goto('/#/qa-047.md');
    await waitForActiveProviderSynced(page);
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    await page.setViewportSize(WIDE);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    const hidden = { right: { above: 'collapsed', below: 'collapsed', embedded: 'collapsed' } };
    expect(await readPinsFromPage(page)).toEqual(hidden);
    await page.setViewportSize(ABOVE_1024_BELOW_1280);
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'false');
    expect(await readPinsFromPage(page)).toEqual(hidden);
  });
});

const PHONE_STANDARD = { width: 393, height: 852 } as const;
const ROOMY_BELOW_THRESHOLD = { width: 900, height: 900 } as const;
const LAYOUT_SETTLE_FRAME_BUDGET = 240;
const RESIDUAL_WORKSPACE_SLACK_PX = 16;
const HEADER_CONTROL_SELECTOR = 'button,[role="button"],a';
const REVEALED_CONTROL_SELECTOR =
  'button,[role="button"],a,[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="option"]';
const NAME_CONTAINMENT_MIN_LENGTH = 3;

type HeaderControlProbe = {
  index: number;
  key: string;
  name: string;
  directlyReachable: boolean;
  occludedBy: string | null;
  occluderInTrailingRail: boolean;
  inTrailingRail: boolean;
  inParticipantBar: boolean;
};

type HeaderProbe = {
  viewportWidth: number;
  headerWidth: number;
  navigatorExpanded: boolean;
  toggle: HeaderControlProbe | null;
  controls: HeaderControlProbe[];
};

async function waitForShellLayoutSettled(page: Page) {
  await page.evaluate(
    (frameBudget) =>
      new Promise<void>((resolve) => {
        const sample = () => {
          const widthOf = (selector: string) =>
            Math.round(document.querySelector(selector)?.getBoundingClientRect().width ?? 0);
          const leftOf = (selector: string) =>
            Math.round(document.querySelector(selector)?.getBoundingClientRect().left ?? 0);
          return [
            widthOf('[data-files-inset]'),
            widthOf('[data-slot="sidebar-container"]'),
            widthOf('[data-slot="sidebar-gap"]'),
            widthOf('header[data-editor-header]'),
            leftOf('[data-files-inset]'),
            leftOf('[data-slot="sidebar-container"]'),
          ].join(':');
        };
        let previous = '';
        let stableFrames = 0;
        let frames = 0;
        const tick = () => {
          const current = sample();
          if (current === previous) {
            stableFrames += 1;
          } else {
            stableFrames = 0;
            previous = current;
          }
          frames += 1;
          if (stableFrames >= 5 || frames >= frameBudget) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    LAYOUT_SETTLE_FRAME_BUDGET,
  );
}

async function openFileNavigator(page: Page) {
  const toggle = page.locator('[data-sidebar="trigger"]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await waitForShellLayoutSettled(page);
}

async function probeHeader(page: Page, controlSelector: string): Promise<HeaderProbe> {
  return await page.evaluate((selector) => {
    const nameOf = (el: Element | null) => {
      if (el == null) return null;
      const raw = el.getAttribute('aria-label') ?? el.textContent ?? '';
      const normalized = raw.replace(/\s+/g, ' ').trim();
      return normalized.length > 0 ? normalized : null;
    };
    const keyOf = (el: Element) => {
      const testId = el.getAttribute('data-testid');
      if (testId != null && testId.length > 0) return `testid:${testId}`;
      const label = el.getAttribute('aria-label');
      if (label != null && label.replace(/\s+/g, ' ').trim().length > 0) {
        return `aria:${label.replace(/\s+/g, ' ').trim()}`;
      }
      const text = nameOf(el);
      return text == null ? '' : `text:${text}`;
    };
    const appHeader = document.querySelector('header[data-app-header]');
    if (appHeader == null) {
      throw new Error(
        'probeHeader: no <header data-app-header> in the document, so the trailing header ' +
          'actions it holds would go unprobed and every overflow guard below would be vacuous',
      );
    }
    const header = document.querySelector('header[data-editor-header]');
    if (header == null) {
      throw new Error(
        'probeHeader: no <header data-editor-header> in the document, so the file-navigator ' +
          'toggle it holds would go unprobed',
      );
    }
    const trailingRail = appHeader.querySelector('[data-app-header-trailing]');
    if (trailingRail == null) {
      throw new Error(
        'probeHeader: [data-app-header-trailing] is missing, so inTrailingRail would be ' +
          'false for every control and the overflow guards would pass without probing anything',
      );
    }
    const toggleElement = header.querySelector('[data-sidebar="trigger"]');
    const all = [
      ...Array.from(appHeader.querySelectorAll(selector)),
      ...Array.from(header.querySelectorAll(selector)),
    ];
    const probeOf = (el: Element, index: number) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      const owner = hit?.closest(selector) ?? null;
      const reachable = owner != null && (owner === el || el.contains(owner) || owner.contains(el));
      return {
        index,
        key: keyOf(el),
        name: nameOf(el) ?? '',
        directlyReachable: reachable,
        occludedBy: reachable ? null : (nameOf(owner) ?? hit?.tagName.toLowerCase() ?? null),
        occluderInTrailingRail: !reachable && owner != null && trailingRail.contains(owner),
        inTrailingRail: trailingRail.contains(el),
        inParticipantBar: el.closest('[data-slot="presence-bar"]') != null,
      };
    };
    const rendered = all
      .map((el, index) => ({ el, index }))
      .filter(({ el }) => {
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      });
    const toggleEntry = rendered.find(({ el }) => el === toggleElement) ?? null;
    return {
      viewportWidth: window.innerWidth,
      headerWidth: Math.round(appHeader.getBoundingClientRect().width),
      navigatorExpanded: toggleElement?.getAttribute('aria-expanded') === 'true',
      toggle: toggleEntry == null ? null : probeOf(toggleEntry.el, toggleEntry.index),
      controls: rendered.map(({ el, index }) => probeOf(el, index)),
    };
  }, controlSelector);
}

async function visibleControlKeys(page: Page, selector: string): Promise<string[]> {
  return await page.evaluate(
    (sel) =>
      Array.from(document.querySelectorAll(sel))
        .filter((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.height > 0;
        })
        .map((el) => {
          const testId = el.getAttribute('data-testid');
          if (testId != null && testId.length > 0) return `testid:${testId}`;
          const label = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
          if (label.length > 0) return `aria:${label}`;
          const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
          return text.length > 0 ? `text:${text}` : '';
        })
        .filter((key) => key.length > 0),
    selector,
  );
}

function keysReferToSameAction(a: string, b: string) {
  if (a === b) return true;
  if (!a.startsWith('text:') || !b.startsWith('text:')) return false;
  const left = a.slice('text:'.length).toLowerCase();
  const right = b.slice('text:'.length).toLowerCase();
  if (left.length < NAME_CONTAINMENT_MIN_LENGTH || right.length < NAME_CONTAINMENT_MIN_LENGTH) {
    return false;
  }
  return left.includes(right) || right.includes(left);
}

function actionsMissingFrom(available: string[], required: string[]) {
  return required.filter(
    (key) => !available.some((candidate) => keysReferToSameAction(candidate, key)),
  );
}

function trailingHeaderActionControls(probe: HeaderProbe): HeaderControlProbe[] {
  return probe.controls.filter((control) => control.inTrailingRail && !control.inParticipantBar);
}

function trailingHeaderActionKeys(probe: HeaderProbe): string[] {
  return trailingHeaderActionControls(probe).map((control) => control.key);
}

test.describe('below-threshold header layout — controls must not occlude one another', () => {
  test.use({ userAgent: CHROME_VANILLA, viewport: PHONE_STANDARD });

  test('MOBILE-HEADER-1: 393x852 — the Files cover keeps Back hit-testable', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'mobile-header-toggle');
    await page.setViewportSize(PHONE_STANDARD);
    await page.goto('/#/mobile-header-toggle.md');
    await waitForActiveProviderSynced(page);
    await openFileNavigator(page);

    const cover = page.locator('[data-files-cover]');
    await expect(cover).toBeVisible();
    const back = cover.locator('[data-files-back]');
    await expect(back).toBeVisible();
    const backOwnsItsCentre = await back.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return hit != null && element.contains(hit);
    });
    expect(backOwnsItsCentre, '393x852: the Files cover Back control owns its own centre').toBe(
      true,
    );

    await back.click();
    await expect(cover).not.toBeVisible();
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  test('MOBILE-HEADER-2: a header too narrow for both of its groups loses no action', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'mobile-header-overflow');
    await page.setViewportSize(ROOMY_BELOW_THRESHOLD);
    await page.goto('/#/mobile-header-overflow.md');
    await waitForActiveProviderSynced(page);
    await openFileNavigator(page);

    const roomy = await probeHeader(page, HEADER_CONTROL_SELECTOR);
    const roomyTrailing = trailingHeaderActionControls(roomy);
    expect(
      roomyTrailing.filter((control) => control.key.length === 0).map((control) => control.index),
      'baseline: an unnamed trailing control can never be matched back, so it would sit in ' +
        '`missing` forever and read as a flake rather than as the a11y defect it is',
    ).toEqual([]);
    const roomyActions = roomyTrailing.map((control) => control.key);
    expect(
      roomyActions.length,
      'baseline: the roomy header must expose trailing actions',
    ).toBeGreaterThan(0);

    const crampedWidth = await page.evaluate(() => {
      const widthOf = (selector: string) => {
        const el = document.querySelector(selector);
        if (el == null) throw new Error(`MOBILE-HEADER-2: ${selector} is not in the document`);
        return el.getBoundingClientRect().width;
      };
      return Math.floor(
        widthOf('[data-app-header-leading]') + widthOf('[data-app-header-trailing]'),
      );
    });
    await page.setViewportSize({ width: crampedWidth, height: PHONE_STANDARD.height });
    await waitForShellLayoutSettled(page);
    const cramped = await probeHeader(page, HEADER_CONTROL_SELECTOR);
    const at = `${cramped.viewportWidth}x${PHONE_STANDARD.height} (header ${cramped.headerWidth}px)`;
    expect(
      cramped.navigatorExpanded,
      'a docked navigator that no longer fits is temporarily suppressed by the resize',
    ).toBe(false);
    expect(await readPinsFromPage(page), 'suppression keeps the saved open choice').toEqual({
      left: { above: 'open', below: 'open', embedded: 'open' },
    });
    await expect(
      page.getByTestId('header-overflow-actions-trigger'),
      `${at}: the trailing group did not collapse, so this test never exercised the ` +
        `overflow recovery path it exists to guard`,
    ).toBeVisible();

    const directlyReachable = cramped.controls
      .filter((control) => control.directlyReachable)
      .map((control) => control.key);
    let missing = actionsMissingFrom(directlyReachable, roomyActions);

    const before = await visibleControlKeys(page, REVEALED_CONTROL_SELECTOR);
    await page.getByTestId('header-overflow-actions-trigger').click({ timeout: 5_000 });
    const after = await visibleControlKeys(page, REVEALED_CONTROL_SELECTOR);
    const revealed = after.filter(
      (key) => !before.some((existing) => keysReferToSameAction(existing, key)),
    );
    expect(
      revealed.length,
      `${at}: opening the overflow trigger revealed nothing, so the recovery affordance is empty`,
    ).toBeGreaterThan(0);
    missing = actionsMissingFrom(revealed, missing);
    await page.keyboard.press('Escape');
    await waitForShellLayoutSettled(page);

    expect(
      missing,
      `${at}: header actions available at 900px are neither directly hit-testable nor ` +
        `reachable through an overflow affordance. ` +
        `Directly reachable now: [${directlyReachable.join(', ')}]`,
    ).toEqual([]);
  });

  test('MOBILE-HEADER-3 (control): 900x900 — a header with room for both rails collapses nothing', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'mobile-header-roomy');
    await page.setViewportSize(ROOMY_BELOW_THRESHOLD);
    await page.goto('/#/mobile-header-roomy.md');
    await waitForActiveProviderSynced(page);
    await waitForShellLayoutSettled(page);

    const collapsed = await probeHeader(page, HEADER_CONTROL_SELECTOR);
    const collapsedActions = trailingHeaderActionKeys(collapsed).sort();
    expect(
      collapsedActions.length,
      'baseline: the roomy header must expose trailing actions',
    ).toBeGreaterThan(0);
    await expect(
      page.getByTestId('header-overflow-actions-trigger'),
      `900x900 (header ${collapsed.headerWidth}px, navigator closed): there is room for both ` +
        `rails, so nothing may collapse behind an overflow affordance`,
    ).toHaveCount(0);

    await openFileNavigator(page);
    const expanded = await probeHeader(page, HEADER_CONTROL_SELECTOR);
    const expandedActions = trailingHeaderActionKeys(expanded).sort();

    expect(
      expandedActions,
      `900x900 (header ${expanded.headerWidth}px): opening the navigator must not move trailing ` +
        `header actions behind an overflow affordance while there is room for both rails`,
    ).toEqual(collapsedActions);
    expect(
      expanded.controls
        .filter((control) => !control.directlyReachable)
        .map((control) => control.name),
      `900x900 (header ${expanded.headerWidth}px): every header control must be hit-testable`,
    ).toEqual([]);
    await expect(
      page.getByTestId('header-overflow-actions-trigger'),
      `900x900 (header ${expanded.headerWidth}px, navigator open): there is room for both rails, ` +
        `so nothing may collapse behind an overflow affordance`,
    ).toHaveCount(0);
    expect(
      await page.evaluate(() => {
        const host = document.querySelector('[data-editor-header-tabs]');
        if (host == null) throw new Error('[data-editor-header-tabs] is missing from the header');
        return getComputedStyle(host).visibility;
      }),
      `900x900 (header ${expanded.headerWidth}px): the tab strip has room for both header ` +
        `reservations here, so it must still be painted`,
    ).not.toBe('hidden');
  });

  test('MOBILE-HEADER-4: 900x900 — a participant badge in the trailing rail is not a trailing header action', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'mobile-header-participant');
    await page.setViewportSize(ROOMY_BELOW_THRESHOLD);
    await page.goto('/#/mobile-header-participant.md');
    await waitForActiveProviderSynced(page);
    await waitForShellLayoutSettled(page);

    const agentName = 'Probe Agent';
    const namesPlantedAgent = (control: HeaderControlProbe) => control.name.includes(agentName);
    await expect
      .poll(
        async () => {
          const reArmWriteError = await api
            .writeAsAgent(
              'mobile-header-participant',
              '# mobile-header-participant\n\nwritten by a peer agent\n',
              { agentId: 'mobile-header-probe', agentName },
            )
            .then(
              () => null,
              (error: unknown) => (error instanceof Error ? error.message : String(error)),
            );
          const probe = await probeHeader(page, HEADER_CONTROL_SELECTOR);
          const headerActions = trailingHeaderActionControls(probe);
          const headerActionIndexes = new Set(headerActions.map((control) => control.index));
          const droppedFromTrailingRail = probe.controls.filter(
            (control) => control.inTrailingRail && !headerActionIndexes.has(control.index),
          );
          return {
            reArmWriteError,
            headerNamesPlantedAgent: probe.controls.some(namesPlantedAgent),
            badgeIsTrailingRailControl: probe.controls.some(
              (control) =>
                namesPlantedAgent(control) && control.inParticipantBar && control.inTrailingRail,
            ),
            badgeCountedAsHeaderAction: headerActions.some(namesPlantedAgent),
            headerExposesItsOwnActions: headerActions.length > 0,
            droppedTrailingControlKeysOutsideThePresenceBar: droppedFromTrailingRail
              .filter((control) => !control.inParticipantBar)
              .map((control) => control.key),
          };
        },
        {
          message:
            `900x900: "${agentName}" must reach the header as a control inside the presence bar ` +
            `and must not be counted among the header's own trailing actions, or a badge ` +
            `arriving or going stale reads as actions collapsing behind an overflow affordance. ` +
            `The presence bar must also be the only thing trailingHeaderActionControls drops ` +
            `from the trailing rail, since MOBILE-HEADER-2 derives its reachability requirement ` +
            `from what survives that filter. Each attempt re-arms the presence entry immediately ` +
            `before probing, so a stale entry costs a retry rather than deciding the ` +
            `outcome. A re-arm write whose rejection lands inside the poll's remaining budget ` +
            `surfaces as reArmWriteError, because expect.poll aborts on a callback that throws ` +
            `rather than retrying it; one that outlives the deadline ends the assertion as a ` +
            `bare poll timeout with no compared value. When reArmWriteError is null, ` +
            `headerNamesPlantedAgent reports whether HEADER_CONTROL_SELECTOR matched a control ` +
            `inside <header> naming the agent, so a false badgeIsTrailingRailControl splits ` +
            `two ways. True narrows it to the badge being in the header but outside the ` +
            `presence bar or outside the trailing rail. False leaves the badge unobserved by ` +
            `this probe, which covers an entry that aged out or never arrived, a presence bar ` +
            `rendered outside <header> such as the collapsed state where it lives in a closed ` +
            `portaled popover, and the inert div role=img badge shape the selector does not ` +
            `match`,
          timeout: 15_000,
          intervals: [250, 500, 1_000],
        },
      )
      .toEqual({
        reArmWriteError: null,
        headerNamesPlantedAgent: true,
        badgeIsTrailingRailControl: true,
        badgeCountedAsHeaderAction: false,
        headerExposesItsOwnActions: true,
        droppedTrailingControlKeysOutsideThePresenceBar: [],
      });
  });
});

test.describe('phone-width shell geometry — characterization of the shipped responsive model', () => {
  test.use({ userAgent: CHROME_VANILLA, viewport: PHONE_STANDARD });

  test('MOBILE-PUSH-1: 393x852 — the open navigator is a full editor cover, not a push', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'mobile-push-393');
    await page.setViewportSize(PHONE_STANDARD);
    await page.goto('/#/mobile-push-393.md');
    await waitForActiveProviderSynced(page);
    await openFileNavigator(page);

    await expect(page.locator('[data-files-cover]')).toBeVisible();
    const geometry = await page.evaluate(() => {
      const workspace = document.querySelector('[data-files-inset]')?.getBoundingClientRect();
      const cover = document.querySelector('[data-files-cover]')?.getBoundingClientRect();
      if (workspace == null || cover == null)
        throw new Error('MOBILE-PUSH-1: workspace or cover missing');
      return {
        viewportWidth: window.innerWidth,
        workspaceLeft: Math.round(workspace.x),
        workspaceRight: Math.round(workspace.right),
        coverLeft: Math.round(cover.x),
        coverRight: Math.round(cover.right),
        coverWidth: Math.round(cover.width),
      };
    });
    expect(geometry.workspaceLeft, '393x852: the workspace is not displaced').toBeLessThanOrEqual(
      RESIDUAL_WORKSPACE_SLACK_PX,
    );
    expect(geometry.workspaceRight).toBeLessThanOrEqual(geometry.viewportWidth + 1);
    expect(geometry.coverLeft).toBeGreaterThanOrEqual(geometry.workspaceLeft - 1);
    expect(geometry.coverRight).toBeLessThanOrEqual(geometry.workspaceRight + 1);
    expect(
      geometry.coverWidth,
      '393x852: the Files cover spans the editor card',
    ).toBeGreaterThanOrEqual(geometry.viewportWidth - 2 * RESIDUAL_WORKSPACE_SLACK_PX);
  });
});

test.describe('Cursor UA (embedded)', () => {
  test.use({ userAgent: CURSOR_UA, viewport: WIDE });

  test('QA-002 + QA-007a: Cursor UA → both collapsed; toggle persists across reload', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-002');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-002.md');
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('collapsed');
    expect(await docPanelOpen(page)).toBe(false);
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-toggle]')).toHaveAttribute('aria-expanded', 'true');
    const pins = await readPinsFromPage(page);
    expect(pins).toEqual({ right: { above: 'open', below: 'open', embedded: 'open' } });
    await page.reload();
    await waitForActiveProviderSynced(page);
    expect(await docPanelOpen(page)).toBe(true);
  });

  test('QA-043: embedded + collapsed — drag is a no-op for both rail and right handle (FR-18/D12)', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-043');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-043.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
      timeout: 30_000,
    });
    expect(await leftSidebarState(page)).toBe('collapsed');
    expect(await docPanelOpen(page)).toBe(false);

    const before = await page.evaluate(() => {
      const editor = document.querySelector(
        '.ProseMirror:not(.composer-prosemirror)',
      ) as HTMLElement | null;
      const sidebarWidth = getComputedStyle(document.documentElement)
        .getPropertyValue('--sidebar-width')
        .trim();
      return {
        sidebarWidth,
        editorWidth: editor ? editor.getBoundingClientRect().width : null,
      };
    });

    const railButton = page.locator('[data-sidebar="rail"]');
    await expect(railButton).toHaveCount(1);
    const railBox = await railButton.boundingBox();
    if (railBox == null) throw new Error('QA-043: the collapsed rail has no box');
    await page.mouse.move(railBox.x + railBox.width / 2, railBox.y + railBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(500, 400, { steps: 10 });
    await page.mouse.up();

    const rightHandle = page.locator('[role="separator"][data-separator]').first();
    if ((await rightHandle.count()) === 1) {
      const box = await rightHandle.boundingBox();
      if (box != null) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x - 200, box.y + box.height / 2, { steps: 10 });
        await page.mouse.up();
      }
    }

    const after = await page.evaluate(() => {
      const editor = document.querySelector(
        '.ProseMirror:not(.composer-prosemirror)',
      ) as HTMLElement | null;
      const sidebarWidth = getComputedStyle(document.documentElement)
        .getPropertyValue('--sidebar-width')
        .trim();
      return {
        sidebarWidth,
        editorWidth: editor ? editor.getBoundingClientRect().width : null,
      };
    });
    expect(after.sidebarWidth, 'left --sidebar-width unchanged after drag attempt').toBe(
      before.sidebarWidth,
    );
    expect(after.editorWidth, 'editor width unchanged (right handle drag was a no-op)').toBe(
      before.editorWidth,
    );
  });

  test('the header adds only the Agents button; chat starts closed and AI handoff stays hidden', async ({
    page,
    api,
  }) => {
    await expectEmbeddedHeaderAddsOnlyAgents(page, api, 'embedded-header-cursor');
  });

  test('a folder view shows no Ask AI composer', async ({ page, api }) => {
    const folder = `embedded-folder-${test.info().workerIndex}`;
    await api.seedDocs([{ name: `${folder}/child`, markdown: '# Folder child\n' }]);
    await page.setViewportSize(WIDE);
    await page.goto(`/#/${folder}`);
    await expect(page.getByRole('heading', { level: 1, name: folder })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId('bottom-composer')).toHaveCount(0);
  });

  test('QA-019: AI-handoff affordances hidden when embedded (palette + empty-state)', async ({
    page,
  }) => {
    await page.setViewportSize(WIDE);
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
    await expect(
      page.getByTestId(/^copy-prompt-/).first(),
      'embedded empty state shows copy-to-paste prompts',
    ).toBeVisible();
    await expect(page.getByTestId('create-with-agent')).toHaveCount(0);
    await expect(page.getByTestId('create-no-agents')).toHaveCount(0);
  });
});

test.describe('Codex(Dev) UA — parenthetical-tolerant embedded', () => {
  test.use({ userAgent: CODEX_UA, viewport: WIDE });

  test('QA-007b + QA-023: Codex(Dev)/26.x → embedded, both collapsed at 1600px', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-023');
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto('/#/qa-023.md');
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('collapsed');
    expect(await docPanelOpen(page)).toBe(false);
  });

  test('QA-008c: Codex UA first-paint no flash (both collapsed)', async ({ page, api }) => {
    await seedDoc(api, 'qa-008c');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-008c.md');
    const firstFrame = await page.locator('[data-sidebar="trigger"]').getAttribute('aria-expanded');
    expect(firstFrame).toBe('false');
    await waitForActiveProviderSynced(page);
    const afterSettle = await page
      .locator('[data-sidebar="trigger"]')
      .getAttribute('aria-expanded');
    expect(afterSettle).toBe('false');
  });

  test('QA-035: embedded pin persists across width change on reload', async ({ page, api }) => {
    await seedDoc(api, 'qa-035');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-035.md');
    await waitForActiveProviderSynced(page);
    await page.locator('[data-sidebar="trigger"]').click();
    await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
    const pins = await readPinsFromPage(page);
    expect(pins).toEqual({ left: { above: 'open', below: 'open', embedded: 'open' } });
    await page.setViewportSize(NARROW);
    await page.reload();
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('expanded');
  });

  test('the header adds only the Agents button; chat starts closed and AI handoff stays hidden', async ({
    page,
    api,
  }) => {
    await expectEmbeddedHeaderAddsOnlyAgents(page, api, 'embedded-header-codex');
  });

  test('QA-038: embedded + install hidden + handoff hidden composite', async ({ page, api }) => {
    await seedDoc(api, 'qa-038');
    await page.setViewportSize(WIDE);
    await page.goto('/#/qa-038.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
      timeout: 30_000,
    });
    expect(await leftSidebarState(page)).toBe('collapsed');
    expect(await docPanelOpen(page)).toBe(false);
    await page.keyboard.press('ControlOrMeta+KeyK');
    await page.keyboard.type('install');
    const installCount = await page
      .locator('[role="option"], [role="menuitem"]')
      .filter({ hasText: /install (for )?claude/i })
      .count();
    expect(installCount, 'no install items in embedded palette').toBe(0);
    await page.keyboard.press('Escape');
  });
});

test.describe('Claude(Canary) UA — embedded', () => {
  test.use({ userAgent: CLAUDE_UA, viewport: WIDE });

  test('QA-007c + QA-023b: Claude(Canary)/1.0.0 → embedded both collapsed', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'qa-023b');
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto('/#/qa-023b.md');
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('collapsed');
    expect(await docPanelOpen(page)).toBe(false);
  });

  test('the header adds only the Agents button; chat starts closed and AI handoff stays hidden', async ({
    page,
    api,
  }) => {
    await expectEmbeddedHeaderAddsOnlyAgents(page, api, 'embedded-header-claude');
  });
});

test.describe('file sidebar rail, width and keyboard', () => {
  test.use({ userAgent: CHROME_VANILLA, viewport: WIDE });

  test('Escape in the Search files box leaves the narrow file sidebar open', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'escape-search');
    await page.setViewportSize(NARROW);
    await page.goto('/#/escape-search.md');
    await waitForActiveProviderSynced(page);
    const trigger = page.locator('[data-sidebar="trigger"]');
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await page.getByRole('button', { name: 'Search files', exact: true }).click();
    const search = page
      .locator('[data-slot="sidebar-container"]')
      .getByRole('textbox', { name: 'Search files' });
    await expect(search).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  });

  test('a corrupt pins value falls back to the default for the window width', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'corrupt-pins');
    await page.addInitScript((key) => localStorage.setItem(key, '{not json'), SIDEBAR_PINS_KEY);
    await page.setViewportSize(NARROW);
    await page.goto('/#/corrupt-pins.md');
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('collapsed');
    await page.setViewportSize(WIDE);
    await page.reload();
    await waitForActiveProviderSynced(page);
    expect(await leftSidebarState(page)).toBe('expanded');
  });

  test('the file sidebar opens at its saved width and ignores a malformed one', async ({
    page,
    api,
    baseURL,
  }) => {
    await seedDoc(api, 'saved-width');
    const container = page.locator('[data-slot="sidebar-container"]');
    const width = async () => (await container.boundingBox())?.width;
    await page.context().addCookies([{ name: 'sidebar_width', value: '17.5rem', url: baseURL }]);
    await page.goto('/#/saved-width.md');
    await expect.poll(width).toBe(280);
    await page
      .context()
      .addCookies([
        { name: 'sidebar_width', value: encodeURIComponent('calc(100vw)'), url: baseURL },
      ]);
    await page.reload();
    await expect.poll(width).toBe(288);
  });

  test('dragging the Files rail covers the page with the resize cursor, fades the sidebar past its minimum width, and collapses it', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'rail-drag');
    await page.goto('/#/rail-drag.md');
    await waitForActiveProviderSynced(page);
    const sidebar = page.locator('[data-slot="sidebar"]').first();
    const container = page.locator('[data-slot="sidebar-container"]');
    const inner = page.locator('[data-slot="sidebar-inner"]').first();
    const overlay = page.locator('[data-slot="sidebar-rail-drag-overlay"]');
    const rail = await page.locator('[data-slot="sidebar-rail"]').boundingBox();
    const start = await container.boundingBox();
    if (rail === null || start === null) throw new Error('the file sidebar did not render');
    const y = rail.y + rail.height / 2;
    const x = rail.x + rail.width / 2;
    const toWidth = (width: number) => x + (width - start.width);
    const opacity = () => inner.evaluate((element) => Number(getComputedStyle(element).opacity));

    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 12, y, { steps: 3 });
    await expect(overlay).toBeVisible();
    await expect(overlay).toHaveClass(/cursor-w-resize/);
    await expect.poll(opacity).toBe(1);

    await page.mouse.move(toWidth(160), y, { steps: 4 });
    await expect.poll(opacity).toBeLessThan(1);
    await expect(sidebar).toHaveAttribute('data-state', 'expanded');

    await page.mouse.move(toWidth(40), y, { steps: 4 });
    await expect(sidebar).toHaveAttribute('data-state', 'collapsed');
    await expect.poll(opacity).toBe(1);
    await expect(overlay).toHaveClass(/cursor-e-resize/);
    await page.mouse.up();
    await expect(overlay).toHaveCount(0);
  });

  test('the Files sidebar fade clears when a rail drag moves back above the minimum width or ends there', async ({
    page,
    api,
  }) => {
    await seedDoc(api, 'rail-fade-reset');
    await page.goto('/#/rail-fade-reset.md');
    await waitForActiveProviderSynced(page);
    const sidebar = page.locator('[data-slot="sidebar"]').first();
    const container = page.locator('[data-slot="sidebar-container"]');
    const inner = page.locator('[data-slot="sidebar-inner"]').first();
    const rail = await page.locator('[data-slot="sidebar-rail"]').boundingBox();
    const start = await container.boundingBox();
    if (rail === null || start === null) throw new Error('the file sidebar did not render');
    const y = rail.y + rail.height / 2;
    const x = rail.x + rail.width / 2;
    const toWidth = (width: number) => x + (width - start.width);
    const opacity = () => inner.evaluate((element) => Number(getComputedStyle(element).opacity));

    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(toWidth(160), y, { steps: 4 });
    await expect.poll(opacity).toBeLessThan(1);
    await page.mouse.move(toWidth(260), y, { steps: 4 });
    await expect.poll(opacity).toBe(1);

    await page.mouse.move(toWidth(160), y, { steps: 4 });
    await expect.poll(opacity).toBeLessThan(1);
    await page.mouse.up();
    await expect.poll(opacity).toBe(1);
    await expect(sidebar).toHaveAttribute('data-state', 'expanded');
  });

  test('a rail drag step restyles the file sidebar, not the whole page', async ({ page, api }) => {
    const paragraphs = Array.from({ length: 400 }, (_, index) => `Paragraph ${index}`).join('\n\n');
    await api.seedDocs([
      { name: 'rail-restyle', markdown: `# Rail restyle\n\n${paragraphs}\n` },
      { name: 'rail-restyle-companion-a', markdown: '# Companion A' },
      { name: 'rail-restyle-companion-b', markdown: '# Companion B' },
    ]);
    const dragDistance = 48;
    await page.setViewportSize({ width: WIDE.width + dragDistance, height: WIDE.height });
    await page.goto('/#/rail-restyle.md');
    await waitForActiveProviderSynced(page);
    const editorSelector = '.ProseMirror:not(.composer-prosemirror)';
    await expect(page.locator(editorSelector).first()).toContainText('Paragraph 399');
    const rail = await page.locator('[data-slot="sidebar-rail"]').boundingBox();
    if (rail === null) throw new Error('the file sidebar rail did not render');
    const y = rail.y + rail.height / 2;
    const x = rail.x + rail.width / 2;

    const session = await page.context().newCDPSession(page);
    try {
      const { root } = await session.send('DOM.getDocument', { depth: 0 });
      const sidebarNodes = await subtreeBackendIds(
        session,
        root.nodeId,
        '[data-slot="file-sidebar-frame"]',
      );
      const editorNodes = await subtreeBackendIds(session, root.nodeId, editorSelector);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 16, y, { steps: 2 });
      await nextFrames(page);
      const dragStep = await restyledNodesDuring(session, 'drag', async () => {
        await page.mouse.move(x + dragDistance, y, { steps: 2 });
        await nextFrames(page);
      });
      await page.mouse.up();
      if (dragStep === undefined) return;
      const wholePage = await restyledNodesDuring(session, 'whole-page control', async () => {
        await page.evaluate(() => document.body.style.setProperty('--ok-restyle-probe', '1'));
        await nextFrames(page);
      });
      if (wholePage === undefined) return;

      expect(
        wholePage.intersection(editorNodes).size,
        'the whole-page probe reached the document editor',
      ).toBeGreaterThan(0);
      expect(
        dragStep.intersection(sidebarNodes).size,
        'the drag restyled the Files sidebar',
      ).toBeGreaterThan(0);
      expect(dragStep.intersection(editorNodes).size, 'the drag restyled the document editor').toBe(
        0,
      );
    } finally {
      await session.detach();
    }
  });

  for (const dir of ['ltr', 'rtl'] as const) {
    for (const side of ['start', 'end'] as const) {
      test(`the hovered Files rail line keeps its full width beside the editor header (${dir}, files at the ${side})`, async ({
        page,
        api,
      }) => {
        const name = `rail-line-${dir}-${side}`;
        await seedDoc(api, name);
        await page.addInitScript(({ key, value }) => localStorage.setItem(key, value), {
          key: FILE_SIDEBAR_SIDE_KEY,
          value: side,
        });
        await page.setViewportSize(WIDE);
        await page.goto(`/#/${name}.md`);
        await waitForActiveProviderSynced(page);
        await page.evaluate((value) => {
          document.documentElement.dir = value;
        }, dir);
        const rail = page.locator('[data-slot="sidebar-rail"]');
        const box = await rail.boundingBox();
        if (box === null) throw new Error('the file sidebar rail did not render');
        const strip = (y: number) => ({
          x: Math.round(box.x),
          y: Math.round(box.y + y),
          width: Math.round(box.width),
          height: 1,
        });
        const clips = { header: strip(24), below: strip(300) };
        const lineColor = () =>
          rail.evaluate((element) => getComputedStyle(element, '::after').backgroundColor);

        await page.mouse.move(box.x + box.width + 200, clips.below.y);
        await expect.poll(lineColor).toBe(TRANSPARENT);
        await nextFrames(page);
        const idle = {
          header: await page.screenshot({ clip: clips.header }),
          below: await page.screenshot({ clip: clips.below }),
        };
        const changedSinceIdle = async (row: 'header' | 'below') =>
          changedPixels(page, idle[row], await page.screenshot({ clip: clips[row] }));
        await page.mouse.move(box.x + box.width / 2, clips.below.y);
        await expect.poll(lineColor).not.toBe(TRANSPARENT);
        await expect.poll(() => changedSinceIdle('below')).toBeGreaterThanOrEqual(2);
        const lineBelow = await changedSinceIdle('below');
        const lineInHeader = await changedSinceIdle('header');
        expect(
          lineInHeader,
          `the line shows ${lineInHeader} of its ${lineBelow} pixels beside the editor header`,
        ).toBe(lineBelow);
      });
    }
  }
});

async function changedPixels(page: Page, before: Buffer, after: Buffer): Promise<number> {
  return await page.evaluate(
    async ([first, second]) => {
      const pixels = async (base64: string) => {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        if (context === null) throw new Error('no 2d canvas context');
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      };
      const [a, b] = await Promise.all([pixels(first), pixels(second)]);
      let changed = 0;
      for (let index = 0; index < a.length; index += 4) {
        if (
          a[index] !== b[index] ||
          a[index + 1] !== b[index + 1] ||
          a[index + 2] !== b[index + 2]
        ) {
          changed += 1;
        }
      }
      return changed;
    },
    [before.toString('base64'), after.toString('base64')] as const,
  );
}

function nextFrames(page: Page) {
  return page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

async function subtreeBackendIds(session: CDPSession, rootId: number, selector: string) {
  const { nodeId } = await session.send('DOM.querySelector', { nodeId: rootId, selector });
  if (nodeId === 0) throw new Error(`No DOM node matched ${selector}`);
  const { node } = await session.send('DOM.describeNode', { nodeId, depth: -1 });
  const ids = new Set<number>();
  const pending = [node];
  for (const child of pending) {
    ids.add(child.backendNodeId);
    if (child.children) pending.push(...child.children);
  }
  return ids;
}

const styleTrace = z.object({
  traceEvents: z.array(
    z.custom<Record<string, unknown>>(
      (event) => event !== null && typeof event === 'object' && !Array.isArray(event),
    ),
  ),
});

const styleTraceBufferStats = z.object({
  metadata: z.object({
    trace_processor_stats: z.object({
      traced_buf: z
        .array(
          z.object({
            buffer_size: z.number(),
            bytes_written: z.number(),
            chunks_discarded: z.number(),
            chunks_overwritten: z.number(),
            trace_writer_packet_loss: z.number(),
            abi_violations: z.number(),
          }),
        )
        .nonempty(),
    }),
  }),
});

async function readStyleTrace(session: CDPSession, stream: string | undefined): Promise<unknown> {
  if (stream === undefined) throw new Error('Chromium did not return the style trace stream');
  const chunks: Buffer[] = [];
  try {
    while (true) {
      const { data, base64Encoded, eof } = await session.send('IO.read', { handle: stream });
      chunks.push(Buffer.from(data, base64Encoded ? 'base64' : 'utf8'));
      if (eof) break;
    }
  } finally {
    await session.send('IO.close', { handle: stream });
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function restyledNodesDuring(
  session: CDPSession,
  traceWindow: 'drag' | 'whole-page control',
  action: () => Promise<void>,
) {
  await session.send('Tracing.start', {
    categories: 'devtools.timeline,disabled-by-default-devtools.timeline.invalidationTracking',
    transferMode: 'ReturnAsStream',
    streamFormat: 'json',
  });
  const complete = new Promise<{ dataLossOccurred: boolean; stream?: string }>((resolve) =>
    session.once('Tracing.tracingComplete', resolve),
  );
  const stopTrace = async () => {
    await session.send('Tracing.end');
    return complete;
  };
  try {
    await action();
  } catch (actionError) {
    await stopTrace()
      .then(async ({ stream }) => {
        if (stream !== undefined) await session.send('IO.close', { handle: stream });
      })
      .catch(() => undefined);
    throw actionError;
  }
  const capture = await stopTrace();
  if (capture.dataLossOccurred) {
    const annotation = {
      type: 'rail-style-trace-loss',
      description: JSON.stringify({ window: traceWindow, buffers: 'unavailable' }),
    };
    test.info().annotations.push(annotation);
    expect.soft(capture.dataLossOccurred, 'Chromium lost style trace events').toBe(false);
    try {
      const payload = await readStyleTrace(session, capture.stream);
      const stats = styleTraceBufferStats.safeParse(payload);
      if (stats.success) {
        annotation.description = JSON.stringify({
          window: traceWindow,
          buffers: stats.data.metadata.trace_processor_stats.traced_buf,
        });
      }
    } catch {
      annotation.description = JSON.stringify({
        window: traceWindow,
        buffers: 'stream unreadable',
      });
    }
    return;
  }

  const { traceEvents } = styleTrace.parse(await readStyleTrace(session, capture.stream));
  const updates = [];
  const resolutions = [];
  for (const { name, ph, ts, dur, pid, tid, args } of traceEvents) {
    if (typeof ts !== 'number') continue;
    if (name === 'UpdateLayoutTree' && ph === 'X' && typeof dur === 'number') {
      updates.push({ pid, tid, start: ts, end: ts + dur });
    }
    if (
      name === 'StyleResolver::ResolveStyle' &&
      args &&
      typeof args === 'object' &&
      'data' in args
    ) {
      const { data } = args;
      if (data && typeof data === 'object' && 'nodeId' in data && typeof data.nodeId === 'number') {
        resolutions.push({ pid, tid, ts, nodeId: data.nodeId });
      }
    }
  }
  const restyled = new Set<number>();
  for (const { pid, tid, ts, nodeId } of resolutions) {
    if (
      updates.some(
        (update) =>
          update.pid === pid && update.tid === tid && update.start <= ts && ts <= update.end,
      )
    ) {
      restyled.add(nodeId);
    }
  }
  return restyled;
}
