import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { subscribeToDocPanelTabRequests } from './doc-panel-events';

interface BoardData {
  readonly elements?: readonly { readonly id: string }[];
  readonly appState?: unknown;
  readonly files?: unknown;
}

interface BoardProps {
  readonly initialData?: BoardData;
  readonly onChange?: (elements: unknown, appState: unknown, files: unknown) => void;
}

interface MountedProps extends Omit<BoardProps, 'initialData'> {
  readonly initialData?: (() => BoardData | null) | BoardData | null;
}

const mountedBoards: BoardProps[] = [];

vi.mock('@excalidraw/excalidraw', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@excalidraw/excalidraw')>();
  return {
    ...actual,
    Excalidraw: (props: MountedProps) => {
      const [initialData] = useState(() =>
        typeof props.initialData === 'function' ? props.initialData() : props.initialData,
      );
      mountedBoards.push({ ...props, initialData: initialData ?? undefined });
      return (
        <button type="button" data-testid="excalidraw-canvas">
          Canvas tool
        </button>
      );
    },
  };
});

const { ExcalidrawDocEditor } = await import('./ExcalidrawDocEditor');
const { LiveAnnouncement, useAnnouncement } = await import('./LiveAnnouncement');

function AnnouncingPane({ provider }: { provider: HocuspocusProvider }) {
  const [announcement, announce] = useAnnouncement();
  return (
    <>
      <LiveAnnouncement announcement={announcement} slot="pane-announcement" />
      <ExcalidrawDocEditor provider={provider} canClaimFocus announce={announce} />
    </>
  );
}

const UNREADABLE_BOARD =
  '{\n  "type": "excalidraw",\n  "version": 2,\n  "elements": [\n    {\n      "id": "box",\n      "boundElements": [][]\n';

const SAVED_BOARD = JSON.stringify(
  {
    type: 'excalidraw',
    version: 2,
    source: 'https://excalidraw.com',
    elements: [
      {
        id: 'box',
        type: 'rectangle',
        x: 10,
        y: 20,
        width: 100,
        height: 50,
        angle: 0,
        strokeColor: '#1e1e1e',
        backgroundColor: 'transparent',
        fillStyle: 'solid',
        strokeWidth: 2,
        strokeStyle: 'solid',
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        index: 'a0',
        roundness: null,
        seed: 1,
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        boundElements: null,
        updated: 1,
        link: null,
        locked: false,
      },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  },
  null,
  2,
);

const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  mountedBoards.length = 0;
  for (const dispose of disposers.splice(0)) dispose();
  Reflect.deleteProperty(window, 'okDesktop');
});

function boardHolding(text: string): { document: Y.Doc; provider: HocuspocusProvider } {
  const document = new Y.Doc();
  document.getText('source').insert(0, text);
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({
    websocketProvider,
    name: 'board.excalidraw',
    document,
  });
  disposers.push(() => {
    provider.destroy();
    websocketProvider.destroy();
    document.destroy();
  });
  return { document, provider };
}

function savedText(document: Y.Doc): string {
  return document.getText('source').toString();
}

function applyPeerText(document: Y.Doc, text: string): void {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
  const source = peer.getText('source');
  peer.transact(() => {
    source.delete(0, source.length);
    source.insert(0, text);
  });
  Y.applyUpdate(document, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(document)));
  peer.destroy();
}

function receivePeerText(document: Y.Doc, text: string): void {
  act(() => applyPeerText(document, text));
}

function openBoard(provider: HocuspocusProvider, canClaimFocus = true): void {
  const editor = (
    <ExcalidrawDocEditor provider={provider} canClaimFocus={canClaimFocus} announce={() => {}} />
  );
  render(editor);
}

