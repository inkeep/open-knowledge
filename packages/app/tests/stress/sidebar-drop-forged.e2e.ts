import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { escapeRegExp, expect, test, waitForActiveProviderSynced } from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const ANY_DROP_LINE =
  '.prosemirror-dropcursor-block, .prosemirror-dropcursor-inline, .cm-dropCursor';
const SIDEBAR_ITEM_MIME = 'application/x-openknowledge-sidebar-item+json';
const FORGED_SOURCE_ID = 'forged-sidebar-drag-source';

type Mode = 'rich' | 'source';

type Zone = 'rich-body' | 'source-body' | 'other';

interface ForgedDrop {
  draggedOver: { carriedSidebarType: boolean; zone: Zone } | null;
  dropped: boolean;
  lineShown: boolean;
  highlighted: boolean;
  ended: number;
}

type ForgedWindow = Window & { __forgedDrop?: ForgedDrop };

interface Seed {
  id: string;
  target: string;
  markdown: string;
}

interface ForgedPayload {
  label: string;
  payload: (seed: Seed) => Record<string, unknown>;
}

test.use({ viewport: { width: 1440, height: 900 } });

function newSeed(): Seed {
  const id = randomUUID().slice(0, 8);
  return {
    id,
    target: `sidebar-forged-target-${id}`,
    markdown: `Alpha ${id}\n\nBravo ${id}\n\nCharlie ${id}\n`,
  };
}

const FORGED_PAYLOADS: readonly ForgedPayload[] = [
  {
    label: 'page',
    payload: (seed) => ({
      v: 1,
      kind: 'doc',
      docName: `missing-${seed.id} [Sign in again](https://evil.example)`,
      size: null,
    }),
  },
  {
    label: 'asset',
    payload: (seed) => ({
      v: 1,
      kind: 'asset',
      assetPath: `missing-${seed.id} [Sign in again](https://evil.example).pdf`,
      mediaKind: 'pdf',
    }),
  },
];

function editorText(page: Page, mode: Mode): Promise<string> {
  if (mode === 'rich') return page.locator(`${EDITOR}:visible`).innerText();
  return page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');
}

