import { cleanup, waitFor } from '@testing-library/react';
import { Activity, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BrainScopeBoundary } from '@/cloud-web/BrainScopeBoundary';
import { getBrainScope, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import type {
  ClaudeReadiness,
  OkDesktopBridge,
  OkPtyAdoptResult,
  OkPtyCreateResult,
  OkPtyData,
} from '@/lib/desktop-bridge-types';
import { EditorHiddenContext } from '@/lib/editor-hidden';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

class MockFitAddon {
  fit = vi.fn(() => {});
}
class MockWebglAddon {}
class MockWebLinksAddon {}
class MockUnicode11Addon {}

const terminals: MockTerminal[] = [];
let heldWrites: Array<() => void> | null = null;

class MockTerminal {
  cols = 80;
  rows = 24;
  unicode = { activeVersion: '6' };
  modes = { bracketedPasteMode: false, mouseTrackingMode: 'none' as string };
  element: HTMLElement | undefined = undefined;
  options: Record<string, unknown>;
  registerLinkProvider = vi.fn(() => ({ dispose() {} }));
  hasSelection = vi.fn(() => false);
  getSelection = vi.fn(() => '');
  clearSelection = vi.fn(() => {});
  resize = vi.fn((cols: number, rows: number) => {
    this.cols = cols;
    this.rows = rows;
  });
  open = vi.fn((container: HTMLElement) => {
    container.appendChild(document.createElement('div'));
  });
  focus = vi.fn(() => {});
  dispose = vi.fn(() => {});
  paste = vi.fn((_data: string) => {});
  write = vi.fn((_data: string, callback?: () => void) => {
    if (callback === undefined) return;
    if (heldWrites === null) callback();
    else heldWrites.push(callback);
  });
  loadAddon = vi.fn(() => {});
  onData = vi.fn(() => ({ dispose() {} }));
  onTitleChange = vi.fn(() => ({ dispose() {} }));
  attachCustomKeyEventHandler = vi.fn(() => {});
  attachCustomWheelEventHandler = vi.fn(() => {});
  get buffer() {
    return { active: { viewportY: 0, baseY: 0, getLine: () => undefined } };
  }
  constructor(options: Record<string, unknown>) {
    this.options = options;
    terminals.push(this);
  }
}

class MockResizeObserver {
  observe = vi.fn(() => {});
  unobserve = vi.fn(() => {});
  disconnect = vi.fn(() => {});
}

vi.doMock('@xterm/xterm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/xterm')>();
  return {
    ...actual,
    Terminal: MockTerminal,
  };
});
vi.doMock('@xterm/addon-fit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/addon-fit')>();
  return {
    ...actual,
    FitAddon: MockFitAddon,
  };
});
vi.doMock('@xterm/addon-webgl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/addon-webgl')>();
  return {
    ...actual,
    WebglAddon: MockWebglAddon,
  };
});
vi.doMock('@xterm/addon-web-links', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/addon-web-links')>();
  return {
    ...actual,
    WebLinksAddon: MockWebLinksAddon,
  };
});
vi.doMock('@xterm/addon-unicode11', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/addon-unicode11')>();
  return {
    ...actual,
    Unicode11Addon: MockUnicode11Addon,
  };
});

const WIRED: ClaudeReadiness = { claude: 'present' };
const BRAIN_A = '/brains/a';
const BRAIN_B = '/brains/b';

