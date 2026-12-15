import * as excalidraw from '@excalidraw/excalidraw';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, waitFor } from '@testing-library/react';
import { type ReactNode, useLayoutEffect, useState } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { retainBrainHumanPresence } from '@/editor/human-presence-activity';
import { serializeScene } from '@/lib/excalidraw-scene.ts';
import { publishFollow } from '@/presence/follow-target-store';
import type { AwarenessUser } from '@/presence/identity';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ExcalidrawDocEditor } from './ExcalidrawDocEditor';

const testDocument = vi.hoisted(() => ({
  Context: null as import('react').Context<unknown> | null,
}));

vi.mock('@/editor/DocumentContext', async (importOriginal) => {
  const { createContext, use } = await import('react');
  const Context = createContext<unknown>(null);
  testDocument.Context = Context;
  return {
    ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
    useOptionalDocumentContext: () => use(Context),
  };
});

function InDocument({ value, children }: { value: unknown; children: ReactNode }) {
  const Context = testDocument.Context;
  if (Context === null) throw new Error('the document context mock is not installed');
  return <Context value={value}>{children}</Context>;
}

const FIRST_BOARD_START_TIMEOUT_MS = 10_000;
const EXCALIDRAW_USER_LISTS = '.UserList__wrapper, .UserList-Wrapper, .UserList';
const RELAYED = 'relayed';
const disposers: (() => void)[] = [];

function closeBoards(): void {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
}

afterEach(closeBoards);

function seedBoard(): string {
  const elements = excalidraw.restoreElements(
    [
      {
        id: 'left',
        type: 'rectangle',
        x: 60,
        y: 260,
        width: 120,
        height: 80,
        backgroundColor: '#a5d8ff',
        fillStyle: 'solid',
      },
    ],
    null,
  );
  return serializeScene(excalidraw, elements, excalidraw.restoreAppState({}, null), {});
}

function providerFor(document: Y.Doc, name: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1',
    name,
    document,
    autoConnect: false,
  });
  disposers.push(() => provider.destroy());
  return provider;
}

function relayAwareness(from: HocuspocusProvider, to: HocuspocusProvider): void {
  const source = from.awareness;
  const target = to.awareness;
  if (source === null || target === null) throw new Error('the provider has no awareness');
  source.on(
    'update',
    ({ added, updated, removed }: Record<'added' | 'updated' | 'removed', number[]>, origin) => {
      if (origin === RELAYED) return;
      applyAwarenessUpdate(
        target,
        encodeAwarenessUpdate(source, [...added, ...updated, ...removed]),
        RELAYED,
      );
    },
  );
}

interface SharedBoard {
  readonly ownerPane: HTMLElement;
  readonly memberPane: HTMLElement;
  readonly outside: HTMLElement;
  readonly owner: HocuspocusProvider;
  readonly member: HocuspocusProvider;
}

function openSharedBoard(memberDocName = 'board.excalidraw'): SharedBoard {
  const ownerDoc = new Y.Doc();
  const memberDoc = new Y.Doc();
  ownerDoc.getText('source').insert(0, seedBoard());
  Y.applyUpdate(memberDoc, Y.encodeStateAsUpdate(ownerDoc));
  disposers.push(() => {
    ownerDoc.destroy();
    memberDoc.destroy();
  });
  const owner = providerFor(ownerDoc, 'board.excalidraw');
  const member = providerFor(memberDoc, memberDocName);
  relayAwareness(owner, member);
  relayAwareness(member, owner);
  const { getByTestId } = renderWithI18n(
    <div>
      <div style={{ display: 'flex', gap: 16 }}>
        <div data-testid="owner-pane" style={{ position: 'relative', width: 800, height: 500 }}>
          <ExcalidrawDocEditor provider={owner} canClaimFocus={false} announce={() => {}} />
        </div>
        <div data-testid="member-pane" style={{ position: 'relative', width: 800, height: 500 }}>
          <ExcalidrawDocEditor provider={member} canClaimFocus={false} announce={() => {}} />
        </div>
      </div>
      <div data-testid="outside" style={{ height: 80 }} />
    </div>,
  );
  return {
    ownerPane: getByTestId('owner-pane'),
    memberPane: getByTestId('member-pane'),
    outside: getByTestId('outside'),
    owner,
    member,
  };
}

function interactiveCanvas(pane: HTMLElement): HTMLCanvasElement {
  const canvas = pane.querySelector<HTMLCanvasElement>('canvas.excalidraw__canvas.interactive');
  if (canvas === null) throw new Error('the board has no interactive canvas yet');
  return canvas;
}

function pixelAt(canvas: HTMLCanvasElement, x: number, y: number): Uint8ClampedArray {
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('the canvas has no 2d context');
  const scale = canvas.width / canvas.getBoundingClientRect().width;
  return context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data;
}

