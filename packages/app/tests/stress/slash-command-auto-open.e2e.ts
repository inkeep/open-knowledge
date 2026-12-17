import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DocumentContentSchema } from '@inkeep/openknowledge-core/schemas/api';
import type { Page, TestInfo } from '@playwright/test';
import {
  assetSrcPattern,
  test as base,
  createPngBuffer,
  documentContentUrl,
  expect,
  focusEditor,
  settleFrames,
  waitForActiveProviderSynced,
  waitForSlashMenuFirstOption,
} from './_helpers';

const test = base.extend<{ suggestionDocument: string }>({
  suggestionDocument: async ({ api, workerServer }, use) => {
    const documentPath = `placeholder-close-${randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: '' }]);
    const assetDir = mkdtempSync(join(workerServer.contentDir, `${documentPath}-assets-`));
    try {
      writeFileSync(join(assetDir, 'test.png'), createPngBuffer(documentPath));
      await use(documentPath);
    } finally {
      rmSync(assetDir, { recursive: true, force: true });
    }
  },
});

async function closeSrcSuggestions(page: Page, testInfo: TestInfo, finishExit: boolean) {
  const srcInput = page.locator('[data-prop-panel] input#prop-src');
  const listbox = page.getByRole('listbox', { name: 'Asset suggestions', includeHidden: true });
  await expect(listbox).toBeVisible();
  await expect(srcInput).toHaveAttribute('aria-expanded', 'true');
  const popup = page.locator('[data-slot="popover-content"]').filter({ has: listbox });
  await expect(popup).toHaveCount(1);
  await popup.evaluate((element) => element.setAttribute('data-test-held-src-exit', ''));
  const heldPopup = page.locator('[data-test-held-src-exit]');
  const hold = await page.addStyleTag({
    content:
      '[data-test-held-src-exit]:is([data-state="closed"], [data-closed]) { animation-play-state: paused !important; }',
  });
  await srcInput.press('Tab');
  await expect(srcInput).toHaveAttribute('aria-expanded', 'false');
  const readExitState = () =>
    heldPopup.evaluateAll((elements) =>
      elements.map((element) => ({
        state: element.hasAttribute('data-closed') ? 'closed' : element.getAttribute('data-state'),
        animation: getComputedStyle(element).animationName,
        playState: getComputedStyle(element).animationPlayState,
      })),
    );
  await expect
    .poll(async () => {
      const elements = await readExitState();
      return (
        elements.length === 1 &&
        elements.every(
          (element) =>
            element.state === 'closed' &&
            element.animation === 'exit' &&
            element.playState === 'paused',
        )
      );
    })
    .toBe(true);
  const heldExit = await readExitState();
  if (finishExit) {
    await hold.evaluate((element) => {
      element.textContent = '';
    });
    await expect(heldPopup).toHaveCount(0);
  }
  await testInfo.attach('src-suggestion-exit', {
    body: JSON.stringify({ finishExit, heldExit, beforeEscape: await readExitState() }),
    contentType: 'application/json',
  });
}

test('SLASH-AUTOOPEN-IMG: slash-inserting Image auto-opens its PropPanel', async ({
  page,
  api,
}) => {
  const documentPath = `slash-autoopen-img-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/image');
  await waitForSlashMenuFirstOption(page, 'image');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-prop-panel]')).toBeVisible();
});

test('SLASH-AUTOOPEN-VIDEO: slash-inserting Video auto-opens its PropPanel', async ({
  page,
  api,
}) => {
  const documentPath = `slash-autoopen-video-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/video');
  await waitForSlashMenuFirstOption(page, 'video');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-prop-panel]')).toBeVisible();
});

test('SLASH-AUTOOPEN-CALLOUT: slash-inserting Callout auto-opens its PropPanel', async ({
  page,
  api,
}) => {
  const documentPath = `slash-autoopen-callout-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/callout');
  await waitForSlashMenuFirstOption(page, 'callout');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-prop-panel]')).toBeVisible();
});