describe('an Excalidraw board whose saved text does not parse', () => {
  test('opens with a notice instead of a blank canvas', () => {
    const { provider } = boardHolding(UNREADABLE_BOARD);

    openBoard(provider);

    expect(screen.getByRole('heading', { name: "This board can't be read" })).toBeTruthy();
    expect(screen.queryByTestId('excalidraw-canvas')).toBeNull();
    expect(mountedBoards).toHaveLength(0);
  });

  test('announces the notice through the pane’s live node, keeping Open Timeline in no live region', async () => {
    const { provider } = boardHolding(UNREADABLE_BOARD);

    render(<AnnouncingPane provider={provider} />);

    const notice = screen.getByRole('region', { name: "This board can't be read" });
    const timeline = within(notice).getByRole('button', { name: 'Open Timeline' });
    expect(timeline.closest('[role="alert"], [role="status"], [aria-live]')).toBeNull();
    const region = document.querySelector('[data-slot="pane-announcement"]');
    await waitFor(() => expect(region?.textContent).toBe("This board can't be read"));
  });

  test('offers the board history from the notice', async () => {
    const { provider } = boardHolding(UNREADABLE_BOARD);
    const requestedTabs: string[] = [];
    disposers.push(subscribeToDocPanelTabRequests((tab) => requestedTabs.push(tab)));

    openBoard(provider);
    await userEvent.click(screen.getByRole('button', { name: 'Open Timeline' }));

    expect(requestedTabs).toEqual(['timeline']);
  });

  test('leaves the saved text byte for byte as it was when someone draws, drags or types on it', async () => {
    const { document, provider } = boardHolding(UNREADABLE_BOARD);
    openBoard(provider);
    const notice = screen.getByRole('region', { name: "This board can't be read" });

    fireEvent.pointerDown(notice, { clientX: 40, clientY: 40 });
    fireEvent.pointerMove(notice, { clientX: 120, clientY: 90 });
    fireEvent.pointerUp(notice, { clientX: 120, clientY: 90 });
    await userEvent.keyboard('r{Delete}hello');

    expect(savedText(document)).toBe(UNREADABLE_BOARD);
    expect(mountedBoards).toHaveLength(0);
  });

  test('loads the board once a later update makes its saved text valid', () => {
    const { document, provider } = boardHolding(UNREADABLE_BOARD);
    openBoard(provider);

    receivePeerText(document, SAVED_BOARD);

    expect(screen.queryByRole('heading', { name: "This board can't be read" })).toBeNull();
    expect(screen.getByTestId('excalidraw-canvas')).toBeTruthy();
    expect(mountedBoards.at(-1)?.initialData?.elements?.map((element) => element.id)).toEqual([
      'box',
    ]);
  });

  test('moves focus from a repaired notice to the restored canvas', () => {
    const { document, provider } = boardHolding(UNREADABLE_BOARD);
    openBoard(provider);
    expect(globalThis.document.activeElement).toBe(
      screen.getByRole('button', { name: 'Open Timeline' }),
    );

    receivePeerText(document, SAVED_BOARD);

    expect(globalThis.document.activeElement).toBe(
      screen.getByRole('button', { name: 'Canvas tool' }),
    );
  });

  test('preserves focus the user moved outside the notice before repair', () => {
    const { document, provider } = boardHolding(UNREADABLE_BOARD);
    const elsewhere = globalThis.document.createElement('button');
    elsewhere.textContent = 'Elsewhere';
    globalThis.document.body.append(elsewhere);
    disposers.push(() => elsewhere.remove());
    openBoard(provider);
    elsewhere.focus();

    receivePeerText(document, SAVED_BOARD);

    expect(globalThis.document.activeElement).toBe(elsewhere);
  });

  test('saves strokes once the board has loaded from a valid update', () => {
    const { document, provider } = boardHolding(UNREADABLE_BOARD);
    openBoard(provider);
    receivePeerText(document, SAVED_BOARD);
    const board = mountedBoards.at(-1);
    const elements = board?.initialData?.elements ?? [];

    act(() => {
      board?.onChange?.(
        [...elements, { ...elements[0], id: 'second', index: 'a1' }],
        board.initialData?.appState,
        board.initialData?.files,
      );
    });

    expect(savedText(document)).not.toBe(SAVED_BOARD);
    expect(JSON.parse(savedText(document)).elements.map((e: { id: string }) => e.id)).toEqual([
      'box',
      'second',
    ]);
  });

  test('moves focus to the Timeline button when the notice opens', () => {
    const { provider } = boardHolding(UNREADABLE_BOARD);

    openBoard(provider);

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open Timeline' }));
  });

  test('leaves focus where it is when its pane is hidden or another pane owns the focused input', () => {
    const { provider } = boardHolding(UNREADABLE_BOARD);

    openBoard(provider, false);

    expect(screen.getByRole('button', { name: 'Open Timeline' })).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });
});

