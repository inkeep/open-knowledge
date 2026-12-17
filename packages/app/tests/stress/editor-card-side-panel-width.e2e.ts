import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Locator, type Page } from '@playwright/test';
import { expectKnownBug } from '../../../../test-support/known-bug.test-helper';
import {
  acpCatalogBody,
  DOCK_WORKSPACE,
  dockSeam,
  dockUnit,
  documentContentUrl,
  dragDockSeam,
  expect,
  routeBrainMutation,
  runsOnConvergedHost,
  selectText,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import {
  routeCollabOutage,
  routeDocumentConnectionDrop,
} from './document-connection-drop.test-helper';

const AGENTS_PANEL_MOUNT = '[data-agents-panel-mount]';

test.afterEach(({ workerServer }, testInfo) => {
  rmSync(join(workerServer.contentDir, `editor-card-files-asset-${testInfo.workerIndex}.png`), {
    force: true,
  });
});

const RESTORE_VERSION_ROUTE =
  /\/v1\/brains\/[^/]+\/documents\/[^/]+\/versions\/[^/?]+\/restore(?:\?|$)/;
const refusedOnHost = (status: number, code: string, message: string) =>
  runsOnConvergedHost()
    ? {
        status,
        contentType: 'application/json',
        json: { code, message, data: {} },
      }
    : { status, contentType: 'application/problem+json', json: { title: message, status } };
const AGENTS_HEADER_BUTTON = 'header-pane-button-agents';
const BOOT_TIMEOUT_MS = 30_000;
const DRAG_PX = 150;
const WIDTH_TOLERANCE_PX = 1;
const BESIDE_DIVIDER_GRAB_PX = 3;
const GRABS = [
  { label: 'on the divider', offsetPx: 0 },
  { label: 'beside the divider on the editor side', offsetPx: -BESIDE_DIVIDER_GRAB_PX },
  { label: 'beside the divider on the chat side', offsetPx: BESIDE_DIVIDER_GRAB_PX },
] as const;

const DOC_MARKDOWN = `---
title: "Side panel width"
description: "Fixture doc for the editor card side panel width law"
---

# Side panel width

Body text so the document column renders real content while the dividers are dragged.`;

test.beforeEach(async ({ page }) => {
  await page.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({ json: acpCatalogBody([]) }),
  );
});
test('narrow document panes align properties with the body while the composer stays centered', async ({
  page,
  api,
  baseURL,
}) => {
  const documentPath = `guides/editor-compact-gutters-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.context().addCookies([{ name: 'sidebar_width', value: '288px', url: baseURL }]);
  await page.addInitScript(() => {
    localStorage.setItem('ok-doc-panel-width-v1', '600');
    localStorage.setItem(
      'ok-sidebar-pins-v2',
      JSON.stringify({
        left: { above: 'open', below: 'open', embedded: 'open' },
        right: { above: 'open', below: 'open', embedded: 'open' },
      }),
    );
  });
  await page.route('**/v1/local/agents/installed', (route) =>
    route.fulfill({ json: { claude: true } }),
  );
  await page.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({ json: acpCatalogBody([{ id: 'gutter-agent', name: 'Gutter Agent' }]) }),
  );
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const column = page.locator('[data-editor-workspace-column]');
  const editor = column.locator('.ProseMirror:not(.composer-prosemirror)').first();
  const properties = column.locator('.property-panel').first();
  const composer = column.getByTestId('bottom-composer');
  await expect(editor).toBeVisible();
  await expect(properties).toBeVisible();
  await expect(composer).toBeVisible();
  await page.setViewportSize({ width: 1300, height: 900 });
  const information = page.locator('#doc-panel');
  await expect(information).toBeVisible();
  const divider = page.locator('[data-doc-panel-handle]');
  await divider.hover();
  const dividerBox = await divider.boundingBox();
  if (!dividerBox) throw new Error('the information divider has no bounds');
  const x = dividerBox.x + dividerBox.width / 2;
  const y = dividerBox.y + dividerBox.height / 2;
  await page.mouse.down();
  await expect(divider).toHaveAttribute('data-separator', 'active');
  await page.mouse.move(x - 600, y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => widthOf(information)).toBeGreaterThanOrEqual(599);
  for (const viewport of [1300, 1800, 1300]) {
    await page.setViewportSize({ width: viewport, height: 900 });
    const compact = viewport === 1300;
    await expect(page.locator('#doc-panel')).toBeVisible();
    await expect.poll(async () => (await widthOf(column)) < 640).toBe(compact);
    await expect
      .poll(() =>
        editor.evaluate((element, narrow) => {
          const grid = element.closest('.tiptap-editor');
          if (!grid) return false;
          const box = grid.getBoundingClientRect();
          const style = getComputedStyle(element);
          const body = element.getBoundingClientRect();
          const left = body.left + Number.parseFloat(style.paddingLeft) - box.left;
          const right = box.right - body.right + Number.parseFloat(style.paddingRight);
          return narrow
            ? Math.abs(left - 60) <= 1 && Math.abs(right - 40) <= 1
            : left >= 63 && right >= 63 && Math.abs(left - right) <= 1;
        }, compact),
      )
      .toBe(true);
    await expect
      .poll(() =>
        properties.evaluate((element) => {
          const body = element
            .closest('[data-editor-workspace-column]')
            ?.querySelector('.ProseMirror:not(.composer-prosemirror)');
          if (!body || !element.firstElementChild) return Number.POSITIVE_INFINITY;
          const bodyLeft =
            body.getBoundingClientRect().left +
            Number.parseFloat(getComputedStyle(body).paddingLeft);
          return Math.abs(element.firstElementChild.getBoundingClientRect().left - bodyLeft);
        }),
      )
      .toBeLessThanOrEqual(1);
    await expect
      .poll(() =>
        composer.evaluate((element, narrow) => {
          if (!element.firstElementChild) return false;
          const pane = element.getBoundingClientRect();
          const content = element.firstElementChild.getBoundingClientRect();
          const left = content.left - pane.left;
          const right = pane.right - content.right;
          return Math.abs(left - right) <= 1 && (narrow ? Math.abs(left - 16) <= 1 : left >= 63);
        }, compact),
      )
      .toBe(true);
    await expect
      .poll(() =>
        editor.evaluate((element) => {
          const scroll = element.closest('.editor-doc-scroll');
          const workspace = element.closest('[data-editor-workspace-column]');
          if (!scroll || !workspace) return Number.POSITIVE_INFINITY;
          return Math.max(
            scroll.scrollWidth - scroll.clientWidth,
            workspace.scrollWidth - workspace.clientWidth,
          );
        }),
      )
      .toBeLessThanOrEqual(1);
  }
  for (const direction of ['ltr', 'rtl']) {
    await page.evaluate((value) => {
      document.documentElement.dir = value;
    }, direction);
    await expect
      .poll(() =>
        editor.evaluate((element) => {
          const grid = element.closest('.tiptap-editor')?.getBoundingClientRect();
          if (!grid) return null;
          const style = getComputedStyle(element);
          const box = element.getBoundingClientRect();
          return [
            Math.round(box.left + Number.parseFloat(style.paddingLeft) - grid.left),
            Math.round(grid.right - box.right + Number.parseFloat(style.paddingRight)),
          ];
        }),
      )
      .toEqual([60, 40]);
    await expect
      .poll(() =>
        properties.evaluate((element) => {
          if (!element.firstElementChild) return null;
          const pane = element.getBoundingClientRect();
          const content = element.firstElementChild.getBoundingClientRect();
          return [Math.round(content.left - pane.left), Math.round(pane.right - content.right)];
        }),
      )
      .toEqual([60, 40]);
    const propertyGrip = properties.getByRole('button', { name: 'Drag title to reorder' });
    await propertyGrip.hover();
    expect(
      await propertyGrip.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const pane = element.closest('[data-editor-workspace-column]')?.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return (
          pane != null && box.left - pane.left >= 16 && (hit === element || element.contains(hit))
        );
      }),
    ).toBe(true);
    await expect
      .poll(() =>
        composer.evaluate((element) => {
          if (!element.firstElementChild) return null;
          const pane = element.getBoundingClientRect();
          const card = element.firstElementChild.getBoundingClientRect();
          return [Math.round(card.left - pane.left), Math.round(pane.right - card.right)];
        }),
      )
      .toEqual([16, 16]);
    const paragraph = editor.locator(':scope > p').first();
    await paragraph.hover();
    const add = column.locator('.ok-add-block-btn:visible');
    const grip = column.locator('.ok-drag-grip:visible');
    for (const control of [add, grip]) {
      await expect(control).toBeVisible();
      expect(
        await control.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const point = document.elementFromPoint(
            box.left + box.width / 2,
            box.top + box.height / 2,
          );
          const pane = element.closest('[data-editor-workspace-column]')?.getBoundingClientRect();
          return (
            pane != null && box.left >= pane.left && (point === element || element.contains(point))
          );
        }),
      ).toBe(true);
    }
    await page.screenshot({
      path: test.info().outputPath(`compact-editor-gutters-${direction}.png`),
    });
    await add.click();
    await expect(editor.locator(':scope > p').last()).toHaveText('/');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-suggestion-popup="slash-command"]')).toHaveCount(0);
  }
});

test.describe('touch document gutters', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('phone gutters keep 1rem on both sides of a page without comments', async ({
    page,
    api,
    baseURL,
  }) => {
    const documentPath = `editor-touch-gutters-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
    await page.context().addCookies([{ name: 'sidebar_state', value: 'false', url: baseURL }]);
    await page.addInitScript(() => {
      localStorage.setItem(
        'ok-sidebar-pins-v2',
        JSON.stringify({
          left: { above: 'closed', below: 'closed', embedded: 'closed' },
          right: { above: 'closed', below: 'closed', embedded: 'closed' },
        }),
      );
    });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
    await expect(editor).toBeVisible();
    for (const direction of ['ltr', 'rtl']) {
      await page.evaluate((value) => {
        document.documentElement.dir = value;
      }, direction);
      await expect
        .poll(() =>
          editor.evaluate((element) => {
            const style = getComputedStyle(element);
            const grid = element.closest('.tiptap-editor')?.getBoundingClientRect();
            if (!grid) return null;
            const box = element.getBoundingClientRect();
            return [
              Math.round(box.left + Number.parseFloat(style.paddingLeft) - grid.left),
              Math.round(grid.right - box.right + Number.parseFloat(style.paddingRight)),
            ];
          }),
        )
        .toEqual([16, 16]);
    }
  });
});

async function widthOf(locator: Locator): Promise<number> {
  return locator.evaluate((element) => element.getBoundingClientRect().width);
}

function storedDocPanelWidth(page: Page): Promise<string | null> {
  return page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'));
}

async function sidebarWidthCookie(page: Page): Promise<string | undefined> {
  return (await page.context().cookies()).find((cookie) => cookie.name === 'sidebar_width')?.value;
}

async function expectInformationWidthRemembered(
  page: Page,
  information: Locator,
  preference: string,
): Promise<void> {
  await expect
    .poll(async () => Math.abs((await widthOf(information)) - Number(preference)))
    .toBeLessThanOrEqual(WIDTH_TOLERANCE_PX);
  expect(await storedDocPanelWidth(page)).toBe(preference);
}

function ownsItsCentre(target: Locator): Promise<boolean> {
  return target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit != null && element.contains(hit);
  });
}

async function settleFrames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

type CommentTarget =
  | { readonly kind: 'text'; readonly quote: string }
  | { readonly kind: 'document' }
  | { readonly kind: 'property'; readonly key: string; readonly path: readonly string[] };

async function inSeederPage(
  page: Page,
  baseURL: string | undefined,
  documentPath: string,
  seed: (seeder: Page) => Promise<void>,
): Promise<void> {
  const browser = page.context().browser();
  if (browser === null) throw new Error('the test page has no browser to seed comments from');
  const context = await browser.newContext({ baseURL });
  try {
    const seeder = await context.newPage();
    await seeder.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(seeder);
    await seed(seeder);
  } finally {
    await context.close();
  }
}

