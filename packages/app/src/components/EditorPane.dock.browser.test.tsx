import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import * as Y from 'yjs';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  type DockArrangement,
  dockTerminalPlacement,
  legacyDockArrangement,
  readShownDockArrangement,
  withDockTerminalPlacement,
  writeShownDockArrangement,
} from '@/lib/dock-arrangement-store';
import { requestDockPaneMove } from '@/lib/dock-move-requests';
import {
  bottomTerminalDockTree,
  DEFAULT_CHAT_SHARE,
  type DockNode,
  isDockLeaf,
  moveDockPane,
} from '@/lib/dock-tree';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { __resetPaneVisibilityStoreForTests } from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const provider = { document: new Y.Doc(), on: () => {}, off: () => {} };
let drawnDockTrees: DockNode[] = [];
let changeDrawnDockTree: ((update: (tree: DockNode) => DockNode) => void) | undefined;

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => null };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  const context = () => ({
    activeDocName: 'notes',
    collabUrl: 'ws://test',
    activeProvider: provider,
  });
  return { ...actual, useDocumentContext: context, useOptionalDocumentContext: context };
});
vi.doMock('./EditorArea', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorArea')>();
  return {
    ...actual,
    EditorArea: ({
      dockTree,
      onDockTreeChange,
      editorVisible,
      agentsVisible,
    }: {
      dockTree: DockNode;
      onDockTreeChange: (update: (tree: DockNode) => DockNode) => void;
      editorVisible?: boolean;
      agentsVisible?: boolean;
    }) => {
      drawnDockTrees.push(dockTree);
      changeDrawnDockTree = onDockTreeChange;
      return (
        <div
          data-testid="editor-area"
          data-terminal-placement={dockTerminalPlacement(dockTree)}
          data-editor-visible={String(editorVisible)}
          data-agents-visible={String(agentsVisible)}
        />
      );
    },
  };
});
vi.doMock('./acp/AgentThreadClientBinder', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./acp/AgentThreadClientBinder')>();
  return { ...actual, AgentThreadClientBinder: () => null };
});
vi.doMock('./SessionsHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SessionsHost')>();
  return { ...actual, SessionsHost: () => null };
});

const { EditorPane } = await import('./EditorPane');

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const CLOUD_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_CLOUD_BRAIN = '0195ca00-0000-7000-8000-000000000001';

function desktopWindow(windowKind: 'main' | 'lone-file' = 'main') {
  (window as { okDesktop?: unknown }).okDesktop = {
    windowKind,
    config: { ptyAvailable: true, capabilities: { localFs: true } },
    onMenuAction: () => () => {},
    editor: { notifyViewMenuStateChanged: () => {} },
    menu: { dispatch: async () => ({ terminalCapable: true }) },
    cloud: { onFolderState: () => () => {} },
    terminal: {
      getDockState: async () => ({ terminalVisible: false, agentPanelVisible: false }),
      setDockState: () => {},
      cliInstalledMap: async () => ({ claude: true, codex: false, opencode: false, cursor: false }),
    },
  };
}

function showLocalBrain(id: string): void {
  act(() => switchBrainScope({ brainPath: null }));
  act(() =>
    enterBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(id)) },
      server: 'http://127.0.0.1:4100',
    }),
  );
}

function showCloudBrain(id: string): void {
  act(() => switchBrainScope({ brainPath: null }));
  act(() =>
    enterBrain({
      brain: {
        host: 'cloud',
        account: {
          server: issued(parseCloudServer('https://app.openknowledge.com')),
          accountId: 'usr_1',
        },
        workspaceId: 'wsp_9z8y',
        brainId: issued(parseCloudBrainId(id)),
      },
      name: 'Handbook',
    }),
  );
}

async function renderEditorPane() {
  const view = renderWithI18n(
    <TooltipProvider>
      <EditorPane />
    </TooltipProvider>,
  );
  await act(async () => {});
  return view;
}

const seed = (): DockArrangement =>
  legacyDockArrangement(
    { widthPx: window.innerWidth, heightPx: window.innerHeight },
    { getItem: () => null },
  );
const rightTerminal = (): DockArrangement => withDockTerminalPlacement(seed(), 'right');
const drawnPlacement = () =>
  screen.getByTestId('editor-area').getAttribute('data-terminal-placement');
const storedDockNames = () =>
  Object.keys(localStorage).filter((name) => name.endsWith(':dock-arrangement-v1'));
const moveTerminalRight = (tree: DockNode) => moveDockPane(tree, 'terminal', 'editor', 'end');
const shape = (node: DockNode): unknown =>
  isDockLeaf(node) ? node.pane : { [node.direction]: node.items.map((item) => shape(item.node)) };

beforeEach(() => {
  drawnDockTrees = [];
  changeDrawnDockTree = undefined;
});

