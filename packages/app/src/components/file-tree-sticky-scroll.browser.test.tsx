import { FILE_TREE_TAG_NAME, type FileTree as PierreFileTreeModel } from '@pierre/trees';
import { useFileTree } from '@pierre/trees/react';
import { act, fireEvent, render } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { createFileTreeStyle, FILE_TREE_DENSITY_OPTIONS } from '@/components/file-tree-density';
import {
  __resetRenameInputAffordanceForTesting,
  observeRenameInputAffordance,
} from '@/components/file-tree-rename-chip';
import { buildOkFileTreeOptions } from '@/components/file-tree-shared';
import { OkFileTree } from '@/components/OkFileTree';
import { useControlledTime } from '../../tests/foundation/controlled-time.test-helper';

const ROW_HEIGHT = FILE_TREE_DENSITY_OPTIONS.itemHeight;
const OVERSCAN = 6;
const SETTLED_TIMEOUT_MS = 10_000;
const NESTED_FOLDER = 'nest/level-1/level-2/level-3/';
const STICKY_STACK = ['nest/', 'nest/level-1/', 'nest/level-1/level-2/', NESTED_FOLDER];
const PATHS = [
  ...Array.from({ length: 5 }, (_, index) => `alpha/doc-${index}.md`),
  ...Array.from(
    { length: 60 },
    (_, index) => `${NESTED_FOLDER}doc-${String(index).padStart(2, '0')}.md`,
  ),
];
const LEVEL_2_ROW_INDEX = 8;
const NESTED_DOC_02_ROW_INDEX = 12;
const NESTED_DOC_13_ROW_INDEX = 23;

interface StickyTreeHandle {
  readonly model: PierreFileTreeModel;
  readonly shadow: ShadowRoot;
  readonly scroller: HTMLElement;
}

