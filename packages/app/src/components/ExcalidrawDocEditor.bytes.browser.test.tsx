import * as excalidraw from '@excalidraw/excalidraw';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { act, cleanup, screen } from '@testing-library/react';
import { findNodeAtLocation, type Node, parseTree } from 'jsonc-parser';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { readBoard, serializeScene } from '@/lib/excalidraw-scene.ts';
import {
  excalidrawCanonicalDeltaEqual,
  excalidrawRawDeltaEqual,
  planExcalidrawSourceUpdate,
} from '@/lib/excalidraw-source.ts';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

type Scene = ReturnType<typeof excalidraw.restoreElements>;
type AppState = ReturnType<typeof excalidraw.restoreAppState>;
type Files = NonNullable<Parameters<typeof excalidraw.serializeAsJSON>[2]>;

interface BoardData {
  readonly elements?: Scene;
  readonly appState?: AppState;
  readonly files?: Files;
}

interface BoardProps {
  readonly initialData?: (() => BoardData | null) | BoardData | null;
  readonly onChange?: (elements: Scene, appState: AppState, files: Files) => void;
  readonly onExcalidrawAPI?: (api: unknown) => void;
}

const firstIndex = 'a0' as Scene[number]['index'];
const secondIndex = 'a1' as Scene[number]['index'];
const thirdIndex = 'a2' as Scene[number]['index'];

let activeElements: Scene = [];
let activeAppState: AppState = excalidraw.restoreAppState({}, null);
let activeFiles: Files = {};
const mountedBoards: BoardProps[] = [];

vi.mock('@excalidraw/excalidraw', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@excalidraw/excalidraw')>();
  return {
    ...actual,
    Excalidraw: (props: BoardProps) => {
      useState(() => {
        const initialData =
          typeof props.initialData === 'function' ? props.initialData() : props.initialData;
        activeElements = initialData?.elements ?? [];
        activeAppState = initialData?.appState ?? actual.restoreAppState({}, null);
        activeFiles = initialData?.files ?? {};
      });
      mountedBoards.push(props);
      useEffect(() => {
        props.onExcalidrawAPI?.({
          addFiles(files: readonly Files[string][]) {
            for (const file of files) {
              activeFiles[file.id] = file;
            }
          },
          getAppState() {
            return activeAppState;
          },
          getSceneElementsIncludingDeleted() {
            return activeElements;
          },
          updateScene(scene: { elements?: Scene; appState?: AppState }) {
            if (scene.elements !== undefined) activeElements = scene.elements;
            if (scene.appState !== undefined) activeAppState = scene.appState;
          },
        });
      }, [props.onExcalidrawAPI]);
      return (
        <button type="button" data-testid="excalidraw-canvas">
          Canvas tool
        </button>
      );
    },
  };
});

const { ExcalidrawDocEditor } = await import('./ExcalidrawDocEditor');

const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  mountedBoards.length = 0;
  activeElements = [];
  activeFiles = {};
  for (const dispose of disposers.splice(0)) dispose();
});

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

function compactMixedBoard(): string {
  const alpha = JSON.stringify(rectangle('alpha', 10, 101, 1001))
    .replace('"x":10', '"x" : 1e1')
    .replace('"customRaw":"emoji 😀"', '"customRaw":"\\u0061","unknown" :  1e2');
  const beta = JSON.stringify(rectangle('beta', 30, 202, 2002)).replace(
    '"customRaw":"second"',
    '"customRaw" : "second","unknown":3e1',
  );
  return `﻿{"type":"excalidraw","version":2,"source":"legacy-origin","elements":[ ${alpha} ,\r\n\t${beta} ],"appState":{"viewBackgroundColor":"#ffffff"},"files":{}}\t`;
}

function sparseBoard(): string {
  return '{"type":"excalidraw","elements":[{"id":"sparse","type":"rectangle"}]}';
}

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

