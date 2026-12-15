import * as excalidraw from '@excalidraw/excalidraw';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { readBoard, serializeScene } from '@/lib/excalidraw-scene.ts';
import { applyExcalidrawSourcePlan, planExcalidrawSourceUpdate } from '@/lib/excalidraw-source.ts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ExcalidrawDocEditor } from './ExcalidrawDocEditor';

const FIRST_BOARD_START_TIMEOUT_MS = 10_000;
const RELAYED = Symbol('relayed');
const disposers: (() => void)[] = [];

function closeBoards(): void {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
}

afterEach(closeBoards);

function seedBoard(): string {
  const elements = excalidraw.restoreElements(
    [
      { id: 'left', type: 'rectangle', x: 20, y: 300, width: 60, height: 40 },
      { id: 'right', type: 'rectangle', x: 460, y: 300, width: 60, height: 40 },
    ],
    null,
  );
  return serializeScene(excalidraw, elements, excalidraw.restoreAppState({}, null), {});
}

interface RelayedPeers {
  readonly owner: Y.Doc;
  readonly member: Y.Doc;
  readonly disconnect: () => void;
  readonly reconnect: () => void;
}

function relayedPeers(): RelayedPeers {
  const owner = new Y.Doc();
  const member = new Y.Doc();
  let connected = true;
  owner.getText('source').insert(0, seedBoard());
  Y.applyUpdate(member, Y.encodeStateAsUpdate(owner), RELAYED);
  owner.on('update', (update: Uint8Array, origin: unknown) => {
    if (connected && origin !== RELAYED) Y.applyUpdate(member, update, RELAYED);
  });
  member.on('update', (update: Uint8Array, origin: unknown) => {
    if (connected && origin !== RELAYED) Y.applyUpdate(owner, update, RELAYED);
  });
  disposers.push(() => {
    owner.destroy();
    member.destroy();
  });
  return {
    owner,
    member,
    disconnect: () => {
      connected = false;
    },
    reconnect: () => {
      connected = true;
      act(() => {
        Y.applyUpdate(member, Y.encodeStateAsUpdate(owner, Y.encodeStateVector(member)), RELAYED);
        Y.applyUpdate(owner, Y.encodeStateAsUpdate(member, Y.encodeStateVector(owner)), RELAYED);
      });
    },
  };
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

function openOwnerBoard(owner: Y.Doc): HTMLElement {
  const { getByTestId } = renderWithI18n(
    <div data-testid="owner-pane" style={{ position: 'relative', width: 800, height: 500 }}>
      <ExcalidrawDocEditor
        provider={providerFor(owner, 'board.excalidraw')}
        canClaimFocus={false}
        announce={() => {}}
      />
    </div>,
  );
  return getByTestId('owner-pane');
}

beforeAll(async () => {
  const pane = openOwnerBoard(relayedPeers().owner);
  await waitFor(() => interactiveCanvas(pane), { timeout: FIRST_BOARD_START_TIMEOUT_MS });
  closeBoards();
});

type StoredElements = ReturnType<typeof excalidraw.restoreElements>;

function peerWrites(member: Y.Doc, edit: (elements: StoredElements) => StoredElements): void {
  const text = member.getText('source');
  const before = readBoard(excalidraw, text.toString());
  if (before.kind !== 'board') throw new Error('the peer cannot read the board');
  const { elements, appState, files } = before.scene;
  const plan = planExcalidrawSourceUpdate(
    text.toString(),
    serializeScene(excalidraw, elements, appState, files),
    serializeScene(excalidraw, edit(elements), appState, files),
  );
  if (plan === undefined) throw new Error('the peer cannot plan its write');
  act(() => {
    expect(applyExcalidrawSourcePlan(text, plan)).toBe(true);
  });
}

function peerDraws(member: Y.Doc, ellipse: { width: number; height: number }): void {
  peerWrites(member, (elements) => {
    const previous = elements.find((element) => element.id === 'peer-ellipse');
    const drawn =
      previous === undefined
        ? excalidraw.restoreElements(
            [{ id: 'peer-ellipse', type: 'ellipse', x: 400, y: 100, ...ellipse }],
            null,
          )
        : [excalidraw.newElementWith(previous, ellipse)];
    return [...elements.filter((element) => element.id !== 'peer-ellipse'), ...drawn];
  });
}

function peerErases(member: Y.Doc, id: string): void {
  peerWrites(member, (elements) => elements.filter((element) => element.id !== id));
}

function storedIds(document: Y.Doc): string[] {
  const reading = readBoard(excalidraw, document.getText('source').toString());
  if (reading.kind !== 'board') throw new Error('the stored board cannot be read');
  return reading.scene.elements.filter((element) => !element.isDeleted).map(({ id }) => id);
}

function interactiveCanvas(pane: HTMLElement): HTMLCanvasElement {
  const canvas = pane.querySelector<HTMLCanvasElement>('canvas.excalidraw__canvas.interactive');
  if (canvas === null) throw new Error('the board has no interactive canvas yet');
  return canvas;
}

async function chooseTool(pane: HTMLElement, tool: 'rectangle' | 'ellipse'): Promise<void> {
  const input = pane.querySelector<HTMLElement>(`[data-testid="toolbar-${tool}"]`);
  if (input === null) throw new Error(`the board has no ${tool} tool`);
  await userEvent.click(input);
}

function pointerAt(
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  pane: HTMLElement,
  x: number,
  y: number,
): PointerEvent {
  const box = interactiveCanvas(pane).getBoundingClientRect();
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    clientX: box.left + x,
    clientY: box.top + y,
  });
}

