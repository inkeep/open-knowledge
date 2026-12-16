import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import { FILE_TREE_TAG_NAME, themeToTreeStyles } from '@pierre/trees';
import { FileTree as PierreFileTree, useFileTree, useFileTreeSearch } from '@pierre/trees/react';
import { useRouteContext, useRouter } from '@tanstack/react-router';
import { ExternalLink, SettingsIcon, UsersIcon } from 'lucide-react';
import { useTheme } from 'next-themes';
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { createFileTreeStyle, FILE_TREE_DENSITY_OPTIONS } from '@/components/file-tree-density';
import {
  applyFullNameEndTruncation,
  FILE_TREE_EXT_BADGE_CSS,
} from '@/components/file-tree-extension-badge';
import {
  BRAIN_SHARED_DECORATION_ICON_ID,
  BRAIN_TREE_SPRITE_SHEET,
} from '@/components/file-tree-icon-sprite';
import { FileTreeRowMenu } from '@/components/file-tree-row-menu';
import {
  FILE_TREE_SEARCH_CSS,
  FILE_TREE_SEARCH_EMPTY_ATTR,
  FILE_TREE_SEARCH_FIELD_BLOCK_SIZE,
  keepFileTreeSearchInputLabeled,
  refreshFileTreeSearch,
} from '@/components/file-tree-search';
import {
  FILE_TREE_DECORATION_LANE_CSS,
  FILE_TREE_FOCUS_RING_CSS,
  FILE_TREE_FRACTIONAL_ZOOM_TRUNCATION_GUARD_CSS,
  FILE_TREE_USER_NAME_DIRECTION_CSS,
  stampRowTitles,
} from '@/components/file-tree-shared';
import {
  FILE_TREE_TOUCH_CSS,
  fileTreeRowHeight,
  fileTreeRowMenuComposition,
  noteFileTreePointer,
  openFileTreeRowMenuOnTouch,
} from '@/components/file-tree-touch';
import { DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { useShellSidebar } from '@/components/ui/shell-sidebar';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { switchToBrain } from './brain-switch';
import { brainTreeRows } from './brain-tree-rows';
import {
  answerNewWindowGesture,
  cloudBrainOf,
  isNewWindowGesture,
  openBrainInNewWindow,
} from './new-window-gesture';
import {
  BRAIN_PEOPLE_SECTION,
  canReadSettingsSection,
  memberSettingsAccess,
  SETTINGS_GENERAL_SECTION,
} from './settings-sections';
import { opensFromList, type ShellBrain, type ShellWorkspace } from './shell-lists';

const INERT_ROW_ATTR = 'data-ok-brain-inert';
const ROW_HEIGHT_PX = 32;

const BRAIN_TREE_CSS = `
  ${FILE_TREE_EXT_BADGE_CSS}
  ${FILE_TREE_USER_NAME_DIRECTION_CSS}
  ${FILE_TREE_FRACTIONAL_ZOOM_TRUNCATION_GUARD_CSS}
  ${FILE_TREE_DECORATION_LANE_CSS}
  ${FILE_TREE_FOCUS_RING_CSS}
  ${FILE_TREE_SEARCH_CSS}
  ${FILE_TREE_TOUCH_CSS}
  [data-file-tree-search-container] {
    padding-inline: 3px;
  }
  [data-file-tree-virtualized-scroll='true'] {
    overflow-y: hidden;
    scrollbar-gutter: auto;
  }
  [data-type="item"] {
    scroll-margin-block: 1rem;
  }
  [data-type="context-menu-anchor"] {
    right: auto;
    inset-inline-end: calc(
      var(--trees-item-margin-x) + var(--trees-item-padding-x) - var(--trees-focus-ring-width)
    );
  }
  [data-item-context-menu-button-visibility="when-needed"]:has(
    [data-icon-name="${BRAIN_SHARED_DECORATION_ICON_ID}"]
  ) {
    > [data-item-section="action"] {
      display: none;
    }
    [data-file-tree-virtualized-root="true"]:not([data-is-scrolling])
      &[data-item-has-context-menu-trigger]
      > [data-item-section="decoration"] {
      visibility: hidden;
    }
  }
  [data-item-section="icon"] {
    display: none;
  }
  [data-item-section="content"] * {
    white-space: pre;
  }
  [data-item-section="content"] [data-truncate-content="overflow"],
  [data-item-section="content"] [data-truncate-content="overflow"] * {
    white-space: pre-wrap;
  }
  [data-item-selected="true"] {
    font-weight: 500;
  }
  [data-type="item"][data-item-selected="true"] > [data-item-section="content"] {
    color: var(--foreground);
  }
  [${INERT_ROW_ATTR}] {
    cursor: default;
    color: var(--muted-foreground);
  }
`;

function brainTreeStyle(
  resolvedTheme: string | undefined,
  rowHeight: number,
  height: string,
): CSSProperties {
  return {
    ...createFileTreeStyle(resolvedTheme, rowHeight),
    ...themeToTreeStyles({
      type: resolvedTheme === 'dark' ? 'dark' : 'light',
      colors: {
        'sideBar.background': 'var(--color-desk)',
        'sideBar.foreground': 'var(--color-sidebar-inactive-foreground)',
        'list.activeSelectionBackground': 'var(--color-desk-selected)',
        'list.activeSelectionForeground': 'var(--foreground)',
        'list.hoverBackground': 'var(--color-desk-hover)',
        focusBorder: 'var(--color-primary)',
      },
    }),
    '--trees-padding-inline-override': '0px',
    '--trees-selected-fg': 'var(--foreground)',
    '--ok-brain-tree-height': height,
  } as CSSProperties;
}

interface RowStateLabels {
  readonly settingUp: string;
  readonly setupFailed: string;
  readonly unavailable: string;
  readonly shared: string;
}

function rowState(brain: ShellBrain, labels: RowStateLabels): ShellBrainTreeRowState | null {
  if (brain.availability === 'setting-up') return { text: labels.settingUp };
  if (brain.availability === 'setup-failed') return { text: labels.setupFailed };
  if (brain.availability === 'unavailable') return { text: labels.unavailable };
  return brain.audience === 'team'
    ? { text: labels.shared, icon: BRAIN_SHARED_DECORATION_ICON_ID }
    : null;
}

export interface ShellBrainTreeHandle {
  toggleSearch(open?: boolean): void;
}

export interface ShellBrainTreeRowState {
  readonly text: string;
  readonly icon?: string;
}

export interface ShellBrainTreeRow {
  readonly name: string;
  readonly title?: string;
  readonly state: ShellBrainTreeRowState | null;
  readonly stateKey: string;
  readonly opens: boolean;
  readonly current: boolean;
}

export interface ShellBrainTreeArrival {
  readonly focus: 'stay' | 'files';
  readonly returnFocusTo: HTMLElement | null;
}

export function ShellBrainTree<Row>({
  ref,
  rows,
  view,
  href,
  open,
  marksPick = false,
  menu,
  keepSearchWhileMenuOpen = false,
  brainOf,
  findToggle,
  onSearchOpenChange,
}: {
  ref?: Ref<ShellBrainTreeHandle | null>;
  rows: ReadonlyMap<string, Row>;
  view: (row: Row) => ShellBrainTreeRow;
  href: (row: Row) => string;
  open: (row: Row, arrival: ShellBrainTreeArrival) => void;
  marksPick?: boolean;
  menu?: (row: Row, close: () => void) => ReactNode;
  keepSearchWhileMenuOpen?: boolean;
  brainOf: (row: Row) => BrainIdentity | null;
  findToggle: RefObject<HTMLButtonElement | null>;
  onSearchOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const { resolvedTheme } = useTheme();
  const desktopWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  const host = useRef<HTMLDivElement>(null);
  const entries = [...rows];
  const paths = entries.map(([path]) => path);
  const rowsKey = entries.map(([path, row]) => `${path}\t${view(row).stateKey}`).join('\n');
  const currentPath = entries.find(([, row]) => view(row).current)?.[0] ?? null;

  const { dismissDrawer } = useShellSidebar();
  const latest = { rows, paths, currentPath, view, marksPick, onSearchOpenChange, open: openRow };
  const live = useRef(latest);
  const syncingSelection = useRef(false);
  const pickedWithEnter = useRef(false);

  function openRow(row: Row, focus: 'stay' | 'files') {
    open(row, {
      focus,
      returnFocusTo:
        focus === 'files'
          ? (host.current?.querySelector<HTMLElement>(FILE_TREE_TAG_NAME) ?? null)
          : findToggle.current,
    });
  }

  useEffect(() => {
    live.current = latest;
  });

  const [rowHeight] = useState(() => fileTreeRowHeight(ROW_HEIGHT_PX));
  const { model } = useFileTree({
    paths,
    sort: (left, right) =>
      live.current.paths.indexOf(left.path) - live.current.paths.indexOf(right.path),
    search: true,
    searchBlurBehavior: keepSearchWhileMenuOpen ? 'retain-on-menu' : 'close',
    fileTreeSearchMode: 'hide-non-matches',
    ...FILE_TREE_DENSITY_OPTIONS,
    itemHeight: rowHeight,
    icons: { set: 'complete', spriteSheet: BRAIN_TREE_SPRITE_SHEET },
    unsafeCSS: BRAIN_TREE_CSS,
    composition: menu === undefined ? undefined : fileTreeRowMenuComposition(),
    onSearchChange: (value) => live.current.onSearchOpenChange(value !== null),
    renderRowDecoration: ({ item }) => {
      const row = live.current.rows.get(item.path);
      if (row === undefined) return null;
      const { state } = live.current.view(row);
      if (state === null) return null;
      return state.icon === undefined
        ? { text: state.text }
        : { icon: state.icon, title: state.text };
    },
    onSelectionChange: (selected) => {
      if (syncingSelection.current) return;
      const viaEnter = pickedWithEnter.current;
      pickedWithEnter.current = false;
      const row = selected.length === 1 ? live.current.rows.get(selected[0] ?? '') : undefined;
      if (
        row !== undefined &&
        live.current.view(row).opens &&
        selected[0] !== live.current.currentPath
      ) {
        live.current.open(row, viaEnter ? 'files' : 'stay');
        if (live.current.marksPick) return;
      }
      queueMicrotask(selectCurrent);
    },
  });
  const search = useFileTreeSearch(model);
  const filtering = search.isOpen && search.value.trim() !== '';
  const noMatch = filtering && search.matchingPaths.length === 0;

  function selectCurrent() {
    syncingSelection.current = true;
    for (const path of model.getSelectedPaths())
      if (path !== live.current.currentPath) model.getItem(path)?.deselect();
    if (live.current.currentPath !== null) model.getItem(live.current.currentPath)?.select();
    queueMicrotask(() => {
      syncingSelection.current = false;
    });
  }

  useImperativeHandle(
    ref,
    () => ({
      toggleSearch(open?: boolean) {
        if (open ?? !model.isSearchOpen()) model.openSearch();
        else model.closeSearch();
      },
    }),
    [model],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: rowsKey stands in for the rows each path draws, and the body reads them from the live ref.
  useEffect(() => {
    model.resetPaths(live.current.paths);
    refreshFileTreeSearch(model);
    live.current.currentPath = currentPath;
    selectCurrent();
  }, [model, rowsKey, currentPath]);

  const searchLabel = t`Find a brain`;
  const treeLabel = t`Brains`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: rowsKey re-runs the stamp when a row changes state.
  useEffect(() => {
    const shadow = host.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const stopLabel = keepFileTreeSearchInputLabeled(shadow, searchLabel);
    const titleOf = (path: string) => {
      const row = live.current.rows.get(path);
      return escapeNameForDisplay(
        (row === undefined ? undefined : live.current.view(row).title) ?? path,
      );
    };
    const stamp = () => {
      shadow.querySelector('[role="tree"]')?.setAttribute('aria-label', treeLabel);
      for (const element of shadow.querySelectorAll<HTMLElement>('[data-item-path]')) {
        const path = element.dataset.itemPath ?? '';
        const row = live.current.rows.get(path);
        if (row === undefined) continue;
        applyFullNameEndTruncation(element, escapeNameForDisplay(path));
        const { opens, state } = live.current.view(row);
        element.toggleAttribute(INERT_ROW_ATTR, !opens);
        if (!opens) element.setAttribute('aria-disabled', 'true');
        else element.removeAttribute('aria-disabled');
        if (state === null) element.removeAttribute('aria-description');
        else element.setAttribute('aria-description', state.text);
      }
      stampRowTitles(shadow, titleOf);
    };
    stamp();
    const observer = new MutationObserver(stamp);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-item-path', 'data-item-context-hover'],
    });
    const focusObserver = new MutationObserver((records) => {
      for (const { target } of records)
        if (target instanceof HTMLElement && target.dataset.itemFocused === 'true')
          target.scrollIntoView({ block: 'nearest' });
    });
    focusObserver.observe(shadow, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-item-focused'],
    });
    return () => {
      stopLabel();
      observer.disconnect();
      focusObserver.disconnect();
    };
  }, [searchLabel, treeLabel, rowsKey]);

  const rowAt = (event: { nativeEvent: Event }) => {
    for (const target of event.nativeEvent.composedPath()) {
      if (!(target instanceof HTMLElement) || target.dataset.itemPath === undefined) continue;
      return rows.get(target.dataset.itemPath);
    }
    return undefined;
  };
  const openInNewTab = (event: MouseEvent) => {
    if (!isNewWindowGesture(event)) return;
    const row = rowAt(event);
    if (row === undefined || !view(row).opens) return;
    if (desktopWindow) {
      const brain = brainOf(row);
      answerNewWindowGesture(
        event.nativeEvent,
        brain === null
          ? {
              activate: () => {
                if (!view(row).current) openRow(row, 'stay');
              },
            }
          : { brain },
      );
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    window.open(href(row), '_blank', 'noopener');
  };
  const dismissDrawerOnPick = (row: Row | undefined) => {
    if (row !== undefined && view(row).opens) dismissDrawer();
  };
  const dismissDrawerOnRowPick = (event: MouseEvent) => {
    if (menu !== undefined && openFileTreeRowMenuOnTouch(event)) return;
    openInNewTab(event);
    if (isNewWindowGesture(event)) return;
    const path = event.nativeEvent.composedPath();
    if (
      path.some(
        (target) => target instanceof HTMLElement && target.dataset.type === 'context-menu-trigger',
      )
    )
      return;
    dismissDrawerOnPick(rowAt(event));
  };
  const onKeyDownCapture = (event: KeyboardEvent) => {
    if (!model.isSearchOpen() || isImeCompositionKey(event)) return;
    if (event.key === 'Enter') {
      pickedWithEnter.current = true;
      const fromFindField = event.nativeEvent.composedPath()[0] instanceof HTMLInputElement;
      const focused = model.getFocusedPath();
      const picked = focused === null ? undefined : rows.get(focused);
      setTimeout(() => {
        pickedWithEnter.current = false;
        if (fromFindField) dismissDrawerOnPick(picked);
      }, 0);
    }
    if (event.key === 'Escape') setTimeout(() => findToggle.current?.focus(), 0);
  };
  const nameMenuButton = (event: { nativeEvent: Event }) => {
    if (menu === undefined) return;
    const row = rowAt(event);
    if (row === undefined) return;
    const name = view(row).name;
    host.current
      ?.querySelector(FILE_TREE_TAG_NAME)
      ?.shadowRoot?.querySelector('[data-type="context-menu-trigger"]')
      ?.setAttribute('aria-label', t`More actions for ${name}`);
  };

  const shownRows = filtering ? search.matchingPaths.length : paths.length;
  const rowsHeight = `${shownRows * rowHeight}px`;
  const height = search.isOpen
    ? `calc(${rowsHeight} + ${FILE_TREE_SEARCH_FIELD_BLOCK_SIZE})`
    : rowsHeight;

  return (
    <div ref={host} data-slot="shell-project-tree" className="flex flex-col">
      <PierreFileTree
        model={model}
        className="h-(--ok-brain-tree-height)"
        // oxlint-disable-next-line shadcn/no-inline-styles -- Pierre reads its theme from CSS custom properties on its host. The object holds custom properties only.
        style={brainTreeStyle(resolvedTheme, rowHeight, height)}
        {...{ [FILE_TREE_SEARCH_EMPTY_ATTR]: noMatch ? '' : undefined }}
        onClickCapture={dismissDrawerOnRowPick}
        onAuxClickCapture={openInNewTab}
        onKeyDownCapture={onKeyDownCapture}
        onPointerOverCapture={(event) => {
          noteFileTreePointer(event);
          nameMenuButton(event);
        }}
        onPointerDownCapture={noteFileTreePointer}
        onFocusCapture={nameMenuButton}
        renderContextMenu={
          menu === undefined
            ? undefined
            : (item, context) => {
                const row = rows.get(item.path);
                return row === undefined ? null : menu(row, () => context.close());
              }
        }
      />
      <p role="status" className="px-2 py-1 text-muted-foreground text-sm empty:sr-only empty:p-0">
        {noMatch ? (
          <span>
            <Trans>No brains match</Trans>
          </span>
        ) : null}
      </p>
    </div>
  );
}

export function ShellBrainTreeMenu({
  children,
  close,
}: {
  children: ReactNode;
  close: () => void;
}) {
  return (
    <FileTreeRowMenu onClose={close} className="w-max min-w-44">
      {children}
    </FileTreeRowMenu>
  );
}

export function ShellCloudBrainTree({
  ref,
  workspace,
  brains,
  currentBrainId,
  refreshBrains,
  findToggle,
  onSearchOpenChange,
}: {
  ref?: Ref<ShellBrainTreeHandle | null>;
  workspace: ShellWorkspace;
  brains: readonly ShellBrain[];
  currentBrainId: string | null;
  refreshBrains: () => void;
  findToggle: RefObject<HTMLButtonElement | null>;
  onSearchOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const desktopWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  const labels = {
    settingUp: t`Setting up`,
    setupFailed: t`Couldn't set up`,
    unavailable: t`Unavailable`,
    shared: t`Shared`,
  };

  const openSettings = (brain: ShellBrain, settingsSection: string) => {
    void switchToBrain(router, {
      workspace: workspace.alias,
      brain: brain.alias,
      name: brain.name,
      refreshBrains,
      focus: 'heading',
      settingsSection,
    });
  };
  const canManageAccess =
    workspace.kind === 'team' &&
    canReadSettingsSection(
      BRAIN_PEOPLE_SECTION,
      memberSettingsAccess(workspace),
      brainCapabilities(),
    );
  const brainForNewWindow = (brain: ShellBrain) =>
    desktopWindow && opensFromList(brain) ? cloudBrainOf(brain.brainId) : null;
  const brainHref = (brain: ShellBrain) =>
    router.buildLocation({
      to: '/$workspace/$brain/',
      params: { workspace: workspace.alias, brain: brain.alias },
    }).href;

  return (
    <ShellBrainTree
      ref={ref}
      rows={brainTreeRows(brains)}
      view={(brain) => ({
        name: brain.name,
        state: rowState(brain, labels),
        stateKey: `${brain.availability}\t${brain.audience}`,
        opens: opensFromList(brain),
        current: brain.brainId === currentBrainId,
      })}
      href={brainHref}
      open={(brain, { focus, returnFocusTo }) => {
        void switchToBrain(router, {
          workspace: workspace.alias,
          brain: brain.alias,
          name: brain.name,
          refreshBrains,
          focus,
          returnFocusTo,
        });
      }}
      marksPick
      keepSearchWhileMenuOpen
      brainOf={brainForNewWindow}
      menu={(project, close) => {
        const ready = project.availability === 'ready';
        const brain = brainForNewWindow(project);
        const newTab = !desktopWindow && opensFromList(project);
        if (!ready && brain === null && !newTab) return null;
        return (
          <ShellBrainTreeMenu close={close}>
            {ready ? (
              <DropdownMenuItem
                onClick={() => {
                  close();
                  openSettings(project, SETTINGS_GENERAL_SECTION);
                }}
              >
                <SettingsIcon aria-hidden="true" />
                <Trans>Settings</Trans>
              </DropdownMenuItem>
            ) : null}
            {ready && canManageAccess ? (
              <DropdownMenuItem
                onClick={() => {
                  close();
                  openSettings(project, BRAIN_PEOPLE_SECTION.id);
                }}
              >
                <UsersIcon aria-hidden="true" />
                <Trans>Manage access</Trans>
              </DropdownMenuItem>
            ) : null}
            {brain === null ? null : (
              <DropdownMenuItem
                onClick={() => {
                  close();
                  openBrainInNewWindow(brain);
                }}
              >
                <ExternalLink aria-hidden="true" className="rtl:-scale-x-100" />
                <Trans>Open in New Window</Trans>
              </DropdownMenuItem>
            )}
            {newTab ? (
              <DropdownMenuItem
                onClick={() => {
                  close();
                  window.open(brainHref(project), '_blank', 'noopener');
                }}
              >
                <ExternalLink aria-hidden="true" className="rtl:-scale-x-100" />
                <Trans>Open in new tab</Trans>
              </DropdownMenuItem>
            ) : null}
          </ShellBrainTreeMenu>
        );
      }}
      findToggle={findToggle}
      onSearchOpenChange={onSearchOpenChange}
    />
  );
}