async function seedCommentThread(
  page: Page,
  baseURL: string | undefined,
  documentPath: string,
  target: CommentTarget,
  body: string,
): Promise<void> {
  await inSeederPage(page, baseURL, documentPath, async (seeder) => {
    const docId = await seeder
      .waitForFunction((name) => {
        const provider = window.__activeProvider;
        if (provider?.configuration.name !== name) return null;
        const id = provider.document.getMap('lifecycle').get('docId');
        return typeof id === 'string' && id.length > 0 ? id : null;
      }, `${documentPath}.md`)
      .then((handle) => handle.jsonValue());
    const created = await page.request.post('/v1/brains/local/comments', {
      headers: { 'openknowledge-connection-type': 'browser' },
      data: {
        documentId: docId,
        target,
        visibility: 'shared',
        body,
        idempotencyKey: crypto.randomUUID(),
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
  });
}

async function addCommentInEditor(
  page: Page,
  documentPath: string,
  passage: string,
  body: string,
): Promise<void> {
  const editor = page.locator('.tiptap-editor .ProseMirror').first();
  await expect(editor).toContainText(passage);
  await selectText(page, passage);
  await page.getByTestId('comment-bubble-button').click();
  await page
    .getByRole('textbox', { name: /add a comment/i })
    .last()
    .click();
  await page.keyboard.type(body);
  await page.getByRole('button', { name: 'Add Comment (Enter)' }).click();
  await expect
    .poll(async () => {
      const response = await page.request.get('/v1/brains/local/comments', {
        headers: { 'openknowledge-connection-type': 'browser' },
      });
      const listed = (await response.json()) as {
        items: { path?: string; messages: { body: string }[] }[];
      };
      return listed.items.some(
        (thread) =>
          thread.path === `${documentPath}.md` &&
          thread.messages.some((message) => message.body === body),
      );
    })
    .toBe(true);
  await page.waitForFunction(() => {
    const provider = window.__activeProvider;
    const active = window.__activeEditor;
    if (!provider || !active || provider.hasUnsyncedChanges) return false;
    let marked = false;
    active.state.doc.descendants((node) => {
      if (node.marks.some((mark) => mark.type.name === 'commentThread')) marked = true;
    });
    return marked;
  });
}

async function seedEditorComment(
  page: Page,
  baseURL: string | undefined,
  documentPath: string,
  passage: string,
  body: string,
): Promise<void> {
  await inSeederPage(page, baseURL, documentPath, (seeder) =>
    addCommentInEditor(seeder, documentPath, passage, body),
  );
}

function commentCard(scope: Page | Locator, body: string): Locator {
  return scope.locator('[data-comment-thread-card]').filter({ hasText: body });
}

async function openChat(page: Page): Promise<void> {
  const agentsButton = page.getByTestId(AGENTS_HEADER_BUTTON);
  await expect(agentsButton).toHaveAttribute('aria-pressed', 'false', { timeout: BOOT_TIMEOUT_MS });
  await agentsButton.click();
  await expect(agentsButton).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator(AGENTS_PANEL_MOUNT)).toBeVisible({ timeout: BOOT_TIMEOUT_MS });
  await settleFrames(page);
}

async function dragChatDivider(
  page: Page,
  grabOffsetPx: number,
  deltaPx: number,
  readMidDrag: () => Promise<void>,
): Promise<void> {
  const seam = dockSeam(page, 'agents');
  const bounds = await seam.boundingBox();
  if (bounds == null) throw new Error('the chat divider has no bounds');
  if (grabOffsetPx !== 0) {
    expect(
      await page.evaluate(
        ([px, py]) => {
          const hit = document.elementFromPoint(px, py);
          return {
            onDragBand: hit?.closest('[data-dock-seam]') != null,
            onCard: hit?.closest('[data-slot="pane-card"]') != null,
          };
        },
        [bounds.x + bounds.width / 2 + grabOffsetPx, bounds.y + bounds.height / 2] as const,
      ),
      'the grab point is in the gap beside the divider line: on its drag band, on no card',
    ).toEqual({ onDragBand: true, onCard: false });
  }
  await dragDockSeam(page, seam, { dx: deltaPx, grabOffsetPx, whileDragging: readMidDrag });
  await settleFrames(page);
}

for (const grab of GRABS) {
  test(`the side panel keeps its width while the chat divider is dragged from ${grab.label}`, async ({
    page,
    api,
  }) => {
    const documentPath = `editor-card-side-panel-width-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
    await page.addInitScript(() => localStorage.setItem('ok-doc-panel-width-v1', '420'));
    await page.setViewportSize({ width: 1400, height: 800 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
      timeout: BOOT_TIMEOUT_MS,
    });
    await expect
      .poll(() => page.locator('[data-doc-panel-toggle]').getAttribute('aria-expanded'), {
        timeout: 10_000,
      })
      .toBe('true');

    const sidePanel = page.locator('#doc-panel');
    const documentColumn = page.locator('[data-editor-workspace-column]');
    const editorCard = page.locator('[data-slot="pane-card"][data-pane="editor"]');
    await expect(editorCard).toBeVisible();
    await expect(
      editorCard.locator('#doc-panel'),
      'the side panel lives in the editor card',
    ).toHaveCount(1);
    const sidePanelBefore = await widthOf(sidePanel);
    expect(sidePanelBefore).toBeGreaterThanOrEqual(300);

    await openChat(page);
    await expect(sidePanel).not.toBeVisible();
    const chatPanel = dockUnit(page, 'agents');
    const chatBefore = await widthOf(chatPanel);
    const columnBefore = await widthOf(documentColumn);

    await dragChatDivider(page, grab.offsetPx, -DRAG_PX, async () => {
      await expect(sidePanel).not.toBeVisible();
      expect(
        await widthOf(documentColumn),
        'mid-drag the document column yields to Chat without the information rail',
      ).toBeLessThan(columnBefore - DRAG_PX / 2);
    });

    await expect(sidePanel).not.toBeVisible();
    expect(await widthOf(documentColumn)).toBeGreaterThanOrEqual(300);
    expect(await widthOf(chatPanel)).toBeGreaterThan(chatBefore + DRAG_PX / 2);
    expect(await widthOf(documentColumn)).toBeLessThan(columnBefore - DRAG_PX / 2);

    await dragChatDivider(page, grab.offsetPx, DRAG_PX / 2, async () => {
      await expect(sidePanel).not.toBeVisible();
    });

    expect(await widthOf(documentColumn)).toBeGreaterThan(columnBefore - DRAG_PX);
    await page.getByTestId(AGENTS_HEADER_BUTTON).click();
    await expect(sidePanel).toBeVisible();
    expect(Math.abs((await widthOf(sidePanel)) - sidePanelBefore)).toBeLessThanOrEqual(
      WIDTH_TOLERANCE_PX,
    );
  });
}

test('restored wide sidebars never squeeze the document or cover its information toggle', async ({
  page,
  api,
  baseURL,
}) => {
  const documentPath = `editor-min-width-restored-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.context().addCookies([{ name: 'sidebar_width', value: '288px', url: baseURL }]);
  await page.addInitScript(() => {
    localStorage.setItem('ok-doc-panel-width-v1', '600');
    localStorage.setItem(
      'ok-sidebar-pins-v2',
      JSON.stringify({
        left: { above: 'open', below: 'open', embedded: 'open' },
        right: { above: 'open', below: 'open', embedded: 'open' },
      }),
    );
  });
  await page.setViewportSize({ width: 1400, height: 800 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const information = page.locator('#doc-panel');
  const column = page.locator('[data-editor-workspace-column]');
  const toggle = page.locator('[data-doc-panel-toggle]');
  await expect(information).toBeVisible();
  for (const width of [1200, 1100, 1000, 900, 768, 1400]) {
    await page.setViewportSize({ width, height: 800 });
    await settleFrames(page);
    await expect.poll(() => widthOf(column)).toBeGreaterThanOrEqual(300);
    await expect(toggle).toBeVisible();
    await expect
      .poll(() =>
        toggle.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
          );
        }),
      )
      .toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  await expect(information).toBeVisible();
  await toggle.click();
  await expect(information).toBeHidden();
});

for (const input of ['pointer', 'keyboard']) {
  test(`resizing information with ${input} keeps the document and its toggle usable`, async ({
    page,
    api,
  }) => {
    const documentPath = `editor-min-width-${input}-${test.info().workerIndex}`;
    await page.addInitScript(() => {
      localStorage.setItem(
        'ok-sidebar-pins-v2',
        JSON.stringify({
          left: { above: 'open', below: 'open', embedded: 'open' },
          right: { above: 'open', below: 'open', embedded: 'open' },
        }),
      );
    });
    await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
    await page.setViewportSize({ width: 1000, height: 800 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const information = page.locator('#doc-panel');
    const column = page.locator('[data-editor-workspace-column]');
    const toggle = page.locator('[data-doc-panel-toggle]');
    await expect(information).toBeVisible();
    const handle = page.locator('[data-doc-panel-handle]');
    if (input === 'pointer') {
      const bounds = await handle.boundingBox();
      if (!bounds) throw new Error('missing information divider bounds');
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.mouse.down();
      await page.mouse.move(bounds.x - 200, bounds.y + bounds.height / 2, { steps: 12 });
      await settleFrames(page);
      await expect.poll(() => widthOf(column)).toBeGreaterThanOrEqual(300);
      await expect(toggle).toBeVisible();
      await page.mouse.up();
    } else {
      await handle.focus();
      await page.keyboard.press('End');
    }
    await expect.poll(() => widthOf(column)).toBeGreaterThanOrEqual(300);
    await expect(toggle).toBeVisible();
    await expect
      .poll(() =>
        toggle.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
          );
        }),
      )
      .toBe(true);
    await expect(information).toBeVisible();
    await toggle.click();
    await expect(information).toBeHidden();
  });
}

test('a document pointerleave mid-drag resizes the side panel by the real travel and keeps it open', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-side-panel-pointerleave-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.addInitScript(() => localStorage.setItem('ok-doc-panel-width-v1', '420'));
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const sidePanel = page.locator('#doc-panel');
  const toggle = page.locator('[data-doc-panel-toggle]');
  await expect(sidePanel).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const before = await widthOf(sidePanel);
  expect(
    Math.abs(before - 420),
    'the side panel starts with room to grow and shrink',
  ).toBeLessThanOrEqual(WIDTH_TOLERANCE_PX);

  const separator = page.getByRole('separator', { name: 'Resize document panel' });
  const bounds = await separator.boundingBox();
  if (bounds == null) throw new Error('the side panel separator has no bounds');
  const travel = 40;
  const originX = bounds.x + bounds.width / 2;
  const originY = bounds.y + bounds.height / 2;
  await page.mouse.move(originX, originY);
  await page.mouse.down();
  await expect(separator).toHaveAttribute('data-separator', 'active');
  await page.mouse.move(originX - travel, originY, { steps: 4 });
  await page.evaluate(
    ({ x, y }) => {
      document.dispatchEvent(
        new PointerEvent('pointerleave', {
          bubbles: false,
          buttons: 1,
          clientX: x,
          clientY: y,
          pointerId: 1,
          pointerType: 'mouse',
        }),
      );
    },
    { x: originX - travel, y: originY },
  );
  await page.mouse.up();

  let after = Number.NaN;
  let stable = 0;
  await expect(async () => {
    const width = Math.round(await widthOf(sidePanel));
    stable = width === after ? stable + 1 : 0;
    after = width;
    expect(
      stable,
      `the side panel width has not settled (last read ${width}px, before ${before}px)`,
    ).toBeGreaterThanOrEqual(3);
  }).toPass({ timeout: 10_000, intervals: [100] });
  expect(after).toBeGreaterThan(before + travel * 0.75);
  expect(after).toBeLessThan(before + travel * 1.25);
  await expect(sidePanel).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

test('constrained docking swaps sidebars, restores both, and preserves explicit hiding and widths', async ({
  page,
  api,
  baseURL,
}) => {
  const documentPath = `editor-sidebar-switch-${crypto.randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.context().addCookies([{ name: 'sidebar_width', value: '288px', url: baseURL }]);
  await page.addInitScript(() => {
    localStorage.setItem('ok-doc-panel-width-v1', '600');
    localStorage.setItem(
      'ok-sidebar-pins-v2',
      JSON.stringify({
        left: { above: 'open', below: 'open', embedded: 'open' },
        right: { above: 'open', below: 'open', embedded: 'open' },
      }),
    );
  });
  await page.setViewportSize({ width: 1600, height: 800 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const files = page.locator('[data-sidebar="trigger"]');
  const informationToggle = page.locator('[data-doc-panel-toggle]');
  const information = page.locator('#doc-panel');
  const documentColumn = page.locator('[data-editor-workspace-column]');
  await expect(information).toBeVisible();
  await expect(files).toHaveAttribute('aria-expanded', 'true');
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(files).toHaveAttribute('aria-expanded', 'true');
  await expect(informationToggle).toHaveAttribute('aria-expanded', 'false');
  await informationToggle.click();
  await expect(information).toBeVisible();
  await expect(files).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('[data-doc-panel-cover]')).toHaveCount(0);
  await expect.poll(() => widthOf(documentColumn)).toBeGreaterThanOrEqual(300);
  await expect.poll(() => widthOf(information)).toBeGreaterThanOrEqual(599);
  await expect
    .poll(async () => {
      const documentBox = await documentColumn.boundingBox();
      const informationBox = await information.boundingBox();
      return documentBox != null && informationBox != null
        ? documentBox.x + documentBox.width - informationBox.x
        : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(1);
  await informationToggle.press('ControlOrMeta+Alt+KeyS');
  await expect(files).toHaveAttribute('aria-expanded', 'true');
  await expect(informationToggle).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(() => widthOf(documentColumn)).toBeGreaterThanOrEqual(300);
  await informationToggle.click();
  await expect(information).toBeVisible();
  await page.setViewportSize({ width: 1600, height: 800 });
  await expect(files).toHaveAttribute('aria-expanded', 'true');
  await expect(information).toBeVisible();
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(files).toHaveAttribute('aria-expanded', 'true');
  await expect(informationToggle).toHaveAttribute('aria-expanded', 'false');
  await files.click();
  await expect(information).toBeVisible();
  await expect(files).toHaveAttribute('aria-expanded', 'false');
  await page.setViewportSize({ width: 1600, height: 800 });
  await expect(information).toBeVisible();
  await expect(files).toHaveAttribute('aria-expanded', 'false');
  await informationToggle.click();
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.setViewportSize({ width: 1600, height: 800 });
  await expect(informationToggle).toHaveAttribute('aria-expanded', 'false');
  expect(await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'))).toBe('600');
  expect(
    (await page.context().cookies()).find((cookie) => cookie.name === 'sidebar_width')?.value,
  ).toBe('288px');
});

test('asymmetric remembered sidebar widths use one cover regime without replacing their widths', async ({
  page,
  api,
  baseURL,
}) => {
  const documentPath = `editor-sidebar-shared-cover-${crypto.randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.context().addCookies([{ name: 'sidebar_width', value: '288px', url: baseURL }]);
  await page.addInitScript(() => {
    localStorage.setItem('ok-doc-panel-width-v1', '600');
    localStorage.setItem(
      'ok-sidebar-pins-v2',
      JSON.stringify({
        left: { above: 'open', below: 'open', embedded: 'open' },
        right: { above: 'open', below: 'open', embedded: 'open' },
      }),
    );
  });
  await page.setViewportSize({ width: 1600, height: 800 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('#doc-panel')).toBeVisible();
  await page.setViewportSize({ width: 800, height: 800 });
  const filesTrigger = page.locator('[data-sidebar="trigger"]');
  const informationToggle = page.locator('[data-doc-panel-toggle]');
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'false');
  await expect(informationToggle).toHaveAttribute('aria-expanded', 'false');
  await filesTrigger.click();
  const filesCover = page.locator('[data-files-cover]');
  const card = page.locator('[data-slot="pane-card"][data-pane="editor"]');
  await expect(filesCover).toBeVisible();
  await expect
    .poll(async () => Math.abs((await widthOf(filesCover)) - (await widthOf(card))))
    .toBeLessThanOrEqual(1);
  await page.locator('[data-files-back]').click();
  await expect(filesTrigger).toBeVisible();
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'false');
  await informationToggle.click();
  const informationCover = page.locator('[data-doc-panel-cover]');
  await expect(informationCover).toBeVisible();
  await expect(filesCover).toHaveCount(0);
  await expect
    .poll(async () => Math.abs((await widthOf(informationCover)) - (await widthOf(card))))
    .toBeLessThanOrEqual(1);
  await page.locator('[data-doc-panel-back]').press('ControlOrMeta+Alt+KeyS');
  await expect(filesCover).toBeVisible();
  await expect(informationCover).toHaveCount(0);
  await page.locator('[data-files-back]').click();
  await expect(informationToggle).toBeVisible();
  await expect(informationToggle).toHaveAttribute('aria-expanded', 'false');
  await page.setViewportSize({ width: 1600, height: 800 });
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#doc-panel')).toBeVisible();
  await expect.poll(() => widthOf(page.locator('#doc-panel'))).toBeGreaterThanOrEqual(599);
  expect(await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'))).toBe('600');
  expect(
    (await page.context().cookies()).find((cookie) => cookie.name === 'sidebar_width')?.value,
  ).toBe('288px');
});

test('resized Files and information widths survive reload and shared cover boundaries', async ({
  page,
  api,
}) => {
  const documentPath = `editor-resized-sidebar-history-${crypto.randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 1600, height: 800 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const files = page.locator('[data-slot="sidebar-gap"]');
  const information = page.locator('#doc-panel');
  const filesTrigger = page.locator('[data-sidebar="trigger"]');
  const informationToggle = page.locator('[data-doc-panel-toggle]');
  await expect(page.locator('#app-file-sidebar')).toBeVisible();
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'true');
  await expect(information).toBeVisible();
  const initialFilesWidth = await widthOf(files);
  const initialInformationWidth = await widthOf(information);

  const filesRail = page.locator('[data-sidebar="rail"]');
  const filesRailBounds = await filesRail.boundingBox();
  if (!filesRailBounds) throw new Error('Files resize rail has no bounds');
  const filesRailX = filesRailBounds.x + filesRailBounds.width / 2;
  const filesRailY = filesRailBounds.y + filesRailBounds.height / 2;
  await page.mouse.move(filesRailX, filesRailY);
  await page.mouse.down();
  await page.mouse.move(filesRailX + 60, filesRailY, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => widthOf(files)).toBeGreaterThan(initialFilesWidth + 40);

  const informationHandle = page.locator('[data-doc-panel-handle]');
  const informationHandleBounds = await informationHandle.boundingBox();
  if (!informationHandleBounds) throw new Error('information resize handle has no bounds');
  const informationHandleX = informationHandleBounds.x + informationHandleBounds.width / 2;
  const informationHandleY = informationHandleBounds.y + informationHandleBounds.height / 2;
  await page.mouse.move(informationHandleX, informationHandleY);
  await page.mouse.down();
  await page.mouse.move(informationHandleX - 140, informationHandleY, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => widthOf(information)).toBeGreaterThan(initialInformationWidth + 100);

  const rememberedFilesWidth = await widthOf(files);
  const rememberedInformationWidth = await widthOf(information);
  const persistedFilesWidth = await sidebarWidthCookie(page);
  expect(persistedFilesWidth).toBeDefined();
  const persistedFilesWidthPx = await page.evaluate((savedWidth) => {
    const parsed = /^(\d+(?:\.\d+)?)(rem|px)$/.exec(savedWidth);
    if (!parsed) throw new Error(`Invalid persisted Files width: ${savedWidth}`);
    const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    return Number(parsed[1]) * (parsed[2] === 'rem' ? rootFontSize : 1);
  }, persistedFilesWidth ?? '');
  expect(Math.abs(persistedFilesWidthPx - rememberedFilesWidth)).toBeLessThanOrEqual(1);
  await expect
    .poll(async () => {
      const storedWidth = await storedDocPanelWidth(page);
      return storedWidth == null
        ? Number.POSITIVE_INFINITY
        : Math.abs(Number(storedWidth) - rememberedInformationWidth);
    })
    .toBeLessThanOrEqual(WIDTH_TOLERANCE_PX);
  const rememberedInformationPreference = await storedDocPanelWidth(page);
  if (rememberedInformationPreference == null) {
    throw new Error('the dragged information width was not remembered');
  }

  await page.reload();
  await waitForActiveProviderSynced(page);
  await expect(page.locator('#app-file-sidebar')).toBeVisible();
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'true');
  await expect(information).toBeVisible();
  await expect.poll(() => widthOf(files)).toBeCloseTo(rememberedFilesWidth, 0);
  expect(await sidebarWidthCookie(page)).toBe(persistedFilesWidth);
  await expectInformationWidthRemembered(page, information, rememberedInformationPreference);

  for (const width of [1200, 1000, 800, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await settleFrames(page);
    await expect
      .poll(() => widthOf(page.locator('[data-editor-workspace-column]')))
      .toBeGreaterThanOrEqual(300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'false');
  await expect(informationToggle).toHaveAttribute('aria-expanded', 'false');
  await filesTrigger.click();
  const filesCover = page.locator('[data-files-cover]');
  const card = page.locator('[data-slot="pane-card"][data-pane="editor"]');
  await expect(filesCover).toBeVisible();
  await expect
    .poll(async () => Math.abs((await widthOf(filesCover)) - (await widthOf(card))))
    .toBeLessThanOrEqual(1);
  await page.locator('[data-files-back]').click();
  await informationToggle.click();
  const informationCover = page.locator('[data-doc-panel-cover]');
  await expect(informationCover).toBeVisible();
  await expect(filesCover).toHaveCount(0);
  await expect
    .poll(async () => Math.abs((await widthOf(informationCover)) - (await widthOf(card))))
    .toBeLessThanOrEqual(1);
  await page.locator('[data-doc-panel-back]').click();

  for (const width of [800, 1000, 1200, 1600]) {
    await page.setViewportSize({ width, height: 800 });
    await settleFrames(page);
    await expect
      .poll(() => widthOf(page.locator('[data-editor-workspace-column]')))
      .toBeGreaterThanOrEqual(300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'true');
  await expect(information).toBeVisible();
  await expect.poll(() => widthOf(files)).toBeCloseTo(rememberedFilesWidth, 0);
  expect(await sidebarWidthCookie(page)).toBe(persistedFilesWidth);
  await expectInformationWidthRemembered(page, information, rememberedInformationPreference);
  for (const toggle of [filesTrigger, informationToggle]) {
    await expect
      .poll(() =>
        toggle.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
          );
        }),
      )
      .toBe(true);
  }
  const settledWidths = await Promise.all([widthOf(files), widthOf(information)]);
  await settleFrames(page);
  const afterSettling = await Promise.all([widthOf(files), widthOf(information)]);
  expect(Math.abs(afterSettling[0] - settledWidths[0])).toBeLessThanOrEqual(1);
  expect(Math.abs(afterSettling[1] - settledWidths[1])).toBeLessThanOrEqual(1);
});

test('editor covers suppress body-portaled comment and selection controls', async ({
  page,
  api,
  baseURL,
}) => {
  const documentPath = `editor-covered-portals-${crypto.randomUUID()}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Covered portals\n\nA quoted body passage.' },
  ]);
  await seedEditorComment(
    page,
    baseURL,
    documentPath,
    'A quoted body passage.',
    'A visible comment marker.',
  );
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const marker = page.locator('button[data-comment-thread]');
  const bubble = page.getByTestId('bubble-menu-bar');
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await expect(marker).toBeVisible();
  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await expect(bubble).toBeVisible();
  await page.locator('[data-sidebar="trigger"]').click();
  await expect(page.locator('[data-files-cover]')).toBeVisible();
  await expect(marker).toHaveCount(0);
  await expect(bubble).toBeHidden();
  await page.locator('[data-files-back]').click();
  await expect(marker).toBeVisible();
  await page.locator('[data-doc-panel-toggle]').click();
  await expect(page.locator('[data-doc-panel-cover]')).toBeVisible();
  await expect(marker).toHaveCount(0);
  await expect(bubble).toBeHidden();
  await page.locator('[data-doc-panel-back]').click();
  await expect(marker).toBeVisible();
});

test('information yields before Files when only the editor card becomes narrow', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-info-fit-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 1800, height: 800 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('#doc-panel')).toBeVisible();
  await openChat(page);
  await expect(page.locator('#doc-panel')).toBeVisible();
  const initialEditorWidth = await widthOf(
    page.locator('[data-slot="pane-card"][data-pane="editor"]'),
  );

  await dragChatDivider(page, 0, -400, async () => {
    expect(await widthOf(page.locator('[data-slot="pane-card"][data-pane="editor"]'))).toBeLessThan(
      900,
    );
  });

  await expect(page.locator('#doc-panel')).not.toBeVisible();
  await expect(page.locator('[data-sidebar="sidebar"]')).toBeVisible();
  await expect
    .poll(() => widthOf(page.locator('[data-editor-workspace-column]')))
    .toBeGreaterThanOrEqual(300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1800);

  await dragChatDivider(page, 0, -320, async () => {});
  const filesTrigger = page.locator('[data-sidebar="trigger"]');
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'false');
  await filesTrigger.click();
  await expect(page.locator('[data-files-cover]')).toBeVisible();
  await expect(page.locator('[data-doc-panel-cover]')).not.toBeVisible();
  await page.locator('[data-files-back]').click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1800);
  await dragChatDivider(page, 0, 320, async () => {});
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#doc-panel')).not.toBeVisible();
  await dragChatDivider(page, 0, 400, async () => {});
  await expect(page.locator('#doc-panel')).toBeVisible();
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'true');
  await expect
    .poll(() => widthOf(page.locator('[data-slot="pane-card"][data-pane="editor"]')))
    .toBeGreaterThanOrEqual(initialEditorWidth - 2);
});