describe('an Excalidraw board whose saved text parses', () => {
  test('opens on the canvas and saves a stroke', () => {
    const { document, provider } = boardHolding(SAVED_BOARD);
    openBoard(provider);
    const board = mountedBoards.at(-1);
    const elements = board?.initialData?.elements ?? [];

    act(() => {
      board?.onChange?.(
        [...elements, { ...elements[0], id: 'second', index: 'a1' }],
        board.initialData?.appState,
        board.initialData?.files,
      );
    });

    expect(screen.queryByRole('region', { name: 'This board needs source repair' })).toBeNull();
    expect(JSON.parse(savedText(document)).elements.map((e: { id: string }) => e.id)).toEqual([
      'box',
      'second',
    ]);
  });

  test('opens an empty board on a blank canvas', () => {
    const { provider } = boardHolding('');

    openBoard(provider);

    expect(screen.getByTestId('excalidraw-canvas')).toBeTruthy();
    expect(mountedBoards.at(-1)?.initialData?.elements).toEqual([]);
  });

  test('an unreadable live update blocks stale pan and stroke callbacks through recovery', () => {
    const { document, provider } = boardHolding(SAVED_BOARD);
    openBoard(provider);
    const staleBoard = mountedBoards.at(-1);
    const staleElements = staleBoard?.initialData?.elements ?? [];

    receivePeerText(document, UNREADABLE_BOARD);

    expect(savedText(document)).toBe(UNREADABLE_BOARD);
    expect(screen.getByRole('heading', { name: "This board can't be read" })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open Timeline' })).toBeTruthy();
    expect(screen.queryByTestId('excalidraw-canvas')).toBeNull();

    act(() => {
      staleBoard?.onChange?.(staleElements, { scrollX: 80, scrollY: 40 }, {});
      staleBoard?.onChange?.([...staleElements, { ...staleElements[0], id: 'stale' }], {}, {});
    });
    expect(savedText(document)).toBe(UNREADABLE_BOARD);

    const recovered = SAVED_BOARD.replace('"id": "box"', '"id": "recovered"');
    receivePeerText(document, recovered);
    expect(screen.queryByRole('heading', { name: "This board can't be read" })).toBeNull();
    expect(screen.getByTestId('excalidraw-canvas')).toBeTruthy();
    expect(mountedBoards.at(-1)?.initialData?.elements?.map((element) => element.id)).toEqual([
      'recovered',
    ]);

    act(() => {
      staleBoard?.onChange?.([...staleElements, { ...staleElements[0], id: 'late' }], {}, {});
    });
    expect(savedText(document)).toBe(recovered);
  });

  test('a valid update batched after an unreadable one remains the active model', () => {
    const { document, provider } = boardHolding(SAVED_BOARD);
    openBoard(provider);
    const recovered = SAVED_BOARD.replace('"id": "box"', '"id": "recovered"');

    act(() => {
      applyPeerText(document, UNREADABLE_BOARD);
      applyPeerText(document, recovered);
    });

    expect(savedText(document)).toBe(recovered);
    expect(screen.queryByRole('heading', { name: "This board can't be read" })).toBeNull();
    expect(screen.getByTestId('excalidraw-canvas')).toBeTruthy();
  });
});