test('SLASH-AUTOOPEN-IMG-MULTI: slash-inserting Image with a prior Image auto-opens the NEW one', async ({
  page,
  api,
}) => {
  const documentPath = `slash-autoopen-img-multi-${Math.random().toString(36).slice(2, 10)}`;
  await api.seedDocs([{ name: documentPath, markdown: '<img src="prior-marker.png" />\n\n\n' }]);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);

  await expect(page.locator('[data-jsx-component]')).toHaveCount(1);

  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    editor.chain().focus().setTextSelection(editor.state.doc.content.size).run();
  });
  await focusEditor(page);
  await expect
    .poll(() =>
      page.evaluate(() => {
        interface WindowEditor {
          state: {
            doc: { childCount: number };
            selection: { $from: { depth: number; index: (depth: number) => number } };
          };
        }
        const ed = (window as unknown as { __activeEditor?: WindowEditor }).__activeEditor;
        if (!ed) return false;
        const { $from } = ed.state.selection;
        return $from.depth >= 1 && $from.index(0) === ed.state.doc.childCount - 1;
      }),
    )
    .toBe(true);

  await page.keyboard.type('/image');
  await waitForSlashMenuFirstOption(page, 'image');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-jsx-component]')).toHaveCount(2);
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          interface PmNode {
            type: { name: string };
            attrs: { componentName?: string; props?: Record<string, unknown> };
          }
          interface WindowEditor {
            state: { doc: { descendants: (cb: (n: PmNode) => boolean | undefined) => void } };
          }
          const ed = (window as unknown as { __activeEditor?: WindowEditor }).__activeEditor;
          if (!ed) return null;
          const srcs: unknown[] = [];
          ed.state.doc.descendants((n) => {
            if (n.type.name === 'jsxComponent' && n.attrs.componentName === 'img') {
              srcs.push(n.attrs.props?.src ?? null);
            }
            return true;
          });
          return srcs;
        }),
      {
        message:
          'the pre-existing image node was destroyed by the slash insert (its src is no longer in the document)',
      },
    )
    .toContain('prior-marker.png');
  await expect(page.locator('[data-prop-panel]')).toBeVisible();

  await expect
    .poll(() =>
      page.evaluate(() => {
        const ed = (window as unknown as { __activeEditor?: { state: { selection: unknown } } })
          .__activeEditor;
        if (!ed) return null;
        const sel = ed.state.selection as {
          node?: { attrs: { componentName?: string; props?: Record<string, unknown> } };
        };
        if (!sel.node) return null;
        return {
          componentName: sel.node.attrs.componentName,
          isPriorImage: sel.node.attrs.props?.src === 'prior-marker.png',
        };
      }),
    )
    .toEqual({ componentName: 'img', isPriorImage: false });
});

test('PLACEHOLDER-RENDERS-FRESH: slash-inserted img shows placeholder + auto-opens panel', async ({
  page,
  api,
}) => {
  const documentPath = `placeholder-renders-fresh-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/image');
  await waitForSlashMenuFirstOption(page, 'image');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-descriptor-placeholder]')).toBeVisible();
  await expect(page.locator('[data-prop-panel]')).toBeVisible();
});

test('PLACEHOLDER-CLICK-OPENS-PANEL: clicking placeholder NodeSelects + reopens PropPanel', async ({
  page,
  api,
}) => {
  const documentPath = `placeholder-click-opens-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/image');
  await waitForSlashMenuFirstOption(page, 'image');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-prop-panel]')).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(page.locator('[data-prop-panel]')).toBeHidden();
  await expect(page.locator('[data-descriptor-placeholder]')).toBeVisible();

  await page.locator('[data-descriptor-placeholder]').click();
  await expect(page.locator('[data-prop-panel]')).toBeVisible();

  await expect
    .poll(() =>
      page.evaluate(() => {
        const ed = (window as unknown as { __activeEditor?: { state: { selection: unknown } } })
          .__activeEditor;
        if (!ed) return null;
        const sel = ed.state.selection as {
          node?: { attrs: { componentName?: string } };
        };
        return sel.node?.attrs.componentName ?? null;
      }),
    )
    .toBe('img');
});

