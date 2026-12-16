import * as excalidraw from '@excalidraw/excalidraw';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { serializeScene } from '@/lib/excalidraw-scene.ts';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { ExcalidrawDocEditor } from './ExcalidrawDocEditor';

const FIRST_BOARD_START_TIMEOUT_MS = 10_000;

const UNREADABLE_BOARD =
  '{\n  "type": "excalidraw",\n  "version": 2,\n  "elements": [\n    {\n      "id": "box",\n      "boundElements": [][]\n';

function rectangle(id: string, x: number, versionNonce: number, updated: number) {
  return {
    id,
    type: 'rectangle',
    x,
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
    index: id === 'alpha' ? 'a0' : 'a1',
    roundness: null,
    seed: id === 'alpha' ? 1 : 2,
    version: 1,
    versionNonce,
    isDeleted: false,
    boundElements: null,
    updated,
    link: null,
    locked: false,
    customRaw: id === 'alpha' ? 'emoji 😀' : 'second',
  };
}

function styledBoard(): string {
  const alpha = JSON.stringify(rectangle('alpha', 10, 101, 1001), null, '\t').replaceAll(
    '\n',
    '\r\n',
  );
  const beta = JSON.stringify(rectangle('beta', 30, 202, 2002), null, '\t');
  return `﻿{\r\n\t"type": "excalidraw",\r\n\t"version": 2,\r\n\t"source": "legacy-origin",\r\n\t"rawNumber": 1e2,\r\n\t"rawString": "\\u0061",\r\n\t"elements": [\r\n${alpha
    .split('\r\n')
    .map((line) => `\t\t${line}`)
    .join('\r\n')},\r\n${beta
    .split('\n')
    .map((line) => `\t\t${line}`)
    .join(
      '\n',
    )}\r\n\t],\r\n\t"appState": { "viewBackgroundColor": "#ffffff", "rawApp": "keep" },\r\n\t"files": {}\r\n}\t `;
}

const disposers: (() => void)[] = [];

function closeBoards(): void {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
}

beforeAll(async () => {
  serveLocalBrainBootstrap({ singleFile: true });
  const document = new Y.Doc();
  document
    .getText('source')
    .insert(0, serializeScene(excalidraw, [], excalidraw.restoreAppState({}, null), {}));
  const { provider } = providerFor(document);
  const pane = openBoardInLoneFileWindow(provider);
  await waitFor(() => interactiveCanvas(pane), { timeout: FIRST_BOARD_START_TIMEOUT_MS });
  closeBoards();
});

beforeEach(() => {
  serveLocalBrainBootstrap({ singleFile: true });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind: 'lone-file', config: {} },
  });
});

afterEach(() => {
  closeBoards();
  Reflect.deleteProperty(window, 'okDesktop');
});

function providerFor(document: Y.Doc): { document: Y.Doc; provider: HocuspocusProvider } {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1',
    name: 'board.excalidraw',
    document,
    autoConnect: false,
  });
  disposers.push(() => {
    provider.destroy();
    document.destroy();
  });
  return { document, provider };
}

function boardHolding(text: string): { document: Y.Doc; provider: HocuspocusProvider } {
  const document = new Y.Doc();
  document.getText('source').insert(0, text);
  return providerFor(document);
}

function openBoardInLoneFileWindow(provider: HocuspocusProvider): HTMLElement {
  const { getByTestId } = render(
    <div data-testid="pane" style={{ position: 'relative', width: 800, height: 500 }}>
      <SingleFileModeProvider>
        <ExcalidrawDocEditor provider={provider} canClaimFocus announce={() => {}} />
      </SingleFileModeProvider>
    </div>,
  );
  return getByTestId('pane');
}

function interactiveCanvas(pane: HTMLElement): HTMLCanvasElement {
  const canvas = pane.querySelector<HTMLCanvasElement>('canvas.excalidraw__canvas.interactive');
  if (canvas === null) throw new Error('the board has no interactive canvas yet');
  return canvas;
}

describe('an Excalidraw board in a lone-file window, which has no Timeline', () => {
  test('moves focus to the notice heading where the window has no Timeline', () => {
    const { provider } = boardHolding(UNREADABLE_BOARD);

    openBoardInLoneFileWindow(provider);

    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: "This board can't be read" }),
    );
  });

  test('offers no history link where the window has no Timeline', () => {
    const { provider } = boardHolding(UNREADABLE_BOARD);

    openBoardInLoneFileWindow(provider);

    expect(screen.getByRole('heading', { name: "This board can't be read" })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open Timeline' })).toBeNull();
  });

  test('the identity notice for a board whose shapes cannot be told apart says to fix the file in a text editor and keeps the saved bytes', async () => {
    const source = styledBoard().replace('"id": "beta"', '"id": "alpha"');
    const { document, provider } = boardHolding(source);
    openBoardInLoneFileWindow(provider);

    const notice = await screen.findByRole('region', { name: 'This board needs source repair' });
    expect(notice.textContent).toContain(
      "Some shapes on this board can't be told apart, so your change wasn't saved. The saved board is unchanged.",
    );
    expect(notice.textContent).toContain('text editor');
    expect(notice.textContent).not.toMatch(/\bIDs?\b/);
    expect(screen.queryByRole('button', { name: 'Open Timeline' })).toBeNull();
    expect(document.getText('source').toString()).toBe(source);
  });
});