function makeBridge() {
  const created: OkPtyCreateResult = { ok: true, ptyId: 'pty-1', folder: '/Users/me/a' };
  const adopt = vi.fn(
    async (_id: string, _opts?: { start?: boolean }): Promise<OkPtyAdoptResult> => ({
      ok: true,
      replay: '',
      cols: 80,
      rows: 24,
    }),
  );
  const terminal = {
    create: vi.fn(async () => created),
    adopt,
    start: vi.fn((id: string) => adopt(id, { start: true })),
    input: vi.fn(() => {}),
    resize: vi.fn(() => {}),
    kill: vi.fn(async (_id: string) => {}),
    drain: vi.fn((_ptyId: string, _bytes: number) => {}),
    onData: vi.fn(() => vi.fn(() => {})),
    onExit: vi.fn(() => vi.fn(() => {})),
    onNotice: vi.fn(() => vi.fn(() => {})),
    claudePreflight: vi.fn(async () => WIRED),
    cliPreflight: vi.fn(async () => ({ onPath: 'present' as const })),
  };
  return {
    bridge: {
      terminal,
      shell: { openExternal: vi.fn(async () => {}) },
      project: { checkTargetExists: vi.fn(async () => 'exists' as const) },
      config: { e2eSmoke: false },
      platform: 'darwin',
    } as unknown as OkDesktopBridge,
    terminal,
  };
}

const { TerminalPanel } = await import('./TerminalPanel');

function Docked({
  brainPath,
  children,
}: {
  readonly brainPath: string;
  readonly children: ReactNode;
}) {
  return (
    <BrainScopeBoundary brainPath={brainPath} fallback={null}>
      {children}
    </BrainScopeBoundary>
  );
}

beforeEach(() => {
  (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  initializeBrainScope({ brainPath: BRAIN_A });
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  heldWrites = null;
  terminals.length = 0;
});

function lastTerminal(): MockTerminal {
  const term = terminals.at(-1);
  if (term === undefined) throw new Error('No terminal was opened');
  return term;
}

function capturePtyData(terminal: ReturnType<typeof makeBridge>['terminal']) {
  const dataListeners = new Set<(message: OkPtyData) => void>();
  terminal.onData.mockImplementation((listener: (message: OkPtyData) => void) => {
    dataListeners.add(listener);
    return vi.fn(() => {
      dataListeners.delete(listener);
    });
  });
  return (data: string) => {
    for (const listener of dataListeners) listener({ ptyId: 'pty-1', data });
  };
}

function inEditor(editorHidden: { current: boolean }, shown: boolean, panel: ReactNode) {
  return (
    <EditorHiddenContext value={editorHidden}>
      <Activity mode={shown ? 'visible' : 'hidden'}>{panel}</Activity>
    </EditorHiddenContext>
  );
}

test('a docked shell keeps running when the window moves to another brain', async () => {
  const { bridge, terminal } = makeBridge();
  const view = renderWithI18n(
    <Docked brainPath={BRAIN_A}>
      <TerminalPanel bridge={bridge} />
    </Docked>,
  );
  await waitFor(() => expect(terminal.start).toHaveBeenCalledWith('pty-1'));

  view.rerender(
    <Docked brainPath={BRAIN_B}>
      <TerminalPanel bridge={bridge} />
    </Docked>,
  );

  await waitFor(() => expect(getBrainScope().brainPath).toBe(BRAIN_B));
  expect(terminal.kill).not.toHaveBeenCalled();
});

test('closing a docked shell’s tab ends it', async () => {
  const { bridge, terminal } = makeBridge();
  const view = renderWithI18n(
    <Docked brainPath={BRAIN_A}>
      <TerminalPanel bridge={bridge} />
    </Docked>,
  );
  await waitFor(() => expect(terminal.start).toHaveBeenCalledWith('pty-1'));

  view.rerender(<Docked brainPath={BRAIN_A}>{null}</Docked>);

  await waitFor(() => expect(terminal.kill).toHaveBeenCalledWith('pty-1'));
  expect(getBrainScope().brainPath).toBe(BRAIN_A);
});

test('a shell still being created when the window moves to another brain is ended once created', async () => {
  const { bridge, terminal } = makeBridge();
  const held = Promise.withResolvers<OkPtyCreateResult>();
  terminal.create.mockImplementationOnce(() => held.promise);
  const view = renderWithI18n(
    <Docked brainPath={BRAIN_A}>
      <TerminalPanel bridge={bridge} />
    </Docked>,
  );
  await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));

  view.rerender(
    <Docked brainPath={BRAIN_B}>
      <TerminalPanel bridge={bridge} />
    </Docked>,
  );
  await waitFor(() => expect(getBrainScope().brainPath).toBe(BRAIN_B));
  held.resolve({ ok: true, ptyId: 'pty-reserved', folder: '/Users/me/a' });

  await waitFor(() => expect(terminal.kill).toHaveBeenCalledWith('pty-reserved'));
  expect(terminal.start).not.toHaveBeenCalledWith('pty-reserved');
});

