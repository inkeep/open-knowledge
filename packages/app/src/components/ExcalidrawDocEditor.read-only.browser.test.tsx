import * as excalidraw from '@excalidraw/excalidraw';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markReadOnlyDocumentProvider } from '@/editor/read-only-document';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { readBoard, serializeScene } from '@/lib/excalidraw-scene.ts';
import { applyExcalidrawSourcePlan, planExcalidrawSourceUpdate } from '@/lib/excalidraw-source.ts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ExcalidrawDocEditor } from './ExcalidrawDocEditor';

const FIRST_BOARD_START_TIMEOUT_MS = 10_000;
const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const disposers: (() => void)[] = [];

type ClientState = 'file view' | 'Project Viewer' | 'Project Editor';

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  for (const dispose of disposers.splice(0)) dispose();
});

function seededDocument(): Y.Doc {
  const document = new Y.Doc();
  const elements = excalidraw.restoreElements(
    [{ id: 'seed', type: 'rectangle', x: 20, y: 300, width: 60, height: 40 }],
    null,
  );
  document
    .getText('source')
    .insert(0, serializeScene(excalidraw, elements, excalidraw.restoreAppState({}, null), {}));
  disposers.push(() => document.destroy());
  return document;
}

function openBoard(state: ClientState, document: Y.Doc): HTMLElement {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1',
    name: 'board.excalidraw',
    document,
    autoConnect: false,
  });
  disposers.push(() => provider.destroy());
  if (state === 'file view') markReadOnlyDocumentProvider(provider);
  else {
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor(state === 'Project Viewer' ? 'viewer' : 'editor'));
  }
  const { getByTestId } = renderWithI18n(
    <div data-testid="pane" style={{ position: 'relative', width: 800, height: 500 }}>
      <ExcalidrawDocEditor provider={provider} canClaimFocus={false} announce={() => {}} />
    </div>,
  );
  return getByTestId('pane');
}

function interactiveCanvas(pane: HTMLElement): HTMLCanvasElement {
  const canvas = pane.querySelector<HTMLCanvasElement>('canvas.excalidraw__canvas.interactive');
  if (canvas === null) throw new Error('the board has no interactive canvas yet');
  return canvas;
}

