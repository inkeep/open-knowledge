/**
 * Editor mount stability across viewport resize: the right doc-panel is a stable sibling of the
 * editor in one `ResizablePanelGroup` (precedent #activity-suspense-use-promise(warm-activity-cold-suspense)), so crossing the 1024px threshold
 * collapses the panel's flex size and must never unmount the editor subtree.
 */

import type { Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const WIDE_VIEWPORT = { width: 1300, height: 800 } as const;
const NARROW_VIEWPORT = { width: 800, height: 800 } as const;

const DOC_BODY = `# Aang Test Heading

This is the test body for the editor-area-viewport-resize regression test. It must
contain enough text to verify TipTap's ProseMirror DOM is fully rendered after each
viewport cycle. The bug under test loses this body content while preserving the
Properties panel.

Paragraph two with [[a wikilink]] and **bold** text and an _emphasized_ phrase.

## Second heading

Final paragraph.`;

const DOC_BODY_TEXT_MARKERS = [
  'Aang Test Heading',
  'Second heading',
  'editor-area-viewport-resize regression test',
] as const;

function frontmatterDoc(name: string): string {
  return `---
title: "${name} title"
description: "Test description"
born: 12 BG
tags:
  - characters
  - air-nomads
  - famous
---

${DOC_BODY}`;
}

async function waitForEditorReady(page: Page) {
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)', {
    state: 'attached',
    timeout: 15_000,
  });
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toBeVisible({
    timeout: 10_000,
  });
}

async function assertBodyEditorRendersContent(page: Page) {
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await expect(editor).toBeVisible({ timeout: 10_000 });

  const editorText = (await editor.textContent()) ?? '';
  for (const marker of DOC_BODY_TEXT_MARKERS) {
    expect(editorText, `expected body editor to contain "${marker}"`).toContain(marker);
  }
}

async function assertPropertyPanelRenders(page: Page, expectedTitle: string) {
  await expect(page.getByText('Properties').first()).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(expectedTitle).first()).toBeVisible({ timeout: 10_000 });
}

async function waitForDocPanel(page: Page, expected: 'open' | 'collapsed') {
  const want = expected === 'open' ? 'true' : 'false';
  await expect
    .poll(() => page.locator('[data-doc-panel-toggle]').getAttribute('aria-expanded'), {
      timeout: 5_000,
    })
    .toBe(want);
}

async function portalTargetGeneration(page: Page, documentPath: string): Promise<string> {
  return page.evaluate((dn) => {
    const el = document.querySelector(`[data-ok-editor-portal="${dn}.md"]`);
    if (!el) return 'absent';
    const probeKey = '__okEditorPortalGenProbe';
    const w = window as unknown as Record<string, unknown>;
    let wm = w[probeKey] as WeakMap<Element, string> | undefined;
    if (!wm) {
      wm = new WeakMap<Element, string>();
      w[probeKey] = wm;
    }
    let tag = wm.get(el);
    if (!tag) {
      tag = `gen-${Math.random().toString(36).slice(2, 10)}`;
      wm.set(el, tag);
    }
    return tag;
  }, documentPath);
}

