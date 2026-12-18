import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import {
  atomicWriteFile,
  brainSettingsFile,
  inspectBrainSettingsPath,
  type SettingsFile,
  withFileLock,
} from '@inkeep/openknowledge-core/server';
import type {
  AppliedSettingsChange,
  ReadStoredSettings,
  SettingsChangeDecision,
  SettingsStore,
  UnreadableStoredSettings,
} from '@inkeep/openknowledge-core/settings';
import {
  CST,
  type Document,
  isMap,
  isNode,
  isScalar,
  type Pair,
  parseDocument,
  type YAMLMap,
} from 'yaml';
import { tracedAtomicFs, tracedMkdir } from './fs-traced.ts';

export interface SettingsFileStore extends SettingsStore {
  readonly path: string;
}

export type RemovedSettingsSections =
  | { readonly kind: 'stored' | 'unchanged' }
  | UnreadableStoredSettings;

export interface ThisComputersSettingsFileStore extends SettingsFileStore {
  removeSections(
    parentPath: readonly string[],
    select: (key: string) => boolean,
  ): Promise<RemovedSettingsSections>;
}

export type BrainSettingsFileStore = SettingsFileStore;

function writeAsBlockWhenEmpty(held: unknown): void {
  if (isMap(held) && held.items.length === 0) held.flow = false;
}

function setNamed(document: Document, segments: readonly string[], value: unknown): void {
  writeAsBlockWhenEmpty(document.contents);
  for (let depth = 1; depth < segments.length; depth++) {
    const group = segments.slice(0, depth);
    const held = document.getIn(group, true);
    if (isScalar(held) && held.value === null && held.source === '')
      document.setIn(group, document.createNode({}));
    else writeAsBlockWhenEmpty(held);
  }
  document.setIn(segments, value);
}

function removeAt(document: Document, path: readonly string[], withinSection: boolean): void {
  if (path.length > 1 && !withinSection) {
    document.deleteIn(path);
    return;
  }
  const name = path.at(-1);
  const parent = document.getIn(path.slice(0, -1), true);
  if (!isMap(parent)) return;
  const index = parent.items.findIndex(({ key }) => (isScalar(key) ? key.value : key) === name);
  const [removed] = index === -1 ? [] : parent.items.splice(index, 1);
  if (removed === undefined || !isNode(removed.key)) return;
  const withinValue = withinSection && isNode(removed.value) ? removed.value : undefined;
  const above = [
    removed.key.commentBefore,
    withinSection ? removed.key.comment : undefined,
    withinValue?.commentBefore,
    withinValue?.comment,
  ]
    .filter(Boolean)
    .join('\n');
  if (!above) return;
  const next = parent.items[index];
  if (next !== undefined) {
    const key = isNode(next.key) ? next.key : document.createNode(next.key);
    const below = key.commentBefore;
    key.commentBefore = below
      ? `${above}${key.spaceBefore === true ? '\n\n' : '\n'}${below}`
      : above;
    key.spaceBefore = removed.key.spaceBefore === true;
    next.key = key;
  } else if (parent !== document.contents) {
    parent.comment = parent.comment ? `${above}\n${parent.comment}` : above;
  } else if (index === 0) {
    document.commentBefore = document.commentBefore
      ? `${document.commentBefore}\n\n${above}`
      : above;
  } else {
    document.comment = document.comment ? `${above}\n\n${document.comment}` : above;
  }
}

function removeNamed(
  document: Document,
  sectionPath: readonly string[],
  nameParts: readonly string[],
): void {
  const segments = [...sectionPath, ...nameParts];
  const withinSection = sectionPath.length > 0;
  if (!document.hasIn(segments)) return;
  removeAt(document, segments, withinSection);

  for (let depth = segments.length - 1; depth >= 1; depth--) {
    const group = segments.slice(0, depth);
    const held = document.getIn(group, true);
    if (!isMap(held) || held.items.length > 0 || held.comment || held.commentBefore) return;
    removeAt(document, group, withinSection);
  }
}

function writtenPair(pair: Pair) {
  const token = pair.srcToken;
  if (token?.key == null) return undefined;
  const indicator = token.start.find(({ type }) => type === 'explicit-key-ind');
  const offset = indicator?.offset ?? token.key.offset;
  const beforeKey = token.start.filter((part) => part.offset < offset);
  const lastToken = beforeKey.findLastIndex(({ type }) => type !== 'space' && type !== 'newline');
  return {
    offset,
    text: CST.stringify({ ...token, start: token.start.slice(beforeKey.length) }),
    space: beforeKey
      .slice(lastToken + 1)
      .map(({ source }) => source)
      .join(''),
    afterComment: beforeKey[lastToken]?.type === 'comment',
  };
}

