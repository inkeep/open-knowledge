import type { Locator, Page } from '@playwright/test';
import { expect } from './fixtures.ts';
import { escapeRegExp } from './regexp.ts';
import { testDocumentPath } from './test-document-path.ts';

const TREE_SCROLL = '[data-slot="collapsible-content"] [data-file-tree-virtualized-scroll]';

export async function clickEmptyTreeArea(page: Page): Promise<void> {
  const scroll = page.locator(TREE_SCROLL);
  await expect(scroll).toBeVisible();
  const region = await scroll.evaluate((el) => {
    const scrollRect = el.getBoundingClientRect();
    const lowestRowBottom = Array.from(el.querySelectorAll('[data-item-path]')).reduce(
      (lowest, row) => Math.max(lowest, row.getBoundingClientRect().bottom),
      scrollRect.top,
    );
    return {
      x: scrollRect.left + scrollRect.width / 2,
      top: lowestRowBottom,
      bottom: scrollRect.bottom,
    };
  });
  const slack = region.bottom - region.top;
  if (slack < 4) {
    throw new Error(
      `no empty area below the last row to click (${slack}px) — the tree fills its pane`,
    );
  }
  await page.mouse.click(region.x, (region.top + region.bottom) / 2);
}

function sidebarTreeItem(page: Page, name: string): Locator {
  return page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name, exact: true });
}

function activeEditorTabButton(page: Page, name: string): Locator {
  return page.locator('[data-active-tab="true"]').getByRole('button', { name, exact: true });
}

const CREATE_CONVERGED_TIMEOUT = process.env.CI ? 15_000 : 10_000;

const APP_SHELL_CRASH_LOG = '[AppErrorBoundary]';
const PROBE_TIMEOUT = 2_000;

interface EditorTabStripEntry {
  active: boolean;
  paneId: string | null;
  tabId: string | null;
  labels: string[];
}

interface ProbeFailure {
  probeError: string;
}

async function withProbeTimeout<T>(work: Promise<T>): Promise<T | ProbeFailure> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<ProbeFailure>((resolve) => {
    timer = setTimeout(
      () => resolve({ probeError: `probe did not settle within ${PROBE_TIMEOUT}ms` }),
      PROBE_TIMEOUT,
    );
  });
  try {
    return await Promise.race([work, guard]);
  } catch (error: unknown) {
    return { probeError: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

function editorTabStrip(page: Page): Promise<EditorTabStripEntry[] | ProbeFailure> {
  return withProbeTimeout(
    page.evaluate(() =>
      Array.from(
        document.querySelectorAll('[data-editor-pane-tabs] [data-editor-tab-sortable]'),
      ).map((tab) => ({
        active: tab.getAttribute('data-active-tab') === 'true',
        paneId: tab.getAttribute('data-editor-pane-id'),
        tabId: tab.getAttribute('data-editor-tab-id'),
        labels: Array.from(tab.querySelectorAll('button')).map(
          (button) => button.getAttribute('aria-label') ?? button.textContent?.trim() ?? '',
        ),
      })),
    ),
  );
}

function persistedTabSessions(page: Page): Promise<Record<string, unknown> | ProbeFailure> {
  return withProbeTimeout(
    page.evaluate(() => {
      const out: Record<string, unknown> = {};
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key?.startsWith('ok@') || !key.endsWith(':editor-tabs-v3')) continue;
        const raw = localStorage.getItem(key) ?? '';
        try {
          out[key] = JSON.parse(raw);
        } catch {
          out[key] = raw;
        }
      }
      return out;
    }),
  );
}

interface AppShellCrashLogs {
  total: number;
  matches: string[];
}

function appShellCrashLogs(page: Page): Promise<AppShellCrashLogs | ProbeFailure> {
  return withProbeTimeout(
    page.consoleMessages({ filter: 'all' }).then((messages) => ({
      total: messages.length,
      matches: messages
        .map((message) => message.text())
        .filter((text) => text.includes(APP_SHELL_CRASH_LOG)),
    })),
  );
}

function appShellCrash(page: Page): Promise<string | null | ProbeFailure> {
  return withProbeTimeout(
    page.evaluate(
      () => document.querySelector('[data-slot="app-error-boundary"]')?.textContent?.trim() ?? null,
    ),
  );
}

export async function expectActiveEditorTab(
  page: Page,
  name: string,
  options: { timeout?: number } = {},
): Promise<void> {
  try {
    await expect(activeEditorTabButton(page, name)).toBeVisible({
      timeout: options.timeout ?? CREATE_CONVERGED_TIMEOUT,
    });
  } catch (cause) {
    const strip = await editorTabStrip(page);
    const sessions = await persistedTabSessions(page);
    const crash = await appShellCrash(page);
    const crashLogs = await appShellCrashLogs(page);
    const wrapped = new Error(
      [
        `active editor tab never became "${name}".`,
        `url=${page.url()}`,
        ...(Array.isArray(strip)
          ? [`activeTabCount=${strip.filter((tab) => tab.active).length}`]
          : []),
        `appShellCrash=${JSON.stringify(crash)}`,
        `appShellCrashLogs=${JSON.stringify(crashLogs)}`,
        `strip=${JSON.stringify(strip)}`,
        `persistedTabSessions=${JSON.stringify(sessions)}`,
      ].join(' '),
      { cause },
    );
    if (cause !== null && typeof cause === 'object' && 'matcherResult' in cause) {
      (wrapped as { matcherResult?: unknown }).matcherResult = (
        cause as { matcherResult?: unknown }
      ).matcherResult;
    }
    throw wrapped;
  }
}

