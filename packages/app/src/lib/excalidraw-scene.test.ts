import { describe, expect, test, vi } from 'vitest';
import {
  mergeStoredElements,
  readBoard,
  restoreScene,
  serializeScene,
} from './excalidraw-scene.ts';

type StubModule = Parameters<typeof restoreScene>[0];

function stubModule() {
  const restoreElements = vi.fn((elements: unknown) => (elements as unknown[] | undefined) ?? []);
  const restoreAppState = vi.fn(() => ({ viewBackgroundColor: '#fff' }));
  const serializeAsJSON = vi.fn(
    (elements: unknown, appState: unknown, files: unknown, type: unknown) =>
      JSON.stringify({ elements, appState, files, type }),
  );
  const getNonDeletedElements = vi.fn((elements: readonly { isDeleted?: boolean }[]) =>
    elements.filter((element) => !element.isDeleted),
  );
  const mod = {
    restoreElements,
    restoreAppState,
    serializeAsJSON,
    getNonDeletedElements,
  } as unknown as StubModule;
  return { mod, restoreElements, restoreAppState, serializeAsJSON, getNonDeletedElements };
}

describe('restoreScene', () => {
  test('routes each part of the scene through its own upstream restorer', () => {
    const { mod, restoreElements, restoreAppState } = stubModule();
    const files = { 'file-1': { id: 'file-1' } };

    const scene = restoreScene(mod, {
      elements: [{ id: 'a' }],
      appState: { viewBackgroundColor: '#eee' },
      files,
    });

    expect(restoreElements).toHaveBeenCalledWith([{ id: 'a' }], null);
    expect(restoreAppState).toHaveBeenCalledWith({ viewBackgroundColor: '#eee' }, null);
    expect(scene.elements).toEqual([{ id: 'a' }]);
    expect(scene.appState).toEqual({ viewBackgroundColor: '#fff' });
    expect(scene.files).toBe(files);
  });

  test('yields a blank scene for null, and defaults files to an empty map', () => {
    const { mod, restoreElements, restoreAppState } = stubModule();

    const scene = restoreScene(mod, null);

    expect(restoreElements).toHaveBeenCalledWith(undefined, null);
    expect(restoreAppState).toHaveBeenCalledWith(undefined, null);
    expect(scene.files).toEqual({});
  });

  test('repairs a partial board rather than throwing', () => {
    const { mod } = stubModule();

    expect(restoreScene(mod, { elements: [{ id: 'a' }] }).files).toEqual({});
    expect(restoreScene(mod, 'not a board').elements).toEqual([]);
  });
});

describe('serializeScene', () => {
  test('drops soft-deleted elements before they reach the file', () => {
    const { mod, serializeAsJSON } = stubModule();
    const live = { id: 'live' };

    const written = serializeScene(
      mod,
      [live, { id: 'erased', isDeleted: true }] as never,
      {} as never,
      {} as never,
    );

    expect(serializeAsJSON.mock.calls[0]?.[0]).toEqual([live]);
    expect(JSON.parse(written).elements).toEqual([live]);
  });

  test("keeps every element the user can still see, and writes the file-tagged 'local' shape", () => {
    const { mod, serializeAsJSON } = stubModule();
    const elements = [{ id: 'a' }, { id: 'b', isDeleted: false }];

    const written = serializeScene(
      mod,
      elements as never,
      { name: 'board' } as never,
      {
        'file-1': {},
      } as never,
    );

    expect(JSON.parse(written).elements).toEqual(elements);
    expect(serializeAsJSON.mock.calls[0]?.[0]).toEqual(elements);
    expect(serializeAsJSON.mock.calls[0]?.[1]).toEqual({ name: 'board' });
    expect(serializeAsJSON.mock.calls[0]?.[2]).toEqual({ 'file-1': {} });
    expect(serializeAsJSON.mock.calls[0]?.[3]).toBe('local');
  });
});

