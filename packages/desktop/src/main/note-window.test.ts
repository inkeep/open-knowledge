import type { OkNoteWindowMainAction } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type BrainIdentity,
  BrainIdentitySchema,
  brainKey,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { AppWindowId } from './app-windows/registry.ts';
import {
  type BrainPresence,
  type BrainShownChange,
  installNoteWindows,
  type NoteWindowOpenRequest,
  noteWindowNativeChromeOptions,
  noteWindowTitle,
  parseNoteWindowEntryPoint,
  parseNoteWindowMainAction,
  resolveWindowBrainScope,
} from './note-window.ts';
import type { PersistedWindowBounds } from './state-store.ts';

const recordNoteWindowOpened = vi.hoisted(() => vi.fn());
vi.mock('./note-window-telemetry.ts', () => ({ recordNoteWindowOpened }));

afterEach(() => {
  recordNoteWindowOpened.mockClear();
});

describe('parseNoteWindowMainAction', () => {
  test('accepts every bounded conversation and comment action', () => {
    expect(
      parseNoteWindowMainAction({
        kind: 'active-input',
        text: 'Review this',
        newTab: true,
        submit: true,
      }),
    ).toEqual({ kind: 'active-input', text: 'Review this', newTab: true, submit: true });
    expect(
      parseNoteWindowMainAction({
        kind: 'agent-thread',
        agentSource: 'registry',
        agentId: 'claude-acp',
        prompt: 'Review this',
        documentPath: 'notes/alpha',
        titleHint: null,
        newChatSettings: null,
      }),
    ).toEqual({
      kind: 'agent-thread',
      agentSource: 'registry',
      agentId: 'claude-acp',
      prompt: 'Review this',
      documentPath: 'notes/alpha',
      titleHint: null,
      newChatSettings: null,
    });
    expect(
      parseNoteWindowMainAction({
        kind: 'terminal-launch',
        prompt: 'Review this',
        cli: 'codex',
        stage: false,
      }),
    ).toEqual({ kind: 'terminal-launch', prompt: 'Review this', cli: 'codex', stage: false });
    expect(
      parseNoteWindowMainAction({
        kind: 'terminal-launch',
        prompt: 'Review this via MCP',
        scratchPrompt: 'Review this with the command',
        cli: 'codex',
        stage: false,
      }),
    ).toEqual({
      kind: 'terminal-launch',
      prompt: 'Review this via MCP',
      scratchPrompt: 'Review this with the command',
      cli: 'codex',
      stage: false,
    });
    expect(
      parseNoteWindowMainAction({
        kind: 'reveal-comments',
        documentPath: 'notes/alpha',
        scope: 'doc',
      }),
    ).toEqual({ kind: 'reveal-comments', documentPath: 'notes/alpha', scope: 'doc' });
  });

  test('an agent launch keeps the new chat settings the note window chose and refuses malformed ones', () => {
    const launch = {
      kind: 'agent-thread',
      agentSource: 'registry',
      agentId: 'claude-acp',
      prompt: 'Review this',
      documentPath: 'notes/alpha',
      titleHint: null,
    } as const;
    const newChatSettings = { configOptions: { model: 'opus', fast: true }, mode: 'plan' };

    expect(parseNoteWindowMainAction({ ...launch, newChatSettings })).toEqual({
      ...launch,
      newChatSettings,
    });
    expect(
      parseNoteWindowMainAction({ ...launch, newChatSettings: { configOptions: { model: 3 } } }),
    ).toBeNull();
    expect(parseNoteWindowMainAction({ ...launch, newChatSettings: 'opus' })).toBeNull();
  });

  test('rejects inherited registry keys, unknown CLIs, and malformed comment scope', () => {
    expect(
      parseNoteWindowMainAction({
        kind: 'terminal-launch',
        prompt: 'Review',
        cli: 'toString',
        stage: false,
      }),
    ).toBeNull();
    expect(
      parseNoteWindowMainAction({
        kind: 'terminal-launch',
        prompt: 'Review',
        cli: 'shell',
        stage: false,
      }),
    ).toBeNull();
    expect(
      parseNoteWindowMainAction({
        kind: 'terminal-launch',
        prompt: 'Review',
        scratchPrompt: 42,
        cli: 'codex',
        stage: false,
      }),
    ).toBeNull();
    expect(
      parseNoteWindowMainAction({
        kind: 'reveal-comments',
        documentPath: 'notes/alpha',
        scope: 'project',
      }),
    ).toBeNull();
  });

  test('accepts the agents target and queue comment scope, and rejects unknown targets', () => {
    expect(
      parseNoteWindowMainAction({
        kind: 'active-input',
        text: 'Review this',
        newTab: true,
        submit: true,
        target: 'agents',
      }),
    ).toEqual({
      kind: 'active-input',
      text: 'Review this',
      newTab: true,
      submit: true,
      target: 'agents',
    });
    expect(
      parseNoteWindowMainAction({
        kind: 'active-input',
        text: 'Review this',
        newTab: true,
        submit: true,
        target: 'unknown',
      }),
    ).toBeNull();
    expect(
      parseNoteWindowMainAction({
        kind: 'reveal-comments',
        documentPath: 'notes/alpha',
        scope: 'queue',
      }),
    ).toEqual({ kind: 'reveal-comments', documentPath: 'notes/alpha', scope: 'queue' });
  });
});