test('a shell left behind Brain settings when the window moves to another brain has each later chunk of its output acknowledged once after the window comes back', async () => {
  const { bridge, terminal } = makeBridge();
  const print = capturePtyData(terminal);
  const editorHidden = { current: false };
  const view = renderWithI18n(
    <Docked brainPath={BRAIN_A}>
      {inEditor(editorHidden, true, <TerminalPanel bridge={bridge} />)}
    </Docked>,
  );
  await waitFor(() => expect(terminal.start).toHaveBeenCalledWith('pty-1'));

  editorHidden.current = true;
  view.rerender(
    <Docked brainPath={BRAIN_A}>
      {inEditor(editorHidden, false, <TerminalPanel bridge={bridge} />)}
    </Docked>,
  );
  await waitFor(() => expect(lastTerminal().dispose).toHaveBeenCalled());
  const behindSettings = 'make: building target 3 of 9\r\n';
  print(behindSettings);
  expect(terminal.drain).toHaveBeenLastCalledWith('pty-1', behindSettings.length);

  view.rerender(<Docked brainPath={BRAIN_B}>{null}</Docked>);
  await waitFor(() => expect(getBrainScope().brainPath).toBe(BRAIN_B));
  terminal.drain.mockClear();
  print('make: building target 5 of 9\r\n');
  expect(terminal.drain).not.toHaveBeenCalled();

  editorHidden.current = false;
  view.rerender(
    <Docked brainPath={BRAIN_A}>
      {inEditor(editorHidden, true, <TerminalPanel bridge={bridge} adoptPtyId="pty-1" />)}
    </Docked>,
  );
  await waitFor(() => expect(terminal.adopt).toHaveBeenCalledWith('pty-1'));
  await waitFor(() =>
    expect(document.querySelector('[data-terminal-status="running"]')).not.toBeNull(),
  );
  terminal.drain.mockClear();
  const chunk = 'make: building target 7 of 9\r\n';
  print(chunk);

  await waitFor(() => expect(terminal.drain).toHaveBeenCalledWith('pty-1', chunk.length));
  expect(terminal.drain.mock.calls).toEqual([['pty-1', chunk.length]]);
  expect(terminal.kill).not.toHaveBeenCalled();
});

test('output a shell had not finished drawing when it was left behind Brain settings is acknowledged once', async () => {
  const { bridge, terminal } = makeBridge();
  const print = capturePtyData(terminal);
  const editorHidden = { current: false };
  const view = renderWithI18n(
    <Docked brainPath={BRAIN_A}>
      {inEditor(editorHidden, true, <TerminalPanel bridge={bridge} />)}
    </Docked>,
  );
  await waitFor(() =>
    expect(document.querySelector('[data-terminal-status="running"]')).not.toBeNull(),
  );
  heldWrites = [];
  const inFlight = ['npm install\r\n', 'added 312 packages in 4s\r\n'];
  for (const chunk of inFlight) print(chunk);
  expect(heldWrites).toHaveLength(inFlight.length);
  expect(terminal.drain).not.toHaveBeenCalled();

  editorHidden.current = true;
  view.rerender(
    <Docked brainPath={BRAIN_A}>
      {inEditor(editorHidden, false, <TerminalPanel bridge={bridge} />)}
    </Docked>,
  );
  await waitFor(() => expect(lastTerminal().dispose).toHaveBeenCalled());
  for (const written of heldWrites.splice(0)) written();

  const acknowledged = terminal.drain.mock.calls
    .filter(([ptyId]) => ptyId === 'pty-1')
    .reduce((sum, [, bytes]) => sum + bytes, 0);
  expect(acknowledged).toBe(inFlight.join('').length);
  expect(terminal.kill).not.toHaveBeenCalled();
});
