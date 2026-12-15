import { type ExcalidrawSourcePlan, parseExcalidrawSource } from './excalidraw-source.ts';

type ExcalidrawModule = typeof import('@excalidraw/excalidraw');

export type ExcalidrawScene = {
  elements: ReturnType<ExcalidrawModule['restoreElements']>;
  appState: ReturnType<ExcalidrawModule['restoreAppState']>;
  files: NonNullable<Parameters<ExcalidrawModule['serializeAsJSON']>[2]>;
};

type LocalAppState = Parameters<ExcalidrawModule['restoreAppState']>[1];

export function restoreScene(
  mod: ExcalidrawModule,
  data: unknown,
  localAppState: LocalAppState = null,
): ExcalidrawScene {
  const imported = (data ?? null) as {
    elements?: Parameters<ExcalidrawModule['restoreElements']>[0];
    appState?: Parameters<ExcalidrawModule['restoreAppState']>[0];
    files?: ExcalidrawScene['files'];
  } | null;
  return {
    elements: mod.restoreElements(imported?.elements, null),
    appState: mod.restoreAppState(imported?.appState, localAppState),
    files: imported?.files ?? {},
  };
}

export type BoardReading =
  | {
      readonly kind: 'board';
      readonly source: string;
      readonly scene: ExcalidrawScene;
      readonly repair: ExcalidrawSourcePlan | null;
    }
  | { readonly kind: 'unreadable' };

const BYTE_ORDER_MARK = '﻿';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const BOARD_KEYS: ReadonlySet<string> = new Set([
  'type',
  'version',
  'source',
  'elements',
  'appState',
  'files',
]);

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

function isBoardData(data: unknown): data is Record<string, unknown> {
  if (!isRecord(data)) return false;
  const { type, elements, appState, files } = data;
  if (type === undefined) {
    if (!Object.keys(data).every((key) => BOARD_KEYS.has(key))) return false;
  } else if (type !== 'excalidraw') {
    return false;
  }
  if (!isAbsent(elements) && !(Array.isArray(elements) && elements.every(isRecord))) {
    return false;
  }
  if (!isAbsent(appState) && !isRecord(appState)) return false;
  return isAbsent(files) || isRecord(files);
}

function isDrawn(element: { readonly isDeleted?: unknown }): boolean {
  return !element.isDeleted;
}

function holdsDrawableInput(data: Record<string, unknown>): boolean {
  const { elements } = data;
  return (
    Array.isArray(elements) &&
    elements.some(
      (element) => isRecord(element) && element.type !== 'selection' && isDrawn(element),
    )
  );
}

export function readBoard(
  mod: ExcalidrawModule,
  source: string,
  localAppState: LocalAppState = null,
): BoardReading {
  const text = source.startsWith(BYTE_ORDER_MARK) ? source.slice(1) : source;
  if (text.trim() === '') {
    return { kind: 'board', source, scene: restoreScene(mod, null, localAppState), repair: null };
  }
  const parsed = parseExcalidrawSource(source);
  if (parsed === undefined || !isBoardData(parsed.value)) return { kind: 'unreadable' };
  const scene = restoreScene(mod, parsed.value, localAppState);
  if (holdsDrawableInput(parsed.value) && !scene.elements.some(isDrawn)) {
    return { kind: 'unreadable' };
  }
  return { kind: 'board', source, scene, repair: parsed.repair };
}

export function serializeScene(
  mod: ExcalidrawModule,
  elements: Parameters<ExcalidrawModule['serializeAsJSON']>[0],
  appState: Parameters<ExcalidrawModule['serializeAsJSON']>[1],
  files: Parameters<ExcalidrawModule['serializeAsJSON']>[2],
): string {
  return mod.serializeAsJSON(mod.getNonDeletedElements(elements), appState, files, 'local');
}

type SceneElement = ExcalidrawScene['elements'][number];

interface ElementEdits {
  readonly newElement: { readonly id: string } | null;
  readonly resizingElement: { readonly id: string } | null;
  readonly editingTextElement: { readonly id: string } | null;
}

export function mergeStoredElements(
  local: readonly SceneElement[],
  stored: readonly SceneElement[],
  previouslyStoredIds: ReadonlySet<string>,
  edits: ElementEdits,
): SceneElement[] {
  const storedById = new Map(stored.map((element) => [element.id, element]));
  const editedIds = new Set(
    [edits.newElement?.id, edits.resizingElement?.id, edits.editingTextElement?.id].filter(
      (id) => id !== undefined,
    ),
  );
  const keptLocal = new Map(
    local
      .filter((element) => {
        const storedElement = storedById.get(element.id);
        if (storedElement === undefined) return !previouslyStoredIds.has(element.id);
        return editedIds.has(element.id) || element.version > storedElement.version;
      })
      .map((element) => [element.id, element]),
  );
  return [
    ...stored.map((element) => keptLocal.get(element.id) ?? element),
    ...[...keptLocal.values()].filter((element) => !storedById.has(element.id)),
  ];
}
