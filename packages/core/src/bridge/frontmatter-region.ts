import {
  Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  type Pair,
  parseDocument,
  type Scalar,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';
import { FRONTMATTER_RE, unwrapFrontmatterFences } from '../extensions/frontmatter.ts';
import {
  type FrontmatterListChange,
  type FrontmatterListChanges,
  FrontmatterListChangesSchema,
  type FrontmatterMap,
  FrontmatterMapSchema,
  FrontmatterPatchSchema,
  type FrontmatterValue,
  FrontmatterValueSchema,
  frontmatterValuesEqual,
  RESERVED_FRONTMATTER_KEY,
} from '../frontmatter/schema.ts';
import {
  buildValueNode,
  stringifyFrontmatterDocument,
  withFences,
} from '../frontmatter/yaml-codec.ts';
import { splitDocumentHeadBom } from '../markdown/doc-edge-blank-runs.ts';

export const MAX_FM_REGION_BYTES = 65536;

interface FmRegion {
  fenced: string;
  body: string;
}

export function detectFmRegion(ytextSnapshot: string): FmRegion {
  const match = ytextSnapshot.match(FRONTMATTER_RE);
  if (!match) return { fenced: '', body: ytextSnapshot };
  return { fenced: match[0], body: ytextSnapshot.slice(match[0].length) };
}

export type ParsedFmRegion =
  | { doc: Document; map: FrontmatterMap; parseError?: never }
  | { doc: Document; map: null; parseError: string };

export function parseFmRegion(yamlBody: string): ParsedFmRegion {
  if (yamlBody.trim() === '') {
    return { doc: new Document({}), map: {} };
  }
  let doc: Document;
  try {
    doc = parseDocument(yamlBody, { keepSourceTokens: true, uniqueKeys: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { doc: new Document({}), map: null, parseError: `parse threw: ${msg}` };
  }
  if (doc.errors.length > 0) {
    return { doc, map: null, parseError: doc.errors[0]?.message ?? 'yaml parse errors' };
  }
  let json: unknown;
  try {
    json = doc.toJS();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { doc, map: null, parseError: `toJS threw: ${msg}` };
  }
  if (json == null || typeof json !== 'object' || Array.isArray(json)) {
    return { doc, map: null, parseError: 'top-level value is not a mapping' };
  }
  const result = FrontmatterMapSchema.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue && Array.isArray(issue.path) ? issue.path.join('.') : '';
    const reason = issue?.message ?? 'unknown';
    return {
      doc,
      map: null,
      parseError: path
        ? `value at "${path}" failed schema: ${reason}`
        : `schema validation failed: ${reason}`,
    };
  }
  return { doc, map: result.data };
}

export function parseFencedFmRegion(fenced: string): ParsedFmRegion {
  if (fenced === '') return { doc: new Document({}), map: {} };
  return parseFmRegion(unwrapFrontmatterFences(fenced));
}

export function readFmMap(ytextSnapshot: string): FrontmatterMap {
  const { fenced } = detectFmRegion(ytextSnapshot);
  const { map } = parseFencedFmRegion(fenced);
  return map ?? {};
}

interface ReadFmResult {
  map: FrontmatterMap;
  parseError: string | undefined;
}

export function readFmRegionWithError(ytextSnapshot: string): ReadFmResult {
  const { fenced } = detectFmRegion(ytextSnapshot);
  const { map, parseError } = parseFencedFmRegion(fenced);
  return { map: map ?? {}, parseError };
}

export function readFmKeys(ytextSnapshot: string): string[] {
  const { fenced } = detectFmRegion(ytextSnapshot);
  if (fenced === '') return [];
  const { doc, map } = parseFencedFmRegion(fenced);
  if (map === null) return [];
  return getDocKeys(doc);
}

function isPair(item: unknown): item is Pair {
  return item !== null && typeof item === 'object' && 'key' in (item as Record<string, unknown>);
}

function pairKey(pair: Pair): string | null {
  const key = pair.key as { value?: unknown } | string | undefined;
  if (typeof key === 'string') return key;
  if (key && typeof key === 'object' && 'value' in key && typeof key.value === 'string') {
    return key.value;
  }
  return null;
}

function setPairKey(pair: Pair, newKey: string): void {
  const key = pair.key as Scalar<unknown> | { value?: unknown } | string | undefined;
  if (typeof key === 'string') {
    pair.key = newKey;
    return;
  }
  if (key && typeof key === 'object') {
    (key as { value: string }).value = newKey;
    return;
  }
  pair.key = newKey;
}

function getDocKeys(doc: Document): string[] {
  const contents = doc.contents as YAMLMap | null | undefined;
  if (!contents || !('items' in contents) || !Array.isArray(contents.items)) return [];
  const out: string[] = [];
  for (const item of contents.items) {
    if (!isPair(item)) continue;
    const k = pairKey(item);
    if (k !== null) out.push(k);
  }
  return out;
}

export type FmEditError =
  | { kind: 'unknown_key'; key: string }
  | { kind: 'duplicate_target'; key: string }
  | { kind: 'invalid_value'; key: string; reason: string }
  | { kind: 'reserved_key'; key: string }
  | { kind: 'reorder_mismatch'; expected: string[]; got: string[] }
  | { kind: 'reorder_changes_values' }
  | { kind: 'change_not_verified' }
  | { kind: 'region_too_large'; bytes: number; limit: number }
  | { kind: 'parse_failed'; reason: string }
  | { kind: 'invalid_path'; path: ReadonlyArray<string | number>; reason: string };

export type FmEditResult = { ok: true; nextFenced: string } | { ok: false; error: FmEditError };

export interface PanelEditOptions {
  fromPanel?: boolean;
  onlyShownItems?: boolean;
}

const NOT_VERIFIED: FmEditResult = { ok: false, error: { kind: 'change_not_verified' } };

const CHANGES_VALUES: FmEditResult = { ok: false, error: { kind: 'reorder_changes_values' } };

function ensureContents(doc: Document): YAMLMap {
  if (doc.contents == null || !('items' in (doc.contents as object))) {
    const empty = doc.createNode({}) as YAMLMap;
    doc.contents = empty;
    return empty;
  }
  return doc.contents as YAMLMap;
}

function stringify(doc: Document): string {
  const contents = doc.contents as YAMLMap | null | undefined;
  if (!contents || !('items' in contents) || (contents.items?.length ?? 0) === 0) {
    return '';
  }
  return withFences(stringifyFrontmatterDocument(doc));
}

function checkRegionSize(fenced: string): FmEditError | null {
  const bytes = new TextEncoder().encode(fenced).byteLength;
  if (bytes > MAX_FM_REGION_BYTES) {
    return { kind: 'region_too_large', bytes, limit: MAX_FM_REGION_BYTES };
  }
  return null;
}

function finalizeFenced(doc: Document, currentFenced: string): FmEditResult {
  const { source: afterMark } = splitDocumentHeadBom(currentFenced);
  const next = currentFenced.slice(0, currentFenced.length - afterMark.length) + stringify(doc);
  const sizeErr = checkRegionSize(next);
  if (sizeErr) return { ok: false, error: sizeErr };
  return { ok: true, nextFenced: next };
}

function listItemText(item: unknown): string | null | undefined {
  if (!isScalar(item)) return undefined;
  const { value } = item;
  if (value === null) return null;
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : undefined;
}

function changeTextList(
  doc: Document,
  key: string,
  change: FrontmatterListChange,
): 'changed' | 'unchanged' | 'not-a-list' {
  const add = change.add ?? [];
  const node = doc.get(key, true);
  if (node === undefined || (isScalar(node) && node.value === null)) {
    if (add.length === 0) return 'unchanged';
    doc.set(key, buildValueNode(doc, undefined, add));
    return 'changed';
  }
  if (!isSeq(node)) return 'not-a-list';
  const texts = node.items.map(listItemText);
  if (texts.includes(undefined)) return 'not-a-list';
  const removed = new Set(change.remove);
  const kept = node.items.filter((_, index) => {
    const text = texts[index];
    return typeof text !== 'string' || !removed.has(text);
  });
  const held = new Set(texts);
  const added = add.filter((value) => !held.has(value));
  if (kept.length === node.items.length && added.length === 0) return 'unchanged';
  node.items = [...kept, ...added.map((value) => doc.createNode(value))];
  return 'changed';
}

function removeShownPairs(doc: Document, key: string, firstOnly: boolean): boolean {
  const { contents } = doc;
  if (!isMap(contents)) return false;
  let removed = 0;
  contents.items = contents.items.filter((pair) => {
    if ((firstOnly && removed > 0) || shownKey(pair.key, doc, new Set()) !== key) return true;
    removed += 1;
    return false;
  });
  return removed > 0;
}

export function applyPatchToFm(
  currentFenced: string,
  patch: Record<string, FrontmatterValue | null>,
  listChanges: FrontmatterListChanges = {},
  options: PanelEditOptions = {},
): FmEditResult {
  if (
    Object.hasOwn(patch, RESERVED_FRONTMATTER_KEY) ||
    Object.hasOwn(listChanges, RESERVED_FRONTMATTER_KEY)
  ) {
    return { ok: false, error: { kind: 'reserved_key', key: RESERVED_FRONTMATTER_KEY } };
  }
  const twice = Object.keys(listChanges).find((key) => Object.hasOwn(patch, key));
  if (twice !== undefined) return { ok: false, error: { kind: 'duplicate_target', key: twice } };

  const { doc, map } = parseFencedFmRegion(currentFenced);
  if (map === null) {
    return { ok: false, error: { kind: 'parse_failed', reason: 'fm region unparseable' } };
  }

  const parsed = FrontmatterPatchSchema.safeParse(patch);
  const lists = FrontmatterListChangesSchema.safeParse(listChanges);
  const invalid = parsed.error ?? lists.error;
  if (!parsed.success || !lists.success) {
    return {
      ok: false,
      error: {
        kind: 'invalid_value',
        key: String(invalid?.issues[0]?.path[0] ?? ''),
        reason: invalid?.issues[0]?.message ?? 'invalid value',
      },
    };
  }

  if (options.fromPanel && patchUnverified(doc, parsed.data)) return NOT_VERIFIED;

  try {
    ensureContents(doc);

    let patchChanged = false;
    for (const [key, value] of Object.entries(parsed.data)) {
      if (value === null) {
        patchChanged = removeShownPairs(doc, key, options.fromPanel === true) || patchChanged;
        continue;
      }
      doc.set(key, buildValueNode(doc, doc.get(key, true), value));
      patchChanged = true;
    }

    let listChanged = false;
    for (const [key, change] of Object.entries(lists.data)) {
      const outcome = changeTextList(doc, key, change);
      if (outcome === 'not-a-list')
        return {
          ok: false,
          error: {
            kind: 'invalid_value',
            key,
            reason: 'not a list of text values; set the whole value instead',
          },
        };
      listChanged ||= outcome === 'changed';
    }

    if (!patchChanged && !listChanged) return { ok: true, nextFenced: currentFenced };
    return finalizeFenced(doc, currentFenced);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { kind: 'parse_failed', reason: `yaml@2 threw: ${reason}` } };
  }
}

export function applyRenameToFm(
  currentFenced: string,
  oldKey: string,
  newKey: string,
  options: PanelEditOptions & { allowDuplicate?: boolean } = {},
): FmEditResult {
  if (oldKey === RESERVED_FRONTMATTER_KEY || newKey === RESERVED_FRONTMATTER_KEY) {
    return { ok: false, error: { kind: 'reserved_key', key: RESERVED_FRONTMATTER_KEY } };
  }

  const { doc, map } = parseFencedFmRegion(currentFenced);
  if (map === null) {
    return { ok: false, error: { kind: 'parse_failed', reason: 'fm region unparseable' } };
  }

  if (options.fromPanel && shownByOtherKey(doc, oldKey)) return NOT_VERIFIED;

  if (oldKey === newKey) {
    return { ok: true, nextFenced: currentFenced };
  }

  const contents = doc.contents as YAMLMap | null | undefined;
  if (!contents || !('items' in contents) || !Array.isArray(contents.items)) {
    return { ok: false, error: { kind: 'unknown_key', key: oldKey } };
  }

  const sourcePair = contents.items.find(
    (item): item is Pair => isPair(item) && pairKey(item) === oldKey,
  );
  if (!sourcePair) {
    return { ok: false, error: { kind: 'unknown_key', key: oldKey } };
  }

  if (!options.allowDuplicate) {
    const collides = contents.items.some(
      (item) => isPair(item) && item !== sourcePair && pairKey(item) === newKey,
    );
    if (collides) {
      return { ok: false, error: { kind: 'duplicate_target', key: newKey } };
    }
  }

  try {
    setPairKey(sourcePair, newKey);

    return finalizeFenced(doc, currentFenced);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { kind: 'parse_failed', reason: `yaml@2 threw: ${reason}` } };
  }
}