function StickyTree({
  onModel,
  onRename,
  paneHeight,
  search,
}: {
  onModel: (model: PierreFileTreeModel) => void;
  onRename: () => void;
  paneHeight: string;
  search: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const { model } = useFileTree({
    ...buildOkFileTreeOptions({ paths: PATHS, initialExpansion: 'open', stickyFolders: true }),
    overscan: OVERSCAN,
    renaming: { onRename },
    search,
  });
  useEffect(() => onModel(model), [model, onModel]);
  return (
    <div style={{ width: '18rem', height: paneHeight }}>
      <OkFileTree
        model={model}
        hostRef={hostRef}
        ready={ready}
        className="h-full"
        style={createFileTreeStyle('light')}
      />
    </div>
  );
}

async function mountStickyTree({
  onRename = () => {},
  paneHeight = '24rem',
  search = false,
}: {
  onRename?: () => void;
  paneHeight?: string;
  search?: boolean;
} = {}): Promise<StickyTreeHandle> {
  let model: PierreFileTreeModel | null = null;
  const { container } = render(
    <StickyTree
      onModel={(next) => {
        model = next;
      }}
      onRename={onRename}
      paneHeight={paneHeight}
      search={search}
    />,
  );
  const handle = await vi.waitUntil(
    () => {
      const shadow = container.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
      const scroller = shadow?.querySelector<HTMLElement>('[data-file-tree-virtualized-scroll]');
      if (model === null || shadow == null || scroller == null) return null;
      return flowRows(shadow).length > 0 ? { model, shadow, scroller } : null;
    },
    { timeout: SETTLED_TIMEOUT_MS },
  );
  const stopRenameAffordance = observeRenameInputAffordance(handle.shadow);
  onTestFinished(() => {
    stopRenameAffordance();
    __resetRenameInputAffordanceForTesting();
  });
  return handle;
}

function rowFor(handle: StickyTreeHandle, path: string): Promise<HTMLElement> {
  return vi.waitUntil(
    () => flowRows(handle.shadow).find((candidate) => candidate.dataset.itemPath === path),
    { timeout: SETTLED_TIMEOUT_MS },
  );
}

function focusedRowOffset(handle: StickyTreeHandle): number | null {
  const active = handle.shadow.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  return Math.round(
    active.getBoundingClientRect().top - handle.scroller.getBoundingClientRect().top,
  );
}

function flowRows(shadow: ShadowRoot): HTMLElement[] {
  return [
    ...shadow.querySelectorAll<HTMLElement>(
      '[data-file-tree-virtualized-sticky] [data-type="item"]:not([data-item-parked])',
    ),
  ];
}

function stickyPaths(shadow: ShadowRoot): string[] {
  return [...shadow.querySelectorAll<HTMLElement>('[data-file-tree-sticky-row="true"]')].map(
    (row) => row.dataset.fileTreeStickyPath ?? '',
  );
}

function paneTop(shadow: ShadowRoot): number {
  const overlay = shadow.querySelector('[data-file-tree-sticky-overlay-content]');
  if (overlay === null) throw new Error('the sticky folder overlay is not rendered');
  return overlay.getBoundingClientRect().bottom;
}

function activeRenameInput(shadow: ShadowRoot): HTMLInputElement | null {
  const active = shadow.activeElement;
  return active instanceof HTMLInputElement && active.matches('[data-item-rename-input]')
    ? active
    : null;
}

function liveRenameInputValues(shadow: ShadowRoot): string[] {
  return [...shadow.querySelectorAll<HTMLInputElement>('[data-item-rename-input]')]
    .filter((input) => input.closest('[inert]') === null)
    .map((input) => input.value);
}

function activePath(shadow: ShadowRoot): string | null {
  const active = shadow.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  return active.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath ?? null;
}

function searchInput(shadow: ShadowRoot): HTMLInputElement | null {
  return shadow.querySelector<HTMLInputElement>('[data-file-tree-search-input]');
}

function activeDescendantPath(shadow: ShadowRoot): string | null | undefined {
  const id = searchInput(shadow)?.getAttribute('aria-activedescendant');
  if (id == null) return undefined;
  const target = shadow.getElementById(id);
  return target === null ? null : (target.dataset.itemPath ?? null);
}

async function scrollRowToTop(handle: StickyTreeHandle, rowIndex: number): Promise<void> {
  handle.scroller.scrollTop = rowIndex * ROW_HEIGHT;
  await expect.poll(() => stickyPaths(handle.shadow)).toEqual(STICKY_STACK);
}

async function scrollUnderStickyStack(handle: StickyTreeHandle, rowIndex: number): Promise<void> {
  await scrollRowToTop(handle, rowIndex);
  await expect.poll(() => handle.scroller.scrollTop).toBe(rowIndex * ROW_HEIGHT);
}

async function focusDeepestFolderInPaneFilledBySticky(): Promise<StickyTreeHandle> {
  const handle = await mountStickyTree({
    paneHeight: `${STICKY_STACK.length * ROW_HEIGHT - 8}px`,
  });
  await userEvent.click(await rowFor(handle, 'alpha/doc-0.md'));
  await expect.poll(() => activePath(handle.shadow)).toBe('alpha/doc-0.md');
  const walk = [...[1, 2, 3, 4].map((index) => `alpha/doc-${index}.md`), ...STICKY_STACK];
  for (const path of walk) {
    await userEvent.keyboard('{ArrowDown}');
    await expect.poll(() => activePath(handle.shadow)).toBe(path);
  }

  await expect.poll(() => stickyPaths(handle.shadow)).toEqual(STICKY_STACK);
  expect(flowRows(handle.shadow).filter((row) => !row.inert)).toEqual([]);
  await nextRenderingUpdate();
  expect(activePath(handle.shadow)).toBe(NESTED_FOLDER);
  return handle;
}

function nextRenderingUpdate(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

describe('sticky folder rows over a scrolled tree', () => {
  test('rows above the pane top within overscan stay mounted as inert, hidden mirrors', async () => {
    const handle = await mountStickyTree();
    await scrollUnderStickyStack(handle, LEVEL_2_ROW_INDEX);

    const top = paneTop(handle.shadow);
    const aboveTop = flowRows(handle.shadow).filter(
      (row) => row.getBoundingClientRect().bottom <= top + 0.5,
    );
    expect(aboveTop.map((row) => Math.round(top - row.getBoundingClientRect().top))).toEqual(
      Array.from({ length: OVERSCAN }, (_, index) => (OVERSCAN - index) * ROW_HEIGHT),
    );
    for (const row of aboveTop) {
      expect(row.inert).toBe(true);
      expect(row.getAttribute('aria-hidden')).toBe('true');
      expect(row.id).toBe('');
      expect(row.tabIndex).toBe(-1);
      row.focus();
      expect(handle.shadow.activeElement).not.toBe(row);
    }
    const liveStickyCopies = flowRows(handle.shadow).filter(
      (row) => STICKY_STACK.includes(row.dataset.itemPath ?? '') && !row.inert,
    );
    expect(liveStickyCopies).toEqual([]);
  });

  test('a focused row scrolled under the sticky folders keeps keyboard focus and arrow keys continue from it', async () => {
    const handle = await mountStickyTree();
    const focusedPath = `${NESTED_FOLDER}doc-02.md`;
    await userEvent.click(await rowFor(handle, focusedPath));
    await expect.poll(() => activePath(handle.shadow)).toBe(focusedPath);

    await scrollUnderStickyStack(handle, NESTED_DOC_02_ROW_INDEX);
    await nextRenderingUpdate();
    expect(activePath(handle.shadow)).toBe(focusedPath);

    await userEvent.keyboard('{ArrowDown}');
    await expect.poll(() => activePath(handle.shadow)).toBe(`${NESTED_FOLDER}doc-03.md`);
  });

  test('a focused folder keeps keyboard focus when its sticky stack fills the whole pane', async () => {
    const handle = await focusDeepestFolderInPaneFilledBySticky();

    await userEvent.keyboard('{ArrowUp}');
    await expect.poll(() => activePath(handle.shadow)).toBe('nest/level-1/level-2/');
  });

  test('ArrowDown from the deepest sticky folder moves keyboard focus into its children when the sticky stack fills the whole pane', async () => {
    const handle = await focusDeepestFolderInPaneFilledBySticky();

    await userEvent.keyboard('{ArrowDown}');
    await expect.poll(() => activePath(handle.shadow)).toBe(`${NESTED_FOLDER}doc-00.md`);
    await nextRenderingUpdate();
    expect(activePath(handle.shadow)).toBe(`${NESTED_FOLDER}doc-00.md`);

    await userEvent.keyboard('{ArrowDown}');
    await expect.poll(() => activePath(handle.shadow)).toBe(`${NESTED_FOLDER}doc-01.md`);

    await userEvent.keyboard('{ArrowUp}');
    await expect.poll(() => activePath(handle.shadow)).toBe(`${NESTED_FOLDER}doc-00.md`);
    await userEvent.keyboard('{ArrowUp}');
    await expect.poll(() => activePath(handle.shadow)).toBe(NESTED_FOLDER);
  });

  test('ArrowUp out of a focused sticky folder leaves the destination row visible below the remaining sticky headers', async () => {
    const handle = await mountStickyTree();
    await userEvent.click(await rowFor(handle, 'alpha/doc-4.md'));
    await expect.poll(() => activePath(handle.shadow)).toBe('alpha/doc-4.md');
    await userEvent.keyboard('{ArrowDown}');
    await expect.poll(() => activePath(handle.shadow)).toBe('nest/');

    await scrollUnderStickyStack(handle, LEVEL_2_ROW_INDEX);
    await nextRenderingUpdate();
    expect(activePath(handle.shadow)).toBe('nest/');
    const stackHeight = Math.round(
      paneTop(handle.shadow) - handle.scroller.getBoundingClientRect().top,
    );
    expect(stackHeight).toBe(STICKY_STACK.length * ROW_HEIGHT);

    await userEvent.keyboard('{ArrowUp}');
    await expect.poll(() => activePath(handle.shadow)).toBe('alpha/doc-4.md');
    await expect.poll(() => focusedRowOffset(handle)).toBe(stackHeight - ROW_HEIGHT);
    const focused = handle.shadow.activeElement;
    if (!(focused instanceof HTMLElement)) throw new Error('no focused row');
    expect(focused.getBoundingClientRect().top).toBeGreaterThanOrEqual(paneTop(handle.shadow));
  });

  test('rows that scroll under the sticky folders get fresh mirror elements instead of reusing live row buttons', async () => {
    const handle = await mountStickyTree();
    const crossingPath = `${NESTED_FOLDER}doc-01.md`;
    await rowFor(handle, crossingPath);
    const liveButtons = new Set(flowRows(handle.shadow));

    await scrollUnderStickyStack(handle, LEVEL_2_ROW_INDEX);
    const mirrors = flowRows(handle.shadow).filter((row) => row.inert);
    expect(mirrors.map((row) => row.dataset.itemPath)).toContain(crossingPath);
    expect(mirrors.filter((row) => liveButtons.has(row))).toEqual([]);

    handle.scroller.scrollTop = 0;
    const liveAfter = await vi.waitUntil(
      () =>
        flowRows(handle.shadow).find((row) => row.dataset.itemPath === crossingPath && !row.inert),
      { timeout: SETTLED_TIMEOUT_MS },
    );
    await userEvent.click(await rowFor(handle, `${NESTED_FOLDER}doc-00.md`));
    await userEvent.keyboard('{ArrowDown}');
    await expect.poll(() => handle.shadow.activeElement).toBe(liveAfter);
  });

  test('a row being renamed keeps a focused rename input that takes further typing, uncommitted, after it scrolls under the sticky folders', async () => {
    const onRename = vi.fn(() => {});
    const handle = await mountStickyTree({ onRename });
    const renamingPath = `${NESTED_FOLDER}doc-02.md`;
    act(() => {
      handle.model.startRenaming(renamingPath);
    });
    const input = await vi.waitUntil(() => activeRenameInput(handle.shadow), {
      timeout: SETTLED_TIMEOUT_MS,
    });
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}draft-name');
    expect(input.value).toBe('draft-name');

    await scrollRowToTop(handle, NESTED_DOC_02_ROW_INDEX);
    await nextRenderingUpdate();
    await expect.poll(() => liveRenameInputValues(handle.shadow)).toEqual(['draft-name']);
    await nextRenderingUpdate();

    expect(input.isConnected).toBe(false);
    expect(liveRenameInputValues(handle.shadow)).toEqual(['draft-name']);
    expect(activeRenameInput(handle.shadow)?.value).toBe('draft-name');

    await userEvent.keyboard('-more');
    expect(liveRenameInputValues(handle.shadow)).toEqual(['draft-name-more']);
    expect(onRename).not.toHaveBeenCalled();
  });

  test('a caret moved without typing stays where it was after the renaming row scrolls under the sticky folders', async () => {
    const onRename = vi.fn(() => {});
    const handle = await mountStickyTree({ onRename });
    act(() => {
      handle.model.startRenaming(`${NESTED_FOLDER}doc-02.md`);
    });
    const input = await vi.waitUntil(() => activeRenameInput(handle.shadow), {
      timeout: SETTLED_TIMEOUT_MS,
    });
    await expect.poll(() => [input.selectionStart, input.selectionEnd]).toEqual([0, 6]);
    await userEvent.keyboard('{Home}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}');
    expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);

    await scrollRowToTop(handle, NESTED_DOC_02_ROW_INDEX);
    await nextRenderingUpdate();
    await expect.poll(() => activeRenameInput(handle.shadow)?.value).toBe('doc-02.md');
    await nextRenderingUpdate();
    expect(input.isConnected).toBe(false);

    await userEvent.keyboard('X');
    expect(liveRenameInputValues(handle.shadow)).toEqual(['doc-X02.md']);
    expect(onRename).not.toHaveBeenCalled();
  });

  test('collapsing the folder of a row being renamed commits the draft name and the tree keeps rendering', async () => {
    const onRename = vi.fn(() => {});
    const handle = await mountStickyTree({ onRename });
    act(() => {
      handle.model.startRenaming(`${NESTED_FOLDER}doc-02.md`);
    });
    await vi.waitUntil(() => activeRenameInput(handle.shadow), { timeout: SETTLED_TIMEOUT_MS });
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}draft-name.md');

    act(() => {
      folderHandle(handle, NESTED_FOLDER).collapse();
    });
    await nextRenderingUpdate();

    await expectDraftCommittedAndFolderCollapsed(handle, onRename, NESTED_FOLDER);
  });

  test('collapsing the folder of a row being renamed without an edit keeps the folder open and the rename active', async () => {
    const onRename = vi.fn(() => {});
    const handle = await mountStickyTree({ onRename });
    act(() => {
      handle.model.startRenaming(`${NESTED_FOLDER}doc-02.md`);
    });
    await vi.waitUntil(() => activeRenameInput(handle.shadow), { timeout: SETTLED_TIMEOUT_MS });

    act(() => {
      folderHandle(handle, NESTED_FOLDER).collapse();
    });
    await nextRenderingUpdate();

    expect(onRename).not.toHaveBeenCalled();
    expect(folderHandle(handle, NESTED_FOLDER).isExpanded()).toBe(true);
    await expect.poll(() => activeRenameInput(handle.shadow)?.value).toBe('doc-02.md');
  });

  test('clicking the sticky header of the folder of a row being renamed without an edit keeps the name field on screen', async () => {
    const handle = await mountStickyTree();
    act(() => {
      handle.model.startRenaming(`${NESTED_FOLDER}doc-13.md`);
    });
    await expect.poll(() => activeRenameInput(handle.shadow)?.value).toBe('doc-13.md');
    handle.scroller.scrollTop = 200;
    await expect.poll(() => stickyPaths(handle.shadow)).toContain(NESTED_FOLDER);
    await expect.poll(() => renameFieldOnScreen(handle)).toBe(false);
    expect(activeRenameInput(handle.shadow)?.value).toBe('doc-13.md');

    await clickSettledStickyHeader(handle, NESTED_FOLDER);

    await expect.poll(() => renameFieldOnScreen(handle)).toBe(true);
    expect(folderHandle(handle, NESTED_FOLDER).isExpanded()).toBe(true);
    expect(activeRenameInput(handle.shadow)?.value).toBe('doc-13.md');
  });

  test('shift-clicking the sticky header of the folder of a row being renamed leaves the name field on screen', async () => {
    const handle = await mountStickyTree();
    act(() => {
      handle.model.startRenaming(`${NESTED_FOLDER}doc-13.md`);
    });
    await expect.poll(() => stickyPaths(handle.shadow)).toContain(NESTED_FOLDER);
    await expect.poll(() => renameFieldOnScreen(handle)).toBe(true);

    await userEvent.keyboard('{Shift>}');
    await clickSettledStickyHeader(handle, NESTED_FOLDER);
    await userEvent.keyboard('{/Shift}');
    await nextRenderingUpdate();
    await nextRenderingUpdate();

    expect(activeRenameInput(handle.shadow)?.value).toBe('doc-13.md');
    expect(renameFieldOnScreen(handle)).toBe(true);
  });

  test('a key in the name field of a row partly under the sticky folders brings the whole field below them', async () => {
    const handle = await mountStickyTree();
    act(() => {
      handle.model.startRenaming(`${NESTED_FOLDER}doc-13.md`);
    });
    await expect.poll(() => activeRenameInput(handle.shadow)?.value).toBe('doc-13.md');
    handle.scroller.scrollTop =
      (NESTED_DOC_13_ROW_INDEX - STICKY_STACK.length) * ROW_HEIGHT + ROW_HEIGHT / 2;
    await expect.poll(() => stickyPaths(handle.shadow)).toEqual(STICKY_STACK);
    await expect.poll(() => renameFieldPartlyUnderStickyFolders(handle)).toBe(true);

    await userEvent.keyboard('{End}');

    await expect.poll(() => renameFieldOnScreen(handle)).toBe(true);
    expect(activeRenameInput(handle.shadow)?.value).toBe('doc-13.md');
  });

  test('Escape on a row being renamed after it scrolls out of the rendered rows keeps keyboard focus on that row', async () => {
    const handle = await mountStickyTree();
    const renamingPath = `${NESTED_FOLDER}doc-02.md`;
    act(() => {
      handle.model.startRenaming(renamingPath);
    });
    await vi.waitUntil(() => activeRenameInput(handle.shadow), { timeout: SETTLED_TIMEOUT_MS });
    await scrollOutOfRenderedRows(handle, renamingPath);
    await expect.poll(() => parkedRenameInput(handle)).not.toBeNull();

    await userEvent.keyboard('{Escape}');

    await expect.poll(() => activeRenameInput(handle.shadow)).toBeNull();
    await expect.poll(() => activePath(handle.shadow)).toBe(renamingPath);
    await userEvent.keyboard('{ArrowDown}');
    await expect.poll(() => activePath(handle.shadow)).toBe(`${NESTED_FOLDER}doc-03.md`);
  });

  test('a key that starts an IME composition in a parked name field leaves the field parked until the composition ends', async () => {
    const handle = await mountStickyTree();
    const renamingPath = `${NESTED_FOLDER}doc-02.md`;
    act(() => {
      handle.model.startRenaming(renamingPath);
    });
    await vi.waitUntil(() => activeRenameInput(handle.shadow), { timeout: SETTLED_TIMEOUT_MS });
    await scrollOutOfRenderedRows(handle, renamingPath);
    const parked = await vi.waitUntil(() => parkedRenameInput(handle), {
      timeout: SETTLED_TIMEOUT_MS,
    });

    fireEvent.keyDown(parked, { key: 'Process', keyCode: 229 });
    await nextRenderingUpdate();
    await nextRenderingUpdate();
    expect(activeRenameInput(handle.shadow)).toBe(parked);

    fireEvent.compositionEnd(parked);

    await expect.poll(() => renameFieldOnScreen(handle)).toBe(true);
    expect(activeRenameInput(handle.shadow)?.value).toBe('doc-02.md');
  });

  test('clicking the sticky header of a folder above a row being renamed commits the draft name and the tree keeps rendering', async () => {
    const onRename = vi.fn(() => {});
    const handle = await mountStickyTree({ onRename });
    act(() => {
      handle.model.startRenaming(`${NESTED_FOLDER}doc-02.md`);
    });
    await vi.waitUntil(() => activeRenameInput(handle.shadow), { timeout: SETTLED_TIMEOUT_MS });
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}draft-name.md');
    await scrollRowToTop(handle, NESTED_DOC_02_ROW_INDEX);
    await expect.poll(() => activeRenameInput(handle.shadow)?.value).toBe('draft-name.md');

    const level2 = 'nest/level-1/level-2/';
    await clickSettledStickyHeader(handle, level2);
    await nextRenderingUpdate();

    await expectDraftCommittedAndFolderCollapsed(handle, onRename, level2);
  });
});