describe('parseNoteWindowEntryPoint', () => {
  test('keeps each entry point a renderer can name', () => {
    expect(parseNoteWindowEntryPoint('tab-menu')).toBe('tab-menu');
    expect(parseNoteWindowEntryPoint('palette')).toBe('palette');
    expect(parseNoteWindowEntryPoint('window-menu')).toBe('window-menu');
  });

  test('counts anything else as a tab menu open, never as its own value', () => {
    expect(parseNoteWindowEntryPoint('context-menu')).toBe('tab-menu');
    expect(parseNoteWindowEntryPoint(undefined)).toBe('tab-menu');
    expect(parseNoteWindowEntryPoint(42)).toBe('tab-menu');
    expect(parseNoteWindowEntryPoint('toString')).toBe('tab-menu');
  });
});

describe('noteWindowNativeChromeOptions', () => {
  test('centers macOS traffic lights in the compact titlebar and avoids sidebar framing', () => {
    expect(noteWindowNativeChromeOptions('darwin')).toEqual({
      vibrancy: 'window',
      trafficLightPosition: { x: 22, y: 17 },
    });
  });

  test.each(['win32', 'linux'] as const)(
    'leaves %s chrome to the shared WCO policy',
    (platform) => {
      expect(noteWindowNativeChromeOptions(platform)).toEqual({});
    },
  );
});

describe('noteWindowTitle', () => {
  test('titles the window with the file path of its page', () => {
    expect(noteWindowTitle(storedDocumentPath('notes/alpha.md'))).toBe('notes/alpha.md');
  });

  test('a file path with a bidi override is escaped in the window title', () => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    expect(noteWindowTitle(storedDocumentPath(`notes/inv${rlo}fdp.md`))).toBe(
      `notes/inv${shown}fdp.md`,
    );
  });
});

describe('resolveWindowProjectScope', () => {
  test('an editor window keeps its windowsByPath scope', () => {
    expect(
      resolveWindowBrainScope({
        editor: { projectPath: '/Users/me/editor', apiOrigin: 'http://localhost:5300' },
      }),
    ).toEqual({ projectPath: '/Users/me/editor', apiOrigin: 'http://localhost:5300' });
  });

  test('a window in neither map still resolves to nothing', () => {
    expect(resolveWindowBrainScope({ editor: null })).toEqual({
      projectPath: undefined,
      apiOrigin: undefined,
    });
  });

  test('resolves per field, so a path-only editor context is unchanged', () => {
    expect(resolveWindowBrainScope({ editor: { projectPath: '/Users/me/editor' } })).toEqual({
      projectPath: '/Users/me/editor',
      apiOrigin: undefined,
    });
  });
});

