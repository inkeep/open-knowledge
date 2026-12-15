import * as excalidraw from '@excalidraw/excalidraw';
import { cleanup, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { CollaborationSession } from '@/lib/collaboration-session';
import { createBoardPresencePublisher } from '@/lib/excalidraw-presence.ts';
import { serializeScene } from '@/lib/excalidraw-scene.ts';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const live = vi.hoisted(() => {
  class FakeProvider {
    static instances: FakeProvider[] = [];
    readonly name: string;
    readonly document: import('yjs').Doc;
    readonly awareness: import('y-protocols/awareness').Awareness;
    private readonly listeners = new Map<string, (() => void)[]>();

    constructor(
      configuration: { name: string; document: import('yjs').Doc },
      awareness: import('y-protocols/awareness').Awareness,
    ) {
      this.name = configuration.name;
      this.document = configuration.document;
      this.awareness = awareness;
      FakeProvider.instances.push(this);
    }

    on(event: string, listener: () => void) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    }

    emitSynced() {
      for (const listener of this.listeners.get('synced') ?? []) listener();
    }

    destroy() {
      this.awareness.destroy();
    }
  }
  const session = { id: 'board-cursors-session' } as unknown as CollaborationSession;
  return { FakeProvider, session };
});

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => live.session,
}));
vi.mock('@/lib/managed-collaboration-provider', () => ({
  createCollaborationProvider: (configuration: { name: string; document: Y.Doc }) => {
    const awareness = new Awareness(configuration.document);
    awareness.setLocalState(null);
    return new live.FakeProvider(configuration, awareness);
  },
  manageCollaborationProvider: () => ({ suspended: false, dispose: () => {} }),
}));

const { disposeLiveDocPool } = await import('./live-doc-pool.ts');
const { ExcalidrawEmbed } = await import('./ExcalidrawEmbed');

const EXPORT_PADDING = 10;
const ARROW_SIZE_TOLERANCE_PX = 0.5;
const FRAME = { x: 100, y: 100, width: 200, height: 100 };

const stylesheet = document.createElement('style');
const people: Awareness[] = [];
let boardScene = '';
let framedBoardScene = '';
let emptyBoardScene = '';

beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
  const appState = excalidraw.restoreAppState({}, null);
  boardScene = serializeScene(
    excalidraw,
    excalidraw.restoreElements(
      [{ id: 'box', type: 'rectangle', x: 100, y: 100, width: 200, height: 100 }],
      null,
    ),
    appState,
    {},
  );
  framedBoardScene = serializeScene(
    excalidraw,
    excalidraw.restoreElements(
      [
        { id: 'frame', type: 'frame', name: 'Flow', ...FRAME },
        {
          id: 'spill',
          type: 'rectangle',
          x: 250,
          y: 150,
          width: 100,
          height: 30,
          frameId: 'frame',
        },
        { id: 'speck', type: 'rectangle', x: -500, y: 150, width: 0, height: 0 },
      ],
      null,
    ),
    appState,
    {},
  );
  emptyBoardScene = serializeScene(excalidraw, excalidraw.restoreElements([], null), appState, {});
});

afterEach(() => {
  cleanup();
  disposeLiveDocPool();
  live.FakeProvider.instances.length = 0;
  for (const person of people.splice(0)) person.destroy();
});

afterAll(() => stylesheet.remove());

function relay(from: Awareness, to: Awareness): void {
  from.on(
    'update',
    (
      { added, updated, removed }: Record<'added' | 'updated' | 'removed', number[]>,
      origin: unknown,
    ) => {
      if (origin === 'relay') return;
      applyAwarenessUpdate(
        to,
        encodeAwarenessUpdate(from, [...added, ...updated, ...removed]),
        'relay',
      );
    },
  );
}

function boardConnection(): Promise<InstanceType<typeof live.FakeProvider>> {
  return waitFor(() => {
    const provider = live.FakeProvider.instances.find(
      (instance) => instance.name === 'tests/board.excalidraw',
    );
    if (provider === undefined) throw new Error('the embed has not connected to the board');
    return provider;
  });
}