async function clickSettledStickyHeader(handle: StickyTreeHandle, folder: string): Promise<void> {
  const root = handle.shadow.querySelector<HTMLElement>('[data-file-tree-virtualized-root]');
  if (root === null) throw new Error('the tree root is not rendered');
  await expect.poll(() => root.hasAttribute('data-is-scrolling')).toBe(false);
  await page
    .elementLocator(handle.scroller)
    .locator(`[data-file-tree-sticky-row="true"][data-file-tree-sticky-path="${folder}"]`)
    .click();
}

function renameFieldOnScreen(handle: StickyTreeHandle): boolean {
  const input = activeRenameInput(handle.shadow);
  if (input === null || input.closest('[data-item-parked]') !== null) return false;
  const field = input.getBoundingClientRect();
  return (
    field.top >= paneTop(handle.shadow) - 1 &&
    field.bottom <= handle.scroller.getBoundingClientRect().bottom + 1
  );
}

function renameFieldPartlyUnderStickyFolders(handle: StickyTreeHandle): boolean {
  const input = activeRenameInput(handle.shadow);
  if (input === null || input.closest('[inert], [data-item-parked]') !== null) return false;
  const field = input.getBoundingClientRect();
  return (
    field.top >= handle.scroller.getBoundingClientRect().top &&
    field.top < paneTop(handle.shadow) - 1 &&
    field.bottom > paneTop(handle.shadow) + 1
  );
}