test('PLACEHOLDER-FILL-DISMISSES: filling src dismisses placeholder, real img renders', async ({
  page,
  api,
}) => {
  const documentPath = `placeholder-fill-dismisses-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/image');
  await waitForSlashMenuFirstOption(page, 'image');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-descriptor-placeholder]')).toBeVisible();
  const autofocusedInput = page.locator('[data-prop-autofocus]');
  await expect(autofocusedInput).toBeVisible();

  await autofocusedInput.fill('/test.png');
  await page.keyboard.press('Tab');

  await expect(page.locator('[data-descriptor-placeholder]')).toHaveCount(0);
  await expect(
    page.locator('.jsx-component-wrapper[data-component-type="img"] img'),
  ).toHaveAttribute('src', assetSrcPattern('/test.png'));
});

test('PLACEHOLDER-CONTAINER-EXCLUDED: slash-inserting /callout does NOT show placeholder', async ({
  page,
  api,
}) => {
  const documentPath = `placeholder-container-excluded-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/callout');
  await waitForSlashMenuFirstOption(page, 'callout');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-jsx-component][data-component-type="callout"]')).toBeVisible();
  await expect(page.locator('[data-descriptor-placeholder]')).toHaveCount(0);
});

test('PLACEHOLDER-CHROME-VISIBLE: chrome bar (gear, delete) renders alongside the placeholder pill', async ({
  page,
  api,
}) => {
  const documentPath = `placeholder-chrome-visible-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/image');
  await waitForSlashMenuFirstOption(page, 'image');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-descriptor-placeholder]')).toBeVisible();

  await page.keyboard.press('Escape');

  const wrapper = page.locator('[data-jsx-component]').first();
  await expect(wrapper.locator('.jsx-component-chrome')).toBeAttached();
  await expect(wrapper.locator('button[aria-label*="properties"]')).toBeAttached();
  await expect(wrapper.locator('button[aria-label*="Delete"]')).toBeAttached();
});

test('PLACEHOLDER-DOM-SHAPE: placeholder is a div (not button) and is full-width', async ({
  page,
  api,
}) => {
  const documentPath = `placeholder-dom-shape-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/image');
  await waitForSlashMenuFirstOption(page, 'image');
  await page.keyboard.press('Enter');

  const placeholder = page.locator('[data-descriptor-placeholder]');
  await expect(placeholder).toBeVisible();

  const shape = await placeholder.evaluate((el) => {
    const wrapper = el.closest('[data-jsx-component]');
    return {
      tagName: el.tagName,
      role: el.getAttribute('role'),
      placeholderWidth: el.getBoundingClientRect().width,
      editorWidth: wrapper?.parentElement?.getBoundingClientRect().width ?? 0,
    };
  });

  expect(shape.tagName).toBe('DIV');
  expect(shape.role).toBe('button');
  expect(shape.placeholderWidth).toBeGreaterThanOrEqual(shape.editorWidth - 2);
});