const UNREADABLE: unique symbol = Symbol('unreadable');

type Readable<T> = T | typeof UNREADABLE;

type TypedValue = readonly [kind: string, payload: unknown];

interface RegionValues {
  resolved: Readable<TypedValue>;
  shown: unknown;
}

function inMembershipOrder(members: TypedValue[]): TypedValue[] {
  return members
    .map((member) => [JSON.stringify(member), member] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, member]) => member);
}

function typedValue(value: unknown, open: Set<object>): TypedValue {
  if (value === null || value === undefined) return ['null', null];
  if (typeof value === 'number') return ['number', Number.isFinite(value) ? value : String(value)];
  if (typeof value === 'bigint') return ['bigint', String(value)];
  if (typeof value !== 'object') return [typeof value, value];
  if (open.has(value)) throw new Error('cyclic YAML value');
  open.add(value);
  try {
    if (value instanceof Date) {
      return ['date', Number.isNaN(value.getTime()) ? 'invalid' : value.toISOString()];
    }
    if (ArrayBuffer.isView(value)) {
      return [
        'binary',
        Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
      ];
    }
    if (Array.isArray(value)) return ['list', value.map((item) => typedValue(item, open))];
    if (value instanceof Map) {
      return [
        'map',
        Array.from(value, ([key, item]) => [typedValue(key, open), typedValue(item, open)]),
      ];
    }
    if (value instanceof Set) {
      return ['set', inMembershipOrder(Array.from(value, (item) => typedValue(item, open)))];
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('unknown YAML value type');
    }
    const record = value as Record<string, unknown>;
    return [
      'object',
      Object.keys(record)
        .sort()
        .map((key) => [key, typedValue(record[key], open)]),
    ];
  } finally {
    open.delete(value);
  }
}