async function adaAloneOnTheBoard(scene = boardScene): Promise<(x: number, y: number) => void> {
  const connection = await boardConnection();
  const ada = new Awareness(new Y.Doc());
  people.push(ada);
  ada.setLocalState({ user: { type: 'human', name: 'Ada', color: '#000', tabId: 'tab-ada' } });
  relay(connection.awareness, ada);
  relay(ada, connection.awareness);
  applyAwarenessUpdate(
    ada,
    encodeAwarenessUpdate(connection.awareness, [connection.awareness.clientID]),
    'relay',
  );
  applyAwarenessUpdate(connection.awareness, encodeAwarenessUpdate(ada, [ada.clientID]), 'relay');
  const publisher = createBoardPresencePublisher(ada);
  connection.document.getText('source').insert(0, scene);
  connection.emitSynced();
  return (x, y) => publisher.movePointer({ x, y, tool: 'pointer' }, 'up');
}

function expectedFramedPoint(image: Element, x: number, y: number): [number, number] {
  const rect = image.getBoundingClientRect();
  const unit = rect.width / (FRAME.width + 2 * EXPORT_PADDING);
  return [
    rect.left + (x - FRAME.x + EXPORT_PADDING) * unit,
    rect.bottom - (FRAME.y + FRAME.height + EXPORT_PADDING - y) * unit,
  ];
}

function expectedPoint(image: Element, x: number, y: number): [number, number] {
  const rect = image.getBoundingClientRect();
  const width = 200 + 2 * EXPORT_PADDING;
  const height = 100 + 2 * EXPORT_PADDING;
  return [
    rect.left + ((x - 100 + EXPORT_PADDING) / width) * rect.width,
    rect.top + ((y - 100 + EXPORT_PADDING) / height) * rect.height,
  ];
}

function cursorIn(scope: Element): Element {
  const cursor = scope.querySelector('[data-board-cursor="Ada"]');
  if (cursor === null) throw new Error('no cursor for Ada');
  return cursor;
}

function arrowWidth(cursor: Element): number {
  const arrow = cursor.querySelector('svg');
  if (arrow === null) throw new Error('the cursor has no arrow');
  return arrow.getBoundingClientRect().width;
}

function expectTipAt(cursor: Element, [left, top]: [number, number]): void {
  const rect = cursor.getBoundingClientRect();
  expect(Math.abs(rect.left - left)).toBeLessThan(1.5);
  expect(Math.abs(rect.top - top)).toBeLessThan(1.5);
}