test('Escape outside either cover beside Chat leaves it open and focus in place', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-cover-escape-scope-${test.info().workerIndex}`;
  await page.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({ json: acpCatalogBody([{ id: 'cover-agent', name: 'Cover Agent' }]) }),
  );
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 1800, height: 800 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await openChat(page);
  await dragChatDivider(page, 0, -400, async () => {});
  await dragChatDivider(page, 0, -320, async () => {});
  const filesTrigger = page.locator('[data-sidebar="trigger"]');
  await expect(filesTrigger).toHaveAttribute('aria-expanded', 'false');
  await filesTrigger.click();
  const cover = page.locator('[data-files-cover]');
  await expect(cover).toBeVisible();
  await expect(page.locator(AGENTS_PANEL_MOUNT)).toBeVisible();

  const outside = page.locator(AGENTS_PANEL_MOUNT).getByRole('button', {
    name: 'New chat',
    exact: true,
  });
  await outside.focus();
  await expect(outside).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(cover).toBeVisible();
  await expect(outside).toBeFocused();

  await page.locator('[data-files-back]').focus();
  await page.keyboard.press('Escape');
  await expect(cover).toBeHidden();

  await page.locator('[data-doc-panel-toggle]').click();
  const informationCover = page.locator('[data-doc-panel-cover]');
  await expect(informationCover).toBeVisible();
  const coverBox = await informationCover.boundingBox();
  if (coverBox == null) throw new Error('information cover has no box');
  await page.mouse.move(coverBox.x + coverBox.width / 2, coverBox.y + coverBox.height / 2);
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(0);
  await outside.focus();
  await expect(outside).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(informationCover).toBeVisible();
  await expect(outside).toBeFocused();

  await page.locator('[data-doc-panel-back]').focus();
  await page.keyboard.press('Escape');
  await expect(informationCover).toBeHidden();
});

test('Files opens as a full editor cover and Back preserves docking intent', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-files-cover-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const editorCard = page.locator('[data-slot="pane-card"][data-pane="editor"]');
  const trigger = page.locator('[data-sidebar="trigger"]');
  await trigger.click();
  const cover = page.locator('[data-files-cover]');
  await expect(cover).toBeVisible();
  await expect(cover.getByRole('button', { name: 'Back to editor', exact: true })).toBeFocused();
  await expect(page.locator('[data-files-inset]')).toHaveAttribute('inert', '');
  const cardBounds = await editorCard.boundingBox();
  const coverBounds = await cover.boundingBox();
  expect(Math.abs((cardBounds?.x ?? 0) - (coverBounds?.x ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((cardBounds?.width ?? 0) - (coverBounds?.width ?? 0))).toBeLessThanOrEqual(1);
  for (const width of [320, 360, 430]) {
    await page.setViewportSize({ width, height: 560 });
    await expect(cover.getByRole('button', { name: 'Back to editor', exact: true })).toBeVisible();
    await cover.getByRole('button', { name: 'Tree view options' }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expect(cover).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  await cover.getByRole('button', { name: 'Back to editor', exact: true }).click();
  await expect(cover).not.toBeVisible();
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect(page.locator('[data-sidebar="sidebar"]')).toBeVisible();
  await expect(page.locator('[data-sidebar-brain-row]')).toBeVisible();
  await expect(page.locator('[data-files-cover]')).toHaveCount(0);
  await expect(page.locator('[data-files-back]')).toHaveCount(0);
});

test('Files cover keeps Back in view when its sidebar scrolls in a short window', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-files-cover-short-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 390, height: 240 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  await page.locator('[data-sidebar="trigger"]').click();
  const cover = page.locator('[data-files-cover]');
  await expect(cover).toBeVisible();
  await cover.getByText('Skills Studio', { exact: true }).click();
  const content = cover.locator('[data-sidebar="content"]');
  await expect
    .poll(() => content.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeGreaterThan(0);
  const rowHeight = await cover
    .locator('[data-sidebar-brain-row]')
    .evaluate((element) => element.getBoundingClientRect().height);
  await content.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect
    .poll(() => content.evaluate((element) => element.scrollTop))
    .toBeGreaterThanOrEqual(rowHeight);
  const back = cover.getByRole('button', { name: 'Back to editor', exact: true });
  await expect.poll(() => ownsItsCentre(back)).toBe(true);
  await back.click();
  await expect(cover).toHaveCount(0);
});

for (const panel of ['Files', 'information'] as const) {
  test(`${panel} cover replaces the editor header and returns through its own Back control`, async ({
    page,
    api,
  }) => {
    const documentPath = `editor-cover-header-${panel}-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);

    const editorCard = page.locator('[data-slot="pane-card"][data-pane="editor"]');
    const header = editorCard.locator('[data-editor-area-header]');
    const trigger = page.locator(
      panel === 'Files' ? '[data-sidebar="trigger"]' : '[data-doc-panel-toggle]',
    );
    const cover = page.locator(panel === 'Files' ? '[data-files-cover]' : '[data-doc-panel-cover]');
    await expect(header).toBeVisible();
    await trigger.click();
    await expect(cover).toBeVisible();
    await expect(header).toBeHidden();
    const back = cover.getByRole('button', { name: 'Back to editor', exact: true });
    await expect(back).toBeVisible();
    await expect(back).toBeFocused();
    if (panel === 'Files') {
      await expect(cover.getByRole('heading')).toHaveCount(0);
      const backBox = await back.boundingBox();
      const toolbarBox = await cover.getByRole('group', { name: 'Files toolbar' }).boundingBox();
      expect(backBox).not.toBeNull();
      expect(toolbarBox).not.toBeNull();
      expect(
        Math.abs(
          (backBox?.y ?? 0) +
            (backBox?.height ?? 0) / 2 -
            ((toolbarBox?.y ?? 0) + (toolbarBox?.height ?? 0) / 2),
        ),
      ).toBeLessThanOrEqual(1);
    } else {
      await expect(cover.getByRole('heading', { name: documentPath })).toBeVisible();
    }
    const cardBounds = await editorCard.boundingBox();
    const coverBounds = await cover.boundingBox();
    expect(cardBounds).not.toBeNull();
    expect(coverBounds).not.toBeNull();
    for (const axis of ['x', 'y', 'width', 'height'] as const) {
      expect(Math.abs((cardBounds?.[axis] ?? 0) - (coverBounds?.[axis] ?? 0))).toBeLessThanOrEqual(
        1,
      );
    }
    const screenshotPath = test.info().outputPath(`${panel}-full-editor-cover.png`);
    await editorCard.screenshot({ path: screenshotPath });
    await test.info().attach(`${panel}-full-editor-cover`, {
      path: screenshotPath,
      contentType: 'image/png',
    });
    await back.click();
    await expect(cover).toBeHidden();
    await expect(header).toBeVisible();
    await expect(trigger).toBeFocused();
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toContainText(
      'Side panel width',
    );
    await trigger.click();
    await expect(cover).toBeVisible();
    await expect(back).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(cover).toBeHidden();
    await expect(header).toBeVisible();
    await expect(trigger).toBeFocused();
  });
}

test('dock and cover moves keep the document panel and Files scroll positions', async ({
  page,
  api,
}) => {
  const index = test.info().workerIndex;
  const documentPath = `editor-card-scroll-keep-${index}`;
  const headings = Array.from({ length: 80 }, (_, n) => `## Heading ${n}\n\nBody ${n}.`).join(
    '\n\n',
  );
  await api.seedDocs([
    { name: documentPath, markdown: `# Scroll keep\n\n${headings}` },
    ...Array.from({ length: 60 }, (_, n) => ({
      name: `editor-card-scroll-file-${String(n).padStart(2, '0')}-${index}`,
      markdown: `# File ${n}\n`,
    })),
  ]);
  await page.setViewportSize({ width: 1600, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('#doc-panel').getByRole('tab', { name: 'Outline' }).click();
  const markScroller = (rootSelector: string, marker: string, top: number) =>
    page.evaluate(
      ({ rootSelector, marker, top }) => {
        const root = document.querySelector<HTMLElement>(rootSelector);
        const ancestors: HTMLElement[] = [];
        for (let element = root?.parentElement ?? null; element; element = element.parentElement) {
          ancestors.push(element);
        }
        const scroller = [
          ...Array.from(root?.querySelectorAll<HTMLElement>('*') ?? []),
          ...ancestors,
        ].find(
          (element) =>
            element.scrollHeight > element.clientHeight + 100 &&
            /auto|scroll/.test(getComputedStyle(element).overflowY),
        );
        if (!scroller) return false;
        scroller.setAttribute(marker, '');
        scroller.scrollTo({ top, behavior: 'instant' });
        return true;
      },
      { rootSelector, marker, top },
    );
  const scrollOf = (marker: string) =>
    page.evaluate((marker) => document.querySelector(`[${marker}]`)?.scrollTop ?? -1, marker);
  await expect.poll(() => markScroller('#doc-panel', 'data-test-doc-scroller', 400)).toBe(true);
  await expect.poll(() => scrollOf('data-test-doc-scroller')).toBe(400);
  const trigger = page.locator('[data-sidebar="trigger"]');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  const filesTree = page
    .getByRole('tree')
    .filter({ has: page.getByRole('treeitem', { name: /editor-card-scroll-file-/ }) })
    .first();
  await expect(filesTree).toBeVisible();
  const filesScroll = (top?: number) =>
    filesTree.evaluate((tree, top) => {
      const candidates = [
        tree as HTMLElement,
        ...Array.from(tree.querySelectorAll<HTMLElement>('*')),
      ];
      for (let parent = tree.parentElement; parent; parent = parent.parentElement) {
        candidates.push(parent);
      }
      const element = candidates.find(
        (candidate) =>
          candidate.scrollHeight > candidate.clientHeight + 100 &&
          /auto|scroll/.test(getComputedStyle(candidate).overflowY),
      );
      if (!element) return -1;
      if (top !== undefined) element.scrollTo({ top, behavior: 'instant' });
      return element.scrollTop;
    }, top);
  await expect.poll(() => filesScroll(300)).toBe(300);
  await expect.poll(() => filesScroll()).toBe(300);

  await page.setViewportSize({ width: 430, height: 700 });
  await page.locator('[data-doc-panel-toggle]').click();
  await expect(page.locator('[data-doc-panel-cover]')).toBeVisible();
  await expect.poll(() => scrollOf('data-test-doc-scroller')).toBe(400);
  await page.locator('[data-doc-panel-back]').click();
  await page.locator('[data-sidebar="trigger"]').click();
  await expect(page.locator('[data-files-cover]')).toBeVisible();
  await expect.poll(() => filesScroll()).toBe(300);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-files-cover]')).not.toBeVisible();

  await page.setViewportSize({ width: 1600, height: 700 });
  await expect(page.locator('#doc-panel')).toBeVisible();
  await expect.poll(() => scrollOf('data-test-doc-scroller')).toBe(400);
  await expect.poll(() => filesScroll()).toBe(300);
});

test('Files cover folder and asset picks leave focus on a usable control', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `editor-card-files-focus-${test.info().workerIndex}`;
  const folder = `editor-card-files-folder-${test.info().workerIndex}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Files focus\n' },
    { name: `${folder}/inside`, markdown: '# Inside folder\n' },
  ]);
  const asset = `editor-card-files-asset-${test.info().workerIndex}.png`;
  writeFileSync(
    join(workerServer.contentDir, asset),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const trigger = page.locator('[data-sidebar="trigger"]');
  const cover = page.locator('[data-files-cover]');
  const focusIsUsable = () =>
    page.evaluate(() => {
      const active = document.activeElement;
      return (
        active !== null &&
        active !== document.body &&
        active.closest('[inert]') === null &&
        active.getClientRects().length > 0
      );
    });
  for (const name of [folder, asset]) {
    await trigger.click();
    await expect(cover).toBeVisible();
    await cover.getByRole('treeitem', { name, exact: true }).click();
    await expect(cover).not.toBeVisible();
    await expect.poll(focusIsUsable).toBe(true);
  }
});

test('Escape during text composition does not dismiss either cover', async ({ page, api }) => {
  const documentPath = `editor-card-ime-escape-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Composition\n' }]);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const composingEscape = () =>
    page.evaluate(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }),
      );
    });
  await page.locator('[data-sidebar="trigger"]').click();
  const filesCover = page.locator('[data-files-cover]');
  await expect(filesCover).toBeVisible();
  await composingEscape();
  await expect(filesCover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(filesCover).not.toBeVisible();

  await page.locator('[data-doc-panel-toggle]').click();
  const docCover = page.locator('[data-doc-panel-cover]');
  await expect(docCover).toBeVisible();
  await composingEscape();
  await expect(docCover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(docCover).not.toBeVisible();
});

