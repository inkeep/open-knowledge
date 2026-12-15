import {
  applyEdits,
  type Edit,
  type FormattingOptions,
  findNodeAtLocation,
  type JSONPath,
  type Node,
  parseTree,
} from 'jsonc-parser';
import type * as Y from 'yjs';

const BYTE_ORDER_MARK = '﻿';

type JsonObject = { readonly [key: string]: JsonValue };
type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
const MISSING_PATH = Symbol('missing-path');
const NO_PROJECTED_CHANGE = Symbol('no-projected-change');

interface EditBatch {
  readonly edits: readonly Edit[];
}

export interface ExcalidrawSourcePlan {
  readonly before: string;
  readonly after: string;
  readonly batches: readonly EditBatch[];
}

interface MutablePlan {
  text: string;
  readonly batches: EditBatch[];
  readonly formatting: FormattingOptions;
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonValue(source: string): JsonValue | undefined {
  try {
    return JSON.parse(source) as JsonValue;
  } catch {
    return undefined;
  }
}

function jsonEqual(left: JsonValue, right: JsonValue): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((value, index) => jsonEqual(value, right[index]))
    );
  }
  if (!isJsonObject(left) || !isJsonObject(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]))
  );
}

function excalidrawCanonicalEqual(left: string, right: string): boolean {
  const leftValue = parseJsonValue(left);
  const rightValue = parseJsonValue(right);
  return leftValue !== undefined && rightValue !== undefined && jsonEqual(leftValue, rightValue);
}

function deltaMatches(before: JsonValue, next: JsonValue, candidate: JsonValue): boolean {
  if (jsonEqual(before, next)) return true;
  if (isJsonObject(before) && isJsonObject(next) && isJsonObject(candidate)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(next)]);
    for (const key of keys) {
      const beforeHas = Object.hasOwn(before, key);
      const nextHas = Object.hasOwn(next, key);
      const candidateHas = Object.hasOwn(candidate, key);
      if (!nextHas) {
        if (candidateHas) return false;
      } else if (!beforeHas) {
        if (!candidateHas || !jsonEqual(candidate[key], next[key])) return false;
      } else if (jsonEqual(before[key], next[key])) {
      } else if (!candidateHas || !deltaMatches(before[key], next[key], candidate[key])) {
        return false;
      }
    }
    return true;
  }
  if (Array.isArray(before) && Array.isArray(next) && Array.isArray(candidate)) {
    if (before.length !== next.length || candidate.length !== next.length) {
      return jsonEqual(candidate, next);
    }
    return before.every((value, index) => deltaMatches(value, next[index], candidate[index]));
  }
  return jsonEqual(candidate, next);
}

function elementDeltaMatches(
  before: readonly JsonValue[],
  next: readonly JsonValue[],
  candidate: readonly JsonValue[],
  allowUnprojectedElements: boolean,
  ignoreRestoreMetadata: boolean,
): boolean {
  const beforeIds = uniqueElementIds(before);
  const nextIds = uniqueElementIds(next);
  if (beforeIds === undefined || nextIds === undefined)
    return deltaMatches(before, next, candidate);
  const relevantIds = new Set([...beforeIds.keys(), ...nextIds.keys()]);
  const comparedCandidate = allowUnprojectedElements
    ? candidate.filter((value) => {
        const id = elementId(value);
        return id !== undefined && relevantIds.has(id);
      })
    : candidate;
  const candidateIds = uniqueElementIds(comparedCandidate);
  if (candidateIds === undefined) return false;
  if (
    comparedCandidate.length !== next.length ||
    next.some((value, index) => elementId(value) !== elementId(comparedCandidate[index]))
  ) {
    return false;
  }
  return next.every((value, index) => {
    const id = elementId(value);
    if (id === undefined) return false;
    const beforeIndex = beforeIds.get(id);
    const nextValue = ignoreRestoreMetadata ? withoutRestoreOwnedDifferences(value) : value;
    const candidateValue = ignoreRestoreMetadata
      ? withoutRestoreOwnedDifferences(comparedCandidate[index])
      : comparedCandidate[index];
    if (beforeIndex === undefined) return jsonEqual(candidateValue, nextValue);
    const beforeValue = ignoreRestoreMetadata
      ? withoutRestoreOwnedDifferences(before[beforeIndex])
      : before[beforeIndex];
    return deltaMatches(beforeValue, nextValue, candidateValue);
  });
}

function withoutRestoreOwnedDifferences(value: JsonValue): JsonValue {
  if (!isJsonObject(value)) return value;
  const result = { ...value };
  Reflect.deleteProperty(result, 'version');
  Reflect.deleteProperty(result, 'versionNonce');
  Reflect.deleteProperty(result, 'updated');
  if (
    result.boundElements === null ||
    (Array.isArray(result.boundElements) && result.boundElements.length === 0)
  ) {
    Reflect.deleteProperty(result, 'boundElements');
  }
  return result;
}