function resolvedValues(doc: Document): Readable<TypedValue> {
  try {
    return typedValue(doc.toJS(), new Set());
  } catch {
    return UNREADABLE;
  }
}

function valuesOf(fenced: string): RegionValues {
  try {
    const { doc, map } = parseFencedFmRegion(fenced);
    if (map === null) return { resolved: UNREADABLE, shown: UNREADABLE };
    return { resolved: resolvedValues(doc), shown: map };
  } catch {
    return { resolved: UNREADABLE, shown: UNREADABLE };
  }
}

function childOf([kind, payload]: TypedValue, segment: string | number): TypedValue | undefined {
  if (kind === 'object' && typeof segment === 'string') {
    return (payload as Array<[string, TypedValue]>).find(([key]) => key === segment)?.[1];
  }
  if (kind === 'list' && typeof segment === 'number') {
    return (payload as TypedValue[])[segment];
  }
  return undefined;
}

function holdsNullItem([kind, payload]: TypedValue): boolean {
  return kind === 'list' && (payload as TypedValue[]).some(([itemKind]) => itemKind === 'null');
}

function hidesListItems(
  values: TypedValue,
  path: ReadonlyArray<string | number>,
  scope: PathScope,
): boolean {
  let node: TypedValue = values;
  for (const segment of path) {
    if (holdsNullItem(node)) return true;
    const child = childOf(node, segment);
    if (child === undefined) return false;
    node = child;
  }
  return scope === 'target' && holdsNullItem(node);
}