interface TextReplacement {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function keepUntouchedPairs(
  edited: YAMLMap,
  rendered: YAMLMap,
  changedPaths: readonly (readonly string[])[],
  replacements: TextReplacement[],
): void {
  if (!CST.isCollection(edited.srcToken) || !CST.isCollection(rendered.srcToken)) return;
  const indentChange = rendered.srcToken.indent - edited.srcToken.indent;
  const flow =
    edited.srcToken.type === 'flow-collection' && rendered.srcToken.type === 'flow-collection';
  for (const [index, pair] of edited.items.entries()) {
    const after = rendered.items[index];
    if (after === undefined) continue;
    const before = writtenPair(pair);
    const proposed = writtenPair(after);
    if (before === undefined || proposed === undefined) continue;
    if (flow && (!proposed.afterComment || before.space.includes('\n'))) {
      replacements.push({
        start: proposed.offset - proposed.space.length,
        end: proposed.offset,
        text: before.space,
      });
    }
    const key = isScalar(pair.key) ? pair.key.value : pair.key;
    const matching = changedPaths.filter(([first]) => first === key);
    if (matching.length > 0) {
      if (!matching.some((path) => path.length === 1) && isMap(pair.value) && isMap(after.value))
        keepUntouchedPairs(
          pair.value,
          after.value,
          matching.map((path) => path.slice(1)),
          replacements,
        );
      continue;
    }
    const keepLineEnd = flow || (before.text.endsWith('\n') && proposed.text.endsWith('\n'));
    const source = keepLineEnd ? before.text : before.text.replace(/\r?\n$/, '');
    const replaced = keepLineEnd ? proposed.text : proposed.text.replace(/\r?\n$/, '');
    const text =
      indentChange === 0
        ? source
        : source.replace(
            /\n( *)(?=[^\r\n ])/g,
            (_, spaces: string) => `\n${' '.repeat(Math.max(0, spaces.length + indentChange))}`,
          );
    replacements.push({ start: proposed.offset, end: proposed.offset + replaced.length, text });
  }
}

function renderAtOriginalIndent(
  document: Document,
  indent: number,
  indentStep: number | undefined,
): string {
  const text = document.toString({
    lineWidth: 0,
    ...(indentStep === undefined ? {} : { indent: indentStep }),
  });
  if (indent === 0) return text;
  const { contents } = parseDocument(text);
  if (!isMap(contents)) return text;
  const [start, , end] = contents.range;
  return (
    text.slice(0, start) +
    text.slice(start, end).replace(/^(?=[^\r\n])/gm, ' '.repeat(indent)) +
    text.slice(end)
  );
}

function stringifySettingsPatch(
  document: Document,
  sectionPath: readonly string[],
  changedPaths: readonly (readonly string[])[],
): string {
  const { contents } = document;
  if (!isMap(contents) || contents.srcToken === undefined)
    return document.toString({ lineWidth: 0 });
  const indent = contents.srcToken.type === 'block-map' ? contents.srcToken.indent : 0;
  const [sectionRoot] = sectionPath;
  const sectionGroup = sectionRoot === undefined ? undefined : contents.get(sectionRoot, true);
  const indentStep =
    isMap(sectionGroup) && sectionGroup.srcToken?.type === 'block-map'
      ? sectionGroup.srcToken.indent - indent
      : undefined;
  const renderedText = renderAtOriginalIndent(document, indent, indentStep);
  const rendered = parseDocument(renderedText, { keepSourceTokens: true });
  if (!isMap(rendered.contents)) return renderedText;
  const replacements: TextReplacement[] = [];
  keepUntouchedPairs(contents, rendered.contents, changedPaths, replacements);
  let text = '';
  let offset = 0;
  for (const replacement of replacements) {
    text += renderedText.slice(offset, replacement.start) + replacement.text;
    offset = replacement.end;
  }
  return text + renderedText.slice(offset);
}

async function applyToFile(
  file: SettingsFile,
  sectionPath: readonly string[],
  names: readonly string[],
  decide: SettingsChangeDecision,
  snapshot: readonly string[],
  state: ReturnType<typeof inspectBrainSettingsPath>,
): Promise<AppliedSettingsChange> {
  const { path } = file;
  if (typeof state !== 'string') return state;
  if (state === 'missing' && decide({}) === undefined)
    return { kind: 'unchanged', stored: { kind: 'stored', values: {} } };
  const readSnapshot = (text: string | undefined): ReadStoredSettings => {
    const result = file.parse(text, snapshot, sectionPath);
    if (result.kind === 'unreadable') throw new Error(result.unreadable.message);
    return result;
  };
  const directory = dirname(path);
  await tracedMkdir(directory, { recursive: true, mode: cloudStateDirectoryMode(directory) });
  return withFileLock(`${path}.lock`, async () => {
    const { stored, text, changeRefusal } = await file.read(names, sectionPath);
    if (stored.kind === 'unreadable') return stored;
    if (changeRefusal !== undefined) return changeRefusal;
    const toStore = decide(stored.values, stored.misplaced);
    if (toStore === undefined) return { kind: 'unchanged', stored: readSnapshot(text) };
    const document: Document = parseDocument(text ?? '', { keepSourceTokens: true });
    if (!isMap(document.contents)) document.contents = document.createNode({});
    for (const [name, value] of Object.entries(toStore.set))
      setNamed(document, [...sectionPath, ...name.split('.')], value);
    for (const name of toStore.reset) removeNamed(document, sectionPath, name.split('.'));
    const changed = [...Object.keys(toStore.set), ...toStore.reset];
    for (const name of changed) {
      if (name.includes('.')) removeNamed(document, sectionPath, [name]);
    }
    const changedPaths = changed.map((name) => [...sectionPath, ...name.split('.')]);
    const next = stringifySettingsPatch(document, sectionPath, changedPaths);
    const accepted = readSnapshot(next);
    await atomicWriteFile(path, next, {
      fs: tracedAtomicFs,
      sweepStaleTmps: false,
    });
    return { kind: 'stored', stored: accepted };
  });
}

async function removeFileSections(
  file: SettingsFile,
  parentPath: readonly string[],
  select: (key: string) => boolean,
  state: ReturnType<typeof inspectBrainSettingsPath>,
): Promise<RemovedSettingsSections> {
  if (typeof state !== 'string') return state;
  if (state === 'missing') return { kind: 'unchanged' };
  return withFileLock(`${file.path}.lock`, async () => {
    const { stored, text } = await file.read([]);
    if (stored.kind === 'unreadable') return stored;
    if (text === undefined) return { kind: 'unchanged' };
    const document = parseDocument(text, { keepSourceTokens: true });
    const parent = document.getIn(parentPath, true);
    if (!isMap(parent)) return { kind: 'unchanged' };
    const paths = parent.items.flatMap(({ key }) =>
      isScalar(key) && typeof key.value === 'string' && select(key.value)
        ? [[...parentPath, key.value]]
        : [],
    );
    if (paths.length === 0) return { kind: 'unchanged' };
    for (const path of paths) document.deleteIn(path);
    if (
      parent.items.length === 0 &&
      parentPath.length > 0 &&
      !parent.comment &&
      !parent.commentBefore
    )
      removeAt(document, parentPath, true);
    await atomicWriteFile(file.path, stringifySettingsPatch(document, parentPath, paths), {
      fs: tracedAtomicFs,
      sweepStaleTmps: false,
    });
    return { kind: 'stored' };
  });
}

function createFileStore(
  file: SettingsFile,
  inspect: () => ReturnType<typeof inspectBrainSettingsPath>,
  sectionPath: readonly string[] = [],
): SettingsFileStore {
  return {
    path: file.path,
    load: (names) => file.load(names, sectionPath),
    apply: (names, decide, snapshot) =>
      applyToFile(file, sectionPath, names, decide, snapshot, inspect()),
  };
}

export function settingsFileStore(
  file: SettingsFile,
  { sectionPath = [] }: { readonly sectionPath?: readonly string[] } = {},
): ThisComputersSettingsFileStore {
  const inspect = (): ReturnType<typeof inspectBrainSettingsPath> =>
    lstatSync(file.path, { throwIfNoEntry: false }) === undefined ? 'missing' : 'file';
  return {
    ...createFileStore(file, inspect, sectionPath),
    removeSections: (parent, select) =>
      removeFileSections(file, [...sectionPath, ...parent], select, inspect()),
  };
}

export function brainSettingsFileStore(folder: string): BrainSettingsFileStore {
  const file = brainSettingsFile(folder);
  return createFileStore(file, () => inspectBrainSettingsPath(file.path));
}