function parkedRenameInput(handle: StickyTreeHandle): HTMLInputElement | null {
  const input = activeRenameInput(handle.shadow);
  return input?.closest('[data-item-parked]') == null ? null : input;
}

function folderHandle(handle: StickyTreeHandle, path: string) {
  const item = handle.model.getItem(path);
  if (item === null || !('collapse' in item))
    throw new Error(`${path} is not a folder in the tree`);
  return item;
}

async function expectDraftCommittedAndFolderCollapsed(
  handle: StickyTreeHandle,
  onRename: () => void,
  collapsedFolder: string,
): Promise<void> {
  expect(onRename).toHaveBeenCalledExactlyOnceWith({
    sourcePath: `${NESTED_FOLDER}doc-02.md`,
    destinationPath: `${NESTED_FOLDER}draft-name.md`,
    isFolder: false,
  });
  expect(liveRenameInputValues(handle.shadow)).toEqual([]);
  expect(
    folderHandle(handle, collapsedFolder).isExpanded(),
    JSON.stringify({
      expanded: STICKY_STACK.filter((folder) => folderHandle(handle, folder).isExpanded()),
      sticky: stickyPaths(handle.shadow),
      scrollTop: handle.scroller.scrollTop,
    }),
  ).toBe(false);
  await expect
    .poll(
      () =>
        flowRows(handle.shadow).some(
          (row) => row.dataset.itemPath === collapsedFolder && !row.inert,
        ) || stickyPaths(handle.shadow).includes(collapsedFolder),
    )
    .toBe(true);
  await expect
    .poll(() =>
      flowRows(handle.shadow)
        .map((row) => row.dataset.itemPath ?? '')
        .filter((path) => path.startsWith(collapsedFolder) && path !== collapsedFolder),
    )
    .toEqual([]);
}