function drawnAt(pane: HTMLElement, x: number, y: number): boolean {
  const [, , , alpha] = pixelAt(interactiveCanvas(pane), x, y);
  return alpha !== undefined && alpha > 0;
}

function rectangleShownAt(pane: HTMLElement, x: number, y: number): boolean {
  const canvas = pane.querySelector<HTMLCanvasElement>('canvas.excalidraw__canvas.static');
  if (canvas === null) throw new Error('the board has no static canvas yet');
  const [red = 255, , blue = 255] = pixelAt(canvas, x, y);
  return blue - red > 40;
}

function visibleUserLists(pane: HTMLElement): HTMLElement[] {
  return [...pane.querySelectorAll<HTMLElement>(EXCALIDRAW_USER_LISTS)].filter((element) =>
    element.checkVisibility(),
  );
}

function advertisedViewport(viewer: HocuspocusProvider, person: HocuspocusProvider): unknown {
  const state = viewer.awareness?.getStates().get(person.awareness?.clientID ?? -1);
  return (state?.board as { viewport?: unknown } | undefined)?.viewport;
}

function ownerUserOf(provider: HocuspocusProvider): AwarenessUser {
  const state = provider.awareness?.getLocalState() as { user?: AwarenessUser } | null;
  if (state?.user === undefined) throw new Error('the board publishes no user');
  return state.user;
}

function ownerUser(board: SharedBoard): AwarenessUser {
  return ownerUserOf(board.owner);
}

function ownerPresence(board: SharedBoard): Record<string, unknown> | undefined {
  const ownerAwareness = board.owner.awareness;
  if (ownerAwareness === null) throw new Error('the owner has no awareness');
  return board.member.awareness?.getStates().get(ownerAwareness.clientID);
}

const initialViewport = { width: innerWidth, height: innerHeight };
const stylesheet = document.createElement('style');

beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
  await page.viewport(1700, 640);
  const { ownerPane, memberPane } = openSharedBoard();
  await waitFor(
    () => {
      interactiveCanvas(ownerPane);
      interactiveCanvas(memberPane);
    },
    { timeout: FIRST_BOARD_START_TIMEOUT_MS },
  );
  closeBoards();
});

afterAll(async () => {
  stylesheet.remove();
  await page.viewport(initialViewport.width, initialViewport.height);
});