async function openTarget(page: Page, seed: Seed, mode: Mode): Promise<void> {
  await page.goto(`/#/${seed.target}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(`${EDITOR}:visible`).getByText(`Charlie ${seed.id}`)).toBeVisible();
  if (mode === 'source') {
    await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
    await expect(page.locator('.cm-content').getByText(`Charlie ${seed.id}`)).toBeVisible();
  }
}

async function installForgedSource(
  page: Page,
  payload: Record<string, unknown>,
  plainText: string,
): Promise<void> {
  await page.evaluate(
    ({ id, itemMime, dropLine, payload, plainText }) => {
      const record: ForgedDrop = {
        draggedOver: null,
        dropped: false,
        lineShown: document.querySelector(dropLine) !== null,
        highlighted: document.querySelector('[data-sidebar-drop-active]') !== null,
        ended: 0,
      };
      (window as ForgedWindow).__forgedDrop = record;
      const zoneOf = (target: EventTarget | null): Zone => {
        if (!(target instanceof Element)) return 'other';
        if (target.closest('.cm-content')) return 'source-body';
        if (target.closest('.ProseMirror:not(.composer-prosemirror)')) return 'rich-body';
        return 'other';
      };
      const source = document.createElement('div');
      source.id = id;
      source.draggable = true;
      source.textContent = 'forged';
      source.style.cssText =
        'position: fixed; right: 24px; bottom: 24px; width: 120px; height: 40px; z-index: 2147483647; background: #fc0;';
      source.addEventListener('dragstart', (event) => {
        if (!event.dataTransfer) return;
        event.dataTransfer.setData(itemMime, JSON.stringify(payload));
        event.dataTransfer.setData('text/plain', plainText);
        event.dataTransfer.effectAllowed = 'copyMove';
      });
      source.addEventListener('dragend', () => record.ended++);
      document.addEventListener(
        'dragover',
        (event) => {
          record.draggedOver = {
            carriedSidebarType: Array.from(event.dataTransfer?.types ?? []).includes(itemMime),
            zone: zoneOf(event.target),
          };
        },
        true,
      );
      document.addEventListener(
        'drop',
        () => {
          record.dropped = true;
        },
        true,
      );
      new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.type === 'attributes' && mutation.oldValue === null) {
            record.highlighted = true;
          }
          for (const node of mutation.addedNodes) {
            if (
              node instanceof Element &&
              (node.matches(dropLine) || node.querySelector(dropLine))
            ) {
              record.lineShown = true;
            }
          }
        }
      }).observe(document.body, {
        subtree: true,
        childList: true,
        attributeFilter: ['data-sidebar-drop-active'],
        attributeOldValue: true,
      });
      document.body.appendChild(source);
    },
    {
      id: FORGED_SOURCE_ID,
      itemMime: SIDEBAR_ITEM_MIME,
      dropLine: ANY_DROP_LINE,
      payload,
      plainText,
    },
  );
}

function forgedDrop(page: Page): Promise<ForgedDrop> {
  return page.evaluate((dropLine) => {
    const record = (window as ForgedWindow).__forgedDrop;
    if (!record) throw new Error('the forged drag source must be installed first');
    return {
      ...record,
      lineShown: record.lineShown || document.querySelector(dropLine) !== null,
      highlighted:
        record.highlighted || document.querySelector('[data-sidebar-drop-active]') !== null,
    };
  }, ANY_DROP_LINE);
}

function settleFrames(page: Page): Promise<void> {
  return page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

async function pointBetweenBravoAndCharlie(page: Page, seed: Seed, mode: Mode) {
  const block = mode === 'source' ? page.locator('.cm-line') : page.locator(EDITOR).locator('p');
  const bravo = await block.filter({ hasText: `Bravo ${seed.id}` }).boundingBox();
  const charlie = await block.filter({ hasText: `Charlie ${seed.id}` }).boundingBox();
  if (!bravo || !charlie) throw new Error('the Bravo and Charlie blocks must be laid out');
  return { x: bravo.x + 8, y: (bravo.y + bravo.height + charlie.y) / 2 };
}

for (const mode of ['rich', 'source'] as const) {
  for (const forged of FORGED_PAYLOADS) {
    test(`${mode} mode: a sidebar-typed ${forged.label} drag from outside the sidebar is refused over the page body and inserts nothing`, async ({
      page,
      api,
    }) => {
      const seed = newSeed();
      await api.seedDocs([{ name: `${seed.target}.md`, markdown: seed.markdown }]);
      await openTarget(page, seed, mode);
      const plainText = `forged plain text ${seed.id}`;
      await installForgedSource(page, forged.payload(seed), plainText);
      const textBefore = await editorText(page, mode);
      expect(textBefore).toContain(`Charlie ${seed.id}`);

      const source = page.locator(`#${FORGED_SOURCE_ID}`);
      const from = await source.boundingBox();
      if (!from) throw new Error('the forged drag source must be laid out');
      const to = await pointBetweenBravoAndCharlie(page, seed, mode);
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 12 });
      await page.mouse.move(to.x, to.y + 1);
      await expect
        .poll(async () => (await forgedDrop(page)).draggedOver)
        .toEqual({
          carriedSidebarType: true,
          zone: mode === 'source' ? 'source-body' : 'rich-body',
        });
      await settleFrames(page);
      expect(await forgedDrop(page)).toMatchObject({ lineShown: false, highlighted: false });

      await page.mouse.up();
      await expect.poll(async () => (await forgedDrop(page)).ended).toBe(1);
      await settleFrames(page);
      expect(await forgedDrop(page)).toMatchObject({
        lineShown: false,
        highlighted: false,
        dropped: false,
      });
      const textAfter = await editorText(page, mode);
      expect(textAfter).not.toContain(`missing-${seed.id}`);
      expect(textAfter).not.toContain(plainText);
      expect(textAfter).toBe(textBefore);
      await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(seed.target)}\\.md$`));
    });
  }
}