function reorderKeepingValues(
  doc: Document,
  currentFenced: string,
  expected: RegionValues,
  reorder: () => void,
): FmEditResult {
  let result: FmEditResult;
  try {
    reorder();
    result = finalizeFenced(doc, currentFenced);
  } catch {
    return CHANGES_VALUES;
  }
  if (!result.ok) return result;
  const after = valuesOf(result.nextFenced);
  if (
    expected.resolved === UNREADABLE ||
    expected.shown === UNREADABLE ||
    after.resolved === UNREADABLE ||
    after.shown === UNREADABLE
  ) {
    return NOT_VERIFIED;
  }
  if (
    JSON.stringify(expected.resolved) !== JSON.stringify(after.resolved) ||
    !frontmatterValuesEqual(expected.shown, after.shown)
  ) {
    return CHANGES_VALUES;
  }
  return result;
}

function shownKey(node: unknown, doc: Document, open: Set<unknown>): string | null {
  if (isScalar(node)) {
    const { value } = node;
    if (value === null || value === undefined) return '';
    return typeof value === 'object' ? null : String(value);
  }
  if (isAlias(node) && !open.has(node)) {
    open.add(node);
    return shownKey(node.resolve(doc), doc, open);
  }
  return null;
}

function keyMayShowAs(pair: Pair, doc: Document, text: string): boolean {
  const shown = shownKey(pair.key, doc, new Set());
  return shown === null || shown === text;
}

