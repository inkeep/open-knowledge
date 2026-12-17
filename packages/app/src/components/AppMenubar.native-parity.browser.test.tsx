import { COMMAND_IDENTITIES, MENU_LABELS, NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core';
import type {
  NoteWindowEntryPoint,
  OkMenuUiDispatchRequest,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { __resetViewMenuStateForTests, setViewMenuState } from '@/lib/view-menu-state-store';
import type {
  NativeMenu,
  NativeMenuEntry,
  NativeMenuWindowState,
} from '../../../desktop/src/main/native-menu-window-state.test-helper.ts';
import {
  ACTIVE_TARGET_CASES,
  AGENT_PANEL_CASES,
  AVAILABILITY_CASES,
  brainWindow,
  type Platform,
  rendererSnapshot,
} from '../../tests/foundation/native-menu-window.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { AppMenubar } from './AppMenubar';

const PLATFORMS: readonly Platform[] = ['linux', 'win32'];

interface FollowUp {
  readonly menu: string;
  readonly item: string;
  readonly reason: string;
}

const FOLLOW_UPS: readonly FollowUp[] = [];

const TERMINAL_REQUESTS: Record<string, unknown> = {
  'new-terminal': { kind: 'menu-action', action: 'new-terminal' },
  'new-terminal-window': { kind: 'command', command: 'new-terminal-window' },
  'move-terminal': { kind: 'menu-action', action: 'move-terminal' },
  'kill-terminal': { kind: 'menu-action', action: 'kill-terminal' },
};

function installBridge(window: NativeMenuWindowState) {
  setViewMenuState({ ...window.viewMenuState, hiddenFilesOffered: true });
  const snapshot = rendererSnapshot(window);
  const dispatch = vi.fn((request: OkMenuUiDispatchRequest) =>
    Promise.resolve(request.kind === 'query' ? snapshot : undefined),
  );
  const openFile = vi.fn(() => Promise.resolve());
  const openNoteWindow = vi.fn((_documentPath: string, _entryPoint: NoteWindowEntryPoint) =>
    Promise.resolve({ ok: true as const }),
  );
  Object.defineProperty(globalThis.window, 'okDesktop', {
    configurable: true,
    value: {
      platform: window.platform,
      windowKind: window.windowKind,
      config: { ptyAvailable: window.terminalCapable, mcpLauncher: window.mcpLauncher },
      menu: { dispatch },
      terminal: {},
      project: { openFile },
      noteWindow: { open: openNoteWindow },
    },
  });
  return { dispatch, openFile, openNoteWindow };
}

type FakeBridge = ReturnType<typeof installBridge>;

const AGENT_PANEL_LABELS: readonly string[] = [
  MENU_LABELS.agentPanelShow,
  MENU_LABELS.agentPanelHide,
  MENU_LABELS.agentPanelAskSelection,
];

interface RenderedItem {
  readonly label: string;
  readonly role: string | null;
  readonly enabled: boolean;
  readonly element: HTMLElement;
  readonly submenu: boolean;
}

const ITEM_SELECTOR = '[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]';

function itemLabel(item: Element): string {
  const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
  let text = '';
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const excluded = node.parentElement?.closest(
      '[data-slot="menubar-shortcut"],[aria-hidden="true"]',
    );
    if (excluded != null && item.contains(excluded)) continue;
    text += node.textContent ?? '';
  }
  return text.trim();
}

function readItems(content: Element): RenderedItem[] {
  return Array.from(content.querySelectorAll<HTMLElement>(ITEM_SELECTOR)).map((element) => ({
    label: itemLabel(element),
    role: element.getAttribute('role'),
    enabled: element.getAttribute('aria-disabled') !== 'true',
    element,
    submenu: element.getAttribute('data-slot') === 'menubar-sub-trigger',
  }));
}

function menubar(): HTMLElement {
  return screen.getByTestId('app-menubar');
}

function triggerLabels(): string[] {
  return within(menubar())
    .getAllByRole('menuitem')
    .map((trigger) => trigger.textContent ?? '');
}

function contentLabelledBy(slot: string, owner: Element): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-slot="${slot}"][aria-labelledby="${CSS.escape(owner.id)}"]`,
  );
}

async function menusClosed(): Promise<void> {
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="menubar-content"]')).toBeNull();
  });
}

async function closeMenus(): Promise<void> {
  await userEvent.keyboard('{Escape}');
  await menusClosed();
}

async function openMenu(label: string): Promise<HTMLElement> {
  const trigger = within(menubar()).getByRole('menuitem', { name: label });
  await userEvent.click(trigger);
  return vi.waitFor(() => {
    const content = contentLabelledBy('menubar-content', trigger);
    expect(content?.querySelector(ITEM_SELECTOR)).toBeTruthy();
    return content as HTMLElement;
  });
}

async function openSubmenu(subTrigger: HTMLElement): Promise<HTMLElement> {
  await userEvent.click(subTrigger);
  return vi.waitFor(() => {
    const content = contentLabelledBy('menubar-sub-content', subTrigger);
    expect(content?.querySelector(ITEM_SELECTOR)).toBeTruthy();
    return content as HTMLElement;
  });
}

async function renderBarWithSnapshotLanded(window: NativeMenuWindowState): Promise<FakeBridge> {
  const bridge = installBridge(window);
  render(
    <SingleFileModeProvider>
      <AppMenubar />
    </SingleFileModeProvider>,
  );
  const view = await openMenu('View');
  await vi.waitFor(() => {
    expect(
      readItems(view).some((item) => item.label === NATIVE_MENU_LABELS.roleToggleDevTools),
    ).toBe(true);
  });
  await closeMenus();
  return bridge;
}

interface RenderedMenu {
  readonly items: readonly RenderedItem[];
  readonly submenus: ReadonlyMap<string, readonly RenderedItem[]>;
}

async function readRenderedMenu(label: string): Promise<RenderedMenu> {
  const items = readItems(await openMenu(label));
  await closeMenus();
  const submenus = new Map<string, readonly RenderedItem[]>();
  for (const sub of items.filter((item) => item.submenu)) {
    const content = await openMenu(label);
    const subTrigger = readItems(content).find((item) => item.label === sub.label);
    if (subTrigger === undefined) throw new Error(`submenu ${sub.label} vanished`);
    submenus.set(sub.label, readItems(await openSubmenu(subTrigger.element)));
    await closeMenus();
  }
  return { items, submenus };
}

function roleOf(request: OkMenuUiDispatchRequest | undefined): string | null {
  return request?.kind === 'role' ? request.role.toLowerCase() : null;
}

async function missingFromBar(
  platform: Platform,
  native: readonly NativeMenu[],
  dispatch: FakeBridge['dispatch'],
): Promise<string[]> {
  const rendered = new Set(triggerLabels());
  const missing: string[] = [];
  for (const followUp of FOLLOW_UPS) {
    const menu = native.find((candidate) => candidate.label === followUp.menu);
    if (!menu?.items.some((entry) => entry.label === followUp.item)) {
      missing.push(
        `${followUp.menu} > ${followUp.item} is not in the native ${platform} menu: drop its follow-up exemption`,
      );
    }
  }
  for (const menu of native) {
    if (!rendered.has(menu.label)) {
      missing.push(menu.label);
      continue;
    }
    const bar = await readRenderedMenu(menu.label);
    const barLabels = new Set(bar.items.map((item) => item.label));
    const followUps = FOLLOW_UPS.filter((followUp) => followUp.menu === menu.label);
    const unmatchedRoles: NativeMenuEntry[] = [];
    for (const entry of menu.items) {
      const followUp = followUps.find((candidate) => candidate.item === entry.label);
      if (followUp !== undefined) {
        if (barLabels.has(followUp.item)) {
          missing.push(
            `${menu.label} > ${followUp.item} is in the drawn bar: drop its follow-up exemption (${followUp.reason})`,
          );
        }
        continue;
      }
      if (entry.label !== null && barLabels.has(entry.label)) {
        const leaves = bar.submenus.get(entry.label);
        for (const leaf of entry.submenu ?? []) {
          if (leaf.label === null) continue;
          if (!leaves?.some((item) => item.label === leaf.label)) {
            missing.push(`${menu.label} > ${entry.label} > ${leaf.label}`);
          }
        }
        continue;
      }
      if (entry.role !== null) {
        unmatchedRoles.push(entry);
        continue;
      }
      missing.push(`${menu.label} > ${entry.label ?? '(unlabelled)'}`);
      for (const leaf of entry.submenu ?? []) {
        missing.push(`${menu.label} > ${entry.label ?? '(unlabelled)'} > ${leaf.label}`);
      }
    }
    if (unmatchedRoles.length === 0) continue;
    const nativeLabels = new Set(menu.items.map((entry) => entry.label));
    const candidates = bar.items.filter(
      (item) => !item.submenu && item.enabled && !nativeLabels.has(item.label),
    );
    const dispatchedRoles = new Set<string>();
    for (const candidate of candidates) {
      const content = await openMenu(menu.label);
      const target = readItems(content).find((item) => item.label === candidate.label);
      if (target === undefined) throw new Error(`item ${candidate.label} vanished`);
      dispatch.mockClear();
      await userEvent.click(target.element);
      const role = roleOf(dispatch.mock.calls.at(-1)?.[0]);
      if (role !== null) dispatchedRoles.add(role);
      await menusClosed();
    }
    for (const entry of unmatchedRoles) {
      if (entry.role !== null && !dispatchedRoles.has(entry.role.toLowerCase())) {
        missing.push(`${menu.label} > ${entry.label ?? entry.role} (role ${entry.role})`);
      }
    }
  }
  return missing;
}

function terminalCommandIds(): string[] {
  return COMMAND_IDENTITIES.flatMap((cmd) =>
    (cmd.menu ?? [])
      .filter((placement) => placement.section === 'terminal' && placement.platform !== 'mac')
      .map((placement) => ({ id: cmd.id, order: placement.order })),
  )
    .sort((a, b) => a.order - b.order)
    .map((entry) => entry.id);
}

function nativeTerminalMenu(native: readonly NativeMenu[]): NativeMenu {
  const menu = native.find((candidate) => candidate.label === NATIVE_MENU_LABELS.menuTerminal);
  if (menu === undefined) throw new Error('native template has no Terminal menu');
  return menu;
}

function nativeAgentPanelItem(native: readonly NativeMenu[]): NativeMenuEntry {
  const view = native.find((candidate) => candidate.label === NATIVE_MENU_LABELS.menuView);
  const entry = view?.items.find(
    (candidate) => candidate.label !== null && AGENT_PANEL_LABELS.includes(candidate.label),
  );
  if (entry === undefined) throw new Error('native View menu has no Agents item');
  return entry;
}

const COMMAND_ITEMS = {
  openFile: { menu: NATIVE_MENU_LABELS.menuFile, label: `${MENU_LABELS.openFile}…` },
  closeTab: { menu: NATIVE_MENU_LABELS.menuFile, label: MENU_LABELS.closeTab },
  openInNewWindow: { menu: NATIVE_MENU_LABELS.menuWindow, label: MENU_LABELS.openInNewWindow },
} as const;

type CommandItem = keyof typeof COMMAND_ITEMS;

const COMMAND_ITEM_NAMES = [
  'openFile',
  'closeTab',
  'openInNewWindow',
] as const satisfies readonly CommandItem[];

const ACTIVE_DOC = 'notes/today.md';

const COMMAND_ITEM_REQUESTS: Record<CommandItem, unknown> = {
  openFile: { requests: [], openFile: [[]], noteWindow: [] },
  closeTab: {
    requests: [{ kind: 'menu-action', action: 'close-active-tab-or-window' }],
    openFile: [],
    noteWindow: [],
  },
  openInNewWindow: { requests: [], openFile: [], noteWindow: [[ACTIVE_DOC, 'window-menu']] },
};

function nativeCommandItem(native: readonly NativeMenu[], name: CommandItem) {
  const { menu, label } = COMMAND_ITEMS[name];
  const entry = native
    .find((candidate) => candidate.label === menu)
    ?.items.find((candidate) => candidate.label === label);
  return entry && { label: entry.label, enabled: entry.enabled };
}

async function drawnCommandItem(name: CommandItem): Promise<RenderedItem | undefined> {
  const { menu, label } = COMMAND_ITEMS[name];
  return readItems(await openMenu(menu)).find((item) => item.label === label);
}

describe('the drawn menu bar covers the native menu on platforms that draw it', () => {
  afterEach(() => {
    cleanup();
    __resetViewMenuStateForTests();
    Reflect.deleteProperty(window, 'okDesktop');
  });

  test.each(PLATFORMS)(
    'on %s every native menu item is in the drawn bar, apart from the named follow-ups',
    async (platform) => {
      const window = brainWindow(platform);
      const native = await commands.nativeMenuTemplate(window);
      expect(native.length).toBeGreaterThan(0);
      const { dispatch } = await renderBarWithSnapshotLanded(window);

      expect(await missingFromBar(platform, native, dispatch)).toEqual([]);
    },
  );

  test.each(PLATFORMS)('on %s the File menu can reopen a recent file', async (platform) => {
    const window: NativeMenuWindowState = {
      ...brainWindow(platform),
      recentFiles: [{ path: '/tmp/alpha.md', name: 'alpha.md' }],
    };
    const native = await commands.nativeMenuTemplate(window);
    const file = native.find((candidate) => candidate.label === NATIVE_MENU_LABELS.menuFile);
    const recentFiles = file?.items.find((entry) => entry.label === NATIVE_MENU_LABELS.recentFiles);
    expect(recentFiles?.submenu?.map((entry) => entry.label)).toEqual([
      'alpha.md',
      NATIVE_MENU_LABELS.clearMenu,
    ]);

    const { dispatch } = await renderBarWithSnapshotLanded(window);
    const fileMenu = await openMenu(NATIVE_MENU_LABELS.menuFile);
    const recentFilesTrigger = readItems(fileMenu).find(
      (item) => item.label === NATIVE_MENU_LABELS.recentFiles,
    );
    expect(recentFilesTrigger).toBeDefined();
    if (recentFilesTrigger === undefined) return;

    const submenu = await openSubmenu(recentFilesTrigger.element);
    const recentFile = readItems(submenu).find((item) => item.label === 'alpha.md');
    expect(recentFile).toBeDefined();
    if (recentFile === undefined) return;

    dispatch.mockClear();
    await userEvent.click(recentFile.element);
    expect(dispatch).toHaveBeenCalledWith({
      kind: 'command',
      command: 'open-recent-file',
      path: '/tmp/alpha.md',
    });

    await menusClosed();
    const reopenedFileMenu = await openMenu(NATIVE_MENU_LABELS.menuFile);
    const reopenedRecentFilesTrigger = readItems(reopenedFileMenu).find(
      (item) => item.label === NATIVE_MENU_LABELS.recentFiles,
    );
    expect(reopenedRecentFilesTrigger).toBeDefined();
    if (reopenedRecentFilesTrigger === undefined) return;
    const reopenedSubmenu = await openSubmenu(reopenedRecentFilesTrigger.element);
    const clearMenu = readItems(reopenedSubmenu).find(
      (item) => item.label === NATIVE_MENU_LABELS.clearMenu,
    );
    expect(clearMenu).toBeDefined();
    if (clearMenu === undefined) return;
    dispatch.mockClear();
    await userEvent.click(clearMenu.element);
    expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'clear-recent-files' });
  });

  describe.each(PLATFORMS)(
    'on %s the Terminal menu follows the native availability rules',
    (platform) => {
      test.each(AVAILABILITY_CASES)('%s', async (_name, overrides) => {
        const window = brainWindow(platform, overrides);
        const terminal = nativeTerminalMenu(await commands.nativeMenuTemplate(window));
        const expected = terminal.items.map((entry) => ({
          label: entry.label,
          enabled: entry.enabled,
        }));
        expect(expected).toHaveLength(terminalCommandIds().length);
        await renderBarWithSnapshotLanded(window);

        expect(triggerLabels()).toContain(terminal.label);
        const content = await openMenu(terminal.label);
        expect(readItems(content).map(({ label, enabled }) => ({ label, enabled }))).toEqual(
          expected,
        );
      });
    },
  );

  describe.each(PLATFORMS)('on %s selecting a Terminal item asks for its command', (platform) => {
    test('every Terminal item routes to the command it names', async () => {
      const ids = terminalCommandIds();
      expect([...ids].sort()).toEqual(Object.keys(TERMINAL_REQUESTS).sort());
      const window = brainWindow(platform);
      const terminal = nativeTerminalMenu(await commands.nativeMenuTemplate(window));
      expect(terminal.items).toHaveLength(ids.length);
      const { dispatch } = await renderBarWithSnapshotLanded(window);
      expect(triggerLabels()).toContain(terminal.label);

      const received: Record<string, unknown> = {};
      for (const [index, id] of ids.entries()) {
        const label = terminal.items[index]?.label;
        const content = await openMenu(terminal.label);
        const item = readItems(content).find((candidate) => candidate.label === label);
        if (item === undefined) {
          received[id] = `no "${label}" item in the drawn Terminal menu`;
          await closeMenus();
          continue;
        }
        dispatch.mockClear();
        await userEvent.click(item.element);
        received[id] = dispatch.mock.calls.find(([request]) => request.kind !== 'query')?.[0];
        await menusClosed();
      }
      expect(received).toEqual(TERMINAL_REQUESTS);
    });
  });

  describe.each(PLATFORMS)('on %s the Agents item follows the native item', (platform) => {
    test.each(AGENT_PANEL_CASES)('%s', async (_name, overrides) => {
      const window = brainWindow(platform, overrides);
      const native = nativeAgentPanelItem(await commands.nativeMenuTemplate(window));
      await renderBarWithSnapshotLanded(window);

      const drawn = readItems(await openMenu(NATIVE_MENU_LABELS.menuView)).find((item) =>
        AGENT_PANEL_LABELS.includes(item.label),
      );
      expect(drawn && { label: drawn.label, enabled: drawn.enabled, role: drawn.role }).toEqual({
        label: native.label,
        enabled: native.enabled,
        role: native.checkbox ? 'menuitemcheckbox' : 'menuitem',
      });
    });

    test('selecting the Agents item asks to toggle the panel', async () => {
      const { dispatch } = await renderBarWithSnapshotLanded(brainWindow(platform));
      const item = readItems(await openMenu(NATIVE_MENU_LABELS.menuView)).find((candidate) =>
        AGENT_PANEL_LABELS.includes(candidate.label),
      );
      if (item === undefined) throw new Error('no Agents item in the drawn View menu');
      dispatch.mockClear();
      await userEvent.click(item.element);

      expect(dispatch.mock.calls.find(([request]) => request.kind !== 'query')?.[0]).toEqual({
        kind: 'menu-action',
        action: 'toggle-agent-panel',
      });
    });
  });

  describe.each(PLATFORMS)(
    'on %s the Open file, Close tab and Open in New Window items follow the native items',
    (platform) => {
      test.each(ACTIVE_TARGET_CASES)('%s', async (_name, overrides) => {
        const window = brainWindow(platform, overrides);
        const native = await commands.nativeMenuTemplate(window);
        const expected = Object.fromEntries(
          COMMAND_ITEM_NAMES.map((name) => [name, nativeCommandItem(native, name)]),
        );
        expect(Object.values(expected)).not.toContain(undefined);
        await renderBarWithSnapshotLanded(window);

        const drawn: Record<string, unknown> = {};
        for (const name of COMMAND_ITEM_NAMES) {
          const item = await drawnCommandItem(name);
          drawn[name] = item && { label: item.label, enabled: item.enabled };
          await closeMenus();
        }
        expect(drawn).toEqual(expected);
      });

      test('selecting Open file, Close tab or Open in New Window asks for its command', async () => {
        const window = brainWindow(platform);
        expect(window.activeTarget).toEqual({ kind: 'doc', identifier: ACTIVE_DOC });
        const bridge = await renderBarWithSnapshotLanded(window);

        const received: Record<string, unknown> = {};
        for (const name of COMMAND_ITEM_NAMES) {
          const item = await drawnCommandItem(name);
          if (item === undefined) {
            received[name] = `no "${COMMAND_ITEMS[name].label}" item in the drawn bar`;
            await closeMenus();
            continue;
          }
          bridge.dispatch.mockClear();
          bridge.openFile.mockClear();
          bridge.openNoteWindow.mockClear();
          await userEvent.click(item.element);
          await menusClosed();
          received[name] = {
            requests: bridge.dispatch.mock.calls
              .map(([request]) => request)
              .filter((request) => request.kind !== 'query'),
            openFile: bridge.openFile.mock.calls,
            noteWindow: bridge.openNoteWindow.mock.calls,
          };
        }
        expect(received).toEqual(COMMAND_ITEM_REQUESTS);
      });
    },
  );
});
