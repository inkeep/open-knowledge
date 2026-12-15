import * as excalidraw from '@excalidraw/excalidraw';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { cssColorToHex } from '@/lib/css-color-to-hex';
import { readBoard, serializeScene } from '@/lib/excalidraw-scene.ts';
import { applyExcalidrawSourcePlan, planExcalidrawSourceUpdate } from '@/lib/excalidraw-source.ts';
import { readTokenColors } from '@/lib/theme-token-colors';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../tests/foundation/theme-cases.test-helper';
import { ExcalidrawDocEditor } from './ExcalidrawDocEditor';

const FIRST_BOARD_START_TIMEOUT_MS = 10_000;
const disposers: (() => void)[] = [];

withAppStylesheet();

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

function seededDocument(storedAppState: Record<string, unknown> = {}): Y.Doc {
  const document = new Y.Doc();
  const elements = excalidraw.restoreElements(
    [{ id: 'seed', type: 'rectangle', x: 20, y: 300, width: 60, height: 40 }],
    null,
  );
  const board = JSON.parse(
    serializeScene(excalidraw, elements, excalidraw.restoreAppState({}, null), {}),
  );
  document
    .getText('source')
    .insert(
      0,
      JSON.stringify({ ...board, appState: { ...board.appState, ...storedAppState } }, null, 2),
    );
  disposers.push(() => document.destroy());
  return document;
}

function openBoard(document: Y.Doc): HTMLElement {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1',
    name: 'board.excalidraw',
    document,
    autoConnect: false,
  });
  disposers.push(() => provider.destroy());
  const { getByTestId } = renderWithI18n(
    <div data-testid="pane" style={{ position: 'relative', width: 800, height: 500 }}>
      <ExcalidrawDocEditor provider={provider} canClaimFocus={false} announce={() => {}} />
    </div>,
  );
  return getByTestId('pane');
}

function boardRoot(pane: HTMLElement): HTMLElement {
  const root = pane.querySelector<HTMLElement>('.excalidraw');
  if (root === null || pane.querySelector('canvas.interactive') === null) {
    throw new Error('the board has not started yet');
  }
  return root;
}