for (const { suffix, finishExit } of [
  { suffix: '', finishExit: false },
  { suffix: ' (settled Src suggestion exit)', finishExit: true },
]) {
  test(`PLACEHOLDER-CLOSE-ADVANCES-CARET: PM selection lands past the image after panel close${suffix}`, async ({
    page,
    suggestionDocument: documentPath,
  }, testInfo) => {
    await page.goto(`/#/${documentPath}.md`);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await waitForActiveProviderSynced(page);
    await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

    await page.keyboard.type('/image');
    await waitForSlashMenuFirstOption(page, 'image');
    await page.keyboard.press('Enter');

    await expect(page.locator('[data-prop-panel]')).toBeVisible();

    const srcInput = page.locator('[data-prop-panel] input#prop-src');
    await srcInput.fill('/test.png');
    await closeSrcSuggestions(page, testInfo, finishExit);

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-prop-panel]')).toBeHidden();

    await expect
      .poll(() =>
        page.evaluate(() => {
          interface PmNode {
            type: { name: string };
            nodeSize: number;
            attrs: { componentName?: string };
          }
          interface WindowEditor {
            state: {
              selection: { from: number };
              doc: PmNode & {
                descendants: (cb: (n: PmNode, p: number) => boolean | undefined) => void;
              };
            };
          }
          const ed = (window as unknown as { __activeEditor?: WindowEditor }).__activeEditor;
          if (!ed) return null;
          let imgPos = -1;
          let imgSize = 0;
          ed.state.doc.descendants((n, p) => {
            if (
              n.type.name === 'jsxComponent' &&
              n.attrs.componentName === 'img' &&
              imgPos === -1
            ) {
              imgPos = p;
              imgSize = n.nodeSize;
            }
            return true;
          });
          return {
            imgFound: imgPos >= 0,
            caretPastImgEnd: imgPos >= 0 && ed.state.selection.from >= imgPos + imgSize,
          };
        }),
      )
      .toEqual({ imgFound: true, caretPastImgEnd: true });
  });

  test(`PLACEHOLDER-CLOSE-RETURNS-DOM-FOCUS: typing after Escape lands keystrokes in the editor${suffix}`, async ({
    page,
    suggestionDocument: documentPath,
  }, testInfo) => {
    await page.goto(`/#/${documentPath}.md`);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await waitForActiveProviderSynced(page);
    await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

    await page.keyboard.type('/image');
    await waitForSlashMenuFirstOption(page, 'image');
    await page.keyboard.press('Enter');

    await expect(page.locator('[data-prop-panel]')).toBeVisible();

    const srcInput = page.locator('[data-prop-panel] input#prop-src');
    await srcInput.fill('/test.png');
    await closeSrcSuggestions(page, testInfo, finishExit);

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-prop-panel]')).toBeHidden();

    await expect
      .poll(() =>
        page.evaluate(() => {
          const ed = (window as unknown as { __activeEditor?: { view: { dom: HTMLElement } } })
            .__activeEditor;
          return ed ? ed.view.dom.contains(document.activeElement) : false;
        }),
      )
      .toBe(true);

    const SENTINEL = 'keep-typing-canary';
    await page.keyboard.type(SENTINEL);

    await expect
      .poll(() =>
        page.evaluate((sentinel) => {
          interface PmNode {
            type: { name: string };
            nodeSize: number;
            attrs: { componentName?: string };
          }
          interface WindowEditor {
            state: {
              doc: PmNode & {
                textContent: string;
                descendants: (cb: (n: PmNode, p: number) => boolean | undefined) => void;
              };
            };
            view: { dom: HTMLElement };
          }
          const ed = (window as unknown as { __activeEditor?: WindowEditor }).__activeEditor;
          if (!ed) return null;
          const focusInEditor = ed.view.dom.contains(document.activeElement);
          const docText = ed.state.doc.textContent;
          let imgPos = -1;
          ed.state.doc.descendants((n, p) => {
            if (
              n.type.name === 'jsxComponent' &&
              n.attrs.componentName === 'img' &&
              imgPos === -1
            ) {
              imgPos = p;
            }
            return true;
          });
          return {
            focusInEditor,
            sentinelInDoc: docText.includes(sentinel),
            imgFound: imgPos >= 0,
          };
        }, SENTINEL),
      )
      .toEqual({ focusInEditor: true, sentinelInDoc: true, imgFound: true });
  });
}