export function excalidrawCanonicalDeltaEqual(
  beforeCanonical: string,
  nextCanonical: string,
  candidateCanonical: string,
): boolean {
  const before = parseJsonValue(beforeCanonical);
  const next = parseJsonValue(nextCanonical);
  const candidate = parseJsonValue(candidateCanonical);
  if (!isJsonObject(before) || !isJsonObject(next) || !isJsonObject(candidate)) return false;
  if (
    !Array.isArray(before.elements) ||
    !Array.isArray(next.elements) ||
    !Array.isArray(candidate.elements) ||
    !elementDeltaMatches(before.elements, next.elements, candidate.elements, false, true)
  ) {
    return false;
  }
  const beforeWithoutElements = { ...before };
  const nextWithoutElements = { ...next };
  const candidateWithoutElements = { ...candidate };
  Reflect.deleteProperty(beforeWithoutElements, 'elements');
  Reflect.deleteProperty(nextWithoutElements, 'elements');
  Reflect.deleteProperty(candidateWithoutElements, 'elements');
  return deltaMatches(beforeWithoutElements, nextWithoutElements, candidateWithoutElements);
}

export function excalidrawRawDeltaEqual(
  source: string,
  beforeCanonical: string,
  nextCanonical: string,
): boolean {
  const body = source.startsWith(BYTE_ORDER_MARK) ? source.slice(1) : source;
  const before = parseJsonValue(beforeCanonical);
  const next = parseJsonValue(nextCanonical);
  const raw = parseJsonValue(body);
  if (!isJsonObject(before) || !isJsonObject(next) || !isJsonObject(raw)) return false;
  if (
    !Array.isArray(before.elements) ||
    !Array.isArray(next.elements) ||
    !Array.isArray(raw.elements) ||
    !elementDeltaMatches(before.elements, next.elements, raw.elements, true, false)
  ) {
    return false;
  }
  const beforeWithoutElements = { ...before };
  const nextWithoutElements = { ...next };
  const rawWithoutElements = { ...raw };
  Reflect.deleteProperty(beforeWithoutElements, 'elements');
  Reflect.deleteProperty(nextWithoutElements, 'elements');
  Reflect.deleteProperty(rawWithoutElements, 'elements');
  return deltaMatches(beforeWithoutElements, nextWithoutElements, rawWithoutElements);
}

function preferredEol(source: string): '\n' | '\r\n' {
  let crlf = 0;
  let lf = 0;
  let first: '\n' | '\r\n' | undefined;
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== '\n') continue;
    const eol = index > 0 && source[index - 1] === '\r' ? '\r\n' : '\n';
    first ??= eol;
    if (eol === '\r\n') crlf += 1;
    else lf += 1;
  }
  if (crlf === lf) return first ?? '\n';
  return crlf > lf ? '\r\n' : '\n';
}