describe('readBoard', () => {
  const SAVED_BOARD = JSON.stringify(
    {
      type: 'excalidraw',
      version: 2,
      source: 'https://excalidraw.com',
      elements: [{ id: 'a', type: 'rectangle' }],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    },
    null,
    2,
  );

  test('opens a saved board with its elements', () => {
    const { mod } = stubModule();

    const reading = readBoard(mod, SAVED_BOARD);

    expect(reading).toMatchObject({ kind: 'board', source: SAVED_BOARD });
    expect(reading.kind === 'board' && reading.scene.elements).toEqual([
      { id: 'a', type: 'rectangle' },
    ]);
  });

  test('opens an empty or blank text as a new, empty board', () => {
    const { mod } = stubModule();

    for (const source of ['', '  \n']) {
      const reading = readBoard(mod, source);
      expect(reading).toMatchObject({ kind: 'board', source });
      expect(reading.kind === 'board' && reading.scene.elements).toEqual([]);
    }
  });

  test('opens a board saved with a byte order mark', () => {
    const { mod } = stubModule();

    const reading = readBoard(mod, `﻿${SAVED_BOARD}`);

    expect(reading.kind === 'board' && reading.scene.elements).toEqual([
      { id: 'a', type: 'rectangle' },
    ]);
  });

  test('opens a hand-written board that leaves out the optional parts', () => {
    const { mod } = stubModule();

    expect(readBoard(mod, '{"elements":[{"id":"a"}]}').kind).toBe('board');
    expect(readBoard(mod, '{}').kind).toBe('board');
  });

  test('opens a board whose elements, app state and files are null, as Excalidraw does', () => {
    const { mod } = stubModule();

    const reading = readBoard(
      mod,
      '{"type":"excalidraw","elements":null,"appState":null,"files":null}',
    );

    expect(reading.kind).toBe('board');
    expect(reading.kind === 'board' && reading.scene.elements).toEqual([]);
    expect(reading.kind === 'board' && reading.scene.files).toEqual({});
  });

  test.each([
    ['a truncated save', SAVED_BOARD.slice(0, SAVED_BOARD.length / 2)],
    ['two concurrent inserts merged into invalid JSON', '{"elements":[{"boundElements":[][]}]}'],
    ['a JSON array', '[{"id":"a"}]'],
    ['a JSON string', '"a board"'],
    ['a JSON number', '42'],
    ['JSON null', 'null'],
    ['elements that are not a list', '{"elements":"a"}'],
    ['an element that is not an object', '{"elements":[null]}'],
    ['an app state that is not an object', '{"elements":[],"appState":3}'],
    ['files that are not a map', '{"elements":[],"files":[1]}'],
    ['an Excalidraw library rather than a board', '{"type":"excalidrawlib","libraryItems":[]}'],
    ['a JSON object that is not a board', '{"foo":1}'],
    ['a typeless object carrying a key Excalidraw does not write', '{"elements":[],"foo":1}'],
  ])('refuses to open %s as a board', (_label, source) => {
    const { mod } = stubModule();

    expect(readBoard(mod, source)).toEqual({ kind: 'unreadable' });
  });
});

type SceneElement = Parameters<typeof mergeStoredElements>[0][number];

function sceneElement(id: string, version: number, width: number): SceneElement {
  return { id, version, width } as unknown as SceneElement;
}

const NO_EDITS = { newElement: null, resizingElement: null, editingTextElement: null };

describe('mergeStoredElements', () => {
  test('keeps the local copy of an element this editor changed past the saved version', () => {
    expect(
      mergeStoredElements(
        [sceneElement('box', 4, 120)],
        [sceneElement('box', 3, 60)],
        new Set(['box']),
        NO_EDITS,
      ),
    ).toEqual([sceneElement('box', 4, 120)]);
  });

  test('takes the saved copy of an element another person changed past the local version', () => {
    expect(
      mergeStoredElements(
        [sceneElement('box', 3, 120)],
        [sceneElement('box', 5, 60)],
        new Set(['box']),
        NO_EDITS,
      ),
    ).toEqual([sceneElement('box', 5, 60)]);
  });

  test.each(['newElement', 'resizingElement', 'editingTextElement'] as const)(
    'keeps the local copy of the element named by %s over a newer saved copy',
    (edit) => {
      expect(
        mergeStoredElements(
          [sceneElement('box', 3, 120)],
          [sceneElement('box', 5, 60)],
          new Set(['box']),
          { ...NO_EDITS, [edit]: { id: 'box' } },
        ),
      ).toEqual([sceneElement('box', 3, 120)]);
    },
  );
});