test('CONTAINER-CLOSE-RETURNS-DOM-FOCUS: Escape after inserting a Callout leaves it selected in the focused editor', async ({
  page,
  api,
}) => {
  const documentPath = `container-close-focus-${Math.random().toString(36).slice(2, 10)}`;
  await api.createPage(`${documentPath}.md`);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });

  await page.keyboard.type('/callout');
  await waitForSlashMenuFirstOption(page, 'callout');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-prop-panel]')).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(page.locator('[data-prop-panel]')).toBeHidden();

  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const ed = window.__activeEditor;
          if (!ed) return null;
          const selection = ed.state.selection as {
            node?: { attrs: { componentName?: string } };
          };
          return {
            editorFocused: document.activeElement === ed.view.dom,
            selectedComponent: selection.node?.attrs.componentName ?? null,
          };
        }),
      { message: 'Escape left focus outside the editor, or the new Callout lost its selection' },
    )
    .toEqual({ editorFocused: true, selectedComponent: 'Callout' });

  await page.keyboard.press('ControlOrMeta+z');
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          let callouts = 0;
          window.__activeEditor?.state.doc.descendants((n) => {
            if (n.type.name === 'jsxComponent' && n.attrs.componentName === 'Callout') callouts++;
            return true;
          });
          return callouts;
        }),
      { message: 'Cmd+Z after Escape did not undo the Callout insert' },
    )
    .toBe(0);
  await settleFrames(page);

  const SENTINEL = 'after-undo-canary';
  await page.keyboard.type(SENTINEL);
  await expect
    .poll(() => page.evaluate(() => window.__activeEditor?.state.doc.textContent ?? ''))
    .toContain(SENTINEL);
});