async function searchToResult(
  handle: StickyTreeHandle,
  resultPath: string,
): Promise<HTMLInputElement> {
  act(() => {
    handle.model.openSearch('doc-');
  });
  const input = await vi.waitUntil(() => searchInput(handle.shadow), {
    timeout: SETTLED_TIMEOUT_MS,
  });
  input.focus();
  for (let step = 0; step < PATHS.length; step += 1) {
    if (activeDescendantPath(handle.shadow) === resultPath) break;
    await userEvent.keyboard('{ArrowDown}');
  }
  await expect.poll(() => activeDescendantPath(handle.shadow)).toBe(resultPath);
  return input;
}

async function scrollOutOfRenderedRows(handle: StickyTreeHandle, path: string): Promise<void> {
  handle.scroller.scrollTop = handle.scroller.scrollHeight;
  await expect
    .poll(() => flowRows(handle.shadow).some((row) => row.dataset.itemPath === path))
    .toBe(false);
  await nextRenderingUpdate();
}

describe('search over sticky folder rows', () => {
  test('the search input names a rendered row as its active descendant while the active result is under the sticky folders', async () => {
    const handle = await mountStickyTree({ search: true });
    const resultPath = `${NESTED_FOLDER}doc-02.md`;
    const input = await searchToResult(handle, resultPath);

    await scrollUnderStickyStack(handle, NESTED_DOC_02_ROW_INDEX);
    await nextRenderingUpdate();

    expect(handle.shadow.activeElement).toBe(input);
    expect(activeDescendantPath(handle.shadow)).toBe(resultPath);
  });

  test('the search input names a rendered row as its active descendant after the active result scrolls out of the rendered rows', async () => {
    const handle = await mountStickyTree({ search: true });
    const resultPath = `${NESTED_FOLDER}doc-02.md`;
    const input = await searchToResult(handle, resultPath);

    await scrollOutOfRenderedRows(handle, resultPath);

    expect(handle.shadow.activeElement).toBe(input);
    expect(activeDescendantPath(handle.shadow)).toBe(resultPath);
  });

  test('Tab from the search input moves focus to the tree scroll container while the active result is scrolled out of the rendered rows', async () => {
    const handle = await mountStickyTree({ search: true });
    const resultPath = `${NESTED_FOLDER}doc-02.md`;
    const input = await searchToResult(handle, resultPath);

    await scrollOutOfRenderedRows(handle, resultPath);
    expect(handle.shadow.activeElement).toBe(input);
    expect(activeDescendantPath(handle.shadow)).toBe(resultPath);

    await userEvent.keyboard('{Tab}');
    await expect.poll(() => handle.shadow.activeElement).toBe(handle.scroller);
    await nextRenderingUpdate();

    expect(handle.shadow.activeElement).toBe(handle.scroller);
  });
});