function pathMisaddressed(doc: Document, path: ReadonlyArray<string | number>): boolean {
  let node: unknown = doc.contents;
  for (const segment of path) {
    if (isMap(node)) {
      const shown = node.items.filter((pair) => keyMayShowAs(pair, doc, String(segment)));
      if (shown.length > 1) return true;
      const [pair] = shown;
      if (pair === undefined) return false;
      if (pairKey(pair) !== segment) return true;
      node = pair.value;
    } else if (isSeq(node) && typeof segment === 'number') {
      node = node.items[segment];
    } else {
      return false;
    }
  }
  return false;
}

type PathScope = 'target' | 'container';

function pathUnverified(
  doc: Document,
  path: ReadonlyArray<string | number>,
  scope: PathScope,
): boolean {
  const resolved = resolvedValues(doc);
  return (
    resolved === UNREADABLE || hidesListItems(resolved, path, scope) || pathMisaddressed(doc, path)
  );
}

function shownByOtherKey(doc: Document, key: string): boolean {
  const { contents } = doc;
  return (
    isMap(contents) &&
    contents.items.some((pair) => pairKey(pair) !== key && keyMayShowAs(pair, doc, key))
  );
}

function patchUnverified(doc: Document, patch: Record<string, FrontmatterValue | null>): boolean {
  const resolved = resolvedValues(doc);
  return Object.entries(patch).some(([key, value]) => {
    if (shownByOtherKey(doc, key)) return true;
    if (value === null) return false;
    return resolved === UNREADABLE || hidesListItems(resolved, [key], 'target');
  });
}