describe('a board embedded in a page', () => {
  test('shows where the one person on the board is pointing, and stops when they point off the picture', async () => {
    renderWithI18n(
      <TooltipProvider>
        <div style={{ width: 600 }}>
          <ExcalidrawEmbed src="/tests/board.excalidraw" title="Flow board" />
        </div>
      </TooltipProvider>,
    );
    const pointAt = await adaAloneOnTheBoard();
    const image = await page.getByRole('img', { name: 'Flow board' }).findElement();

    pointAt(120, 110);

    await waitFor(() => {
      const cursor = cursorIn(document.body);
      expectTipAt(cursor, expectedPoint(image, 120, 110));
      expect(cursor.textContent).toBe('Ada');
    });

    pointAt(600, 110);

    await waitFor(() => expect(document.querySelector('[data-board-cursor]')).toBeNull());
  });

  test('keeps the cursor on the same spot of the board, at the same size, through an animated zoom in the full-screen view', async () => {
    renderWithI18n(
      <TooltipProvider>
        <ExcalidrawEmbed src="/tests/board.excalidraw" title="Flow board" expandOpen />
      </TooltipProvider>,
    );
    const pointAt = await adaAloneOnTheBoard();
    const dialog = page.getByRole('dialog', { name: 'Flow board' });
    const image = await dialog.getByRole('img', { name: 'Flow board' }).findElement();
    const dialogElement = dialog.element();

    pointAt(250, 180);
    await waitFor(() => {
      expect(dialogElement.getAnimations({ subtree: true })).toHaveLength(0);
      expectTipAt(cursorIn(dialogElement), expectedPoint(image, 250, 180));
    });
    const arrowBefore = arrowWidth(cursorIn(dialogElement));
    const widthBefore = image.getBoundingClientRect().width;

    const zoomStarted = new Promise<Animation>((resolve, reject) => {
      image.addEventListener(
        'transitionrun',
        () => {
          const [running] = image.getAnimations();
          if (running === undefined) {
            reject(new Error('the zoom started a transition with no animation'));
            return;
          }
          running.pause();
          resolve(running);
        },
        { once: true },
      );
    });
    await userEvent.click(dialog.getByRole('button', { name: 'Zoom in' }));
    const zoom = await zoomStarted;
    zoom.currentTime = Number(zoom.effect?.getComputedTiming().duration) / 2;

    await waitFor(() => {
      expect(image.getBoundingClientRect().width).toBeGreaterThan(widthBefore);
      expectTipAt(cursorIn(dialogElement), expectedPoint(image, 250, 180));
    });

    zoom.finish();

    await waitFor(() => {
      expect(image.getAnimations()).toHaveLength(0);
      expectTipAt(cursorIn(dialogElement), expectedPoint(image, 250, 180));
    });
    expect(Math.abs(arrowWidth(cursorIn(dialogElement)) - arrowBefore)).toBeLessThan(
      ARROW_SIZE_TOLERANCE_PX,
    );
  });

  test('shows where the person points on a board whose topmost shape is a frame', async () => {
    renderWithI18n(
      <TooltipProvider>
        <div style={{ width: 600 }}>
          <ExcalidrawEmbed src="/tests/board.excalidraw" title="Flow board" />
        </div>
      </TooltipProvider>,
    );
    const pointAt = await adaAloneOnTheBoard(framedBoardScene);
    const image = await page.getByRole('img', { name: 'Flow board' }).findElement();

    pointAt(120, 190);

    await waitFor(() => expectTipAt(cursorIn(document.body), expectedFramedPoint(image, 120, 190)));
  });

  test('moves the cursor with the board in the same frame as a wheel zoom in the full-screen view', async () => {
    renderWithI18n(
      <TooltipProvider>
        <ExcalidrawEmbed src="/tests/board.excalidraw" title="Flow board" expandOpen />
      </TooltipProvider>,
    );
    const pointAt = await adaAloneOnTheBoard();
    const dialog = page.getByRole('dialog', { name: 'Flow board' });
    const image = await dialog.getByRole('img', { name: 'Flow board' }).findElement();
    const dialogElement = dialog.element();
    if (!(image instanceof HTMLImageElement) || image.parentElement === null) {
      throw new Error('the full-screen view has no board picture in a canvas');
    }
    const canvas = image.parentElement;

    pointAt(250, 180);
    await waitFor(() => {
      expect(image.style.transform).not.toBe('');
      expect(dialogElement.getAnimations({ subtree: true })).toHaveLength(0);
      expectTipAt(cursorIn(dialogElement), expectedPoint(image, 250, 180));
    });
    const widthBefore = image.getBoundingClientRect().width;
    const atZoom = new Promise<{ width: number; tip: DOMRect; expected: [number, number] }>(
      (resolve) => {
        const onChange = (event: Event) => {
          if (!(event instanceof CustomEvent) || !(event.detail.scale > 1)) return;
          image.removeEventListener('panzoomchange', onChange);
          resolve({
            width: image.getBoundingClientRect().width,
            tip: cursorIn(dialogElement).getBoundingClientRect(),
            expected: expectedPoint(image, 250, 180),
          });
        };
        image.addEventListener('panzoomchange', onChange);
      },
    );
    const box = canvas.getBoundingClientRect();
    canvas.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: -100,
        ctrlKey: true,
        clientX: box.left + box.width / 2,
        clientY: box.top + box.height / 2,
        bubbles: true,
        cancelable: true,
      }),
    );

    const zoomed = await atZoom;
    expect(zoomed.width).toBeGreaterThan(widthBefore);
    expect(Math.abs(zoomed.tip.left - zoomed.expected[0])).toBeLessThan(1.5);
    expect(Math.abs(zoomed.tip.top - zoomed.expected[1])).toBeLessThan(1.5);
  });

  test('does not tell the board it is being watched while the board has nothing drawn on it', async () => {
    renderWithI18n(
      <TooltipProvider>
        <ExcalidrawEmbed src="/tests/board.excalidraw" title="Flow board" />
      </TooltipProvider>,
    );
    const connection = await boardConnection();
    connection.document.getText('source').insert(0, emptyBoardScene);
    connection.emitSynced();
    await page.getByRole('img', { name: 'Flow board' }).findElement();

    expect(connection.awareness.getLocalState()).toBeNull();

    connection.document.transact(() => {
      const source = connection.document.getText('source');
      source.delete(0, source.length);
      source.insert(0, boardScene);
    });

    await waitFor(() => expect(connection.awareness.getLocalState()).toEqual({ watching: true }));
  });
});