const BRAIN_A = BrainIdentitySchema.parse({
  host: 'device',
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
});
const BRAIN_B = BrainIdentitySchema.parse({
  host: 'cloud',
  server: 'https://cloud.example.test',
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abce',
});

function boundsAt(x: number): PersistedWindowBounds {
  return { x, y: 40, width: 640, height: 480, isMaximized: false, isFullScreen: false };
}

interface FakeNoteWindow {
  readonly id: AppWindowId;
  readonly request: NoteWindowOpenRequest;
  destroyed: boolean;
  bounds: PersistedWindowBounds;
  readonly closedListeners: Array<() => void>;
  isDestroyed(): boolean;
  close(): void;
  on(event: 'closed', listener: () => void): void;
}

function presenceRig() {
  const shown = new Map<string, readonly AppWindowId[]>();
  const listeners = new Set<(change: BrainShownChange) => void>();
  const presence: BrainPresence = {
    showing: (brain) => shown.get(brainKey(brain)) ?? [],
    onBrainShown(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const showBy = (brain: BrainIdentity, windows: readonly number[]) => {
    const wasShown = presence.showing(brain).length > 0;
    shown.set(brainKey(brain), windows as readonly AppWindowId[]);
    const isShown = windows.length > 0;
    if (wasShown !== isShown) for (const listener of listeners) listener({ brain, shown: isShown });
  };
  return { presence, showBy };
}

function noteWindowsRig() {
  const { presence, showBy } = presenceRig();
  const made: FakeNoteWindow[] = [];
  const focusedWindows: AppWindowId[] = [];
  const delivered: Array<{ target: AppWindowId; action: OkNoteWindowMainAction }> = [];
  let nextId = 100;
  const notes = installNoteWindows<FakeNoteWindow>({
    presence,
    openWindow(request) {
      const id = nextId as AppWindowId;
      nextId += 1;
      const window: FakeNoteWindow = {
        id,
        request,
        destroyed: false,
        bounds: request.placement.kind === 'where-it-was' ? request.placement.bounds : boundsAt(0),
        closedListeners: [],
        isDestroyed: () => window.destroyed,
        close() {
          if (window.destroyed) return;
          window.destroyed = true;
          for (const listener of window.closedListeners) listener();
        },
        on(_event, listener) {
          window.closedListeners.push(listener);
        },
      };
      made.push(window);
      return { id, window };
    },
    focusWindow(window) {
      focusedWindows.push(window.id);
    },
    boundsOf: (window) => window.bounds,
    deliverMainAction(target, action) {
      delivered.push({ target, action });
    },
  });
  const open = () =>
    made
      .filter((window) => !window.destroyed)
      .map((window) => ({ brain: brainKey(window.request.brain), path: window.request.path }));
  return { notes, showBy, made, open, focusedWindows, delivered };
}

describe('installNoteWindows — opening', () => {
  afterEach(() => {
    recordNoteWindowOpened.mockClear();
  });

  test('opens a window for the brain and document, and focuses it when asked again', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);

    const first = h.notes.open({
      brain: BRAIN_A,
      path: storedDocumentPath('notes/alpha.md'),
      entryPoint: 'tab-menu',
    });
    const again = h.notes.open({
      brain: BRAIN_A,
      path: storedDocumentPath('notes/alpha.md'),
      entryPoint: 'palette',
    });

    expect(first.outcome).toBe('created');
    expect(again).toEqual({ outcome: 'focused', window: first.window });
    expect(h.made.map((window) => window.request)).toEqual([
      {
        brain: BRAIN_A,
        path: storedDocumentPath('notes/alpha.md'),
        placement: { kind: 'brain-default' },
      },
    ]);
    expect(h.focusedWindows).toEqual([first.window]);
    expect(recordNoteWindowOpened.mock.calls).toEqual([[{ entryPoint: 'tab-menu' }]]);
  });

  test('a second document of a brain opens beside the first, and the same document of another brain opens apart', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    h.showBy(BRAIN_B, [2]);

    h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });
    h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/beta.md') });
    h.notes.open({ brain: BRAIN_B, path: storedDocumentPath('notes/alpha.md') });

    expect(h.made.map((window) => window.request.placement.kind)).toEqual([
      'brain-default',
      'beside-sibling',
      'brain-default',
    ]);
    expect(h.open()).toEqual([
      { brain: brainKey(BRAIN_A), path: storedDocumentPath('notes/alpha.md') },
      { brain: brainKey(BRAIN_A), path: storedDocumentPath('notes/beta.md') },
      { brain: brainKey(BRAIN_B), path: storedDocumentPath('notes/alpha.md') },
    ]);
    expect(recordNoteWindowOpened).not.toHaveBeenCalled();
  });

  test('finding a window follows the document its page moved to', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    const opened = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });

    expect(h.notes.showDoc(opened.window, storedDocumentPath('notes/beta.md'))).toBe(true);

    expect(h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/beta.md') })).toEqual({
      outcome: 'focused',
      window: opened.window,
    });
    expect(
      h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') }).outcome,
    ).toBe('created');
    expect(h.notes.showDoc(404 as AppWindowId, storedDocumentPath('notes/beta.md'))).toBe(false);
  });

  test('two windows on one document resolve to the one focused last', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    const first = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });
    const second = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/beta.md') });
    h.notes.showDoc(second.window, storedDocumentPath('notes/alpha.md'));

    expect(
      h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') }).window,
    ).toBe(second.window);
    h.notes.focused(first.window);
    expect(
      h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') }).window,
    ).toBe(first.window);
  });

  test('a window closed by the person is forgotten, so asking again opens a new one', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    const first = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });
    h.made[0]?.close();

    const reopened = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });

    expect(reopened.outcome).toBe('created');
    expect(reopened.window).not.toBe(first.window);
    expect(h.notes.brainOf(first.window)).toBeUndefined();
    expect(h.notes.brainOf(reopened.window)).toEqual(BRAIN_A);
  });

  test('a window found destroyed is replaced, not focused', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });
    const stale = h.made[0];
    if (stale === undefined) throw new Error('no window was made');
    stale.destroyed = true;

    const result = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });

    expect(result.outcome).toBe('created');
    expect(h.focusedWindows).toEqual([]);
  });
});