test('PROPERTY-PANEL-NAVIGATION: parking an image document closes its panel without moving focus back', async ({
  page,
  api,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const suffix = randomUUID();
  const imageDoc = `panel-image-${suffix}`;
  const mirrorDoc = `panel-mirror-${suffix}`;
  const sourceDoc = `panel-source-${suffix}`;
  const documents = [
    { name: imageDoc, markdown: '# Image document\n\n<img src="" alt="Image" />\n' },
    {
      name: mirrorDoc,
      markdown: `# Mirror document\n\n<Mirror src="${sourceDoc}" name="plans" />\n`,
    },
    {
      name: sourceDoc,
      markdown: '<MirrorSource name="plans">\n\nPlan details.\n\n</MirrorSource>\n',
    },
  ];
  await api.seedDocs(documents);
  await page.goto(`/#/${imageDoc}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  await expect(editor).toContainText('Image document');
  const imageEditor = await editor.evaluateHandle((element) => element);
  const component = page.locator('[data-jsx-component]').first();
  await component.hover();
  await component.getByRole('button', { name: /properties$/ }).click();
  const imagePanel = page
    .locator('[data-slot="popover-content"]')
    .filter({ hasText: 'Image Properties' });
  await expect(imagePanel).toBeVisible();
  await imagePanel.evaluate((element) => element.setAttribute('data-test-held-panel-exit', ''));
  const heldExitStyle =
    '[data-test-held-panel-exit][data-closed] { animation-play-state: paused !important; }';
  const hold = await page.addStyleTag({ content: heldExitStyle });
  await imagePanel.getByRole('button', { name: 'Done', exact: true }).click();
  const readHeldExit = () =>
    imagePanel.evaluateAll((elements) =>
      elements.map((element) => ({
        state: element.hasAttribute('data-closed') ? 'closed' : element.getAttribute('data-state'),
        animation: getComputedStyle(element).animationName,
        playState: getComputedStyle(element).animationPlayState,
      })),
    );
  await expect
    .poll(async () => {
      const elements = await readHeldExit();
      return (
        elements.length === 1 &&
        elements.every(
          (element) =>
            element.state === 'closed' &&
            element.animation === 'exit' &&
            element.playState === 'paused',
        )
      );
    })
    .toBe(true);
  await testInfo.attach('image-panel-held-exit-control', {
    body: JSON.stringify(await readHeldExit()),
    contentType: 'application/json',
  });
  await hold.evaluate((element) => {
    element.textContent = '';
  });
  await expect(imagePanel).toHaveCount(0);
  await component.hover();
  await component.getByRole('button', { name: /properties$/ }).click();
  await expect(imagePanel).toBeVisible();
  await imagePanel.evaluate((element) => element.setAttribute('data-test-held-panel-exit', ''));
  await hold.evaluate((element, content) => {
    element.textContent = content;
  }, heldExitStyle);

  await page.goto(`/#/${mirrorDoc}.md`);
  await expect(editor).toContainText('Mirror document');
  await expect(imagePanel).toHaveCount(0);
  await expect
    .poll(() => imageEditor.evaluate((element) => element === document.activeElement))
    .toBe(false);
  await component.hover();
  await component.getByRole('button', { name: /properties$/ }).click();
  const panel = page.locator('[data-prop-panel]');
  await expect(panel).toBeVisible();
  const src = panel.getByRole('combobox', { name: 'Src', exact: true });
  await expect(src).toHaveValue(sourceDoc);
  await src.press('Escape');
  await expect(panel).toBeHidden();
  await expect(editor).toBeFocused();

  await page.goto(`/#/${imageDoc}.md`);
  await expect(editor).toContainText('Image document');
  await expect(page.locator('[data-prop-panel]')).toHaveCount(0);
  await component.hover();
  await component.getByRole('button', { name: /properties$/ }).click();
  await expect(page.locator('[data-prop-panel]')).toBeVisible();
});

test('TWO-ESCAPE-SUGGESTION-EXIT: child closes before parent during held suggestion exit', async ({
  page,
  workerServer,
  suggestionDocument: documentPath,
}) => {
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  await page.click('.ProseMirror:not(.composer-prosemirror)', { position: { x: 4, y: 4 } });
  await page.keyboard.type('/image');
  await waitForSlashMenuFirstOption(page, 'image');
  await page.keyboard.press('Enter');

  const panel = page.locator('[data-prop-panel]');
  const input = panel.locator('input#prop-src');
  await expect(panel).toBeVisible();
  await input.fill('/test');
  await expect(input).toHaveAttribute('aria-expanded', 'true');
  await expect(input).toBeFocused();
  const listbox = page.getByRole('listbox', { name: 'Asset suggestions', includeHidden: true });
  await expect(listbox).toBeVisible();
  await input.evaluate((element) => {
    element.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        isComposing: true,
        key: 'Escape',
      }),
    );
  });
  await expect(input).toHaveAttribute('aria-expanded', 'true');
  await expect(panel).toBeVisible();
  const popup = page.locator('[data-slot="popover-content"]').filter({ has: listbox });
  await expect(popup).toHaveCount(1);
  await popup.evaluate((element) => element.setAttribute('data-test-held-two-escape-exit', ''));
  const hold = await page.addStyleTag({
    content:
      '[data-test-held-two-escape-exit]:is([data-state="closed"], [data-closed]) { animation-play-state: paused !important; }',
  });
  try {
    await page.keyboard.press('Escape');
    await expect(input).toHaveAttribute('aria-expanded', 'false');
    await expect(input).toBeFocused();
    await expect(panel).toBeVisible();
    const heldPopup = page.locator('[data-test-held-two-escape-exit]');
    await expect
      .poll(() =>
        heldPopup.evaluate((element) => ({
          connected: element.isConnected,
          state: element.hasAttribute('data-closed')
            ? 'closed'
            : element.getAttribute('data-state'),
          animation: getComputedStyle(element).animationName,
          playState: getComputedStyle(element).animationPlayState,
        })),
      )
      .toEqual({ connected: true, state: 'closed', animation: 'exit', playState: 'paused' });

    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
    await expect(editor).toBeFocused();
    const sentinel = 'TWO_ESCAPE_SENTINEL';
    await page.keyboard.type(sentinel);
    await expect(editor).toContainText(sentinel);
    await expect
      .poll(async () => {
        const response = await page.request.get(
          documentContentUrl(`${documentPath}.md`, workerServer.baseURL),
          { headers: { 'openknowledge-connection-type': 'browser' } },
        );
        expect(response.ok()).toBe(true);
        return DocumentContentSchema.parse(await response.json()).content;
      })
      .toContain(sentinel);
  } finally {
    await hold.evaluate((element) => element.remove());
  }
});