describe('scroll settling while frames arrive slower than the settle delay', () => {
  test('data-is-scrolling stays set while scroll events keep arriving every 80 ms and clears once they stop', async () => {
    const handle = await mountStickyTree();
    const root = handle.shadow.querySelector<HTMLElement>('[data-file-tree-virtualized-root]');
    if (root === null) throw new Error('the tree root is not rendered');

    const pendingFrames = new Map<number, FrameRequestCallback>();
    let nextFrameHandle = 1;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const frameHandle = nextFrameHandle;
      nextFrameHandle += 1;
      pendingFrames.set(frameHandle, callback);
      return frameHandle;
    });
    vi.stubGlobal('cancelAnimationFrame', (frameHandle: number) => {
      pendingFrames.delete(frameHandle);
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    useControlledTime();
    const renderFrame = (scrolled: boolean) => {
      if (scrolled) handle.scroller.dispatchEvent(new Event('scroll'));
      const dueThisFrame = new Set(pendingFrames.keys());
      for (const frameHandle of dueThisFrame) {
        const callback = pendingFrames.get(frameHandle);
        if (callback === undefined) continue;
        pendingFrames.delete(frameHandle);
        callback(performance.now());
      }
    };

    for (let gap = 1; gap <= 6; gap += 1) {
      renderFrame(true);
      expect(root.hasAttribute('data-is-scrolling')).toBe(true);
      vi.advanceTimersByTime(80);
      expect(root.hasAttribute('data-is-scrolling'), `after 80 ms gap ${gap}`).toBe(true);
    }

    renderFrame(false);
    expect(root.hasAttribute('data-is-scrolling')).toBe(false);
  });
});