describe('installNoteWindows — by presence of their brain', () => {
  test('when no window shows a brain any more its note windows close, and others stay', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    h.showBy(BRAIN_B, [2]);
    h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });
    h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/beta.md') });
    h.notes.open({ brain: BRAIN_B, path: storedDocumentPath('notes/gamma.md') });

    h.showBy(BRAIN_A, []);

    expect(h.open()).toEqual([
      { brain: brainKey(BRAIN_B), path: storedDocumentPath('notes/gamma.md') },
    ]);
  });

  test('when a window shows the brain again they come back with their documents where they were', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    const alpha = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });
    h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/beta.md') });
    h.notes.showDoc(alpha.window, storedDocumentPath('notes/moved-here.md'));
    const [first, second] = h.made;
    if (first === undefined || second === undefined) throw new Error('two windows were not made');
    first.bounds = boundsAt(100);
    second.bounds = boundsAt(200);

    h.showBy(BRAIN_A, []);
    h.showBy(BRAIN_A, [3]);

    expect(h.made.slice(2).map((window) => window.request)).toEqual([
      {
        brain: BRAIN_A,
        path: storedDocumentPath('notes/moved-here.md'),
        placement: { kind: 'where-it-was', bounds: boundsAt(100) },
      },
      {
        brain: BRAIN_A,
        path: storedDocumentPath('notes/beta.md'),
        placement: { kind: 'where-it-was', bounds: boundsAt(200) },
      },
    ]);
    expect(h.open()).toEqual([
      { brain: brainKey(BRAIN_A), path: storedDocumentPath('notes/moved-here.md') },
      { brain: brainKey(BRAIN_A), path: storedDocumentPath('notes/beta.md') },
    ]);
  });

  test('a note window the person closed does not come back', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });
    h.made[0]?.close();

    h.showBy(BRAIN_A, []);
    h.showBy(BRAIN_A, [2]);

    expect(h.open()).toEqual([]);
  });

  test('they come back once: a later return of the brain opens nothing more', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });

    h.showBy(BRAIN_A, []);
    h.showBy(BRAIN_A, [2]);
    h.made.at(-1)?.close();
    h.showBy(BRAIN_A, []);
    h.showBy(BRAIN_A, [3]);

    expect(h.made).toHaveLength(2);
    expect(h.open()).toEqual([]);
  });
});