function pressAt(pane: HTMLElement, x: number, y: number): void {
  act(() => {
    interactiveCanvas(pane).dispatchEvent(pointerAt('pointerdown', pane, x, y));
  });
}

function moveTo(pane: HTMLElement, x: number, y: number): void {
  act(() => {
    interactiveCanvas(pane).dispatchEvent(pointerAt('pointermove', pane, x, y));
  });
}

function releaseAt(pane: HTMLElement, x: number, y: number): void {
  act(() => {
    window.dispatchEvent(pointerAt('pointerup', pane, x, y));
  });
}

interface DrawnShape {
  readonly type: string;
  readonly width: number;
  readonly height: number;
}

function drawnShapes(document: Y.Doc): DrawnShape[] {
  const reading = readBoard(excalidraw, document.getText('source').toString());
  if (reading.kind !== 'board') throw new Error('the stored board cannot be read');
  return reading.scene.elements
    .filter((element) => !element.isDeleted && element.id !== 'left' && element.id !== 'right')
    .map(({ type, width, height }) => ({ type, width, height }));
}

function shapeOf(document: Y.Doc, type: string): DrawnShape | undefined {
  return drawnShapes(document).find((shape) => shape.type === type);
}

describe('two people drawing on one board at the same moment', () => {
  test('keeps the shape one person is still dragging when the other person draws a shape', async () => {
    const { owner, member } = relayedPeers();
    const ownerPane = openOwnerBoard(owner);
    await waitFor(() => interactiveCanvas(ownerPane));
    await chooseTool(ownerPane, 'rectangle');

    pressAt(ownerPane, 100, 100);
    moveTo(ownerPane, 140, 130);
    await waitFor(() =>
      expect(shapeOf(member, 'rectangle')).toMatchObject({ width: 40, height: 30 }),
    );

    peerDraws(member, { width: 10, height: 10 });
    peerDraws(member, { width: 80, height: 90 });
    expect(shapeOf(owner, 'ellipse')).toMatchObject({ width: 80, height: 90 });

    moveTo(ownerPane, 220, 180);
    releaseAt(ownerPane, 220, 180);

    await waitFor(() => {
      for (const document of [owner, member]) {
        expect(drawnShapes(document)).toHaveLength(2);
        expect(drawnShapes(document)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'rectangle', width: 120, height: 80 }),
            expect.objectContaining({ type: 'ellipse', width: 80, height: 90 }),
          ]),
        );
      }
    });
  });

  test('keeps a shape the other person erased off the board when this person draws next', async () => {
    const { owner, member } = relayedPeers();
    const ownerPane = openOwnerBoard(owner);
    await waitFor(() => interactiveCanvas(ownerPane));
    await chooseTool(ownerPane, 'rectangle');

    peerErases(member, 'left');
    expect(storedIds(owner)).toEqual(['right']);

    pressAt(ownerPane, 100, 100);
    moveTo(ownerPane, 220, 180);
    releaseAt(ownerPane, 220, 180);

    await waitFor(() =>
      expect(shapeOf(member, 'rectangle')).toMatchObject({ width: 120, height: 80 }),
    );
    for (const document of [owner, member]) {
      expect(storedIds(document)).not.toContain('left');
      expect(storedIds(document)).toHaveLength(2);
    }
  });
});