test('Files cover selection reveals its document and the header can close the dock', async ({
  page,
  api,
}) => {
  const first = `editor-card-files-first-${test.info().workerIndex}`;
  const second = `editor-card-files-second-${test.info().workerIndex}`;
  await api.seedDocs([
    { name: first, markdown: DOC_MARKDOWN },
    { name: second, markdown: '# Second file\n\nSelected from the Files cover.' },
  ]);
  const readServerDocument = async (name: string) => {
    const response = await page.request.get(documentContentUrl(`${name}.md`), {
      headers: { 'openknowledge-connection-type': 'browser' },
    });
    expect(response.ok()).toBe(true);
    const document = (await response.json()) as { content: string };
    return document.content;
  };
  const originalBytes = await Promise.all([readServerDocument(first), readServerDocument(second)]);
  await page.setViewportSize({ width: 1600, height: 700 });
  await page.goto(`/#/${first}.md`);
  await waitForActiveProviderSynced(page);

  const trigger = page.locator('[data-sidebar="trigger"]');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => widthOf(page.locator('[data-slot="sidebar-gap"]'))).toBeGreaterThan(200);
  const rememberedWidth = await widthOf(page.locator('[data-slot="sidebar-gap"]'));
  await page.setViewportSize({ width: 390, height: 700 });
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  const cover = page.locator('[data-files-cover]');
  await expect(cover).toBeVisible();
  await cover.getByRole('treeitem', { name: `${second}.md`, exact: true }).click();
  await expect(cover).not.toBeVisible();
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await expect(editor).toContainText('Selected from the Files cover.');
  await expect(editor).toBeFocused();
  expect(
    await editor.evaluate((element) => element.contains(window.getSelection()?.anchorNode ?? null)),
  ).toBe(true);
  await trigger.click();
  await expect(cover).toBeVisible();
  await cover.getByRole('treeitem', { name: `${second}.md`, exact: true }).click();
  await expect(cover).not.toBeVisible();
  await expect(editor).toContainText('Selected from the Files cover.');
  await expect(editor).toBeFocused();
  expect(
    await editor.evaluate((element) => element.contains(window.getSelection()?.anchorNode ?? null)),
  ).toBe(true);
  await page.setViewportSize({ width: 1600, height: 700 });
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect
    .poll(() => widthOf(page.locator('[data-slot="sidebar-gap"]')))
    .toBeCloseTo(rememberedWidth, 0);
  await page.setViewportSize({ width: 390, height: 700 });
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(cover).toBeVisible();
  await expect(cover.getByRole('button', { name: /^Hide/ })).toHaveCount(0);
  await cover.getByRole('button', { name: 'Back to editor', exact: true }).click();
  await expect(cover).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 1600, height: 700 });
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#app-file-sidebar')).toHaveAttribute('inert', '');
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#app-file-sidebar')).toBeVisible();
  await expect
    .poll(() => widthOf(page.locator('[data-slot="sidebar-gap"]')))
    .toBeCloseTo(rememberedWidth, 0);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toContainText(
    'Selected from the Files cover.',
  );
  expect(await Promise.all([readServerDocument(first), readServerDocument(second)])).toEqual(
    originalBytes,
  );
});

test('the Files cover opens and returns to the editor by touch and keyboard', async ({
  browser,
  api,
  baseURL,
}) => {
  const documentPath = `editor-files-cover-inputs-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  const context = await browser.newContext({
    baseURL,
    hasTouch: true,
    viewport: { width: 320, height: 560 },
  });
  const page = await context.newPage();
  try {
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const trigger = page.locator('[data-sidebar="trigger"]');
    const cover = page.locator('[data-files-cover]');
    const back = cover.getByRole('button', { name: 'Back to editor', exact: true });
    await trigger.tap();
    await expect(cover).toBeVisible();
    await expect(cover.getByRole('button', { name: /^Hide/ })).toHaveCount(0);
    await back.tap();
    await expect(cover).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.press('Enter');
    await expect(back).toBeFocused();
    const treeOptions = cover.getByRole('button', { name: 'Tree view options' });
    await expect(treeOptions).toBeEnabled();
    await treeOptions.press('Enter');
    await expect(page.getByTestId('tree-options-menu')).toBeVisible();
    await expect
      .poll(() =>
        page
          .getByTestId('tree-options-menu')
          .evaluate((menu) => menu.contains(document.activeElement)),
      )
      .toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expect(cover).toBeVisible();
    await back.press('Enter');
    await expect(cover).toBeHidden();
    await expect(trigger).toBeFocused();
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#app-file-sidebar')).toBeVisible();
  } finally {
    await context.close();
  }
});

test('Files and information covers replace one another without stacking', async ({ page, api }) => {
  const pageErrors: string[] = [];
  const consoleWarnings: string[] = [];
  const failingResponses: Array<{ status: number; path: string }> = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'warning' || message.type() === 'error') {
      consoleWarnings.push(message.text());
    }
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      failingResponses.push({ status: response.status(), path: new URL(response.url()).pathname });
    }
  });
  const documentPath = `editor-card-cover-switch-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const files = page.locator('[data-files-cover]');
  const information = page.locator('[data-doc-panel-cover]');
  const filesTrigger = page.locator('[data-sidebar="trigger"]');
  const informationToggle = page.locator('[data-doc-panel-toggle]');
  const filesBack = files.locator('[data-files-back]');
  const informationBack = information.locator('[data-doc-panel-back]');
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  const editorHeader = page.locator('[data-editor-area-header]');
  const visibleCovers = page.locator('[data-files-cover]:visible, [data-doc-panel-cover]:visible');

  await filesTrigger.click();
  await expect(files).toBeVisible();
  await expect(visibleCovers).toHaveCount(1);
  await expect(filesBack).toBeFocused();
  await page.keyboard.press('Alt+Meta+B');
  await expect(files).not.toBeVisible();
  await expect(information).toBeVisible();
  await expect(visibleCovers).toHaveCount(1);
  await expect(informationBack).toBeFocused();
  await page.keyboard.press('Alt+Meta+S');
  await expect(information).not.toBeVisible();
  await expect(files).toBeVisible();
  await expect(visibleCovers).toHaveCount(1);
  await expect(filesBack).toBeFocused();

  await filesBack.click();
  await expect(visibleCovers).toHaveCount(0);
  await expect(editorHeader).toBeVisible();
  await expect(filesTrigger).toBeFocused();

  await informationToggle.click();
  await expect(information).toBeVisible();
  await expect(informationBack).toBeFocused();
  await informationBack.click();
  await expect(visibleCovers).toHaveCount(0);
  await expect(editorHeader).toBeVisible();
  await expect(informationToggle).toBeFocused();

  await informationToggle.click();
  await expect(information).toBeVisible();
  await expect(informationBack).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(visibleCovers).toHaveCount(0);
  await expect(editorHeader).toBeVisible();
  await expect(informationToggle).toBeFocused();

  await filesTrigger.click();
  await expect(files).toBeVisible();
  await expect(filesBack).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(visibleCovers).toHaveCount(0);
  await expect(editorHeader).toBeVisible();
  await expect(filesTrigger).toBeFocused();

  await editor.locator('p').last().click();
  await expect(editor).toBeFocused();
  await page.keyboard.type(' Cover dismissed.');
  await expect(editor).toContainText('Cover dismissed.');
  const editorBounds = await editor.boundingBox();
  assert(editorBounds);
  expect(
    await editor.evaluate((element, bounds) => {
      const hit = document.elementFromPoint(
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2,
      );
      return hit !== null && element.contains(hit);
    }, editorBounds),
  ).toBe(true);

  const screenshotPath = test.info().outputPath('Files-information-cover-switching.png');
  await page.screenshot({ path: screenshotPath });
  await test.info().attach('Files-information-cover-switching', {
    path: screenshotPath,
    contentType: 'image/png',
  });
  const signalsPath = test.info().outputPath('Files-information-runtime-signals.json');
  writeFileSync(signalsPath, JSON.stringify({ pageErrors, consoleWarnings, failingResponses }));
  await test.info().attach('Files-information-runtime-signals', {
    path: signalsPath,
    contentType: 'application/json',
  });
  expect(pageErrors).toEqual([]);
});