function toolbar(pane: HTMLElement): HTMLElement {
  const island = pane.querySelector<HTMLElement>('.App-toolbar');
  if (island === null) throw new Error('the board has no toolbar');
  return island;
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

function storedIds(document: Y.Doc): string[] {
  const reading = readBoard(excalidraw, document.getText('source').toString());
  if (reading.kind !== 'board') throw new Error('the stored board cannot be read');
  return reading.scene.elements.filter((element) => !element.isDeleted).map(({ id }) => id);
}

function hex(color: string): string | null {
  return cssColorToHex(color, { alpha: true });
}

function savedBackground(document: Y.Doc): unknown {
  return JSON.parse(document.getText('source').toString()).appState.viewBackgroundColor;
}

function canvasPixel(pane: HTMLElement, x: number, y: number): number[] {
  const canvas = pane.querySelector<HTMLCanvasElement>('canvas.excalidraw__canvas.static');
  const context = canvas?.getContext('2d');
  if (!canvas || !context) throw new Error('the board has no drawing canvas');
  const scale = canvas.width / canvas.getBoundingClientRect().width;
  return [...context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data];
}

function emptyCanvasPixel(pane: HTMLElement): number[] {
  return canvasPixel(pane, 700, 450);
}

const SEED_EDGE: [number, number][] = [296, 298, 300, 302, 304].map((y) => [50, y]);
const DRAWN_MARK: [number, number][] = [98, 100, 102].flatMap((x) =>
  [98, 100, 102].map((y): [number, number] => [x, y]),
);

function paintedEmptyPixel(pane: HTMLElement, shape: [number, number][]): number[] {
  const empty = emptyCanvasPixel(pane);
  if (!shape.some(([x, y]) => canvasPixel(pane, x, y).join() !== empty.join())) {
    throw new Error('the shape has not been painted yet');
  }
  return empty;
}

async function paintedBoard(pane: HTMLElement): Promise<void> {
  await waitFor(() => paintedEmptyPixel(pane, SEED_EDGE));
}

async function pickCanvasBackground(pane: HTMLElement, color: string): Promise<void> {
  const trigger = pane.querySelector<HTMLElement>('[data-testid="main-menu-trigger"]');
  if (trigger === null) throw new Error('the board has no main menu');
  act(() => trigger.click());
  const swatch = await waitFor(() => {
    const found = document.querySelector<HTMLElement>(`[data-testid="color-top-pick-${color}"]`);
    if (found === null) throw new Error(`the canvas background picker has no ${color}`);
    return found;
  });
  act(() => swatch.click());
  act(() => trigger.click());
}

function undo(pane: HTMLElement): void {
  const button = pane.querySelector<HTMLElement>('[data-testid="button-undo"]');
  if (button === null) throw new Error('the board has no undo button');
  act(() => button.click());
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

beforeAll(async () => {
  const pane = openBoard(seededDocument());
  await waitFor(() => boardRoot(pane), { timeout: FIRST_BOARD_START_TIMEOUT_MS });
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

describe.each(THEME_CASES)('a board under the $id $kind theme', (theme) => {
  test('draws its controls in the theme mode and colors', async () => {
    applyTheme(theme);
    const pane = openBoard(seededDocument());
    const root = await waitFor(() => boardRoot(pane));
    const tokens = readTokenColors(['--popover', '--primary', '--background']);
    const editor = pane.querySelector<HTMLElement>('[data-excalidraw-doc-editor]');
    if (editor === null) throw new Error('the board editor is not on the page');
    await paintedBoard(pane);

    expect(root.classList.contains('theme--dark')).toBe(theme.kind === 'dark');
    expect(emptyCanvasPixel(pane)[3]).toBe(0);
    expect(hex(getComputedStyle(editor).backgroundColor)).toBe(tokens.get('--background'));
    expect(hex(getComputedStyle(toolbar(pane)).backgroundColor)).toBe(tokens.get('--popover'));
    expect(hex(getComputedStyle(root).getPropertyValue('--color-primary').trim())).toBe(
      tokens.get('--primary'),
    );
  });
});

test('an open board follows the app into dark mode and back without saving anything', async () => {
  const document = seededDocument();
  const before = document.getText('source').toString();
  const pane = openBoard(document);
  const root = await waitFor(() => boardRoot(pane));
  expect(root.classList.contains('theme--dark')).toBe(false);

  act(() => applyTheme({ id: 'default', kind: 'dark' }));
  await waitFor(() => expect(root.classList.contains('theme--dark')).toBe(true));

  act(() => applyTheme({ id: 'default', kind: 'light' }));
  await waitFor(() => expect(root.classList.contains('theme--dark')).toBe(false));
  expect(document.getText('source').toString()).toBe(before);
});

test("a peer's edit to a board saved with a light theme leaves it dark", async () => {
  applyTheme({ id: 'default', kind: 'dark' });
  const document = seededDocument({ theme: 'light' });
  const pane = openBoard(document);
  const root = await waitFor(() => boardRoot(pane));
  expect(root.classList.contains('theme--dark')).toBe(true);

  peerDraws(document);
  await waitFor(() => expect(storedIds(document)).toEqual(['seed', 'peer']));
  await waitFor(() =>
    expect(
      [396, 398, 400, 402, 404].some(
        (x) => canvasPixel(pane, x, 125).join() !== emptyCanvasPixel(pane).join(),
      ),
    ).toBe(true),
  );

  expect(root.classList.contains('theme--dark')).toBe(true);
  expect(emptyCanvasPixel(pane)[3]).toBe(0);
  expect(savedBackground(document)).toBe('#ffffff');
});

test('a board saved with its own background color keeps showing it', async () => {
  const pane = openBoard(seededDocument({ viewBackgroundColor: '#fffce8' }));
  await waitFor(() => boardRoot(pane));
  await paintedBoard(pane);

  expect(emptyCanvasPixel(pane)).toEqual([255, 252, 232, 255]);
});

test('undoing a background picked on a default white board saves white again', async () => {
  applyTheme({ id: 'default', kind: 'dark' });
  const document = seededDocument();
  const pane = openBoard(document);
  await waitFor(() => boardRoot(pane));
  await paintedBoard(pane);

  await pickCanvasBackground(pane, '#fffce8');
  await waitFor(() => expect(savedBackground(document)).toBe('#fffce8'));
  undo(pane);

  await waitFor(() => expect(savedBackground(document)).toBe('#ffffff'));
  await waitFor(() => expect(paintedEmptyPixel(pane, SEED_EDGE)[3]).toBe(0));
});

test('picking white on a board with its own background returns it to the theme background', async () => {
  applyTheme({ id: 'solarized', kind: 'dark' });
  const document = seededDocument({ viewBackgroundColor: '#fffce8' });
  const pane = openBoard(document);
  await waitFor(() => boardRoot(pane));
  await paintedBoard(pane);

  await pickCanvasBackground(pane, '#ffffff');

  await waitFor(() => expect(savedBackground(document)).toBe('#ffffff'));
  await waitFor(() => expect(emptyCanvasPixel(pane)[3]).toBe(0));
});

test('a board saved with no background color opens as it is', async () => {
  const document = seededDocument({ viewBackgroundColor: null });
  const before = document.getText('source').toString();
  const pane = openBoard(document);

  await waitFor(() => boardRoot(pane));
  await paintedBoard(pane);
  expect(document.getText('source').toString()).toBe(before);
});

test('drawing on a default white board keeps white saved in the file', async () => {
  applyTheme({ id: 'solarized', kind: 'dark' });
  const document = seededDocument();
  const pane = openBoard(document);
  await waitFor(() => boardRoot(pane));
  const rectangle = pane.querySelector<HTMLElement>('[data-testid="toolbar-rectangle"]');
  if (rectangle === null) throw new Error('the board has no rectangle tool');
  act(() => rectangle.click());
  drag(pane, [100, 100], [220, 180]);

  await waitFor(() => expect(storedIds(document)).toHaveLength(2));
  expect(savedBackground(document)).toBe('#ffffff');
  await waitFor(() => expect(paintedEmptyPixel(pane, DRAWN_MARK)[3]).toBe(0));
});