describe('two people changing the same shape at the same moment', () => {
  test('keeps the board open and settles every copy on the change Excalidraw keeps', async () => {
    const { owner, member, disconnect, reconnect } = relayedPeers();
    const ownerPane = openOwnerBoard(owner);
    await waitFor(() => interactiveCanvas(ownerPane));

    disconnect();
    const drag = (x: number) => (elements: StoredElements) =>
      elements.map((element) =>
        element.id === 'left' ? excalidraw.newElementWith(element, { x }) : element,
      );
    peerWrites(owner, drag(50));
    peerWrites(member, drag(70));
    const written = [owner, member].map((document) => {
      const reading = readBoard(excalidraw, document.getText('source').toString());
      if (reading.kind !== 'board') throw new Error('a peer cannot read its own write');
      const left = reading.scene.elements.find((element) => element.id === 'left');
      if (left === undefined) throw new Error('a peer lost the shape it dragged');
      return left;
    });
    const kept = written[0].versionNonce <= written[1].versionNonce ? written[0] : written[1];
    reconnect();

    await waitFor(() => {
      for (const document of [owner, member]) {
        const saved = JSON.parse(document.getText('source').toString()) as {
          elements: { id: string; x: number; versionNonce: number }[];
        };
        expect(saved.elements.filter((element) => element.id === 'left')).toEqual([
          expect.objectContaining({ x: kept.x, versionNonce: kept.versionNonce }),
        ]);
      }
    });
    expect(owner.getText('source').toString()).toBe(member.getText('source').toString());
    expect(interactiveCanvas(ownerPane)).toBeTruthy();
  });
});

describe('a board hidden by a tab switch and shown again', () => {
  test('keeps the edits the other person made to the shared board', async () => {
    const { owner, member } = relayedPeers();
    const provider = providerFor(owner, 'board.excalidraw');
    const board = (mode: 'visible' | 'hidden') => (
      <div data-testid="owner-pane" style={{ position: 'relative', width: 800, height: 500 }}>
        <Activity mode={mode}>
          <ExcalidrawDocEditor provider={provider} canClaimFocus={false} announce={() => {}} />
        </Activity>
      </div>
    );
    const { getByTestId, rerender } = renderWithI18n(board('visible'));
    const ownerPane = getByTestId('owner-pane');
    await waitFor(() => interactiveCanvas(ownerPane));

    peerErases(member, 'left');
    rerender(board('hidden'));
    peerDraws(member, { width: 80, height: 90 });
    rerender(board('visible'));
    await chooseTool(ownerPane, 'rectangle');

    pressAt(ownerPane, 100, 100);
    moveTo(ownerPane, 220, 180);
    releaseAt(ownerPane, 220, 180);

    await waitFor(() =>
      expect(shapeOf(member, 'rectangle')).toMatchObject({ width: 120, height: 80 }),
    );
    for (const document of [owner, member]) {
      expect(storedIds(document)).not.toContain('left');
      expect(storedIds(document)).toHaveLength(3);
      expect(storedIds(document)).toContain('right');
      expect(drawnShapes(document)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'rectangle', width: 120, height: 80 }),
          expect.objectContaining({ type: 'ellipse', width: 80, height: 90 }),
        ]),
      );
    }
  });
});