for (const rememberedFilesWidth of [234, 288, 512]) {
  test(`Files fitting retains its ${rememberedFilesWidth}px remembered dock width`, async ({
    page,
    api,
    baseURL,
  }) => {
    const documentPath = `editor-card-files-width-${rememberedFilesWidth}-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
    await page
      .context()
      .addCookies([{ name: 'sidebar_width', value: `${rememberedFilesWidth}px`, url: baseURL }]);
    await page.addInitScript(() => {
      localStorage.setItem(
        'ok-sidebar-pins-v2',
        JSON.stringify({ left: { above: 'open', below: 'open', embedded: 'open' } }),
      );
    });
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const trigger = page.locator('[data-sidebar="trigger"]');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const dockedWidth = await widthOf(page.locator('[data-slot="sidebar-gap"]'));
    expect(Math.abs(dockedWidth - rememberedFilesWidth)).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 650, height: 700 });
    if (rememberedFilesWidth === 512) {
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await trigger.click();
      await expect(page.locator('[data-files-cover]')).toBeVisible();
      await page.locator('[data-files-back]').click();
    } else {
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await expect
        .poll(() => widthOf(page.locator('[data-editor-workspace-column]')))
        .toBeGreaterThanOrEqual(300);
    }
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect
      .poll(async () =>
        Math.abs((await widthOf(page.locator('[data-slot="sidebar-gap"]'))) - dockedWidth),
      )
      .toBeLessThanOrEqual(1);
    expect(
      (await page.context().cookies(baseURL)).find((cookie) => cookie.name === 'sidebar_width')
        ?.value,
    ).toBe(`${rememberedFilesWidth}px`);
  });
}

test('information cover Back restores docking while Hide keeps it closed', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-info-cover-${crypto.randomUUID()}`;
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 1800, height: 800 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const information = page.locator('#doc-panel');
  await expect(information).toBeVisible();
  await information.getByRole('tab', { name: 'Links' }).click();
  await expect(information.getByRole('tab', { name: 'Links' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  const dockedInformationWidth = await widthOf(information);
  await openChat(page);
  await expect(information).toBeVisible();
  await dragChatDivider(page, 0, -400, async () => {});
  await dragChatDivider(page, 0, -320, async () => {});
  await expect(information).not.toBeVisible();

  const editorCard = page.locator('[data-slot="pane-card"][data-pane="editor"]');
  const toggle = page.locator('[data-doc-panel-toggle]');
  const constrainedEditorWidth = await widthOf(editorCard);
  expect(constrainedEditorWidth).toBeLessThan(620);
  const savedWidthBefore = await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'));
  await toggle.click();
  const cover = page.locator('[data-doc-panel-cover]');
  await expect(cover).toBeVisible();
  await expect(cover.getByRole('tab', { name: 'Links' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-doc-panel-back]')).toBeFocused();
  await expect(page.locator('[data-files-inset]')).toHaveAttribute('inert', '');
  await expect(page.locator('[data-doc-panel-handle]')).not.toBeVisible();
  const cardBounds = await editorCard.boundingBox();
  const coverBounds = await cover.boundingBox();
  expect(cardBounds).not.toBeNull();
  expect(coverBounds).not.toBeNull();
  expect(Math.abs((cardBounds?.x ?? 0) - (coverBounds?.x ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((cardBounds?.width ?? 0) - (coverBounds?.width ?? 0))).toBeLessThanOrEqual(1);
  const coverScreenshot = test.info().outputPath('qa-020-information-cover.png');
  await page.screenshot({ path: coverScreenshot, fullPage: true });
  await test.info().attach('qa-020-information-cover', {
    path: coverScreenshot,
    contentType: 'image/png',
  });

  await page.locator('[data-doc-panel-back]').click();
  await expect(cover).not.toBeVisible();
  await expect(toggle).toBeFocused();
  await dragChatDivider(page, 0, 320, async () => {});
  await dragChatDivider(page, 0, 400, async () => {});
  await expect(information).toBeVisible();
  await expect(information.getByRole('tab', { name: 'Links' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect
    .poll(async () => Math.abs((await widthOf(information)) - dockedInformationWidth))
    .toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'))).toBe(
    savedWidthBefore,
  );

  await dragChatDivider(page, 0, -400, async () => {});
  await dragChatDivider(page, 0, -320, async () => {});
  await expect(information).not.toBeVisible();
  await toggle.click();
  await expect(cover).toBeVisible();
  await expect(cover.getByRole('tab', { name: 'Links' })).toHaveAttribute('aria-selected', 'true');
  await page.locator('[data-doc-panel-hide]').click();
  await expect(cover).not.toBeVisible();
  await dragChatDivider(page, 0, 320, async () => {});
  await dragChatDivider(page, 0, 400, async () => {});
  await expect(information).not.toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const hiddenScreenshot = test.info().outputPath('qa-020-information-hidden.png');
  await page.screenshot({ path: hiddenScreenshot, fullPage: true });
  await test.info().attach('qa-020-information-hidden', {
    path: hiddenScreenshot,
    contentType: 'image/png',
  });
  expect(await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'))).toBe(
    savedWidthBefore,
  );
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  console.log(
    JSON.stringify({
      scenario: 'QA-020',
      constrainedEditorWidth,
      dockedInformationWidth,
      selectedTab: 'Links',
      backRestoredInformation: true,
      hideKeptInformationClosed: true,
      savedWidthBefore,
      savedWidthAfter: await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1')),
      pageErrors,
      consoleErrors,
    }),
  );
});

test('navigating from an information cover to a folder releases the Editor inset', async ({
  page,
  api,
}) => {
  const folder = `editor-card-cover-folder-${test.info().workerIndex}`;
  await api.seedDocs([{ name: `${folder}/document`, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${folder}/document.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  await expect(page.locator('[data-doc-panel-cover]')).toBeVisible();
  await page.evaluate((nextFolder) => {
    window.location.hash = `#/${nextFolder}`;
  }, folder);
  await expect(page.locator('[data-doc-panel-cover]')).not.toBeVisible();
  await expect(page.locator('[data-files-inset]')).not.toHaveAttribute('inert', '');
  await expect(page.getByTestId('header-pane-button-editor')).toBeFocused();
});

test('resize docking preserves focus in the Files and information panels', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-cover-focus-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  await page.locator('[data-sidebar="trigger"]').click();
  const filesCover = page.locator('[data-files-cover]');
  const file = filesCover.getByRole('treeitem', { name: `${documentPath}.md`, exact: true });
  await file.focus();
  await expect(file).toBeFocused();
  await page.setViewportSize({ width: 1100, height: 700 });
  await expect(filesCover).not.toBeVisible();
  await expect(
    page.getByRole('treeitem', { name: `${documentPath}.md`, exact: true }),
  ).toBeFocused();

  await page.setViewportSize({ width: 430, height: 700 });
  await page.locator('[data-doc-panel-toggle]').click();
  const infoCover = page.locator('[data-doc-panel-cover]');
  const outline = infoCover.getByRole('tab', { name: 'Outline' });
  await outline.focus();
  await expect(outline).toBeFocused();
  await page.setViewportSize({ width: 1400, height: 700 });
  await expect(infoCover).not.toBeVisible();
  await expect(page.locator('#doc-panel').getByRole('tab', { name: 'Outline' })).toBeFocused();
});

test.describe('information cover on a short touch viewport', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 480 } });

  test('Back remains reachable with long labels and keeps information closed after widening', async ({
    page,
    api,
  }) => {
    const documentPath = `editor-card-info-touch-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`/?lang=pseudo#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);

    const toggle = page.locator('[data-doc-panel-toggle]');
    await expect(toggle).toBeVisible();
    await toggle.tap();
    const cover = page.locator('[data-doc-panel-cover]');
    const back = cover.locator('[data-doc-panel-back]');
    await expect(cover).toBeVisible();
    await expect(back).toBeFocused();
    await expect(page.locator('[data-files-inset]')).toHaveAttribute('inert', '');
    const controlsFit = await page.evaluate(() => {
      const cover = document.querySelector('[data-doc-panel-cover]');
      const back = document.querySelector('[data-doc-panel-back]');
      if (!cover || !back) return false;
      const bounds = [cover, back].map((element) => element.getBoundingClientRect());
      return bounds.every(
        (rect) =>
          rect.width > 0 &&
          rect.height > 0 &&
          rect.left >= 0 &&
          rect.right <= window.innerWidth &&
          rect.top >= 0 &&
          rect.bottom <= window.innerHeight,
      );
    });
    expect(controlsFit).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );

    await back.tap();
    await expect(cover).not.toBeVisible();
    await expect(toggle).toBeFocused();
    await page.setViewportSize({ width: 1000, height: 480 });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#doc-panel')).not.toBeVisible();
  });

  test('Back remains reachable and returns focus in a right-to-left interface', async ({
    page,
    api,
  }) => {
    const documentPath = `editor-card-info-rtl-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('ok-language-v1')))
      .not.toBeNull();
    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
    });
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');

    const toggle = page.locator('[data-doc-panel-toggle]');
    await toggle.tap();
    const cover = page.locator('[data-doc-panel-cover]');
    const back = cover.locator('[data-doc-panel-back]');
    await expect(cover).toBeVisible();
    await expect(back).toBeFocused();
    const bounds = await back.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds?.x).toBeGreaterThanOrEqual(0);
    expect((bounds?.x ?? 0) + (bounds?.width ?? 0)).toBeLessThanOrEqual(320);
    await back.tap();
    await expect(cover).not.toBeVisible();
    await expect(toggle).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
  });
});

test('information cover Back returns focus to the visible header when its opener detaches', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-info-detached-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const toggle = page.locator('[data-doc-panel-toggle]');
  await toggle.click();
  const cover = page.locator('[data-doc-panel-cover]');
  await expect(cover).toBeVisible();
  await toggle.evaluate((element) => element.remove());
  await cover.locator('[data-doc-panel-back]').click();
  await expect(cover).not.toBeVisible();
  await expect(page.getByTestId('header-pane-button-editor')).toBeFocused();
  expect(await page.evaluate(() => document.activeElement?.closest('[inert]'))).toBeNull();
});

test('information cover keeps every document tab usable at narrow browser widths', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-info-tabs-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('#doc-panel')).not.toBeVisible();

  const toggle = page.locator('[data-doc-panel-toggle]');
  await toggle.click();
  const cover = page.locator('[data-doc-panel-cover]');
  await expect(cover).toBeVisible();
  for (const label of ['Outline', 'Links', 'Graph', 'Timeline', 'Comments']) {
    const tab = cover.getByRole('tab', { name: label });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(cover).toBeVisible();
  }
  await cover.getByRole('tab', { name: 'Graph' }).click();
  await cover.getByRole('button', { name: 'Expand graph' }).click();
  await expect(page.getByRole('button', { name: 'Collapse graph' })).toBeVisible();
  await page.mouse.move(0, 0);
  await page.keyboard.press('Escape');
  await expect(cover).toBeVisible();
  await expect(cover.getByRole('button', { name: 'Expand graph' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(cover).not.toBeVisible();
  await expect(toggle).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(430);

  await page.setViewportSize({ width: 320, height: 480 });
  await expect(toggle).toBeVisible();
  await settleFrames(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

  await page.setViewportSize({ width: 650, height: 700 });
  await expect(page.locator('#doc-panel')).toBeVisible();
  await expect
    .poll(() => widthOf(page.locator('[data-editor-workspace-column]')))
    .toBeGreaterThanOrEqual(300);
  expect(await widthOf(page.locator('[data-editor-workspace-column]'))).toBeLessThan(350);
  await expect(toggle).toBeVisible();
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.type(' editor fit');
  await expect(editor).toContainText('editor fit');
  const geometry = await page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.querySelector('[data-editor-workspace-column]')?.getBoundingClientRect()
      .width,
    information: document.querySelector('#doc-panel')?.getBoundingClientRect().width,
    page: document.documentElement.scrollWidth,
  }));
  await test.info().attach('information-fit.json', {
    body: JSON.stringify(geometry),
    contentType: 'application/json',
  });
  await test.info().attach('information-fit.png', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });
  for (const [width, docked] of [
    [620, false],
    [650, true],
    [620, false],
    [650, true],
  ] as const) {
    await page.setViewportSize({ width, height: 700 });
    if (docked) await expect(page.locator('#doc-panel')).toBeVisible();
    else await expect(page.locator('#doc-panel')).not.toBeVisible();
    await settleFrames(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
});

test('editor mode controls remain usable beside information at the document fit budget', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-info-control-fit-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 1400, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('#doc-panel')).toBeVisible();
  await page.setViewportSize({ width: 650, height: 700 });
  await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#doc-panel')).not.toBeVisible();
  await page.locator('[data-doc-panel-toggle]').click();
  await expect(page.locator('#doc-panel')).toBeVisible();
  await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute('aria-expanded', 'false');
  await expect
    .poll(() => widthOf(page.locator('[data-editor-workspace-column]')))
    .toBeGreaterThanOrEqual(300);
  expect(await widthOf(page.locator('[data-editor-workspace-column]'))).toBeLessThan(350);

  const sourceMode = page.getByRole('button', { name: 'Markdown editor', pressed: false });
  await expect(sourceMode).toBeInViewport();
  await sourceMode.click();
  const sourceEditor = page.locator('.cm-editor').first();
  await expect(sourceEditor).toBeVisible();
  await sourceEditor.locator('.cm-content').click();
  await page.keyboard.type('source fit');
  await expect(sourceEditor).toContainText('source fit');
  await page.getByRole('button', { name: 'Markdown editor', pressed: true }).click();
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toContainText(
    'source fit',
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(650);
});

test('browser zoom keeps the information cover and editor controls usable', async ({
  api,
  baseURL,
}) => {
  const documentPath = `editor-card-browser-zoom-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  const extensionDir = test.info().outputPath('browser-zoom-extension');
  mkdirSync(extensionDir, { recursive: true });
  writeFileSync(
    join(extensionDir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Open Knowledge browser zoom test',
      version: '1.0.0',
      permissions: ['tabs'],
      background: { service_worker: 'background.js' },
    }),
  );
  writeFileSync(
    join(extensionDir, 'background.js'),
    'chrome.runtime.onInstalled.addListener(() => {});\n',
  );

  const browserContext = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1400, height: 720 },
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });
  try {
    const zoomPage = await browserContext.newPage();
    await zoomPage.goto(`${baseURL}/#/${documentPath}.md`);
    await waitForActiveProviderSynced(zoomPage);
    const editor = zoomPage.locator('.ProseMirror:not(.composer-prosemirror)').first();
    await expect(editor).toBeVisible();
    await expect(zoomPage.locator('#doc-panel')).toBeVisible();
    await expect(zoomPage.locator('[data-sidebar="sidebar"]')).toBeVisible();
    const before = await zoomPage.evaluate(() => ({
      innerWidth: window.innerWidth,
      devicePixelRatio: window.devicePixelRatio,
      visualScale: window.visualViewport?.scale,
    }));
    const serviceWorker =
      browserContext.serviceWorkers()[0] ?? (await browserContext.waitForEvent('serviceworker'));
    const browserZoom = await serviceWorker.evaluate(
      async ({ origin, factor }) => {
        const tabs = (
          globalThis as typeof globalThis & {
            chrome: {
              tabs: {
                query(queryInfo: object): Promise<Array<{ id?: number; url?: string }>>;
                getZoom(tabId: number): Promise<number>;
                getZoomSettings(tabId: number): Promise<{ mode?: string; scope?: string }>;
                setZoomSettings(
                  tabId: number,
                  settings: { mode: string; scope: string },
                ): Promise<void>;
                setZoom(tabId: number, factor: number): Promise<void>;
              };
            };
          }
        ).chrome.tabs;
        const tab = (await tabs.query({})).find((candidate) => candidate.url?.startsWith(origin));
        if (tab?.id === undefined) throw new Error('the app tab is unavailable for browser zoom');
        const initialFactor = await tabs.getZoom(tab.id);
        await tabs.setZoomSettings(tab.id, { mode: 'automatic', scope: 'per-tab' });
        await tabs.setZoom(tab.id, factor);
        return {
          initialFactor,
          factor: await tabs.getZoom(tab.id),
          settings: await tabs.getZoomSettings(tab.id),
        };
      },
      { origin: new URL(zoomPage.url()).origin, factor: 2.25 },
    );
    expect(browserZoom.initialFactor).toBe(1);
    expect(browserZoom.factor).toBe(2.25);
    expect(browserZoom.settings).toMatchObject({ mode: 'automatic', scope: 'per-tab' });
    const after = await zoomPage.evaluate(() => ({
      innerWidth: window.innerWidth,
      devicePixelRatio: window.devicePixelRatio,
      visualScale: window.visualViewport?.scale,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(zoomPage.viewportSize()).toEqual({ width: 1400, height: 720 });
    expect(after.innerWidth).toBeLessThan(before.innerWidth);
    expect(after.devicePixelRatio).toBeGreaterThan(before.devicePixelRatio);
    expect(after.visualScale).toBe(1);
    await expect(zoomPage.locator('#doc-panel')).not.toBeVisible();
    const toggle = zoomPage.locator('[data-doc-panel-toggle]');
    await expect(toggle).toBeInViewport();
    await toggle.click();
    const cover = zoomPage.locator('[data-doc-panel-cover]');
    await expect(cover).toBeVisible();
    await expect(cover.locator('[data-doc-panel-back]')).toBeInViewport();
    await expect(cover.locator('[data-doc-panel-hide]')).toBeInViewport();
    await expect(zoomPage.locator('[data-files-inset]')).toHaveAttribute('inert', '');
    await cover.locator('[data-doc-panel-back]').click();
    await expect(cover).not.toBeVisible();
    const sourceMode = zoomPage.getByRole('button', { name: 'Markdown editor', pressed: false });
    await expect(sourceMode).toBeInViewport();
    await sourceMode.click();
    const sourceEditor = zoomPage.locator('.cm-editor').first();
    await expect(sourceEditor).toBeVisible();
    await sourceEditor.locator('.cm-content').click();
    await zoomPage.keyboard.type('browser zoom fit');
    await expect(sourceEditor).toContainText('browser zoom fit');
    await expect
      .poll(() => widthOf(zoomPage.locator('[data-editor-workspace-column]')))
      .toBeGreaterThanOrEqual(300);
    const finalGeometry = await zoomPage.evaluate(() => ({
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      documentWidth: document
        .querySelector('[data-editor-workspace-column]')
        ?.getBoundingClientRect().width,
    }));
    expect(finalGeometry.scrollWidth).toBeLessThanOrEqual(finalGeometry.innerWidth);
    const geometryPath = test.info().outputPath('browser-zoom-fit.json');
    writeFileSync(geometryPath, JSON.stringify({ before, browserZoom, after, finalGeometry }));
    await test.info().attach('browser-zoom-fit.json', {
      path: geometryPath,
      contentType: 'application/json',
    });
    await test.info().attach('browser-zoom-fit.png', {
      body: await zoomPage.screenshot(),
      contentType: 'image/png',
    });
  } finally {
    await browserContext.close();
  }
});

test('each selected information tab survives automatic suppression and temporary cover dismissal', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-info-selected-tabs-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 1400, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const panel = page.locator('#doc-panel');
  const cover = page.locator('[data-doc-panel-cover]');
  const toggle = page.locator('[data-doc-panel-toggle]');
  await expect(panel).toBeVisible();

  for (const label of ['Outline', 'Links', 'Graph', 'Timeline', 'Comments']) {
    const tab = panel.getByRole('tab', { name: label });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await page.setViewportSize({ width: 430, height: 700 });
    await expect(panel).not.toBeVisible();
    await toggle.click();
    await expect(cover).toBeVisible();
    await expect(cover.getByRole('tab', { name: label })).toHaveAttribute('aria-selected', 'true');
    await cover.locator('[data-doc-panel-back]').click();
    await expect(cover).not.toBeVisible();
    await page.setViewportSize({ width: 1400, height: 700 });
    await expect(panel).toBeVisible();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  }
});

test('Outline destination reveals its heading from the information cover', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-outline-destination-${test.info().workerIndex}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown: `# First heading\n\n${'Long paragraph. '.repeat(180)}\n\n## Destination heading\n\nTarget body.\n\n## Following heading\n\nMore body.`,
    },
  ]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  const scroller = page.locator('[data-testid="editor-scroll-container"]').first();
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  const mountedEditor = await editor.elementHandle();
  if (!mountedEditor) throw new Error('active editor has no mounted element');
  await expect(cover).toBeVisible();
  await cover.getByRole('button', { name: 'Destination heading', exact: true }).click();
  await expect(cover).not.toBeVisible();
  await expect(page.locator('.ProseMirror h2', { hasText: 'Destination heading' })).toBeVisible();
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(50);
  await expect(editor).toBeFocused();
  expect(
    await editor.evaluate(
      (element, mounted) => element === mounted && mounted.isConnected,
      mountedEditor,
    ),
  ).toBe(true);
  await scroller.evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.locator('[data-doc-panel-toggle]').click();
  await cover.getByRole('button', { name: 'Destination heading', exact: true }).click();
  await expect(cover).not.toBeVisible();
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(50);
  await expect(page.locator('.ProseMirror h2', { hasText: 'Destination heading' })).toBeVisible();
  await expect(editor).toBeFocused();
  expect(
    await editor.evaluate(
      (element, mounted) => element === mounted && mounted.isConnected,
      mountedEditor,
    ),
  ).toBe(true);
});

test('Links backlink reveals its document from the information cover', async ({ page, api }) => {
  const source = `editor-card-backlink-source-${test.info().workerIndex}`;
  const target = `editor-card-backlink-target-${test.info().workerIndex}`;
  await api.seedDocs([
    { name: source, markdown: `# Source\n\n[[${target}]]` },
    { name: target, markdown: '# Target\n\nBacklink destination.' },
  ]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${target}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Links' }).click();
  await cover.getByRole('link', { name: 'Source' }).click();
  await expect(cover).not.toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/${source}\\.md$`));
  await expect(page.locator('.ProseMirror h1', { hasText: 'Source' })).toBeVisible();
  await expect(page.locator('.ProseMirror h1', { hasText: 'Target' })).toBeHidden();
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeFocused();
});

for (const order of ['destination first', 'resize first'] as const) {
  test(`a Links destination racing a narrowing resize settles on the destination (${order})`, async ({
    page,
    api,
  }) => {
    const source = `editor-card-race-source-${order.split(' ')[0]}-${test.info().workerIndex}`;
    const target = `editor-card-race-target-${order.split(' ')[0]}-${test.info().workerIndex}`;
    await api.seedDocs([
      { name: source, markdown: `# Race source\n\n[[${target}]]` },
      { name: target, markdown: '# Race target\n\nRace destination.' },
    ]);
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto(`/#/${target}.md`);
    await waitForActiveProviderSynced(page);
    const agentsButton = page.getByTestId(AGENTS_HEADER_BUTTON);
    await agentsButton.click();
    await expect(agentsButton).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(AGENTS_PANEL_MOUNT)).toBeVisible();
    const editorWidth = await widthOf(page.locator('[data-slot="pane-card"][data-pane="editor"]'));
    await dragDockSeam(page, dockSeam(page, 'agents'), { dx: 500 - editorWidth });
    await page.locator('[data-doc-panel-toggle]').click();
    const cover = page.locator('[data-doc-panel-cover]');
    await expect(cover).toBeVisible();
    await cover.getByRole('tab', { name: 'Links' }).click();
    const backlink = cover.getByRole('link', { name: 'Race source' });
    await expect(backlink).toBeVisible();
    if (order === 'destination first') {
      await backlink.click();
      await page.setViewportSize({ width: 700, height: 700 });
    } else {
      await page.setViewportSize({ width: 700, height: 700 });
      await page
        .locator('[data-doc-panel-cover], #doc-panel')
        .getByRole('link', { name: 'Race source' })
        .click();
    }
    await expect(page).toHaveURL(new RegExp(`#/${source}\\.md$`));
    await expect(cover).not.toBeVisible();
    await expect(page.locator('[data-slot="pane-card"][data-pane="editor"]')).toBeVisible();
    await expect(page.locator('[data-slot="pane-card"][data-pane="agents"]')).toBeHidden();
    await expect(page.locator('.ProseMirror h1', { hasText: 'Race source' })).toBeVisible();
    if (order === 'destination first') {
      await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeFocused();
    }
    await expect(page.getByTestId('header-pane-button-editor')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });
}

test('Links forward destination reveals its document from the information cover', async ({
  page,
  api,
}) => {
  const source = `editor-card-forward-source-${test.info().workerIndex}`;
  const target = `editor-card-forward-target-${test.info().workerIndex}`;
  await api.seedDocs([
    { name: source, markdown: `# Source\n\n[[${target}]]` },
    { name: target, markdown: '# Forward destination\n\nTarget body.' },
  ]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${source}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Links' }).click();
  const sourceHeading = page.locator('.ProseMirror h1', { hasText: 'Source' });
  const targetHeading = page.locator('.ProseMirror h1', { hasText: 'Forward destination' });
  for (let visit = 0; visit < 2; visit += 1) {
    await cover.getByRole('link', { name: 'Forward destination' }).click();
    await expect(cover).not.toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
    await expect(targetHeading).toBeVisible();
    await expect(sourceHeading).toBeHidden();
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeFocused();
    if (visit === 1) break;
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(cover.getByRole('tab', { name: 'Links' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await cover.getByRole('link', { name: 'Source' }).click();
    await expect(cover).not.toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#/${source}\\.md$`));
    await expect(sourceHeading).toBeVisible();
    await expect(targetHeading).toBeHidden();
    await page.locator('[data-doc-panel-toggle]').click();
  }
});

test('Links successful page creation reveals its document from the information cover', async ({
  page,
  api,
  workerServer,
}) => {
  const source = `editor-card-create-source-${test.info().workerIndex}`;
  const target = `editor-card-created-${test.info().workerIndex}`;
  await api.seedDocs([{ name: source, markdown: `# Source\n\n[[${target}]]` }]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${source}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Links' }).click();
  await cover.getByRole('button', { name: /Missing page:.*Click to create/ }).click();
  await expect(cover).not.toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
  await expect(page.locator('[data-editor-activity-mount][data-doc-name]').first()).toHaveAttribute(
    'data-doc-name',
    `${target}.md`,
  );
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible();
  await expect(page.locator('[data-slot="document-error-boundary"]')).toHaveCount(0);
  expect(readdirSync(workerServer.contentDir).filter((name) => name.startsWith(target))).toEqual([
    `${target}.md`,
  ]);
});

test('Links page creation cannot be activated twice while its delayed request is pending', async ({
  page,
  api,
  workerServer,
}) => {
  const source = `editor-card-double-create-source-${test.info().workerIndex}`;
  const target = `editor-card-double-created-${test.info().workerIndex}`;
  await api.seedDocs([{ name: source, markdown: `# Source\n\n[[${target}]]` }]);
  let createRequests = 0;
  const { promise: createHeld, resolve: releaseCreate } = Promise.withResolvers<void>();
  await routeBrainMutation(page, 'create-page', async (route) => {
    createRequests += 1;
    await createHeld;
    await route.continue();
  });
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${source}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Links' }).click();
  const create = cover.getByRole('button', { name: /Missing page:.*Click to create/ });
  await create.click();
  await expect.poll(() => createRequests).toBe(1);
  expect((await create.isVisible()) && (await create.isEnabled())).toBe(false);
  releaseCreate();
  await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
  await expect(cover).not.toBeVisible();
  await expect(page.locator('[data-editor-activity-mount][data-doc-name]').first()).toHaveAttribute(
    'data-doc-name',
    `${target}.md`,
  );
  await expect
    .poll(() =>
      readdirSync(workerServer.contentDir)
        .filter((name) => name.startsWith(target))
        .sort(),
    )
    .toEqual([`${target}.md`]);
  expect(readdirSync(workerServer.contentDir).filter((name) => /^untitled/i.test(name))).toEqual(
    [],
  );
  expect(createRequests).toBe(1);
});

test('compact Graph destination reveals its document from the information cover', async ({
  page,
  api,
}) => {
  const source = `editor-card-graph-source-${test.info().workerIndex}`;
  const target = `editor-card-graph-target-${test.info().workerIndex}`;
  await api.seedDocs([
    { name: source, markdown: `# Source\n\n[[${target}]]` },
    { name: target, markdown: '# Graph destination\n\nTarget body.' },
  ]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${source}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Graph' }).click();
  await page.waitForFunction(
    (documentPath) =>
      window.__graphHarness?.getNodeVisualState(documentPath) !== null &&
      window.__graphHarness?.getNodeVisualState(documentPath) !== undefined,
    `${target}.md`,
  );
  expect(
    await page.evaluate(
      (documentPath) => window.__graphHarness?.clickDoc(documentPath),
      `${target}.md`,
    ),
  ).toBe(true);
  await expect(cover).not.toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
  await expect(page.locator('.ProseMirror h1', { hasText: 'Graph destination' })).toBeVisible();
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeFocused();
});

test('Links local reference reveals its source location from the information cover', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-local-reference-${test.info().workerIndex}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown: `# Local reference\n\n${'Long paragraph. '.repeat(180)}\n\n[Attachment](missing.pdf)`,
    },
  ]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Links' }).click();
  await cover.getByRole('button', { name: /Missing file.*Go to reference/ }).click();
  await expect(cover).not.toBeVisible();
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeFocused();
  await expect(
    page.locator('.ProseMirror').getByText('Attachment', { exact: true }),
  ).toBeInViewport();
  await expect(
    page.locator('.ProseMirror h1', { hasText: 'Local reference' }),
  ).not.toBeInViewport();
});

test('expanded Graph inspection stays in its cover until Open reveals a document', async ({
  page,
  api,
}) => {
  const source = `editor-card-expanded-graph-source-${test.info().workerIndex}`;
  const target = `editor-card-expanded-graph-target-${test.info().workerIndex}`;
  await api.seedDocs([
    { name: source, markdown: `# Source\n\n[[${target}]]` },
    { name: target, markdown: '# Expanded destination\n\nTarget body.' },
  ]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${source}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Graph' }).click();
  await cover.getByRole('button', { name: 'Expand graph' }).click();
  await page.waitForFunction(
    (documentPath) => window.__graphHarness?.getNodeVisualState(documentPath) != null,
    `${target}.md`,
  );
  await page.getByRole('button', { name: 'Hubs', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Hubs', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(cover).toBeVisible();
  await page.getByRole('button', { name: 'Explore', exact: true }).click();
  await expect(cover).toBeVisible();
  await page.waitForFunction(
    (documentPath) => window.__graphHarness?.getNodeVisualState(documentPath) != null,
    `${target}.md`,
  );
  expect(
    await page.evaluate(
      (documentPath) => window.__graphHarness?.clickDoc(documentPath),
      `${target}.md`,
    ),
  ).toBe(true);
  await expect(cover).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/${source}\\.md$`));
  const selected = page.getByRole('status', { name: 'Selected graph item' });
  await selected.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(cover).not.toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
  await expect(page.locator('.ProseMirror h1', { hasText: 'Expanded destination' })).toBeVisible();
});

test('expanded Graph Create reveals a missing document from the information cover', async ({
  page,
  api,
  workerServer,
}) => {
  const source = `editor-card-graph-create-source-${test.info().workerIndex}`;
  const target = `editor-card-graph-create-target-${test.info().workerIndex}`;
  await api.seedDocs([{ name: source, markdown: `# Source\n\n[[${target}]]` }]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${source}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Graph' }).click();
  await cover.getByRole('button', { name: 'Expand graph' }).click();
  await page.waitForFunction(
    (documentPath) => window.__graphHarness?.getNodeVisualState(documentPath) != null,
    target,
  );
  expect(
    await page.evaluate((documentPath) => window.__graphHarness?.clickDoc(documentPath), target),
  ).toBe(true);
  await expect(cover).toBeVisible();
  const selected = page.getByRole('status', { name: 'Selected graph item' });
  await selected.getByRole('button', { name: 'Create page' }).click();
  await expect(cover).not.toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
  expect(readdirSync(workerServer.contentDir).filter((name) => name.startsWith(target))).toEqual([
    `${target}.md`,
  ]);
  await expect(page.locator('[data-slot="document-error-boundary"]')).toHaveCount(0);
  await expect(page.locator('[data-editor-activity-mount][data-doc-name]').first()).toHaveAttribute(
    'data-doc-name',
    `${target}.md`,
  );
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await expect(editor).toBeVisible();
  await editor.click({ position: { x: 4, y: 4 } });
  await page.keyboard.type('Created from the graph');
  await expect
    .poll(() => readdirSync(workerServer.contentDir).filter((name) => name.startsWith(target)))
    .toEqual([`${target}.md`]);
  await expect
    .poll(() => {
      try {
        return readFileSync(join(workerServer.contentDir, `${target}.md`), 'utf-8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    })
    .toContain('Created from the graph');
});

test('failed expanded Graph destination keeps its inspection in the information cover', async ({
  page,
  context,
  api,
}) => {
  const source = `editor-card-graph-failed-source-${test.info().workerIndex}`;
  const target = `editor-card-graph-failed-target-${test.info().workerIndex}`;
  await api.seedDocs([
    { name: source, markdown: `# Source\n\n[[${target}]]` },
    { name: target, markdown: '# Unavailable destination\n' },
  ]);
  const outage = await routeCollabOutage(context);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${source}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Graph' }).click();
  await cover.getByRole('button', { name: 'Expand graph' }).click();
  await page.waitForFunction(
    (documentPath) => window.__graphHarness?.getNodeVisualState(documentPath) != null,
    `${target}.md`,
  );
  expect(
    await page.evaluate(
      (documentPath) => window.__graphHarness?.clickDoc(documentPath),
      `${target}.md`,
    ),
  ).toBe(true);
  outage.cut();
  const selected = page.getByRole('status', { name: 'Selected graph item' });
  await selected.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
  await expect(cover).toBeVisible();
  await expect(cover.getByRole('button', { name: 'Back to editor', exact: true })).toBeVisible();
  await expect(selected).toBeVisible();
  await expect(selected).toContainText('Selected in graph');
  await expect(selected).not.toContainText('Already open');
  await expect(page.getByTestId('sync-status-dot')).toHaveAttribute(
    'aria-label',
    'Reconnecting to this brain…',
    { timeout: 15_000 },
  );
  expect(
    await page.evaluate(() => {
      const active = document.activeElement;
      return active !== null && active !== document.body && active.closest('[inert]') === null;
    }),
  ).toBe(true);
});

test('failed Links page creation keeps the information cover usable', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `editor-card-failed-link-create-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Source\n\n[[missing-target]]' }]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Links' }).click();
  let failedCreates = 0;
  const unrouteCreate = await routeBrainMutation(page, 'create-page', (route) => {
    failedCreates += 1;
    return route.fulfill(
      refusedOnHost(507, 'INSUFFICIENT_STORAGE', 'Not enough storage to create the page'),
    );
  });
  const create = cover.getByRole('button', { name: /Missing page:.*Click to create/ });
  await create.click();
  await expect(
    page
      .locator('[data-slot="toast-viewport"] [data-slot="notice-card"]')
      .filter({ hasText: 'Not enough storage to create the page' }),
  ).toBeVisible();
  expect(failedCreates).toBe(1);
  await expect(cover).toBeVisible();
  await expect(cover.getByRole('button', { name: 'Back to editor', exact: true })).toBeVisible();
  await expect(cover.getByRole('tab', { name: 'Links' })).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md$`));
  expect(existsSync(join(workerServer.contentDir, 'missing-target.md'))).toBe(false);
  await expect(create).toBeEnabled();
  await unrouteCreate();
  await create.click();
  await expect(cover).not.toBeVisible();
  await expect(page).toHaveURL(/#\/missing-target\.md$/);
  await expect
    .poll(() => existsSync(join(workerServer.contentDir, 'missing-target.md')))
    .toBe(true);
});

async function holdCommentEditorMount(page: Page): Promise<() => Promise<void>> {
  await page.addInitScript(() => {
    const yieldToBrowser = scheduler.yield.bind(scheduler);
    scheduler.yield = () => {
      scheduler.yield = yieldToBrowser;
      const mount = Promise.withResolvers<void>();
      Object.assign(window, { __releaseCommentEditorMount: mount.resolve });
      return mount.promise.then(yieldToBrowser);
    };
  });
  return () =>
    page.evaluate(() => {
      const release = (window as Window & { __releaseCommentEditorMount?: () => void })
        .__releaseCommentEditorMount;
      if (release === undefined) throw new Error('The editor mount did not reach its first yield');
      release();
    });
}

async function waitForHeldCommentEditorMount(page: Page): Promise<void> {
  await expect
    .poll(
      () => page.evaluate(() => '__releaseCommentEditorMount' in window),
      'editor mount hold armed',
    )
    .toBe(true);
  expect(
    await page.evaluate(() => window.__activeEditor === null),
    'active editor is unmounted',
  ).toBe(true);
}

test.describe('Comments cover with a pointer', () => {
  test.describe.configure({ retries: 0 });

  test('editing an unopened comment stays in the information cover', async ({
    page,
    api,
    baseURL,
  }) => {
    const documentPath = `editor-card-comment-quote-${test.info().workerIndex}`;
    const passage = 'the hidden passage near the end';
    await api.seedDocs([
      {
        name: documentPath,
        markdown: `# Comment destination\n\n${'Context paragraph. '.repeat(180)}\n\nFind ${passage} here.`,
      },
    ]);
    await seedCommentThread(
      page,
      baseURL,
      documentPath,
      { kind: 'text', quote: passage },
      'Keep this comment visible while editing.',
    );
    await page.setViewportSize({ width: 430, height: 700 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await page.locator('[data-doc-panel-toggle]').click();
    const cover = page.locator('[data-doc-panel-cover]');
    await cover.getByRole('tab', { name: 'Comments' }).click();
    const card = commentCard(cover, 'Keep this comment visible while editing.');
    const savedMessage = cover.locator(
      '[data-comment-thread-card] > ol > li:not([data-outbox-card])',
    );
    await expect(card).toContainText('Keep this comment visible while editing.');
    await expect(card.getByText('You', { exact: true })).toBeVisible();
    await card.hover();
    const editComment = card.getByRole('button', { name: 'Edit message' });
    await expect(editComment).toBeVisible({ timeout: 5000 });
    await editComment.click({ timeout: 5000 });
    const editField = cover.getByRole('textbox', { name: 'Edit message' });
    await expect(editField).toBeVisible();
    await expect(editField).toBeFocused();
    await editField.press('ControlOrMeta+A');
    await expect
      .poll(() => page.evaluate(() => window.getSelection()?.toString()))
      .toBe('Keep this comment visible while editing.');
    await page.keyboard.insertText('An unsaved change stays with this comment.');
    await expect(editField).toHaveText('An unsaved change stays with this comment.');
    await expect(cover).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md$`));
    await cover.getByRole('button', { name: 'Cancel' }).click();
    await expect(card).toContainText('Keep this comment visible while editing.');
    await cover.getByRole('button', { name: 'Edit message' }).focus();
    await page.keyboard.press('Enter');
    await expect(cover.getByRole('textbox', { name: 'Edit message' })).toBeVisible();
    await expect(cover).toBeVisible();
    await cover.getByRole('textbox', { name: 'Edit message' }).press('ControlOrMeta+A');
    await page.keyboard.insertText('Saved from the cover.');
    await cover.getByRole('button', { name: 'Save' }).click();
    await expect(editField).toHaveCount(0);
    await expect(savedMessage.getByText('Saved from the cover.', { exact: true })).toBeVisible();
    await expect(cover).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md$`));
    await cover.locator('[data-doc-panel-back]').click();
    await expect(cover).not.toBeVisible();
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(cover.getByRole('tab', { name: 'Comments' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(savedMessage.getByText('Saved from the cover.', { exact: true })).toBeVisible();

    await commentCard(cover, 'Saved from the cover.')
      .getByRole('button', { name: 'Edit message' })
      .click();
    await expect(editField).toBeFocused();
    await page.setViewportSize({ width: 1440, height: 700 });
    await expect(cover).not.toBeVisible();
    const dockedCard = commentCard(page, 'Saved from the cover.');
    await dockedCard.getByRole('button', { name: 'Cancel' }).click();
    await expect(dockedCard).toBeFocused();
    await expect(dockedCard.getByRole('button', { name: 'Edit message' })).toHaveCount(0);
  });

  test('Comments quote reveals its passage again from the information cover', async ({
    page,
    api,
    baseURL,
  }) => {
    const documentPath = `editor-card-comment-repeat-quote-${test.info().workerIndex}`;
    const passage = 'the hidden passage near the end';
    const message = 'Reveal this comment twice.';
    await api.seedDocs([
      {
        name: documentPath,
        markdown: `# Comment destination\n\n${'Context paragraph. '.repeat(180)}\n\nFind ${passage} here.`,
      },
    ]);
    await seedCommentThread(page, baseURL, documentPath, { kind: 'text', quote: passage }, message);
    await page.setViewportSize({ width: 430, height: 700 });
    const releaseEditorMount = await holdCommentEditorMount(page);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const toggle = page.locator('[data-doc-panel-toggle]');
    const cover = page.locator('[data-doc-panel-cover]');
    const card = commentCard(cover, message);
    const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
    const target = page.locator('.ProseMirror p', { hasText: passage });
    await toggle.click();
    await cover.getByRole('tab', { name: 'Comments' }).click();
    await expect(target).not.toBeInViewport();
    await waitForHeldCommentEditorMount(page);
    await card.getByText(message).click();
    await releaseEditorMount();
    await expect(cover).not.toBeVisible();
    await expect(target).toBeInViewport();

    const mac = await page.evaluate(() => /Mac/i.test(navigator.platform));
    await editor.press(mac ? 'Meta+ArrowUp' : 'Control+Home');
    await expect(target).not.toBeInViewport();
    await toggle.click();
    await expect(cover.getByRole('tab', { name: 'Comments' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(card.getByRole('textbox', { name: 'Reply', exact: true })).toBeVisible();
    await expect(target).not.toBeInViewport();
    await card.getByRole('button', { name: `“${passage}”` }).click();
    await expect(cover).not.toBeVisible();
    await expect(editor).toBeFocused();
    await expect(target).toBeInViewport();
  });

  test('Document comment reveals the editor from the information cover', async ({
    page,
    api,
    baseURL,
  }) => {
    const documentPath = `editor-card-comment-document-${test.info().workerIndex}`;
    const message = 'A comment on the whole document.';
    await api.seedDocs([{ name: documentPath, markdown: '# Comment destination' }]);
    await seedCommentThread(page, baseURL, documentPath, { kind: 'document' }, message);
    await page.setViewportSize({ width: 430, height: 700 });
    const releaseEditorMount = await holdCommentEditorMount(page);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await page.locator('[data-doc-panel-toggle]').click();
    const cover = page.locator('[data-doc-panel-cover]');
    await cover.getByRole('tab', { name: 'Comments' }).click();
    await waitForHeldCommentEditorMount(page);
    await commentCard(cover, message).getByText(message).click();
    await releaseEditorMount();
    await expect(cover).not.toBeVisible();
  });
});

test.describe('Comments cover on a touch pointer', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 700 } });

  test('editing an unopened comment by touch stays in the information cover', async ({
    page,
    api,
    baseURL,
  }) => {
    const documentPath = `editor-card-comment-touch-${test.info().workerIndex}`;
    await api.seedDocs([
      { name: documentPath, markdown: '# Touch comment\n\nA passage to annotate.' },
    ]);
    await seedCommentThread(
      page,
      baseURL,
      documentPath,
      { kind: 'text', quote: 'A passage to annotate.' },
      'Keep this draft in the cover.',
    );
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await page.locator('[data-doc-panel-toggle]').tap();
    const cover = page.locator('[data-doc-panel-cover]');
    await cover.getByRole('tab', { name: 'Comments' }).tap();
    const card = commentCard(cover, 'Keep this draft in the cover.');
    await expect(card).toContainText('Keep this draft in the cover.');
    await expect(card.getByText('You', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.matchMedia('(hover: none)').matches)).toBe(true);
    const edit = card.getByRole('button', { name: 'Edit message' });
    await expect(edit).toBeVisible({ timeout: 5000 });
    const reachable = async () =>
      edit.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return hit !== null && button.contains(hit);
      });
    expect(await reachable()).toBe(true);
    await edit.tap({ timeout: 5000 });
    const field = cover.getByRole('textbox', { name: 'Edit message' });
    await expect(field).toBeVisible();
    await expect(field).toBeFocused();
    await expect(cover).toBeVisible();
    await cover.getByRole('button', { name: 'Cancel' }).tap();
    await expect(card).toContainText('Keep this draft in the cover.');
    expect(await reachable()).toBe(true);
    await edit.tap();
    await field.fill('Saved by touch.');
    await cover.getByRole('button', { name: 'Save' }).tap();
    await expect(field).toHaveCount(0);
    const savedMessage = cover.locator(
      '[data-comment-thread-card] > ol > li:not([data-outbox-card])',
    );
    await expect(savedMessage.getByText('Saved by touch.', { exact: true })).toBeVisible();
    await expect(cover).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md$`));
  });
});

test('brain Comments quote reveals its other document from the information cover', async ({
  page,
  api,
  baseURL,
}) => {
  const source = `editor-card-comment-source-${test.info().workerIndex}`;
  const target = `editor-card-comment-target-${test.info().workerIndex}`;
  const passage = 'other document passage';
  await api.seedDocs([
    { name: source, markdown: '# Source\n\nOpen the project comments.' },
    { name: target, markdown: `# Target\n\nFind the ${passage} here.` },
  ]);
  await seedCommentThread(
    page,
    baseURL,
    target,
    { kind: 'text', quote: passage },
    'Navigate to this other document.',
  );
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${source}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Comments' }).click();
  await cover.getByTestId('panel-scope-project').click();
  await commentCard(cover, 'Navigate to this other document.')
    .getByText('Navigate to this other document.')
    .click();
  await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
  await expect(cover).not.toBeVisible();
  await expect(page.locator('.ProseMirror h1', { hasText: 'Target' })).toBeVisible();
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeFocused();
});

test.describe('failed Comments passage keeps the information cover and error context', () => {
  test.describe.configure({ retries: 0 });

  test('failed Comments passage keeps the information cover and error context', async ({
    page,
    context,
    api,
    baseURL,
  }) => {
    const source = `editor-card-comment-failed-source-${test.info().workerIndex}`;
    const target = `editor-card-comment-failed-target-${test.info().workerIndex}`;
    await api.seedDocs([
      { name: source, markdown: '# Source\n\nOpen the project comments.' },
      { name: target, markdown: '# Target\n\na passage that is no longer here' },
    ]);
    await seedCommentThread(
      page,
      baseURL,
      target,
      { kind: 'text', quote: 'a passage that is no longer here' },
      'Find the old quote.',
    );
    let disconnectDestination = false;
    await routeDocumentConnectionDrop(
      context,
      (documentPath) => disconnectDestination && documentPath === `${target}.md`,
    );
    await page.setViewportSize({ width: 430, height: 700 });
    await page.goto(`/#/${source}.md`);
    await waitForActiveProviderSynced(page);
    await page.locator('[data-doc-panel-toggle]').click();
    const cover = page.locator('[data-doc-panel-cover]');
    await cover.getByRole('tab', { name: 'Comments' }).click();
    await cover.getByTestId('panel-scope-project').click();
    disconnectDestination = true;
    await commentCard(cover, 'Find the old quote.').getByText('Find the old quote.').click();
    await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
    await expect(cover).toBeVisible();
    const error = page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"]').filter({
      hasText: "That document didn't open in time",
    });
    await expect(error).toBeVisible({ timeout: 15_000 });
    await expect(
      commentCard(cover, 'Find the old quote.').getByText('Find the old quote.'),
    ).toBeVisible();
    await expect(error).toBeVisible();
    const focusIsInCover = () =>
      cover.evaluate((panel) => {
        const active = panel.ownerDocument.activeElement;
        return active !== null && panel.contains(active) && active.closest('[inert]') === null;
      });
    expect(await focusIsInCover()).toBe(true);

    await cover.getByTestId('panel-scope-doc').click();
    await expect(cover.getByRole('region', { name: 'Comments', exact: true })).toHaveAttribute(
      'data-comments-state',
      'waiting:document',
    );
    await expect(cover.getByTestId('panel-scope-project')).toBeVisible();
    await expect(cover.getByTestId('panel-scope-doc')).toBeFocused();
    await cover.getByTestId('panel-scope-project').click();
    await expect(commentCard(cover, 'Find the old quote.')).toBeVisible();
    await expect(cover.getByTestId('panel-scope-project')).toBeFocused();

    const docScope = cover.getByTestId('panel-scope-doc');
    await docScope.click();
    await expect(cover.getByRole('region', { name: 'Comments', exact: true })).toHaveAttribute(
      'data-comments-state',
      'waiting:document',
    );
    await docScope.focus();
    await expect(docScope).toBeFocused();
    disconnectDestination = false;
    await waitForActiveProviderSynced(page);
    await expect(cover.getByRole('region', { name: 'Comments', exact: true })).toHaveAttribute(
      'data-comments-state',
      'ready',
    );
    await expect.poll(focusIsInCover).toBe(true);
  });
});

test('Comments property anchor reveals its value from the information cover', async ({
  page,
  api,
  baseURL,
}) => {
  const documentPath = `editor-card-comment-property-${test.info().workerIndex}`;
  const quote = 'Initial';
  await api.seedDocs([
    { name: documentPath, markdown: '---\ntitle: Initial\n---\n\n# Body\n\nProperty comment.' },
  ]);
  await seedCommentThread(
    page,
    baseURL,
    documentPath,
    { kind: 'property', key: 'title', path: [] },
    'Check the title property.',
  );
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Comments' }).click();
  const property = page.locator('[data-testid="property-row"][data-key="title"] textarea');
  await expect(property).toHaveValue(quote);
  await commentCard(cover, 'Check the title property.')
    .getByRole('button', { name: 'title', exact: true })
    .click();
  await expect(property).toBeInViewport();
  await expect(cover).not.toBeVisible();
  await expect(property).toBeFocused();
  await expect(property).toHaveJSProperty('selectionStart', 0);
});

test.describe('brain Comments property anchor reveals its other document', () => {
  test.describe.configure({ retries: 0 });

  test('brain Comments property anchor reveals its other document', {
    tag: '@known-bug',
    annotation: [
      {
        type: 'issue',
        description: 'https://linear.app/inkeep/issue/PRD-9523',
      },
      { type: 'owner', description: 'known-reds' },
      { type: 'until', description: '2026-12-31' },
    ],
  }, async ({ page, api, baseURL }) => {
    const source = `editor-card-property-source-${test.info().workerIndex}`;
    const target = `editor-card-property-target-${test.info().workerIndex}`;
    await api.seedDocs([
      { name: source, markdown: '# Source\n\nOpen project comments.' },
      { name: target, markdown: '---\ntitle: Initial\n---\n\n# Target\n\nProperty comment.' },
    ]);
    await seedCommentThread(
      page,
      baseURL,
      target,
      { kind: 'property', key: 'title', path: [] },
      'Open this property.',
    );
    await page.setViewportSize({ width: 430, height: 700 });
    await page.goto(`/#/${source}.md`);
    await waitForActiveProviderSynced(page);
    await page.locator('[data-doc-panel-toggle]').click();
    const cover = page.locator('[data-doc-panel-cover]');
    await cover.getByRole('tab', { name: 'Comments' }).click();
    await cover.getByTestId('panel-scope-project').click();
    await commentCard(cover, 'Open this property.')
      .getByRole('button', { name: 'title', exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
    await waitForActiveProviderSynced(page);
    const property = page.locator('[data-testid="property-row"][data-key="title"] textarea');
    await expect(property).toBeInViewport();
    await expect(cover).not.toBeVisible();
    await expectKnownBug(/Received: "editor"/, async () => {
      await expect
        .poll(() =>
          page.evaluate(() => {
            const active = document.activeElement;
            if (active?.closest('[data-testid="property-row"]')) return 'property';
            if (active?.closest('.ProseMirror')) return 'editor';
            return active?.tagName ?? null;
          }),
        )
        .toBe('property');
      await expect(property).toBeFocused();
    });
  });
});

async function runCoveredDiffFramesBeforeCommit(page: Page, closeButtonTestId: string) {
  await page.addInitScript((testId) => {
    const requestFrame = window.requestAnimationFrame.bind(window);
    const cancelFrame = window.cancelAnimationFrame.bind(window);
    const queued = new Map<number, FrameRequestCallback>();
    let delivering = false;
    window.requestAnimationFrame = (callback) => {
      if (
        delivering ||
        document.querySelector('[data-doc-panel-cover]') === null ||
        document.querySelector(`[data-testid="${testId}"]`) === null
      )
        return requestFrame(callback);
      const id = requestFrame(() => {});
      queued.set(id, callback);
      queueMicrotask(() => {
        const pending = queued.get(id);
        if (pending === undefined) return;
        queued.delete(id);
        cancelFrame(id);
        delivering = true;
        try {
          pending(performance.now());
        } finally {
          delivering = false;
        }
      });
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      queued.delete(id);
      cancelFrame(id);
    };
  }, closeButtonTestId);
}

test('Timeline version selection reveals its diff from the information cover', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-timeline-diff-${test.info().workerIndex}`;
  await runCoveredDiffFramesBeforeCommit(page, 'timeline-diff-close');
  await api.seedDocs([{ name: documentPath, markdown: '# Timeline before\n\nInitial body.' }]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await api.writeAsAgent(documentPath, '# Timeline after\n\nChanged body.', {
    agentId: `timeline-cover-${crypto.randomUUID().slice(0, 8)}`,
    agentName: 'Timeline Cover',
  });
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Timeline' }).click();
  const entry = cover.getByTestId('timeline-entry-open').first();
  await expect(entry).toBeVisible();
  const before = page.url();
  await entry.click();
  await expect(page.getByTestId('timeline-diff-pane')).toBeVisible();
  await expect(page.getByTestId('timeline-diff-pane')).toContainText('Changed body.');
  await expect(cover).not.toBeVisible();
  await expect(page.getByTestId('timeline-diff-close')).toBeFocused();
  expect(page.url()).toBe(before);
  await page.locator('[data-doc-panel-toggle]').click();
  await expect(cover).toBeVisible();
  await cover.getByTestId('timeline-entry-open').first().click();
  await expect(cover).not.toBeVisible();
  await expect(page.getByTestId('timeline-diff-pane')).toContainText('Changed body.');
  await page.getByTestId('timeline-diff-close').click();
  await expect(page.getByTestId('timeline-diff-pane')).toHaveCount(0);
  expect(page.url()).toBe(before);
  await page.locator('[data-doc-panel-toggle]').click();
  await expect(cover.getByRole('tab', { name: 'Timeline' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(cover.getByTestId('timeline-entry-open').first()).toBeVisible();
});

test('failed Timeline diff loading keeps the information cover and its selected version available', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-timeline-diff-failure-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Timeline before\n\nInitial body.' }]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await api.writeAsAgent(documentPath, '# Timeline after\n\nChanged body.', {
    agentId: `timeline-diff-failure-${crypto.randomUUID().slice(0, 8)}`,
    agentName: 'Timeline Diff Failure',
  });
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Timeline' }).click();
  const entry = cover.getByTestId('timeline-entry-open').first();
  await expect(entry).toBeVisible();
  const before = page.url();
  let failedFetchObserved = false;
  await page.route(/\/v1\/brains\/[^/]+\/documents\/[^/]+\/versions\/[^/?]+(?:\?|$)/, (route) => {
    failedFetchObserved = true;
    return route.fulfill({ status: 503 });
  });

  await entry.click();
  await expect.poll(() => failedFetchObserved).toBe(true);
  await expect(
    page
      .locator('[data-slot="toast-viewport"] [data-slot="notice-card"]')
      .filter({ hasText: 'Diff unavailable' }),
  ).toBeVisible();
  await expect(cover).toBeVisible();
  await expect(entry).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('header-pane-button-editor')).toBeVisible();
  expect(page.url()).toBe(before);
  await expect(page.locator('[data-editor-activity-mount][data-doc-name]').first()).toHaveAttribute(
    'data-doc-name',
    `${documentPath}.md`,
  );
  await page.unroute(/\/v1\/brains\/[^/]+\/documents\/[^/]+\/versions\/[^/?]+(?:\?|$)/);
  await cover.getByRole('button', { name: 'Back to editor', exact: true }).click();
  await page.getByTestId('timeline-diff-close').click();
  await page.locator('[data-doc-panel-toggle]').click();
  await expect(cover.getByRole('tab', { name: 'Timeline' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await cover.getByTestId('timeline-entry-open').first().click();
  await expect(page.getByTestId('timeline-diff-pane')).toContainText('Changed body.');
  expect(page.url()).toBe(before);
});

test('Timeline Restore confirmation and failure keep the information cover available', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `editor-card-timeline-restore-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Before restore\n\nOriginal body.' }]);
  await page.setViewportSize({ width: 430, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const original = await api.newestVersion(`${documentPath}.md`);
  const agent = {
    agentId: `timeline-restore-${crypto.randomUUID().slice(0, 8)}`,
    agentName: 'Timeline Restore',
  };
  await api.writeAsAgent(documentPath, '# After restore\n\nCurrent body.', agent);
  await api.restoreVersion(`${documentPath}.md`, original);
  await api.writeAsAgent(documentPath, '# After restore\n\nCurrent body.', agent);
  await page.locator('[data-doc-panel-toggle]').click();
  const cover = page.locator('[data-doc-panel-cover]');
  await cover.getByRole('tab', { name: 'Timeline' }).click();
  const older = cover.getByTestId('timeline-entry').nth(1);
  await expect(older).toBeVisible();
  await older.getByTestId('timeline-entry-restore').click();
  await expect(page.getByTestId('timeline-entry-restore-confirm')).toBeVisible();
  await page.getByTestId('timeline-entry-restore-cancel').click();
  await expect(cover).toBeVisible();
  await expect(page.getByText('Current body.')).toBeVisible();
  const docPath = join(workerServer.contentDir, `${documentPath}.md`);
  await expect.poll(() => readFileSync(docPath, 'utf-8')).toContain('Current body.');
  expect(readFileSync(docPath, 'utf-8')).not.toContain('Original body.');
  let failedRestores = 0;
  await page.route(RESTORE_VERSION_ROUTE, (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    failedRestores += 1;
    return route.fulfill(refusedOnHost(503, 'SERVICE_UNAVAILABLE', 'Service unavailable'));
  });
  await older.getByTestId('timeline-entry-restore').click();
  await page.getByTestId('timeline-entry-restore-confirm').click();
  await expect(page.getByText('Restore failed', { exact: true })).toBeVisible();
  expect(failedRestores).toBe(1);
  await expect(cover).toBeVisible();
  await expect(page.getByText('Current body.')).toBeVisible();
  expect(readFileSync(docPath, 'utf-8')).not.toContain('Original body.');
  await page.unroute(RESTORE_VERSION_ROUTE);
  const restoreResponse = page.waitForResponse(
    (response) =>
      RESTORE_VERSION_ROUTE.test(response.url()) && response.request().method() === 'POST',
  );
  await page.getByTestId('timeline-entry-restore-confirm').click();
  expect((await restoreResponse).ok()).toBe(true);
  await expect(page.getByText('Original body.')).toBeVisible();
  await expect(cover).toBeVisible();
  await expect.poll(() => readFileSync(docPath, 'utf-8')).toContain('Original body.');
  expect(readFileSync(docPath, 'utf-8')).not.toContain('Current body.');
  await cover.getByRole('button', { name: 'Back to editor', exact: true }).click();
  await expect(cover).not.toBeVisible();
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toContainText(
    'Original body.',
  );
});

for (const rememberedWidth of [300, 600]) {
  test(`information cover retains a ${rememberedWidth}px remembered dock width`, async ({
    page,
    api,
  }) => {
    const documentPath = `editor-card-info-remembered-${rememberedWidth}-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
    await page.addInitScript((width) => {
      localStorage.setItem('ok-doc-panel-width-v1', String(width));
      localStorage.setItem(
        'ok-sidebar-pins-v2',
        JSON.stringify({ right: { above: 'open', below: 'open', embedded: 'open' } }),
      );
    }, rememberedWidth);
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const panel = page.locator('#doc-panel');
    await expect(panel).toBeVisible();
    expect(Math.abs((await widthOf(panel)) - rememberedWidth)).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 500, height: 700 });
    await expect(panel).not.toBeVisible();
    await page.locator('[data-doc-panel-toggle]').click();
    await expect(page.locator('[data-doc-panel-cover]')).toBeVisible();
    await page.locator('[data-doc-panel-back]').click();
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect(panel).toBeVisible();
    expect(Math.abs((await widthOf(panel)) - rememberedWidth)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'))).toBe(
      String(rememberedWidth),
    );
  });
}

test('information intent survives viewport partition changes without a new toggle', async ({
  page,
  api,
}) => {
  const documentPath = `editor-card-info-partition-${test.info().workerIndex}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  await page.setViewportSize({ width: 1400, height: 700 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const panel = page.locator('#doc-panel');
  await expect(panel).toBeVisible();
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect(panel).toBeVisible();
  await page.setViewportSize({ width: 500, height: 700 });
  await expect(panel).not.toBeVisible();
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect(panel).toBeVisible();
});

test('closed wide information reopens as a cover after editor and window resizing without clipping', async ({
  page,
  api,
  baseURL,
}) => {
  const resizeErrors: string[] = [];
  page.on('pageerror', (error) => {
    if (error.message.includes('ResizeObserver loop')) resizeErrors.push(error.message);
  });
  page.on('console', (message) => {
    if (message.text().includes('rail-layout-retry-exhausted')) resizeErrors.push(message.text());
  });
  const documentPath = `outline-reopen-${test.info().workerIndex}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown: `---\ntitle: Albus Dumbledore\n---\n\n# Summary\n\n${('Grindelwald in **1945**, and in doing so became master of the **Elder Wand**. ').repeat(12)}\n\n## Headmaster and public offices\n\nBeyond Hogwarts, Dumbledore held office in wizarding government.`,
    },
  ]);
  await page.context().addCookies([{ name: 'sidebar_width', value: '288px', url: baseURL }]);
  await page.addInitScript(() => {
    localStorage.setItem('ok-doc-panel-width-v1', '320');
    localStorage.setItem(
      'ok-sidebar-pins-v2',
      JSON.stringify({
        left: { above: 'open', below: 'open', embedded: 'open' },
        right: { above: 'open', below: 'open', embedded: 'open' },
      }),
    );
  });
  await page.setViewportSize({ width: 2000, height: 900 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await expect(editor).toBeVisible();
  const info = page.locator('#doc-panel');
  const toggle = page.locator('[data-doc-panel-toggle]');
  const infoDivider = page.locator('[data-doc-panel-handle]');
  await infoDivider.hover();
  const ib = await infoDivider.boundingBox();
  if (!ib) throw new Error('information divider has no bounds');
  await page.mouse.down();
  await page.mouse.move(ib.x - 600, ib.y + ib.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(() => info.evaluate((e) => e.getBoundingClientRect().width))
    .toBeGreaterThanOrEqual(599);
  await page.getByTestId('header-pane-button-agents').click();
  await expect(page.locator('[data-agents-panel-mount]')).toBeVisible();
  await expect(info).toBeVisible();
  await toggle.click();
  await expect(info).toBeHidden();
  const card = page.locator('[data-slot="pane-card"][data-pane="editor"]');
  for (const target of [900, 650, 450, 340]) {
    const before = await card.evaluate((e) => e.getBoundingClientRect().width);
    await dragDockSeam(page, dockSeam(page, 'agents'), { dx: target - before });
    await page.screenshot({ path: test.info().outputPath(`closed-${target}.png`) });
    await expect(toggle).toBeVisible();
    await toggle.click();
    await page.screenshot({ path: test.info().outputPath(`reopened-${target}.png`) });
    const cover = page.locator('[data-doc-panel-cover]');
    await expect(cover).toBeVisible();
    const coverBox = await cover.boundingBox();
    const cardBox = await card.boundingBox();
    if (!coverBox || !cardBox) throw new Error('the editor cover has no bounds');
    expect(Math.abs(coverBox.width - cardBox.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(coverBox.x - cardBox.x)).toBeLessThanOrEqual(1);
    await page.locator('[data-doc-panel-back]').click();
    await expect
      .poll(() =>
        page.locator('[data-editor-workspace]').evaluate((e) => e.scrollWidth - e.clientWidth),
      )
      .toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'))).toBe('600');
  }
  await dragChatDivider(page, 0, 1400 - (await widthOf(card)), async () => {});
  await expect(info).toBeVisible();
  await expect.poll(() => widthOf(info)).toBeGreaterThanOrEqual(599);
  await expect(page.locator('[data-sidebar="sidebar"]')).toBeVisible();
  await toggle.click();
  await expect(info).toBeHidden();
  for (const width of [1200, 1000, 900]) {
    await page.setViewportSize({ width, height: 900 });
    await settleFrames(page);
    await expect(toggle).toBeVisible();
    await toggle.click();
    const cover = page.locator('[data-doc-panel-cover]');
    await expect(cover).toBeVisible();
    const bounds = await cover.boundingBox();
    const cardBounds = await card.boundingBox();
    if (!bounds || !cardBounds) throw new Error('the editor cover has no bounds');
    expect(Math.abs(bounds.width - cardBounds.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(bounds.x - cardBounds.x)).toBeLessThanOrEqual(1);
    await page.locator('[data-doc-panel-back]').click();
    expect(await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'))).toBe('600');
    await expect
      .poll(() =>
        page.locator('[data-editor-workspace]').evaluate((e) => e.scrollWidth - e.clientWidth),
      )
      .toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 2000, height: 900 });
  await expect(info).toBeVisible();
  await settleFrames(page);
  await expect.poll(() => widthOf(info)).toBeGreaterThanOrEqual(599);
  await toggle.click();
  await expect(info).toBeHidden();
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.setViewportSize({ width: 2000, height: 900 });
  await expect(info).toBeHidden();
  expect(resizeErrors).toEqual([]);
});

test('information yields after resizing the editor beside Chat below its docking budget', async ({
  page,
  api,
  baseURL,
}) => {
  const resizeErrors: string[] = [];
  page.on('pageerror', (error) => {
    if (error.message.includes('ResizeObserver loop')) resizeErrors.push(error.message);
  });
  page.on('console', (message) => {
    if (message.text().includes('rail-layout-retry-exhausted')) resizeErrors.push(message.text());
  });
  const documentPath = `outline-drag-budget-${test.info().workerIndex}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Summary\n\nGrindelwald in 1945 became master of the Elder Wand.\n\n## Public offices\n\nBeyond Hogwarts, Dumbledore held public office.',
    },
  ]);
  await page.context().addCookies([{ name: 'sidebar_width', value: '288px', url: baseURL }]);
  await page.addInitScript(() => {
    localStorage.setItem('ok-doc-panel-width-v1', '320');
    localStorage.setItem(
      'ok-sidebar-pins-v2',
      JSON.stringify({
        left: { above: 'open', below: 'open', embedded: 'open' },
        right: { above: 'open', below: 'open', embedded: 'open' },
      }),
    );
  });
  await page.setViewportSize({ width: 2000, height: 900 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible();
  const informationDivider = page.locator('[data-doc-panel-handle]');
  await informationDivider.hover();
  const ib = await informationDivider.boundingBox();
  if (!ib) throw new Error('information divider has no bounds');
  await page.mouse.down();
  await page.mouse.move(ib.x - 600, ib.y + ib.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(() => page.locator('#doc-panel').evaluate((e) => e.getBoundingClientRect().width))
    .toBeGreaterThanOrEqual(599);
  await page.getByTestId('header-pane-button-agents').click();
  const info = page.locator('#doc-panel');
  await expect(info).toBeVisible();
  const card = page.locator('[data-slot="pane-card"][data-pane="editor"]');
  const handle = dockSeam(page, 'agents');
  const workspace = page.locator(DOCK_WORKSPACE);
  await handle.hover();
  const box = await handle.boundingBox();
  const before = await card.evaluate((e) => e.getBoundingClientRect().width);
  if (!box) throw new Error('Chat divider has no bounds');
  await page.mouse.down();
  await expect(workspace).toHaveAttribute('data-dragging', '');
  try {
    for (const target of [1300, 1150, 1000, 850, 750]) {
      await page.mouse.move(box.x + box.width / 2 + target - before, box.y + box.height / 2, {
        steps: 8,
      });
      await settleFrames(page);
      await expect
        .poll(() =>
          page
            .locator('[data-editor-workspace-column]')
            .evaluate((e) => e.getBoundingClientRect().width),
        )
        .toBeGreaterThanOrEqual(300);
      await expect
        .poll(() =>
          page.locator('[data-editor-workspace]').evaluate((e) => e.scrollWidth - e.clientWidth),
        )
        .toBeLessThanOrEqual(1);
      if (target < 1189) await expect(info).toBeHidden();
    }
    await page.screenshot({ path: test.info().outputPath('open-information-during-drag.png') });
  } finally {
    await page.mouse.up();
  }
  await expect(workspace).not.toHaveAttribute('data-dragging');
  await settleFrames(page);
  await page.screenshot({ path: test.info().outputPath('open-information-after-drag.png') });
  await expect(info).toBeHidden();
  await expect
    .poll(() => card.evaluate((e) => e.getBoundingClientRect().width))
    .toBeGreaterThanOrEqual(749);
  await expect
    .poll(() => card.evaluate((e) => e.getBoundingClientRect().width))
    .toBeLessThanOrEqual(751);
  await expect
    .poll(() =>
      page
        .locator('[data-editor-workspace-column]')
        .evaluate((e) => e.getBoundingClientRect().width),
    )
    .toBeGreaterThanOrEqual(300);
  await expect
    .poll(() =>
      page.locator('[data-editor-workspace]').evaluate((e) => e.scrollWidth - e.clientWidth),
    )
    .toBeLessThanOrEqual(1);
  const toggle = page.locator('[data-doc-panel-toggle]');
  await expect(toggle).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('ok-doc-panel-width-v1'))).toBe('600');
  expect(
    await toggle.evaluate((e) => {
      const r = e.getBoundingClientRect();
      return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }),
  ).toBe(true);
  expect(resizeErrors).toEqual([]);
});