test.describe('editor-area viewport resize — editor mount stability', () => {
  test('single collapse+expand cycle across 1024px preserves body editor', async ({
    page,
    api,
  }) => {
    const documentPath = `viewport-resize-single-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: frontmatterDoc(documentPath) }]);
    await page.setViewportSize(WIDE_VIEWPORT);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await waitForEditorReady(page);
    await waitForDocPanel(page, 'open');
    await assertBodyEditorRendersContent(page);
    await assertPropertyPanelRenders(page, `${documentPath} title`);

    await page.setViewportSize(NARROW_VIEWPORT);
    await waitForDocPanel(page, 'collapsed');
    await page.setViewportSize(WIDE_VIEWPORT);
    await waitForDocPanel(page, 'open');

    await waitForEditorReady(page);
    await assertBodyEditorRendersContent(page);
    await assertPropertyPanelRenders(page, `${documentPath} title`);
  });

  test('viewport flip across 1024px does not unmount the editor subtree (structural)', async ({
    page,
    api,
  }) => {
    const documentPath = `viewport-resize-structural-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: frontmatterDoc(documentPath) }]);
    await page.setViewportSize(WIDE_VIEWPORT);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await waitForEditorReady(page);
    await waitForDocPanel(page, 'open');

    const genBefore = await portalTargetGeneration(page, documentPath);
    expect(genBefore).not.toBe('absent');

    expect(await portalTargetGeneration(page, documentPath)).toBe(genBefore);

    await page.setViewportSize(NARROW_VIEWPORT);
    await waitForDocPanel(page, 'collapsed');
    await page.setViewportSize(WIDE_VIEWPORT);
    await waitForDocPanel(page, 'open');
    await waitForEditorReady(page);

    const genAfterCycle1 = await portalTargetGeneration(page, documentPath);
    expect(
      genAfterCycle1,
      'portal target DOM identity must be stable across the doc-panel collapse/expand — a new generation means the editor subtree remounted, violating precedent #activity-suspense-use-promise(warm-activity-cold-suspense)',
    ).toBe(genBefore);

    await page.setViewportSize(NARROW_VIEWPORT);
    await waitForDocPanel(page, 'collapsed');
    await page.setViewportSize(WIDE_VIEWPORT);
    await waitForDocPanel(page, 'open');
    await waitForEditorReady(page);

    const genAfterCycle2 = await portalTargetGeneration(page, documentPath);
    expect(
      genAfterCycle2,
      'portal target DOM identity must remain stable across two collapse/expand cycles — any change means the editor subtree was unmounted at least once',
    ).toBe(genBefore);
  });

  test('five collapse+expand cycles across 1024px preserve body editor', async ({ page, api }) => {
    const documentPath = `viewport-resize-multi-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: frontmatterDoc(documentPath) }]);
    await page.setViewportSize(WIDE_VIEWPORT);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await waitForEditorReady(page);
    await waitForDocPanel(page, 'open');
    await assertBodyEditorRendersContent(page);

    const genBefore = await portalTargetGeneration(page, documentPath);
    expect(genBefore).not.toBe('absent');

    for (let i = 0; i < 5; i++) {
      await page.setViewportSize(NARROW_VIEWPORT);
      await waitForDocPanel(page, 'collapsed');
      await page.setViewportSize(WIDE_VIEWPORT);
      await waitForDocPanel(page, 'open');
    }

    await waitForEditorReady(page);
    await assertBodyEditorRendersContent(page);
    await assertPropertyPanelRenders(page, `${documentPath} title`);

    expect(
      await portalTargetGeneration(page, documentPath),
      'portal target DOM identity must be stable across five collapse/expand cycles',
    ).toBe(genBefore);
  });

  test('focus inside the doc-panel moves to the toggle when the panel collapses on resize (FR-9)', async ({
    page,
    api,
  }) => {
    const documentPath = `viewport-resize-fr9-${test.info().workerIndex}`;
    await api.seedDocs([{ name: documentPath, markdown: frontmatterDoc(documentPath) }]);
    await page.setViewportSize(WIDE_VIEWPORT);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await waitForEditorReady(page);
    await waitForDocPanel(page, 'open');

    const focusedInside = await page.evaluate(() => {
      const panel = document.getElementById('doc-panel');
      const focusable = panel?.querySelector<HTMLElement>('[role="tab"], button');
      focusable?.focus();
      return panel ? panel.contains(document.activeElement) : false;
    });
    expect(focusedInside, 'precondition: focus is inside the doc-panel').toBe(true);

    await page.setViewportSize(NARROW_VIEWPORT);
    await waitForDocPanel(page, 'collapsed');

    const focusOnToggle = await page.evaluate(
      () => document.activeElement?.closest('[data-doc-panel-toggle]') != null,
    );
    expect(
      focusOnToggle,
      'on collapse, focus must move to the doc-panel toggle (never orphaned inside the collapsed panel)',
    ).toBe(true);
  });
});

test.describe('pane wrapper fill contract', () => {
  test('empty-state root fills the pane wrapper', async ({ page }) => {
    await page.setViewportSize(WIDE_VIEWPORT);
    await page.goto('/');
    await expect(page.getByTestId('create-view')).toBeVisible();

    const panes = await page.evaluate(() =>
      [...document.querySelectorAll('section[data-editor-pane-id]')].flatMap((pane) => {
        const wrapper = pane.firstElementChild;
        const root = wrapper?.firstElementChild;
        if (!wrapper || !root) return [];
        return [
          {
            paneId: pane.getAttribute('data-editor-pane-id') ?? '',
            wrapperHeight: Math.round(wrapper.getBoundingClientRect().height),
            rootHeight: Math.round(root.getBoundingClientRect().height),
          },
        ];
      }),
    );

    expect(panes.length).toBeGreaterThan(0);
    for (const pane of panes) {
      expect(pane.wrapperHeight).toBeGreaterThan(0);
      expect(
        pane.rootHeight,
        `pane ${pane.paneId}: empty-state root must fill its wrapper (the wrapper must establish a flex column)`,
      ).toBe(pane.wrapperHeight);
    }
  });
});