function reorderPairs(
  doc: Document,
  map: YAMLMap,
  currentFenced: string,
  shown: FrontmatterMap,
  orderedKeys: readonly string[],
): FmEditResult {
  const named = map.items.filter((item) => isPair(item) && pairKey(item) !== null);
  const left = [...named];
  const next: Pair[] = [];
  for (const key of orderedKeys) {
    const at = left.findIndex((pair) => pairKey(pair) === key);
    if (at === -1) break;
    next.push(...left.splice(at, 1));
  }
  if (next.length !== orderedKeys.length || left.length > 0) {
    return {
      ok: false,
      error: {
        kind: 'reorder_mismatch',
        expected: named.map((pair) => pairKey(pair) ?? ''),
        got: [...orderedKeys],
      },
    };
  }

  const expected: RegionValues = { resolved: resolvedValues(doc), shown };
  return reorderKeepingValues(doc, currentFenced, expected, () => {
    const placed = new Set(next);
    map.items = map.items.map((item) => (placed.has(item) ? (next.shift() ?? item) : item));
  });
}

export function applyReorderToFm(
  currentFenced: string,
  orderedKeys: readonly string[],
): FmEditResult {
  const { doc, map } = parseFencedFmRegion(currentFenced);
  if (map === null) {
    return { ok: false, error: { kind: 'parse_failed', reason: 'fm region unparseable' } };
  }

  const contents = doc.contents as YAMLMap | null | undefined;
  if (!contents || !('items' in contents) || !Array.isArray(contents.items)) {
    return { ok: true, nextFenced: currentFenced };
  }

  return reorderPairs(doc, contents, currentFenced, map, orderedKeys);
}

function validatePath(path: ReadonlyArray<string | number>): FmEditError | null {
  if (path.length === 0) {
    return { kind: 'invalid_path', path: [...path], reason: 'path must have at least one segment' };
  }
  for (let i = 0; i < path.length; i++) {
    const seg = path[i];
    if (typeof seg !== 'string' && typeof seg !== 'number') {
      return {
        kind: 'invalid_path',
        path: [...path],
        reason: `path segment at index ${i} must be string or number`,
      };
    }
    if (typeof seg === 'number' && (!Number.isInteger(seg) || seg < 0)) {
      return {
        kind: 'invalid_path',
        path: [...path],
        reason: `numeric path segment at index ${i} must be a non-negative integer`,
      };
    }
  }
  if (path[0] === RESERVED_FRONTMATTER_KEY) {
    return { kind: 'reserved_key', key: RESERVED_FRONTMATTER_KEY };
  }
  return null;
}

export function applyPathSetToFm(
  currentFenced: string,
  path: ReadonlyArray<string | number>,
  value: FrontmatterValue,
  options: PanelEditOptions = {},
): FmEditResult {
  const pathErr = validatePath(path);
  if (pathErr) return { ok: false, error: pathErr };

  const { doc, map } = parseFencedFmRegion(currentFenced);
  if (map === null) {
    return { ok: false, error: { kind: 'parse_failed', reason: 'fm region unparseable' } };
  }

  const parsed = FrontmatterValueSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        kind: 'invalid_value',
        key: String(path[path.length - 1]),
        reason: parsed.error.issues[0]?.message ?? 'invalid value',
      },
    };
  }

  if (options.fromPanel && pathUnverified(doc, path, 'target')) return NOT_VERIFIED;

  try {
    ensureContents(doc);
    doc.setIn(path as unknown[], buildValueNode(doc, doc.getIn(path, true), parsed.data));
    return finalizeFenced(doc, currentFenced);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { kind: 'parse_failed', reason: `yaml@2 threw: ${reason}` } };
  }
}