afterEach(async () => {
  cleanup();
  await act(async () => {});
  __resetLocalMenuActionBusForTests();
  __resetPaneVisibilityStoreForTests();
  delete (window as { okDesktop?: unknown }).okDesktop;
  act(() => switchBrainScope({ brainPath: null }));
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe("EditorPane keeps each brain's dock arrangement", () => {
  beforeEach(() => {
    desktopWindow();
    showLocalBrain(LOCAL_BRAIN);
  });

  test('a request to move Agents to the left edge docks it along the start, saves that, and shows it', async () => {
    await renderEditorPane();
    expect(screen.getByTestId('editor-area').getAttribute('data-agents-visible')).toBe('false');

    act(() => requestDockPaneMove({ pane: 'agents', side: 'left' }));
    await act(async () => {});

    const drawn = drawnDockTrees.at(-1);
    if (drawn === undefined) throw new Error('the editor area never drew');
    expect(shape(drawn)).toEqual({ row: ['agents', { column: ['editor', 'terminal'] }] });
    const saved = readShownDockArrangement();
    expect(saved === null ? null : shape(saved.tree)).toEqual(shape(drawn));
    expect(screen.getByTestId('editor-area').getAttribute('data-agents-visible')).toBe('true');
  });

  test('a request to move the Terminal to the right edge opens it at the share of the space it last split with the editor', async () => {
    writeShownDockArrangement({
      tree: bottomTerminalDockTree(DEFAULT_CHAT_SHARE, 0.3),
      terminalShares: { bottom: 0.3, right: 0.45 },
    });
    await renderEditorPane();
    act(() => requestDockPaneMove({ pane: 'terminal', side: 'right' }));

    const drawn = drawnDockTrees.at(-1);
    if (drawn === undefined || isDockLeaf(drawn)) throw new Error('the editor area never drew');
    expect(shape(drawn)).toEqual({ row: ['editor', 'agents', 'terminal'] });
    const [editor, , terminal] = drawn.items.map((item) => item.size);
    if (editor === undefined || terminal === undefined) throw new Error('the row lost a pane');
    expect(terminal / (terminal + editor)).toBeCloseTo(0.45, 10);
  });

  test('a Terminal moved to an edge and back below the editor returns at the height it left with', async () => {
    writeShownDockArrangement({
      tree: bottomTerminalDockTree(DEFAULT_CHAT_SHARE, 0.5),
      terminalShares: { bottom: 0.3, right: 0.45 },
    });
    await renderEditorPane();

    act(() => requestDockPaneMove({ pane: 'terminal', side: 'left' }));
    expect(drawnPlacement()).toBe('right');
    act(() => emitLocalMenuAction('move-terminal'));

    const drawn = drawnDockTrees.at(-1);
    if (drawn === undefined || isDockLeaf(drawn)) throw new Error('the editor area never drew');
    expect(shape(drawn)).toEqual({ row: [{ column: ['editor', 'terminal'] }, 'agents'] });
    const column = drawn.items[0]?.node;
    if (column === undefined || isDockLeaf(column)) throw new Error('the editor column is gone');
    expect(column.items[1]?.size).toBeCloseTo(0.5, 10);
  });

  test('the first layout drawn is the arrangement the brain stored', async () => {
    writeShownDockArrangement(rightTerminal());
    await renderEditorPane();

    const first = drawnDockTrees[0];
    if (first === undefined) throw new Error('the editor area never drew');
    expect(dockTerminalPlacement(first)).toBe('right');
    expect(drawnPlacement()).toBe('right');
  });

  test("nothing is saved until the layout changes, and a change is saved under the brain's name", async () => {
    await renderEditorPane();
    expect(drawnPlacement()).toBe('bottom');
    expect(storedDockNames()).toEqual([]);

    act(() => changeDrawnDockTree?.(moveTerminalRight));

    expect(drawnPlacement()).toBe('right');
    expect(storedDockNames()).toEqual([
      'ok@local/11111111-2222-4333-8444-555555555555:dock-arrangement-v1',
    ]);
    const saved = readShownDockArrangement();
    expect(saved === null ? null : dockTerminalPlacement(saved.tree)).toBe('right');
  });

  test('a brain switch draws that brain’s arrangement, or the same seed a reload gives it', async () => {
    showLocalBrain(OTHER_LOCAL_BRAIN);
    writeShownDockArrangement(rightTerminal());
    showLocalBrain(LOCAL_BRAIN);
    await renderEditorPane();
    expect(drawnPlacement()).toBe('bottom');

    showLocalBrain(OTHER_LOCAL_BRAIN);
    expect(drawnPlacement()).toBe('right');

    showCloudBrain(CLOUD_BRAIN);
    expect(drawnPlacement()).toBe('bottom');
    const switched = drawnDockTrees.at(-1);

    cleanup();
    await renderEditorPane();
    expect(drawnDockTrees.at(-1)).toEqual(switched);
    expect(storedDockNames()).toEqual([
      'ok@local/6fa459ea-ee8a-4ca4-894e-db77e160355e:dock-arrangement-v1',
    ]);
  });

  test('a layout change in one Cloud brain stays with it when the window switches to a Cloud brain with none saved', async () => {
    showCloudBrain(CLOUD_BRAIN);
    await renderEditorPane();
    act(() => changeDrawnDockTree?.(moveTerminalRight));
    expect(drawnPlacement()).toBe('right');

    showCloudBrain(OTHER_CLOUD_BRAIN);

    expect(drawnPlacement()).toBe('bottom');
    expect(storedDockNames()).toEqual([
      'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:dock-arrangement-v1',
    ]);
  });
});

describe('EditorPane pane visibility for the header', () => {
  async function narrowViewport(): Promise<void> {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(600, 800);
  }

  test.each([
    { saved: 'nothing selected', record: { version: 1, selected: null } },
    {
      saved: 'its editor hidden',
      record: { version: 1, selected: 'agents', recent: ['agents'], hidden: ['editor'] },
    },
  ])('a narrow brain window saved with $saved opens on its editor', async ({ record }) => {
    await narrowViewport();
    desktopWindow();
    showLocalBrain(LOCAL_BRAIN);
    const editorShown = () => screen.getByTestId('editor-area').getAttribute('data-editor-visible');
    const name = 'ok@local/11111111-2222-4333-8444-555555555555:narrow-workspace-v1';
    sessionStorage.setItem(name, JSON.stringify({ version: 1, selected: 'agents' }));
    await renderEditorPane();
    expect(editorShown(), 'the saved record decides the pane').toBe('false');
    cleanup();

    sessionStorage.setItem(name, JSON.stringify(record));
    await renderEditorPane();

    expect(editorShown()).toBe('true');
  });
});