describe('installNoteWindows — relaunch', () => {
  test('restored entries of a brain already shown open at once where they were', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);

    h.notes.restore([
      { brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md'), bounds: boundsAt(300) },
    ]);

    expect(h.made.map((window) => window.request)).toEqual([
      {
        brain: BRAIN_A,
        path: storedDocumentPath('notes/alpha.md'),
        placement: { kind: 'where-it-was', bounds: boundsAt(300) },
      },
    ]);
  });

  test('restored entries of a brain not shown yet open when a window first shows it', () => {
    const h = noteWindowsRig();

    h.notes.restore([
      { brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md'), bounds: boundsAt(300) },
      { brain: BRAIN_B, path: storedDocumentPath('notes/gamma.md') },
    ]);
    expect(h.made).toEqual([]);

    h.showBy(BRAIN_B, [1]);

    expect(h.open()).toEqual([
      { brain: brainKey(BRAIN_B), path: storedDocumentPath('notes/gamma.md') },
    ]);
    expect(h.made[0]?.request.placement).toEqual({ kind: 'brain-default' });
  });

  test('what is restorable at quit is each open note window with its document and bounds', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    h.showBy(BRAIN_B, [2]);
    const alpha = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });
    h.notes.open({ brain: BRAIN_B, path: storedDocumentPath('notes/gamma.md') });
    h.notes.showDoc(alpha.window, storedDocumentPath('notes/moved-here.md'));
    const [first] = h.made;
    if (first === undefined) throw new Error('no window was made');
    first.bounds = boundsAt(120);
    h.showBy(BRAIN_B, []);

    expect(h.notes.restorable()).toEqual([
      { brain: BRAIN_A, path: storedDocumentPath('notes/moved-here.md'), bounds: boundsAt(120) },
    ]);
  });
});

describe('installNoteWindows — actions forwarded to the brain', () => {
  const action = { kind: 'active-input', text: 'Review', newTab: true, submit: true } as const;

  test('delivers the action to the window showing the note window brain that was focused last', () => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [7, 3]);
    const note = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });

    expect(h.notes.forwardMainAction(note.window, action)).toEqual({ ok: true });
    expect(h.delivered).toEqual([{ target: 7, action }]);
  });

  test.each([
    {
      name: 'the sender is not a note window',
      sender: 'stranger',
      sent: action,
      reason: 'not-note-window',
    },
    {
      name: 'the action is malformed',
      sender: 'note',
      sent: { kind: 'terminal-launch', prompt: 'Review', cli: 'toString', stage: false },
      reason: 'invalid-action',
    },
  ] as const)('refuses when $name', ({ sender, sent, reason }) => {
    const h = noteWindowsRig();
    h.showBy(BRAIN_A, [1]);
    const note = h.notes.open({ brain: BRAIN_A, path: storedDocumentPath('notes/alpha.md') });

    const forwarded = h.notes.forwardMainAction(
      sender === 'note' ? note.window : (55 as AppWindowId),
      sent,
    );

    expect(forwarded).toEqual({ ok: false, reason });
    expect(h.delivered).toEqual([]);
  });
});