export function applyPathDeleteToFm(
  currentFenced: string,
  path: ReadonlyArray<string | number>,
  options: PanelEditOptions = {},
): FmEditResult {
  const pathErr = validatePath(path);
  if (pathErr) return { ok: false, error: pathErr };

  const { doc, map } = parseFencedFmRegion(currentFenced);
  if (map === null) {
    return { ok: false, error: { kind: 'parse_failed', reason: 'fm region unparseable' } };
  }

  const scope = options.onlyShownItems ? 'target' : 'container';
  if (options.fromPanel && pathUnverified(doc, path, scope)) return NOT_VERIFIED;

  try {
    if (doc.getIn(path as unknown[], true) === undefined) {
      return { ok: true, nextFenced: currentFenced };
    }
    doc.deleteIn(path as unknown[]);

    return finalizeFenced(doc, currentFenced);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { kind: 'parse_failed', reason: `yaml@2 threw: ${reason}` } };
  }
}

function resolveParentMap(
  doc: Document,
  parentPath: ReadonlyArray<string | number>,
): YAMLMap | null {
  if (parentPath.length === 0) {
    const contents = doc.contents as YAMLMap | null | undefined;
    return isMap(contents) ? contents : null;
  }
  const node = doc.getIn(parentPath, true);
  return isMap(node) ? node : null;
}

export function applyPathRenameToFm(
  currentFenced: string,
  path: ReadonlyArray<string | number>,
  newKey: string,
  options: PanelEditOptions & { allowDuplicate?: boolean } = {},
): FmEditResult {
  const pathErr = validatePath(path);
  if (pathErr) return { ok: false, error: pathErr };

  const lastSeg = path[path.length - 1];
  if (typeof lastSeg !== 'string') {
    return {
      ok: false,
      error: {
        kind: 'invalid_path',
        path: [...path],
        reason: 'cannot rename: last path segment must be a string (map key)',
      },
    };
  }
  if (path.length === 1 && newKey === RESERVED_FRONTMATTER_KEY) {
    return { ok: false, error: { kind: 'reserved_key', key: RESERVED_FRONTMATTER_KEY } };
  }

  const { doc, map } = parseFencedFmRegion(currentFenced);
  if (map === null) {
    return { ok: false, error: { kind: 'parse_failed', reason: 'fm region unparseable' } };
  }

  if (lastSeg === newKey) {
    return { ok: true, nextFenced: currentFenced };
  }

  if (options.fromPanel && pathUnverified(doc, path, 'container')) return NOT_VERIFIED;

  const parent = resolveParentMap(doc, path.slice(0, -1));
  if (!parent) {
    return { ok: false, error: { kind: 'unknown_key', key: lastSeg } };
  }

  const sourcePair = parent.items.find(
    (item): item is Pair => isPair(item) && pairKey(item) === lastSeg,
  );
  if (!sourcePair) {
    return { ok: false, error: { kind: 'unknown_key', key: lastSeg } };
  }

  if (!options.allowDuplicate) {
    const collides = parent.items.some(
      (item) => isPair(item) && item !== sourcePair && pairKey(item) === newKey,
    );
    if (collides) {
      return { ok: false, error: { kind: 'duplicate_target', key: newKey } };
    }
  }

  try {
    setPairKey(sourcePair, newKey);
    return finalizeFenced(doc, currentFenced);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { kind: 'parse_failed', reason: `yaml@2 threw: ${reason}` } };
  }
}

export function applyPathReorderToFm(
  currentFenced: string,
  path: ReadonlyArray<string | number>,
  orderedKeys: readonly string[],
): FmEditResult {
  if (path.length === 0) return applyReorderToFm(currentFenced, orderedKeys);

  const pathErr = validatePath(path);
  if (pathErr) return { ok: false, error: pathErr };

  const { doc, map } = parseFencedFmRegion(currentFenced);
  if (map === null) {
    return { ok: false, error: { kind: 'parse_failed', reason: 'fm region unparseable' } };
  }

  if (pathUnverified(doc, path, 'target')) return NOT_VERIFIED;

  const target = doc.getIn(path, true);
  if (!isMap(target)) {
    return {
      ok: false,
      error: {
        kind: 'invalid_path',
        path: [...path],
        reason: 'cannot reorder: target is not a map',
      },
    };
  }

  return reorderPairs(doc, target, currentFenced, map, orderedKeys);
}