function preferredIndent(source: string): {
  readonly insertSpaces: boolean;
  readonly tabSize: number;
} {
  const matches = source.matchAll(/(?:^|\r?\n)([ \t]+)["}\]]/g);
  let shortest: string | undefined;
  for (const match of matches) {
    const indent = match[1];
    if (shortest === undefined || indent.length < shortest.length) shortest = indent;
  }
  if (shortest === undefined && source.includes('\t')) return { insertSpaces: false, tabSize: 1 };
  if (shortest?.includes('\t')) return { insertSpaces: false, tabSize: 1 };
  return { insertSpaces: true, tabSize: Math.max(1, shortest?.length ?? 2) };
}

function sourceFormatting(source: string): FormattingOptions {
  return { ...preferredIndent(source), eol: preferredEol(source), insertFinalNewline: false };
}

function applyBatch(plan: MutablePlan, edits: readonly Edit[]): void {
  if (edits.length === 0) return;
  plan.text = applyEdits(plan.text, edits.slice());
  plan.batches.push({ edits });
}

function nodeAtPath(source: string, path: JSONPath): Node | undefined {
  const root = parseTree(source);
  return root === undefined ? undefined : findNodeAtLocation(root, path);
}

function lineIndentAt(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  const before = source.slice(lineStart, offset);
  return before.match(/^[ \t]*/)?.[0] ?? '';
}

function valueSource(value: JsonValue, formatting: FormattingOptions, indent: string): string {
  const serialized = formattedJson(value, formatting);
  const eol = formatting.eol ?? '\n';
  return serialized.replaceAll(eol, `${eol}${indent}`);
}

function commaBetween(source: string, start: number, end: number): number | undefined {
  const offset = source.indexOf(',', start);
  return offset >= start && offset < end ? offset : undefined;
}

function removePath(plan: MutablePlan, path: JSONPath): boolean {
  const value = nodeAtPath(plan.text, path);
  if (value === undefined) return false;
  const child = value.parent?.type === 'property' ? value.parent : value;
  const container = child.parent;
  const children = container?.children;
  if (container === undefined || children === undefined) return false;
  const index = children.indexOf(child);
  if (index < 0) return false;
  const edits: Edit[] = [{ offset: child.offset, length: child.length, content: '' }];
  if (children.length > 1) {
    const comma =
      index < children.length - 1
        ? commaBetween(plan.text, child.offset + child.length, children[index + 1].offset)
        : commaBetween(
            plan.text,
            children[index - 1].offset + children[index - 1].length,
            child.offset,
          );
    if (comma === undefined) return false;
    edits.push({ offset: comma, length: 1, content: '' });
  }
  applyBatch(plan, edits);
  return true;
}

function separatorBefore(
  source: string,
  children: readonly Node[],
  index: number,
): string | undefined {
  if (index === 0) {
    const containerStart = (children[0].parent?.offset ?? -1) + 1;
    return containerStart > 0 ? `,${source.slice(containerStart, children[0].offset)}` : undefined;
  }
  const previous = children[index - 1];
  const child = children[index];
  const comma = commaBetween(source, previous.offset + previous.length, child.offset);
  return comma === undefined ? undefined : source.slice(comma, child.offset);
}

function objectMemberSource(
  plan: MutablePlan,
  objectNode: Node,
  key: string,
  value: JsonValue,
  indent: string,
): string {
  const sample = objectNode.children?.[0];
  const keyNode = sample?.children?.[0];
  const valueNode = sample?.children?.[1];
  const between =
    keyNode === undefined || valueNode === undefined
      ? ': '
      : plan.text.slice(keyNode.offset + keyNode.length, valueNode.offset);
  return `${JSON.stringify(key)}${between}${valueSource(value, plan.formatting, indent)}`;
}

function insertPath(plan: MutablePlan, path: JSONPath, value: JsonValue): boolean {
  const key = path.at(-1);
  if (key === undefined) return false;
  const container = nodeAtPath(plan.text, path.slice(0, -1));
  if (container === undefined) return false;
  const children = container.children ?? [];
  let index: number;
  let objectKey: string | undefined;
  if (container.type === 'object' && typeof key === 'string') {
    index = children.length;
    objectKey = key;
  } else if (container.type === 'array' && typeof key === 'number') {
    index = Math.min(Math.max(key, 0), children.length);
  } else {
    return false;
  }
  const reference = children[Math.min(index, Math.max(children.length - 1, 0))];
  const indent = lineIndentAt(
    plan.text,
    reference?.offset ?? container.offset + container.length - 1,
  );
  const content =
    objectKey !== undefined
      ? objectMemberSource(plan, container, objectKey, value, indent)
      : valueSource(value, plan.formatting, indent);
  if (children.length === 0) {
    applyBatch(plan, [{ offset: container.offset + container.length - 1, length: 0, content }]);
    return true;
  }
  if (index === children.length) {
    const separator = separatorBefore(plan.text, children, Math.max(0, children.length - 1));
    if (separator === undefined) return false;
    const last = children.at(-1);
    if (last === undefined) return false;
    applyBatch(plan, [
      { offset: last.offset + last.length, length: 0, content: `${separator}${content}` },
    ]);
    return true;
  }
  const separator = separatorBefore(plan.text, children, index);
  if (separator === undefined) return false;
  applyBatch(plan, [
    { offset: children[index].offset, length: 0, content: `${content}${separator}` },
  ]);
  return true;
}

function replacePath(plan: MutablePlan, path: JSONPath, value: JsonValue): boolean {
  const node = nodeAtPath(plan.text, path);
  if (node === undefined) return false;
  const content = valueSource(value, plan.formatting, lineIndentAt(plan.text, node.offset));
  applyBatch(plan, [{ offset: node.offset, length: node.length, content }]);
  return true;
}

function valueAtPath(source: string, path: JSONPath): JsonValue | typeof MISSING_PATH {
  let value = parseJsonValue(source);
  if (value === undefined) return MISSING_PATH;
  for (const key of path) {
    if (typeof key === 'number' && Array.isArray(value) && key in value) {
      const nested: JsonValue | undefined = value[key];
      if (nested === undefined) return MISSING_PATH;
      value = nested;
    } else if (typeof key === 'string' && isJsonObject(value) && Object.hasOwn(value, key)) {
      const nested: JsonValue | undefined = value[key];
      if (nested === undefined) return MISSING_PATH;
      value = nested;
    } else {
      return MISSING_PATH;
    }
  }
  return value;
}

function changedProjection(
  before: JsonValue,
  next: JsonValue,
): JsonValue | typeof NO_PROJECTED_CHANGE {
  if (jsonEqual(before, next)) return NO_PROJECTED_CHANGE;
  if (isJsonObject(before) && isJsonObject(next)) {
    const projected: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(next)) {
      if (!Object.hasOwn(before, key)) {
        projected[key] = value;
        continue;
      }
      const nested = changedProjection(before[key], value);
      if (nested !== NO_PROJECTED_CHANGE) projected[key] = nested;
    }
    return Object.keys(projected).length === 0 ? NO_PROJECTED_CHANGE : projected;
  }
  return next;
}

function applyJsonDelta(
  plan: MutablePlan,
  path: JSONPath,
  before: JsonValue,
  next: JsonValue,
): boolean {
  if (jsonEqual(before, next)) return true;
  const raw = valueAtPath(plan.text, path);
  const rawCannotReceiveDelta =
    raw === MISSING_PATH ||
    (isJsonObject(before) && isJsonObject(next) && !isJsonObject(raw)) ||
    (Array.isArray(before) && Array.isArray(next) && !Array.isArray(raw));
  if (rawCannotReceiveDelta) {
    const projected = changedProjection(before, next);
    if (projected === NO_PROJECTED_CHANGE) return false;
    return raw === MISSING_PATH
      ? insertPath(plan, path, projected)
      : replacePath(plan, path, projected);
  }
  if (isJsonObject(before) && isJsonObject(next)) {
    for (const key of Object.keys(before)) {
      if (!Object.hasOwn(next, key) && !removePath(plan, [...path, key])) {
        return false;
      }
    }
    for (const [key, value] of Object.entries(next)) {
      if (!Object.hasOwn(before, key)) {
        if (!insertPath(plan, [...path, key], value)) return false;
      } else if (!applyJsonDelta(plan, [...path, key], before[key], value)) {
        return false;
      }
    }
    return true;
  }
  if (Array.isArray(before) && Array.isArray(next)) {
    const shared = Math.min(before.length, next.length);
    for (let index = 0; index < shared; index += 1) {
      if (!applyJsonDelta(plan, [...path, index], before[index], next[index])) return false;
    }
    for (let index = before.length - 1; index >= next.length; index -= 1) {
      if (!removePath(plan, [...path, index])) return false;
    }
    for (let index = shared; index < next.length; index += 1) {
      if (!insertPath(plan, [...path, index], next[index])) return false;
    }
    return true;
  }
  return replacePath(plan, path, next);
}

function elementId(value: JsonValue): string | undefined {
  return isJsonObject(value) && typeof value.id === 'string' ? value.id : undefined;
}

function uniqueElementIds(elements: readonly JsonValue[]): Map<string, number> | undefined {
  const result = new Map<string, number>();
  for (let index = 0; index < elements.length; index += 1) {
    const id = elementId(elements[index]);
    if (id === undefined || result.has(id)) return undefined;
    result.set(id, index);
  }
  return result;
}

function rawElementIndexById(elements: readonly JsonValue[]): Map<string, number> {
  const result = new Map<string, number>();
  const duplicates = new Set<string>();
  for (let index = 0; index < elements.length; index += 1) {
    const id = elementId(elements[index]);
    if (id === undefined) continue;
    if (result.has(id)) duplicates.add(id);
    else result.set(id, index);
  }
  for (const id of duplicates) result.delete(id);
  return result;
}

function findElements(
  plan: MutablePlan,
): { readonly values: readonly JsonValue[]; readonly node: Node } | undefined {
  const value = parseJsonValue(plan.text);
  if (!isJsonObject(value) || !Array.isArray(value.elements)) return undefined;
  const root = parseTree(plan.text);
  if (root === undefined) return undefined;
  const node = findNodeAtLocation(root, ['elements']);
  if (node?.type !== 'array' || node.children === undefined) return undefined;
  return { values: value.elements, node };
}

function structuralElementChange(
  before: readonly JsonValue[],
  next: readonly JsonValue[],
): boolean {
  if (before.length !== next.length) return true;
  return before.some((value, index) => elementId(value) !== elementId(next[index]));
}

export function excalidrawCanonicalElementIds(canonical: string): ReadonlySet<string> {
  const value = parseJsonValue(canonical);
  if (!isJsonObject(value) || !Array.isArray(value.elements)) return new Set();
  return new Set(value.elements.map(elementId).filter((id) => id !== undefined));
}

export function excalidrawSourceHasStableElementIdentities(
  source: string,
  canonical: string,
): boolean {
  const body = source.startsWith(BYTE_ORDER_MARK) ? source.slice(1) : source;
  const projected = parseJsonValue(canonical);
  if (!isJsonObject(projected) || !Array.isArray(projected.elements)) return false;
  const projectedIds = uniqueElementIds(projected.elements);
  if (projectedIds === undefined) return false;
  if (body.trim() === '') return projectedIds.size === 0;
  const raw = parseJsonValue(body);
  if (!isJsonObject(raw) || !Array.isArray(raw.elements)) return false;
  const rawIndices = rawElementIndexById(raw.elements);
  return [...projectedIds.keys()].every((id) => rawIndices.has(id));
}

export function isAmbiguousExcalidrawChange(
  source: string,
  beforeCanonical: string,
  nextCanonical: string,
): boolean {
  return (
    !excalidrawCanonicalEqual(beforeCanonical, nextCanonical) &&
    !excalidrawSourceHasStableElementIdentities(source, beforeCanonical)
  );
}

function replaceMovedElementSlices(
  plan: MutablePlan,
  beforeIds: ReadonlyMap<string, number>,
  next: readonly JsonValue[],
): boolean {
  const current = findElements(plan);
  if (current === undefined) return false;
  const currentIndices = rawElementIndexById(current.values);
  const commonNextIds = next
    .map(elementId)
    .filter((id): id is string => id !== undefined && beforeIds.has(id));
  const slots = [...beforeIds.keys()]
    .map((id) => currentIndices.get(id))
    .filter((index): index is number => index !== undefined)
    .sort((left, right) => left - right);
  if (slots.length !== commonNextIds.length || current.node.children === undefined) return false;
  const slices = new Map<string, string>();
  for (const id of beforeIds.keys()) {
    const index = currentIndices.get(id);
    const node = index === undefined ? undefined : current.node.children[index];
    if (node === undefined) return false;
    slices.set(id, plan.text.slice(node.offset, node.offset + node.length));
  }
  const edits: Edit[] = [];
  for (let index = 0; index < slots.length; index += 1) {
    const node = current.node.children[slots[index]];
    const content = slices.get(commonNextIds[index]);
    if (node === undefined || content === undefined) return false;
    if (plan.text.slice(node.offset, node.offset + node.length) !== content) {
      edits.push({ offset: node.offset, length: node.length, content });
    }
  }
  applyBatch(plan, edits);
  return true;
}

function insertAddedElements(
  plan: MutablePlan,
  beforeIds: ReadonlyMap<string, number>,
  next: readonly JsonValue[],
): boolean {
  for (let nextIndex = 0; nextIndex < next.length; nextIndex += 1) {
    const value = next[nextIndex];
    const id = elementId(value);
    if (id === undefined) return false;
    if (beforeIds.has(id)) continue;
    const current = findElements(plan);
    if (current === undefined) return false;
    const currentIndices = rawElementIndexById(current.values);
    let insertionIndex = current.values.length;
    for (let following = nextIndex + 1; following < next.length; following += 1) {
      const followingId = elementId(next[following]);
      const rawIndex = followingId === undefined ? undefined : currentIndices.get(followingId);
      if (rawIndex !== undefined) {
        insertionIndex = rawIndex;
        break;
      }
    }
    if (!insertPath(plan, ['elements', insertionIndex], value)) return false;
  }
  return true;
}

function rewriteWhole(
  plan: MutablePlan,
  path: JSONPath,
  before: JsonValue,
  next: JsonValue,
): boolean {
  const value = nodeAtPath(plan.text, path);
  if (value === undefined) return false;
  const node = value.parent?.type === 'property' ? value.parent : value;
  const draft: MutablePlan = { text: plan.text, batches: [], formatting: plan.formatting };
  if (!applyJsonDelta(draft, path, before, next)) return false;
  const length = node.length + draft.text.length - plan.text.length;
  const content = draft.text.slice(node.offset, node.offset + length);
  if (content !== plan.text.slice(node.offset, node.offset + node.length)) {
    applyBatch(plan, [{ offset: node.offset, length: node.length, content }]);
  }
  return true;
}

function rewriteWholeElement(
  plan: MutablePlan,
  index: number,
  before: JsonValue,
  next: JsonValue,
): boolean {
  return rewriteWhole(plan, ['elements', index], before, next);
}

const MEMBER_CONTAINERS = [
  { key: 'appState', mapDepth: 1 },
  { key: 'files', mapDepth: 0 },
] as const;

function memberName(property: Node): string | undefined {
  const name = property.children?.[0]?.value;
  return typeof name === 'string' ? name : undefined;
}

function removeShadowedMembers(plan: MutablePlan, path: JSONPath, depth: number): boolean {
  const container = nodeAtPath(plan.text, path);
  if (container?.type !== 'object') return true;
  const occurrences = new Map<string, number>();
  for (const property of container.children ?? []) {
    const name = memberName(property);
    if (name !== undefined) occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
  }
  for (const [name, count] of occurrences) {
    for (let shadowed = 1; shadowed < count; shadowed += 1) {
      if (!removePath(plan, [...path, name])) return false;
    }
  }
  if (depth === 0) return true;
  const maps = (container.children ?? []).flatMap((property) => {
    const name = memberName(property);
    return name !== undefined && property.children?.[1]?.type === 'object' ? [name] : [];
  });
  return [...new Set(maps)].every((name) =>
    removeShadowedMembers(plan, [...path, name], depth - 1),
  );
}

function applyMembers(
  plan: MutablePlan,
  container: JSONPath,
  before: JsonObject,
  next: JsonObject,
  mapDepth: number,
): boolean {
  const names = new Set([...Object.keys(before), ...Object.keys(next)]);
  for (const name of names) {
    const beforeHas = Object.hasOwn(before, name);
    const nextHas = Object.hasOwn(next, name);
    if (beforeHas && nextHas && jsonEqual(before[name], next[name])) continue;
    const path = [...container, name];
    const raw = valueAtPath(plan.text, path);
    if (!nextHas) {
      if (raw !== MISSING_PATH && !removePath(plan, path)) return false;
    } else if (raw === MISSING_PATH) {
      const inserted = beforeHas
        ? applyJsonDelta(plan, path, before[name], next[name])
        : insertPath(plan, path, next[name]);
      if (!inserted) return false;
    } else if (mapDepth > 0 && beforeHas) {
      const beforeValue = before[name];
      const nextValue = next[name];
      if (isJsonObject(beforeValue) && isJsonObject(nextValue) && isJsonObject(raw)) {
        if (!applyMembers(plan, path, beforeValue, nextValue, mapDepth - 1)) return false;
      } else if (!rewriteWhole(plan, path, beforeValue, nextValue)) {
        return false;
      }
    } else if (!rewriteWhole(plan, path, beforeHas ? before[name] : raw, next[name])) {
      return false;
    }
  }
  return true;
}

function applyMemberDelta(
  plan: MutablePlan,
  key: string,
  before: JsonObject,
  next: JsonObject,
  mapDepth: number,
): boolean {
  return (
    removeShadowedMembers(plan, [key], mapDepth) &&
    applyMembers(plan, [key], before, next, mapDepth)
  );
}

function applyElementDelta(
  plan: MutablePlan,
  before: readonly JsonValue[],
  next: readonly JsonValue[],
): boolean {
  const current = findElements(plan);
  if (current === undefined) return replacePath(plan, ['elements'], next);
  const beforeIds = uniqueElementIds(before);
  const nextIds = uniqueElementIds(next);
  const structural = structuralElementChange(before, next);
  if (beforeIds === undefined || nextIds === undefined) {
    if (structural || current.values.length !== before.length) return false;
    return before.every((value, index) => rewriteWholeElement(plan, index, value, next[index]));
  }

  const rawIndices = rawElementIndexById(current.values);
  if ([...beforeIds.keys()].some((id) => !rawIndices.has(id))) {
    if (structural || current.values.length !== before.length) return false;
    return before.every((value, index) => rewriteWholeElement(plan, index, value, next[index]));
  }

  if (structural) {
    const deleted = [...beforeIds.keys()]
      .filter((id) => !nextIds.has(id))
      .map((id) => rawIndices.get(id))
      .filter((index): index is number => index !== undefined)
      .sort((left, right) => right - left);
    for (const index of deleted) {
      if (!removePath(plan, ['elements', index])) return false;
    }
    const retainedBeforeIds = new Map([...beforeIds].filter(([id]) => nextIds.has(id)));
    if (!replaceMovedElementSlices(plan, retainedBeforeIds, next)) return false;
    if (!insertAddedElements(plan, beforeIds, next)) return false;
  }

  const updated = findElements(plan);
  if (updated === undefined) return false;
  const updatedIndices = rawElementIndexById(updated.values);
  for (const [id, beforeIndex] of beforeIds) {
    const nextIndex = nextIds.get(id);
    if (nextIndex === undefined) continue;
    const rawIndex = updatedIndices.get(id);
    if (rawIndex === undefined) return false;
    if (!rewriteWholeElement(plan, rawIndex, before[beforeIndex], next[nextIndex])) {
      return false;
    }
  }
  return true;
}

function formattedJson(value: JsonValue, formatting: FormattingOptions): string {
  const indent = formatting.insertSpaces ? (formatting.tabSize ?? 2) : '\t';
  return JSON.stringify(value, null, indent).replaceAll('\n', formatting.eol ?? '\n');
}

export function planExcalidrawSourceUpdate(
  source: string,
  beforeCanonical: string,
  nextCanonical: string,
): ExcalidrawSourcePlan | undefined {
  const before = parseJsonValue(beforeCanonical);
  const next = parseJsonValue(nextCanonical);
  if (!isJsonObject(before) || !isJsonObject(next)) return undefined;
  if (jsonEqual(before, next)) return { before: source, after: source, batches: [] };
  const bom = source.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : '';
  const body = source.slice(bom.length);
  const formatting = sourceFormatting(body);
  if (body.trim() === '') {
    const content = formattedJson(next, formatting);
    return {
      before: source,
      after: `${bom}${content}${body}`,
      batches: [{ edits: [{ offset: bom.length, length: 0, content }] }],
    };
  }

  const plan: MutablePlan = { text: body, batches: [], formatting };
  const beforeElements = before.elements;
  const nextElements = next.elements;
  if (!Array.isArray(beforeElements) || !Array.isArray(nextElements)) return undefined;
  if (!applyElementDelta(plan, beforeElements, nextElements)) return undefined;
  const beforeRest: Record<string, JsonValue> = { ...before };
  const nextRest: Record<string, JsonValue> = { ...next };
  Reflect.deleteProperty(beforeRest, 'elements');
  Reflect.deleteProperty(nextRest, 'elements');
  for (const { key, mapDepth } of MEMBER_CONTAINERS) {
    const beforeMembers = before[key];
    const nextMembers = next[key];
    const rawMembers = valueAtPath(plan.text, [key]);
    if (
      !isJsonObject(beforeMembers) ||
      !isJsonObject(nextMembers) ||
      rawMembers === MISSING_PATH ||
      !isJsonObject(rawMembers)
    ) {
      continue;
    }
    if (!applyMemberDelta(plan, key, beforeMembers, nextMembers, mapDepth)) return undefined;
    Reflect.deleteProperty(beforeRest, key);
    Reflect.deleteProperty(nextRest, key);
  }
  if (!applyJsonDelta(plan, [], beforeRest, nextRest)) return undefined;

  return {
    before: source,
    after: `${bom}${plan.text}`,
    batches: plan.batches.map((batch) => ({
      edits: batch.edits.map((edit) => ({ ...edit, offset: edit.offset + bom.length })),
    })),
  };
}

export interface ExcalidrawSourceReading {
  readonly value: unknown;
  readonly repair: ExcalidrawSourcePlan | null;
}

interface SourceGap {
  readonly start: number;
  readonly end: number;
}

const ONLY_SEPARATORS = /^[ \t\r\n,]*$/;

function elementVersion(element: JsonObject): number {
  return typeof element.version === 'number' && element.version !== 0 ? element.version : 1;
}

function elementVersionNonce(element: JsonObject): number {
  return typeof element.versionNonce === 'number' ? element.versionNonce : 0;
}

function supersedes(challenger: JsonObject, holder: JsonObject): boolean {
  const challengerVersion = elementVersion(challenger);
  const holderVersion = elementVersion(holder);
  if (challengerVersion !== holderVersion) return challengerVersion > holderVersion;
  return elementVersionNonce(challenger) < elementVersionNonce(holder);
}

function copiesOfOneElement(
  left: JsonObject,
  right: JsonObject,
  seedlessAreCopies: boolean,
): boolean {
  if (typeof left.seed === 'number' && typeof right.seed === 'number') {
    return left.seed === right.seed;
  }
  return seedlessAreCopies && left.seed === undefined && right.seed === undefined;
}

function survivingIndices(
  elements: readonly JsonObject[],
  seedlessAreCopies: boolean,
): ReadonlySet<number> {
  const survivors = new Set<number>();
  const winnersById = new Map<string, number[]>();
  elements.forEach((element, index) => {
    if (typeof element.id !== 'string') {
      survivors.add(index);
      return;
    }
    const winners = winnersById.get(element.id) ?? [];
    winnersById.set(element.id, winners);
    const copy = winners.findIndex((winner) =>
      copiesOfOneElement(elements[winner], element, seedlessAreCopies),
    );
    if (copy < 0) winners.push(index);
    else if (supersedes(element, elements[winners[copy]])) winners[copy] = index;
  });
  for (const winners of winnersById.values()) for (const index of winners) survivors.add(index);
  return survivors;
}

function holdsCopiesOfOneElement(value: JsonValue): boolean {
  if (!isJsonObject(value) || !Array.isArray(value.elements)) return false;
  const elements: readonly JsonValue[] = value.elements;
  return (
    elements.every(isJsonObject) && survivingIndices(elements, false).size < value.elements.length
  );
}

function gapText(body: string, gap: SourceGap): string {
  return body.slice(gap.start, gap.end);
}

function containerSeparator(body: string, gaps: readonly SourceGap[]): string {
  for (const gap of gaps) {
    const text = gapText(body, gap);
    const comma = text.lastIndexOf(',');
    if (comma >= 0) return text.slice(comma);
  }
  return `,${gapText(body, gaps[0])}`;
}

function containerRepairEdits(
  body: string,
  container: Node,
  survivors: ReadonlySet<number>,
): Edit[] | undefined {
  const close = container.offset + container.length - 1;
  const [opener, closer] = container.type === 'array' ? ['[', ']'] : ['{', '}'];
  if (body[container.offset] !== opener || body[close] !== closer) return undefined;
  const children = container.children ?? [];
  const gaps: SourceGap[] = [];
  for (let index = 0; index <= children.length; index += 1) {
    const previous = children[index - 1];
    const following = children[index];
    gaps.push({
      start: previous === undefined ? container.offset + 1 : previous.offset + previous.length,
      end: following === undefined ? close : following.offset,
    });
  }
  if (gaps.some((gap) => !ONLY_SEPARATORS.test(gapText(body, gap)))) return undefined;

  const separator = containerSeparator(body, gaps);
  const survivorIndices = children.flatMap((_, index) => (survivors.has(index) ? [index] : []));
  const stops = [-1, ...survivorIndices, children.length];
  const edits: Edit[] = [];
  for (let stop = 0; stop + 1 < stops.length; stop += 1) {
    const from = stops[stop];
    const to = stops[stop + 1];
    for (let loser = from + 1; loser < to; loser += 1) {
      edits.push({ offset: children[loser].offset, length: children[loser].length, content: '' });
    }
    const regionGaps = gaps.slice(from + 1, to + 1);
    const needsComma = from >= 0 && to < children.length;
    const lastGap = regionGaps[regionGaps.length - 1];
    const keeper = needsComma
      ? (regionGaps.filter((gap) => gapText(body, gap).includes(',')).at(-1) ?? lastGap)
      : from < 0
        ? regionGaps[0]
        : lastGap;
    for (const gap of regionGaps) {
      if (gap !== keeper && gap.end > gap.start) {
        edits.push({ offset: gap.start, length: gap.end - gap.start, content: '' });
      }
    }
    const kept = gapText(body, keeper);
    const lastComma = kept.lastIndexOf(',');
    if (!needsComma) {
      if (lastComma >= 0) edits.push({ offset: keeper.start, length: lastComma + 1, content: '' });
    } else if (lastComma > 0) {
      edits.push({ offset: keeper.start, length: lastComma, content: '' });
    } else if (lastComma < 0) {
      edits.push({ offset: keeper.start, length: 0, content: kept === '' ? separator : ',' });
    }
  }
  return edits;
}

function elementSurvivors(
  body: string,
  array: Node,
  seedlessAreCopies: boolean,
): ReadonlySet<number> | undefined {
  const elements: JsonObject[] = [];
  for (const child of array.children ?? []) {
    const value = parseJsonValue(body.slice(child.offset, child.offset + child.length));
    if (!isJsonObject(value)) return undefined;
    elements.push(value);
  }
  return survivingIndices(elements, seedlessAreCopies);
}

function memberRepairEdits(body: string, object: Node, depth: number): Edit[] | undefined {
  const lastByName = new Map<string, number>();
  const nested = new Map<number, Edit[]>();
  const properties = object.children ?? [];
  for (let index = 0; index < properties.length; index += 1) {
    const property = properties[index];
    const name = memberName(property);
    const value = property.children?.[1];
    if (property.type !== 'property' || name === undefined || value === undefined) return undefined;
    const text = body.slice(property.offset, property.offset + property.length);
    if (parseJsonValue(`{${text}}`) === undefined) {
      if (depth === 0 || value.type !== 'object') return undefined;
      const inner = memberRepairEdits(body, value, depth - 1);
      if (inner === undefined) return undefined;
      nested.set(index, inner);
    }
    lastByName.set(name, index);
  }
  const survivors = new Set(lastByName.values());
  const edits = containerRepairEdits(body, object, survivors);
  if (edits === undefined) return undefined;
  for (const [index, inner] of nested) if (survivors.has(index)) edits.push(...inner);
  return edits;
}

function boardRepairEdits(body: string, seedlessAreCopies: boolean): Edit[] | undefined {
  const root = parseTree(body, [], { allowTrailingComma: true, disallowComments: true });
  if (root?.type !== 'object') return undefined;
  const repairs: (Edit[] | undefined)[] = [];
  const elements = findNodeAtLocation(root, ['elements']);
  if (elements?.type === 'array') {
    const survivors = elementSurvivors(body, elements, seedlessAreCopies);
    repairs.push(survivors && containerRepairEdits(body, elements, survivors));
  }
  for (const { key, mapDepth } of MEMBER_CONTAINERS) {
    const members = findNodeAtLocation(root, [key]);
    if (members?.type === 'object') repairs.push(memberRepairEdits(body, members, mapDepth));
  }
  const edits: Edit[] = [];
  for (const repair of repairs) {
    if (repair === undefined) return undefined;
    edits.push(...repair);
  }
  return edits;
}

export function parseExcalidrawSource(source: string): ExcalidrawSourceReading | undefined {
  const bom = source.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : '';
  const body = source.slice(bom.length);
  const value = parseJsonValue(body);
  if (value !== undefined && !holdsCopiesOfOneElement(value)) return { value, repair: null };
  const unrepaired = value === undefined ? undefined : { value, repair: null };
  const edits = boardRepairEdits(body, value === undefined);
  if (edits === undefined) return unrepaired;
  const repaired = applyEdits(body, edits);
  const repairedValue = parseJsonValue(repaired);
  if (repairedValue === undefined) return unrepaired;
  return {
    value: repairedValue,
    repair: {
      before: source,
      after: `${bom}${repaired}`,
      batches: [{ edits: edits.map((edit) => ({ ...edit, offset: edit.offset + bom.length })) }],
    },
  };
}

export function applyExcalidrawSourcePlan(ytext: Y.Text, plan: ExcalidrawSourcePlan): boolean {
  if (ytext.toString() !== plan.before) return false;
  const apply = () => {
    for (const batch of plan.batches) {
      for (const edit of batch.edits.slice().sort((left, right) => right.offset - left.offset)) {
        if (edit.length > 0) ytext.delete(edit.offset, edit.length);
        if (edit.content !== '') ytext.insert(edit.offset, edit.content);
      }
    }
  };
  const doc = ytext.doc;
  if (doc) doc.transact(apply);
  else apply();
  return ytext.toString() === plan.after;
}