function openBoard(provider: HocuspocusProvider): void {
  render(<ExcalidrawDocEditor provider={provider} canClaimFocus announce={() => {}} />);
}

function receivePeerText(document: Y.Doc, text: string): void {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
  const peerText = peer.getText('source');
  peer.transact(() => {
    peerText.delete(0, peerText.length);
    peerText.insert(0, text);
  });
  act(() => {
    Y.applyUpdate(document, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(document)), peer);
  });
  peer.destroy();
}

function elementNodes(source: string): readonly Node[] {
  const hasBom = source.startsWith('\ufeff');
  const tree = parseTree(hasBom ? source.slice(1) : source);
  expect.assert(tree);
  const node = findNodeAtLocation(tree, ['elements']);
  expect(node?.type).toBe('array');
  return (node?.children ?? []).map((child) => ({
    ...child,
    offset: child.offset + (hasBom ? 1 : 0),
  }));
}

function emitChange(elements: Scene): void {
  activeElements = elements;
  act(() => mountedBoards.at(-1)?.onChange?.(elements, activeAppState, activeFiles));
}

function emitFullChange(elements: Scene, appState: AppState, files: Files): void {
  activeElements = elements;
  activeAppState = appState;
  activeFiles = files;
  act(() => mountedBoards.at(-1)?.onChange?.(elements, appState, files));
}

function replaceOnce(source: string, before: string, after: string): string {
  const at = source.indexOf(before);
  expect(at).toBeGreaterThanOrEqual(0);
  return source.slice(0, at) + after + source.slice(at + before.length);
}

function removeNodeAndFollowingComma(source: string, node: Node, next: Node): string {
  const comma = source.indexOf(',', node.offset + node.length);
  expect(comma).toBeLessThan(next.offset);
  return `${source.slice(0, node.offset)}${source.slice(
    node.offset + node.length,
    comma,
  )}${source.slice(comma + 1)}`;
}