export async function createFolderViaSidebar(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  const input = page.getByRole('textbox', { name: /rename New Folder/i });
  await expect(input).toBeVisible({ timeout: CREATE_CONVERGED_TIMEOUT });
  await input.fill(name);
  await input.press('Enter');

  await expect(sidebarTreeItem(page, name)).toBeVisible({ timeout: CREATE_CONVERGED_TIMEOUT });
  await expectActiveEditorTab(page, `${name}/`);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(name)}/$`), {
    timeout: CREATE_CONVERGED_TIMEOUT,
  });
}

export async function createFileViaSidebar(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'New file', exact: true }).click();
  const input = page.getByRole('textbox', { name: /rename Untitled\.md/i });
  await expect(input).toBeVisible({ timeout: CREATE_CONVERGED_TIMEOUT });
  await input.fill(name);
  await input.press('Enter');

  await expect(sidebarTreeItem(page, `${name}.md`)).toBeVisible({
    timeout: CREATE_CONVERGED_TIMEOUT,
  });
  await expectActiveEditorTab(page, `${name}.md`);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(name)}\\.md$`), {
    timeout: CREATE_CONVERGED_TIMEOUT,
  });
}

export async function dragTreeRowToEmptyRootArea(
  page: Page,
  sourcePath: string,
  isFolder: boolean,
): Promise<void> {
  const rowPath = isFolder ? sourcePath : testDocumentPath(sourcePath);
  const setup = await page.evaluate(
    ({ rowPath, isFolder }) => {
      const host = document
        .querySelector('[data-slot="sidebar-container"]')
        ?.querySelector('file-tree-container');
      const shadow = (host as Element & { shadowRoot: ShadowRoot | null })?.shadowRoot;
      if (!shadow) return { ok: false as const, reason: 'no-shadow-root' };

      const rows = Array.from(shadow.querySelectorAll<HTMLElement>('[data-type="item"]'));
      const sourceRow = rows.find((r) => {
        const path = (r.dataset.itemPath ?? '').replace(/\/$/, '');
        const rowIsFolder = r.dataset.itemType === 'folder';
        return rowIsFolder === isFolder && path === rowPath;
      });
      const scroll = shadow.querySelector<HTMLElement>('[data-file-tree-virtualized-scroll]');
      if (!sourceRow || !scroll) {
        return {
          ok: false as const,
          reason: 'missing-elements',
          paths: rows.map((r) => `${r.dataset.itemPath}|${r.dataset.itemType}`),
        };
      }

      const dataTransfer = new DataTransfer();
      const fire = (el: Element, type: string, extra: DragEventInit = {}) =>
        el.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            dataTransfer,
            ...extra,
          }),
        );

      const rect = scroll.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.bottom - 4;
      (window as unknown as { __dndState: unknown }).__dndState = {
        dataTransfer,
        sourceRow,
        scroll,
        x,
        y,
        fire,
      };

      fire(sourceRow, 'dragstart', { clientX: 0, clientY: 0 });
      fire(scroll, 'dragover', { clientX: x, clientY: y });
      return { ok: true as const };
    },
    { rowPath, isFolder },
  );

  expect(setup.ok, `drag setup failed: ${JSON.stringify(setup)}`).toBe(true);

  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const host = document
            .querySelector('[data-slot="sidebar-container"]')
            ?.querySelector('file-tree-container');
          const shadow = (host as Element & { shadowRoot: ShadowRoot | null })?.shadowRoot;
          return !!shadow?.querySelector(
            '[data-file-tree-virtualized-root][data-file-tree-root-drag-target="true"]',
          );
        }),
      { timeout: 5_000 },
    )
    .toBe(true);

  await page.evaluate(() => {
    const state = (
      window as unknown as {
        __dndState: {
          sourceRow: Element;
          scroll: Element;
          x: number;
          y: number;
          fire: (el: Element, type: string, extra?: DragEventInit) => void;
        };
      }
    ).__dndState;
    state.fire(state.scroll, 'drop', { clientX: state.x, clientY: state.y });
    state.fire(state.sourceRow, 'dragend', { clientX: state.x, clientY: state.y });
  });
}

export interface ExternalDropFile {
  readonly name: string;
  readonly type: string;
  readonly bytes: Buffer;
}

export async function dropExternalFilesOnTreeRow(
  page: Page,
  rowPath: string,
  files: readonly ExternalDropFile[],
): Promise<void> {
  const rowSelector = `[data-item-path="${rowPath}"]`;
  await page.waitForFunction(
    (selector) =>
      document
        .querySelector('[data-slot="sidebar-container"]')
        ?.querySelector('file-tree-container')
        ?.shadowRoot?.querySelector(selector) != null,
    rowSelector,
    { timeout: 15_000 },
  );
  await page.evaluate(
    ({ selector, payload }) => {
      const row = document
        .querySelector('[data-slot="sidebar-container"]')
        ?.querySelector('file-tree-container')
        ?.shadowRoot?.querySelector<HTMLElement>(selector);
      if (!row) throw new Error(`no tree row matches ${selector}`);
      const dataTransfer = new DataTransfer();
      for (const file of payload) {
        dataTransfer.items.add(
          new File([new Uint8Array(file.bytes)], file.name, { type: file.type }),
        );
      }
      const rect = row.getBoundingClientRect();
      const init: DragEventInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };
      row.dispatchEvent(new DragEvent('dragover', init));
      row.dispatchEvent(new DragEvent('drop', init));
    },
    {
      selector: rowSelector,
      payload: files.map((file) => ({ name: file.name, type: file.type, bytes: [...file.bytes] })),
    },
  );
}