describe('two people with the same board open', () => {
  test('one sees the other point at the board, and the pointer goes when they leave it', async () => {
    const board = openSharedBoard();
    await waitFor(() => {
      interactiveCanvas(board.ownerPane);
      interactiveCanvas(board.memberPane);
    });
    expect(drawnAt(board.memberPane, 402, 206)).toBe(false);

    await userEvent.hover(page.elementLocator(interactiveCanvas(board.ownerPane)), {
      position: { x: 400, y: 200 },
    });

    await waitFor(() => expect(drawnAt(board.memberPane, 402, 206)).toBe(true));
    expect(board.memberPane.querySelectorAll(EXCALIDRAW_USER_LISTS).length).toBeGreaterThan(0);
    expect(visibleUserLists(board.memberPane)).toEqual([]);

    await userEvent.hover(page.elementLocator(board.outside));

    await waitFor(() => expect(drawnAt(board.memberPane, 402, 206)).toBe(false));
  });

  test('the shapes one person selects reach the other through their presence', async () => {
    const board = openSharedBoard();
    await waitFor(() => interactiveCanvas(board.ownerPane));

    await userEvent.click(page.elementLocator(interactiveCanvas(board.ownerPane)), {
      position: { x: 120, y: 300 },
    });

    await waitFor(() =>
      expect(ownerPresence(board)).toMatchObject({ board: { selectedElementIds: ['left'] } }),
    );
  });

  test('someone following the other sees the part of the board the other scrolls to', async () => {
    const board = openSharedBoard('board.excalidraw (member tab)');
    await waitFor(() => {
      interactiveCanvas(board.ownerPane);
      interactiveCanvas(board.memberPane);
    });
    await waitFor(() =>
      expect(advertisedViewport(board.owner, board.member)).toEqual(expect.any(Array)),
    );
    act(() =>
      publishFollow({
        target: {
          clientId: board.owner.awareness?.clientID ?? -1,
          user: ownerUser(board),
          currentDoc: 'board.excalidraw (member tab)',
          lastActiveAt: 0,
        },
        stop: () => {},
      }),
    );
    disposers.push(() => publishFollow(null));
    expect(rectangleShownAt(board.memberPane, 120, 100)).toBe(false);
    await waitFor(() => expect(advertisedViewport(board.owner, board.member)).toBeNull());

    const ownerCanvas = interactiveCanvas(board.ownerPane);
    const box = ownerCanvas.getBoundingClientRect();
    act(() => {
      ownerCanvas.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          deltaY: 200,
          clientX: box.left + 400,
          clientY: box.top + 250,
        }),
      );
    });

    await waitFor(() => expect(rectangleShownAt(board.ownerPane, 120, 100)).toBe(true));
    await waitFor(() => expect(rectangleShownAt(board.memberPane, 120, 100)).toBe(true));
    expect(advertisedViewport(board.owner, board.member)).toBeNull();

    act(() => publishFollow(null));

    await waitFor(() =>
      expect(advertisedViewport(board.owner, board.member)).toEqual(expect.any(Array)),
    );
  });

  test('a board is present across the brain only while it is the active document', async () => {
    const system = new HocuspocusProvider({
      url: 'ws://127.0.0.1:1',
      name: '__system__',
      document: new Y.Doc(),
      autoConnect: false,
    });
    disposers.push(() => system.destroy());
    const contextFor = (activeDocName: string) => ({
      principal: null,
      systemProvider: system,
      activeDocName,
    });
    const boardDoc = new Y.Doc();
    boardDoc.getText('source').insert(0, seedBoard());
    disposers.push(() => boardDoc.destroy());
    const provider = providerFor(boardDoc, 'board.excalidraw');
    const paneWhileActive = (activeDocName: string) => (
      <InDocument value={contextFor(activeDocName)}>
        <div style={{ position: 'relative', width: 800, height: 500 }}>
          <ExcalidrawDocEditor provider={provider} canClaimFocus={false} announce={() => {}} />
        </div>
      </InDocument>
    );
    const view = renderWithI18n(paneWhileActive('board.excalidraw'));

    await waitFor(() =>
      expect(system.awareness?.getLocalState()).toMatchObject({
        humanPresence: { currentDoc: 'board.excalidraw', user: { type: 'human' } },
      }),
    );
    const pagePresence = {
      humanPresence: { user: ownerUserOf(provider), currentDoc: 'notes.md', lastActiveAt: 1 },
    };
    act(() => system.awareness?.setLocalState(pagePresence));
    view.rerender(paneWhileActive('notes.md'));

    await waitFor(() => expect(provider.awareness?.getLocalState()).toBeNull());
    expect(system.awareness?.getLocalState()).toEqual(pagePresence);

    view.rerender(paneWhileActive('board.excalidraw'));
    await waitFor(() =>
      expect(system.awareness?.getLocalState()).toMatchObject({
        humanPresence: { currentDoc: 'board.excalidraw' },
      }),
    );
    view.unmount();

    expect(system.awareness?.getLocalState()).toBeNull();
  });

  test('a board already open beside a page keeps its presence when focus moves to it', async () => {
    const system = new HocuspocusProvider({
      url: 'ws://127.0.0.1:1',
      name: '__system__',
      document: new Y.Doc(),
      autoConnect: false,
    });
    disposers.push(() => system.destroy());
    const boardDoc = new Y.Doc();
    boardDoc.getText('source').insert(0, seedBoard());
    disposers.push(() => boardDoc.destroy());
    const provider = providerFor(boardDoc, 'board.excalidraw');
    const pagePresence = { humanPresence: { currentDoc: 'notes.md', lastActiveAt: 1 } };

    function FocusedPage({ focused }: { focused: boolean }) {
      useLayoutEffect(() => {
        if (!focused) return;
        const release = retainBrainHumanPresence(system);
        system.awareness?.setLocalState(pagePresence);
        return release;
      }, [focused]);
      return null;
    }

    function PageBesideBoard() {
      const [activeDocName, setActiveDocName] = useState('notes.md');
      return (
        <InDocument value={{ principal: null, systemProvider: system, activeDocName }}>
          <FocusedPage focused={activeDocName === 'notes.md'} />
          <section
            data-testid="board-pane"
            onPointerDownCapture={() => setActiveDocName('board.excalidraw')}
          >
            <p>Board pane</p>
            <div style={{ position: 'relative', width: 800, height: 500 }}>
              <ExcalidrawDocEditor provider={provider} canClaimFocus={false} announce={() => {}} />
            </div>
          </section>
        </InDocument>
      );
    }

    const view = renderWithI18n(<PageBesideBoard />);
    const boardPane = view.getByTestId('board-pane');
    await waitFor(() => interactiveCanvas(boardPane));
    expect(system.awareness?.getLocalState()).toEqual(pagePresence);
    expect(provider.awareness?.getLocalState()).toBeNull();

    await userEvent.click(page.getByText('Board pane'));

    await waitFor(() =>
      expect(system.awareness?.getLocalState()).toMatchObject({
        humanPresence: { currentDoc: 'board.excalidraw', user: { type: 'human' } },
      }),
    );
  });
});