describe('Excalidraw source byte fidelity', () => {
  test('a real element move changes only its semantic scalar tokens and is exactly undoable', () => {
    const source = styledBoard();
    const { document, provider } = boardHolding(source);
    const ytext = document.getText('source');
    const undoManager = new Y.UndoManager(ytext);
    disposers.push(() => undoManager.destroy());
    openBoard(provider);
    const peerSource = source.replace('\t"appState":', '\t"peerRaw": "\\u0062",\r\n\t"appState":');
    receivePeerText(document, peerSource);
    undoManager.clear();
    const rawStringPosition = Y.createRelativePositionFromTypeIndex(
      ytext,
      peerSource.indexOf('"rawString"'),
    );

    const moved = excalidraw.newElementWith(activeElements[0], { x: 42 });
    const before = activeElements[0];
    let expected = peerSource;
    expected = replaceOnce(expected, `\t\t\t"x": ${before.x},`, `\t\t\t"x": ${moved.x},`);
    expected = replaceOnce(
      expected,
      `\t\t\t"version": ${before.version},`,
      `\t\t\t"version": ${moved.version},`,
    );
    expected = replaceOnce(
      expected,
      `\t\t\t"versionNonce": ${before.versionNonce},`,
      `\t\t\t"versionNonce": ${moved.versionNonce},`,
    );
    expected = replaceOnce(
      expected,
      `\t\t\t"updated": ${before.updated},`,
      `\t\t\t"updated": ${moved.updated},`,
    );

    emitChange([moved, ...activeElements.slice(1)]);

    expect(ytext.toString()).toBe(expected);
    expect(ytext.toString()).toContain('\ufeff{\r\n\t"type"');
    expect(ytext.toString()).toContain('\n\t\t\t"id": "beta"');
    expect(ytext.toString()).toContain('"rawNumber": 1e2');
    expect(ytext.toString()).toContain('"rawString": "\\u0061"');
    expect(ytext.toString()).toContain('"peerRaw": "\\u0062"');
    expect(ytext.toString()).toContain('"rawApp": "keep"');
    expect(ytext.toString().endsWith('}\t ')).toBe(true);
    const movedRawString = Y.createAbsolutePositionFromRelativePosition(
      rawStringPosition,
      document,
    );
    expect.assert(movedRawString);
    expect(ytext.toString().slice(movedRawString.index, movedRawString.index + 11)).toBe(
      '"rawString"',
    );

    act(() => undoManager.undo());
    expect(ytext.toString()).toBe(peerSource);
    act(() => undoManager.redo());
    expect(ytext.toString()).toBe(expected);
    const redoneRawString = Y.createAbsolutePositionFromRelativePosition(
      rawStringPosition,
      document,
    );
    expect.assert(redoneRawString);
    expect(ytext.toString().slice(redoneRawString.index, redoneRawString.index + 11)).toBe(
      '"rawString"',
    );
  });

  test('reorders elements by moving their raw slices without rewriting either element', () => {
    const source = styledBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const [alphaNode, betaNode] = elementNodes(source);
    const alphaRaw = source.slice(alphaNode.offset, alphaNode.offset + alphaNode.length);
    const betaRaw = source.slice(betaNode.offset, betaNode.offset + betaNode.length);
    const movedAlphaRaw = alphaRaw.replace('"index": "a0"', '"index": "a1"');
    const movedBetaRaw = betaRaw.replace('"index": "a1"', '"index": "a0"');
    const expected = `${source.slice(0, alphaNode.offset)}${movedBetaRaw}${source.slice(
      alphaNode.offset + alphaNode.length,
      betaNode.offset,
    )}${movedAlphaRaw}${source.slice(betaNode.offset + betaNode.length)}`;

    emitChange([
      { ...activeElements[1], index: firstIndex },
      { ...activeElements[0], index: secondIndex },
    ]);

    expect(document.getText('source').toString()).toBe(expected);
    expect(
      JSON.parse(expected.slice(1)).elements.map((element: { id: string }) => element.id),
    ).toEqual(['beta', 'alpha']);
  });

  test('deletes one element while preserving the surviving raw element and envelope', () => {
    const source = styledBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const [alphaNode, betaNode] = elementNodes(source);
    const expected = removeNodeAndFollowingComma(source, alphaNode, betaNode);

    emitChange([activeElements[1]]);

    expect(document.getText('source').toString()).toBe(expected);
    expect(
      JSON.parse(expected.slice(1)).elements.map((element: { id: string }) => element.id),
    ).toEqual(['beta']);
  });

  test.each(['rectangle', 'ellipse'] as const)(
    'adds one real %s using board-local whitespace only for the new bytes',
    (type) => {
      const source = styledBoard();
      const { document, provider } = boardHolding(source);
      openBoard(provider);
      const existingSlices = elementNodes(source).map((node) =>
        source.slice(node.offset, node.offset + node.length),
      );
      const id = `gamma-${type}`;
      const [added] = excalidraw.convertToExcalidrawElements(
        [{ type, id, x: 70, y: 20, width: 100, height: 50, index: thirdIndex }],
        { regenerateIds: false },
      );

      emitChange([...activeElements, added]);

      const saved = document.getText('source').toString();
      for (const existing of existingSlices) expect(saved).toContain(existing);
      expect(
        JSON.parse(saved.slice(1)).elements.map((element: { id: string }) => element.id),
      ).toEqual(['alpha', 'beta', id]);
      const addedNode = elementNodes(saved)[2];
      const addedRaw = saved.slice(addedNode.offset, addedNode.offset + addedNode.length);
      expect(addedRaw).toContain(`\r\n\t\t\t"id": "${id}"`);
      expect(addedRaw.replaceAll('\r\n', '').includes('\n')).toBe(false);
      expect(saved.endsWith('}\t ')).toBe(true);
    },
  );

  test('admits only empty binding normalization when validating a real added element', () => {
    const source = styledBoard();
    const { provider } = boardHolding(source);
    openBoard(provider);
    const beforeCanonical = serializeScene(excalidraw, activeElements, activeAppState, activeFiles);
    const [added] = excalidraw.convertToExcalidrawElements(
      [{ type: 'rectangle', id: 'gamma', x: 70, y: 20, width: 100, height: 50, index: thirdIndex }],
      { regenerateIds: false },
    );
    const nextCanonical = serializeScene(
      excalidraw,
      [...activeElements, added],
      activeAppState,
      activeFiles,
    );
    const plan = planExcalidrawSourceUpdate(source, beforeCanonical, nextCanonical);
    expect(plan).toBeDefined();
    if (plan === undefined) return;
    const candidate = readBoard(excalidraw, plan.after);
    expect(candidate.kind).toBe('board');
    if (candidate.kind !== 'board') return;
    const candidateCanonical = serializeScene(
      excalidraw,
      candidate.scene.elements,
      candidate.scene.appState,
      candidate.scene.files,
    );
    expect(excalidrawRawDeltaEqual(plan.after, beforeCanonical, nextCanonical)).toBe(true);
    expect(excalidrawCanonicalDeltaEqual(beforeCanonical, nextCanonical, candidateCanonical)).toBe(
      true,
    );

    const boundCandidate = JSON.parse(candidateCanonical) as {
      elements: { boundElements: unknown; x: number }[];
    };
    boundCandidate.elements[2].boundElements = [{ id: 'label', type: 'text' }];
    expect(
      excalidrawCanonicalDeltaEqual(beforeCanonical, nextCanonical, JSON.stringify(boundCandidate)),
    ).toBe(false);

    const movedCandidate = JSON.parse(candidateCanonical) as {
      elements: { boundElements: unknown; x: number }[];
    };
    movedCandidate.elements[2].x += 1;
    expect(
      excalidrawCanonicalDeltaEqual(beforeCanonical, nextCanonical, JSON.stringify(movedCandidate)),
    ).toBe(false);

    const normalizedRaw = JSON.parse(plan.after.slice(1)) as {
      elements: { boundElements: unknown; x: number }[];
    };
    normalizedRaw.elements[2].boundElements = [];
    expect(
      excalidrawRawDeltaEqual(JSON.stringify(normalizedRaw), beforeCanonical, nextCanonical),
    ).toBe(false);
  });

  test('keeps a filtered raw element anchored while visible elements reorder around it', () => {
    const source = styledBoard();
    const nodes = elementNodes(source);
    const filtered = '\t\t{ "id": "selection", "type": "selection", "raw": "keep" },\r\n';
    const sourceWithFiltered = `${source.slice(0, nodes[1].offset)}${filtered}${source.slice(
      nodes[1].offset,
    )}`;
    const { document, provider } = boardHolding(sourceWithFiltered);
    openBoard(provider);

    emitChange([
      { ...activeElements[1], index: firstIndex },
      { ...activeElements[0], index: secondIndex },
    ]);

    const saved = document.getText('source').toString();
    expect(saved).toContain(filtered.slice(0, -2));
    expect(
      JSON.parse(saved.slice(1)).elements.map((element: { id: string }) => element.id),
    ).toEqual(['beta', 'selection', 'alpha']);
  });

  test.each([
    ['duplicate source identities', styledBoard().replace('"id": "beta"', '"id": "alpha"')],
    ['a missing source identity', styledBoard().replace('\t\t\t"id": "beta",\n', '')],
  ])('does not silently drop a scalar edit with %s', (_label, source) => {
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const moved = excalidraw.newElementWith(activeElements[0], { x: 42 });

    emitChange([moved, ...activeElements.slice(1)]);

    const wrote = document.getText('source').toString() !== source;
    const blockedVisibly = screen.queryByRole('heading', {
      name: 'This board needs source repair',
    });
    expect(wrote || blockedVisibly !== null).toBe(true);
  });

  test('moves an element in a compact mixed-format board without rewriting untouched bytes', () => {
    const source = compactMixedBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const before = activeElements[0];
    const moved = excalidraw.newElementWith(before, { x: 42 });
    let expected = source;
    expected = replaceOnce(expected, '"x" : 1e1', `"x" : ${moved.x}`);
    expected = replaceOnce(expected, `"version":${before.version}`, `"version":${moved.version}`);
    expected = replaceOnce(
      expected,
      `"versionNonce":${before.versionNonce}`,
      `"versionNonce":${moved.versionNonce}`,
    );
    expected = replaceOnce(expected, `"updated":${before.updated}`, `"updated":${moved.updated}`);

    emitChange([moved, ...activeElements.slice(1)]);

    expect(document.getText('source').toString()).toBe(expected);
  });

  test('deletes from a compact mixed-format board without rewriting the surviving element', () => {
    const source = compactMixedBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const [alphaNode, betaNode] = elementNodes(source);
    const betaRaw = source.slice(betaNode.offset, betaNode.offset + betaNode.length);
    const expected = removeNodeAndFollowingComma(source, alphaNode, betaNode);

    emitChange([activeElements[1]]);

    const saved = document.getText('source').toString();
    expect(saved).toBe(expected);
    expect(saved).toContain(betaRaw);
  });

  test('adds to a compact mixed-format board without rewriting existing elements', () => {
    const source = compactMixedBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const existingSlices = elementNodes(source).map((node) =>
      source.slice(node.offset, node.offset + node.length),
    );
    const added = { ...activeElements[0], id: 'gamma', x: 70, index: thirdIndex };

    emitChange([...activeElements, added]);

    const saved = document.getText('source').toString();
    for (const existing of existingSlices) expect(saved).toContain(existing);
    expect(saved).toContain('"unknown" :  1e2');
    expect(saved).toContain('"customRaw":"\\u0061"');
  });

  test('adds and removes a real file-map member without rewriting retained raw elements', () => {
    const source = compactMixedBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const rectangles = activeElements;
    const existingSlices = elementNodes(source).map((node) =>
      source.slice(node.offset, node.offset + node.length),
    );
    const image = excalidraw.restoreElements(
      [
        {
          ...rectangle('image', 50, 303, 3003),
          type: 'image',
          fileId: 'file-1',
          index: thirdIndex,
          status: 'saved',
          scale: [1, 1],
          crop: null,
        },
      ] as never,
      null,
    )[0];
    const files = {
      'file-1': {
        id: 'file-1',
        mimeType: 'image/png',
        dataURL: 'data:image/png;base64,AAAA',
        created: 1,
        lastRetrieved: 1,
      },
    } as unknown as Files;
    expect.assert(image.type === 'image');
    expect(image.fileId).toBe('file-1');
    expect(
      JSON.parse(excalidraw.serializeAsJSON([...rectangles, image], activeAppState, files, 'local'))
        .files['file-1'],
    ).toEqual(files['file-1']);

    emitFullChange([...rectangles, image], activeAppState, files);

    const added = document.getText('source').toString();
    for (const existing of existingSlices) expect(added).toContain(existing);
    expect(JSON.parse(added.slice(1)).files['file-1']).toEqual(files['file-1']);
    const retainedAfterAdd = elementNodes(added)
      .slice(0, 2)
      .map((node) => added.slice(node.offset, node.offset + node.length));

    emitFullChange(rectangles, activeAppState, {});

    const removed = document.getText('source').toString();
    for (const existing of retainedAfterAdd) expect(removed).toContain(existing);
    expect(JSON.parse(removed.slice(1)).files).toEqual({});
    expect(removed).toContain('"unknown" :  1e2');
    expect(removed).toContain('"customRaw":"\\u0061"');
  });

  test('persists a changed scalar that restoration defaulted into a sparse stable-ID element', () => {
    const source = sparseBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    expect(JSON.parse(source).elements[0].x).toBeUndefined();
    expect(activeElements[0].x).toBe(0);
    const beforeCanonical = serializeScene(excalidraw, activeElements, activeAppState, activeFiles);
    const moved = excalidraw.newElementWith(activeElements[0], { x: 42 });
    const nextCanonical = serializeScene(excalidraw, [moved], activeAppState, activeFiles);
    const plan = planExcalidrawSourceUpdate(source, beforeCanonical, nextCanonical);
    expect(plan).toBeDefined();
    const candidate = readBoard(excalidraw, plan?.after ?? '');
    expect(candidate.kind).toBe('board');
    const beforeElement = JSON.parse(beforeCanonical).elements[0];
    const nextElement = JSON.parse(nextCanonical).elements[0];
    const rawElement = JSON.parse(plan?.after ?? '').elements[0];
    const changedKeys = Object.keys(nextElement).filter(
      (key) => JSON.stringify(beforeElement[key]) !== JSON.stringify(nextElement[key]),
    );
    expect(Object.fromEntries(changedKeys.map((key) => [key, rawElement[key]]))).toEqual(
      Object.fromEntries(changedKeys.map((key) => [key, nextElement[key]])),
    );
    expect(excalidrawRawDeltaEqual(plan?.after ?? '', beforeCanonical, nextCanonical)).toBe(true);
    if (candidate.kind === 'board') {
      expect(
        excalidrawCanonicalDeltaEqual(
          beforeCanonical,
          nextCanonical,
          serializeScene(
            excalidraw,
            candidate.scene.elements,
            candidate.scene.appState,
            candidate.scene.files,
          ),
        ),
      ).toBe(true);
    }

    emitChange([moved]);

    const saved = document.getText('source').toString();
    expect(saved).not.toBe(source);
    expect(JSON.parse(saved).elements[0].x).toBe(42);
  });

  test('persists an app-state change when the sparse source omitted the restored container', () => {
    const source = sparseBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    expect(JSON.parse(source).appState).toBeUndefined();
    expect(
      JSON.parse(excalidraw.serializeAsJSON(activeElements, activeAppState, activeFiles, 'local'))
        .appState.viewBackgroundColor,
    ).toBe('#ffffff00');
    const nextAppState = { ...activeAppState, viewBackgroundColor: '#ff0000' };

    emitFullChange(activeElements, nextAppState, activeFiles);

    const saved = document.getText('source').toString();
    expect(saved).not.toBe(source);
    expect(JSON.parse(saved).appState).toEqual({ viewBackgroundColor: '#ff0000' });
  });

  test('persists a real image and file when the sparse source omitted the files container', () => {
    const source = sparseBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    expect(JSON.parse(source).files).toBeUndefined();
    const image = excalidraw.restoreElements(
      [
        {
          ...rectangle('image', 50, 303, 3003),
          type: 'image',
          fileId: 'file-1',
          index: secondIndex,
          status: 'saved',
          scale: [1, 1],
          crop: null,
        },
      ] as never,
      null,
    )[0];
    const files = {
      'file-1': {
        id: 'file-1',
        mimeType: 'image/png',
        dataURL: 'data:image/png;base64,AAAA',
        created: 1,
        lastRetrieved: 1,
      },
    } as unknown as Files;
    expect(
      JSON.parse(
        excalidraw.serializeAsJSON([...activeElements, image], activeAppState, files, 'local'),
      ).files['file-1'],
    ).toEqual(files['file-1']);

    emitFullChange([...activeElements, image], activeAppState, files);

    const saved = document.getText('source').toString();
    expect(saved).not.toBe(source);
    expect(JSON.parse(saved).elements.map((element: { id: string }) => element.id)).toEqual([
      'sparse',
      'image',
    ]);
    expect(JSON.parse(saved).files['file-1']).toEqual(files['file-1']);
  });

  test('does not materialize restored defaults or viewport-only state into a sparse source', () => {
    const source = sparseBoard();
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const ytext = document.getText('source');
    let writes = 0;
    const observe = () => {
      writes += 1;
    };
    ytext.observe(observe);
    disposers.push(() => ytext.unobserve(observe));

    emitFullChange(activeElements, activeAppState, activeFiles);
    emitFullChange(
      activeElements,
      {
        ...activeAppState,
        scrollX: activeAppState.scrollX + 100,
        scrollY: activeAppState.scrollY + 100,
        zoom: { value: (activeAppState.zoom.value + 0.25) as AppState['zoom']['value'] },
      },
      activeFiles,
    );

    expect(ytext.toString()).toBe(source);
    expect(writes).toBe(0);
  });

  test('blocks a structural edit visibly when duplicate source identities were randomized', () => {
    const source = styledBoard().replace('"id": "beta"', '"id": "alpha"');
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const first = excalidraw.newElementWith(activeElements[0], { index: secondIndex });
    const second = excalidraw.newElementWith(activeElements[1], { index: firstIndex });

    emitChange([second, first]);

    expect(document.getText('source').toString()).toBe(source);
    const notice = screen.getByRole('region', { name: 'This board needs source repair' });
    expect(notice.textContent).toContain(
      "Some shapes on this board can't be told apart, so your change wasn't saved. The saved board is unchanged.",
    );
    expect(notice.textContent).toContain('Timeline');

    const repaired = styledBoard();
    receivePeerText(document, repaired);
    expect(screen.queryByRole('heading', { name: 'This board needs source repair' })).toBeNull();
    expect(screen.getByTestId('excalidraw-canvas')).toBeTruthy();
    expect(document.getText('source').toString()).toBe(repaired);
  });

  test('moves notice-owned focus to the canvas when source identities are repaired', () => {
    const source = styledBoard().replace('"id": "beta"', '"id": "alpha"');
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const first = excalidraw.newElementWith(activeElements[0], { index: secondIndex });
    const second = excalidraw.newElementWith(activeElements[1], { index: firstIndex });

    emitChange([second, first]);

    expect(globalThis.document.activeElement).toBe(
      screen.getByRole('button', { name: 'Open Timeline' }),
    );
    receivePeerText(document, styledBoard());
    expect(globalThis.document.activeElement).toBe(
      screen.getByRole('button', { name: 'Canvas tool' }),
    );
  });

  test('blocks a structural edit visibly when a source identity was generated on restore', () => {
    const source = styledBoard().replace('\t\t\t"id": "beta",\n', '');
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const first = excalidraw.newElementWith(activeElements[0], { index: secondIndex });
    const second = excalidraw.newElementWith(activeElements[1], { index: firstIndex });

    emitChange([second, first]);

    expect(document.getText('source').toString()).toBe(source);
    expect(screen.getByRole('heading', { name: 'This board needs source repair' })).toBeTruthy();
  });

  test.each([
    ['an empty source', '', '', ''],
    ['a BOM-only source', '\ufeff', '\ufeff', ''],
    ['a BOM and CRLF whitespace envelope', '\ufeff\r\n\t', '\ufeff', '\r\n\t'],
  ])('preserves %s around the first generated board', (_label, source, prefix, suffix) => {
    const { document, provider } = boardHolding(source);
    openBoard(provider);
    const added = excalidraw.restoreElements([rectangle('first', 5, 303, 3003)] as never, null);

    emitChange(added);

    const saved = document.getText('source').toString();
    expect(saved.startsWith(`${prefix}{`)).toBe(true);
    expect(saved.endsWith(`}${suffix}`)).toBe(true);
    expect(
      JSON.parse(saved.slice(prefix.length)).elements.map((element: { id: string }) => element.id),
    ).toEqual(['first']);
    if (source.includes('\r\n')) expect(saved).toContain('\r\n\t"type"');
  });
});