export function applyPathReorderSeqToFm(
  currentFenced: string,
  path: ReadonlyArray<string | number>,
  oldIndicesInNewOrder: readonly number[],
): FmEditResult {
  const pathErr = validatePath(path);
  if (pathErr) return { ok: false, error: pathErr };

  const { doc, map } = parseFencedFmRegion(currentFenced);
  if (map === null) {
    return { ok: false, error: { kind: 'parse_failed', reason: 'fm region unparseable' } };
  }

  if (pathUnverified(doc, path, 'target')) return NOT_VERIFIED;

  const target = doc.getIn(path, true);
  if (!isSeq(target)) {
    return {
      ok: false,
      error: {
        kind: 'invalid_path',
        path: [...path],
        reason: 'cannot reorder: target is not a sequence',
      },
    };
  }

  const seq = target as YAMLSeq;
  const n = seq.items.length;
  const currentIndices = Array.from({ length: n }, (_, i) => i);
  const want = [...oldIndicesInNewOrder];
  if (!isIndexPermutation(want, n)) {
    return {
      ok: false,
      error: {
        kind: 'reorder_mismatch',
        expected: currentIndices.map(String),
        got: want.map(String),
      },
    };
  }

  const expected: RegionValues = {
    resolved: resolvedListInOrder(resolvedValues(doc), path, want),
    shown: shownListInOrder(map, path, want),
  };
  return reorderKeepingValues(doc, currentFenced, expected, () => {
    const original = seq.items.slice();
    seq.items = want.map((idx) => original[idx]);
  });
}

function resolvedListInOrder(
  values: Readable<TypedValue>,
  path: ReadonlyArray<string | number>,
  order: readonly number[],
): Readable<TypedValue> {
  if (values === UNREADABLE) return UNREADABLE;
  const [kind, payload] = values;
  const [segment, ...rest] = path;
  if (segment === undefined) {
    if (kind !== 'list') return UNREADABLE;
    const items = payload as TypedValue[];
    return ['list', order.map((index) => items[index])];
  }
  const child = childOf(values, segment);
  if (child === undefined) return UNREADABLE;
  const reordered = resolvedListInOrder(child, rest, order);
  if (reordered === UNREADABLE) return UNREADABLE;
  if (kind === 'object') {
    const entries = payload as Array<[string, TypedValue]>;
    return ['object', entries.map(([key, item]) => [key, key === segment ? reordered : item])];
  }
  const items = payload as TypedValue[];
  return ['list', items.map((item, index) => (index === segment ? reordered : item))];
}

function shownListInOrder(
  values: FrontmatterMap,
  path: ReadonlyArray<string | number>,
  order: readonly number[],
): unknown {
  const copy = structuredClone(values);
  let parent: unknown = copy;
  for (const segment of path.slice(0, -1)) {
    parent = (parent as Record<string | number, unknown> | null)?.[segment];
  }
  const last = path[path.length - 1];
  if (parent === null || typeof parent !== 'object' || last === undefined) return UNREADABLE;
  const container = parent as Record<string | number, unknown>;
  const list = container[last];
  if (!Array.isArray(list)) return UNREADABLE;
  container[last] = order.map((index) => list[index]);
  return copy;
}

function isIndexPermutation(want: readonly number[], n: number): boolean {
  if (want.length !== n) return false;
  const seen = new Array<boolean>(n).fill(false);
  for (const idx of want) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= n) return false;
    if (seen[idx]) return false;
    seen[idx] = true;
  }
  return true;
}