function drag(pane: HTMLElement, from: [number, number], to: [number, number]): void {
  const box = interactiveCanvas(pane).getBoundingClientRect();
  const pointer = (type: string, [x, y]: [number, number]) =>
    new PointerEvent(type, {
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
  act(() => {
    interactiveCanvas(pane).dispatchEvent(pointer('pointerdown', from));
    interactiveCanvas(pane).dispatchEvent(pointer('pointermove', to));
    window.dispatchEvent(pointer('pointerup', to));
  });
}

function storedIds(document: Y.Doc): string[] {
  const reading = readBoard(excalidraw, document.getText('source').toString());
  if (reading.kind !== 'board') throw new Error('the stored board cannot be read');
  return reading.scene.elements.filter((element) => !element.isDeleted).map(({ id }) => id);
}

function peerDraws(document: Y.Doc): void {
  const text = document.getText('source');
  const before = readBoard(excalidraw, text.toString());
  if (before.kind !== 'board') throw new Error('the peer cannot read the board');
  const { elements, appState, files } = before.scene;
  const drawn = excalidraw.restoreElements(
    [{ id: 'peer', type: 'ellipse', x: 400, y: 100, width: 50, height: 50 }],
    null,
  );
  const plan = planExcalidrawSourceUpdate(
    text.toString(),
    serializeScene(excalidraw, elements, appState, files),
    serializeScene(excalidraw, [...elements, ...drawn], appState, files),
  );
  if (plan === undefined) throw new Error('the peer cannot plan its write');
  act(() => {
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(document));
    expect(applyExcalidrawSourcePlan(remote.getText('source'), plan)).toBe(true);
    Y.applyUpdate(document, Y.encodeStateAsUpdate(remote), 'peer');
    remote.destroy();
  });
}

function recordLocalWrites(document: Y.Doc): () => number {
  let writes = 0;
  const count = (_update: Uint8Array, origin: unknown) => {
    if (origin !== 'peer') writes += 1;
  };
  document.on('update', count);
  return () => {
    document.off('update', count);
    return writes;
  };
}

beforeAll(async () => {
  const pane = openBoard('Project Editor', seededDocument());
  await waitFor(() => interactiveCanvas(pane), { timeout: FIRST_BOARD_START_TIMEOUT_MS });
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

describe.each(['file view', 'Project Viewer'] as const)('a drawing opened in the %s', (state) => {
  test('renders with no drawing tools and saves nothing', async () => {
    const document = seededDocument();
    const writes = recordLocalWrites(document);
    const pane = openBoard(state, document);
    await waitFor(() => interactiveCanvas(pane));
    expect(pane.querySelector('[data-testid="toolbar-rectangle"]')).toBeNull();
    await userEvent.click(interactiveCanvas(pane));
    await userEvent.keyboard("r{ControlOrMeta>}'{/ControlOrMeta}");
    drag(pane, [100, 100], [220, 180]);
    peerDraws(document);
    await waitFor(() => expect(storedIds(document)).toEqual(['seed', 'peer']));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(writes()).toBe(0);
  });
});

function racedDocument(): Y.Doc {
  const document = seededDocument();
  const text = document.getText('source');
  const source = text.toString();
  const [shape] = (JSON.parse(source) as { elements: Record<string, unknown>[] }).elements;
  const newer = { ...shape, x: 200, version: Number(shape.version) + 1 };
  const firstElement = source.indexOf('{', source.indexOf('"elements"'));
  text.insert(firstElement, JSON.stringify(newer));
  return document;
}

describe.each(['file view', 'Project Viewer'] as const)(
  'a drawing a race left with two copies of one shape, opened in the %s',
  (state) => {
    test('opens the board and saves nothing', async () => {
      const document = racedDocument();
      const raced = document.getText('source').toString();
      const writes = recordLocalWrites(document);
      const pane = openBoard(state, document);
      await waitFor(() => interactiveCanvas(pane));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(writes()).toBe(0);
      expect(document.getText('source').toString()).toBe(raced);
    });
  },
);

test('a Brain Editor who opens a drawing a race left with two copies of one shape repairs it', async () => {
  const document = racedDocument();
  const pane = openBoard('Project Editor', document);
  await waitFor(() => interactiveCanvas(pane));
  await waitFor(() =>
    expect(JSON.parse(document.getText('source').toString()).elements).toEqual([
      expect.objectContaining({ id: 'seed', x: 200 }),
    ]),
  );
});

function unreadableDocument(): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, '{\n  "type": "excalidraw",\n  "elements": [][]\n');
  disposers.push(() => document.destroy());
  return document;
}

describe('a drawing whose saved text cannot be read', () => {
  test('tells a Brain Viewer to look in the Timeline without offering a restore', async () => {
    const pane = openBoard('Project Viewer', unreadableDocument());
    const notice = await waitFor(() => getUnreadableNotice(pane));

    expect(notice.textContent).toContain("isn't a valid Excalidraw drawing");
    expect(notice.textContent).not.toContain('Restore an earlier version');
    expect(within(notice).getByRole('button', { name: 'Open Timeline' })).toBeTruthy();
  });

  test('tells a Brain Editor to restore an earlier version from the Timeline', async () => {
    const pane = openBoard('Project Editor', unreadableDocument());
    const notice = await waitFor(() => getUnreadableNotice(pane));

    expect(notice.textContent).toContain('Restore an earlier version from the Timeline.');
    expect(within(notice).getByRole('button', { name: 'Open Timeline' })).toBeTruthy();
  });
});

function getUnreadableNotice(pane: HTMLElement): HTMLElement {
  return within(pane).getByRole('region', { name: "This board can't be read" });
}

test('a drawing opened by a Brain Editor takes a drawn shape', async () => {
  const document = seededDocument();
  const pane = openBoard('Project Editor', document);
  await waitFor(() => interactiveCanvas(pane));
  const rectangle = pane.querySelector<HTMLElement>('[data-testid="toolbar-rectangle"]');
  expect(rectangle).not.toBeNull();
  await userEvent.click(rectangle as HTMLElement);
  drag(pane, [100, 100], [220, 180]);
  await waitFor(() => expect(storedIds(document)).toHaveLength(2));
});
