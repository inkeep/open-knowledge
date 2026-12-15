import {
  COMMENT_THREAD_MARK_NAME,
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core';
import { encodeAny, toBase64 } from 'lib0/buffer';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { digest } from 'lib0/hash/sha256';
import type { IdentifiedDocLineage } from '../doc-lineage-guard.ts';

export interface ThreadMarkRewrite {
  readonly updates: readonly Uint8Array[];
  readonly rewrittenUpdates: number;
  readonly rewrittenMarks: number;
  readonly unknownThreadIds: readonly string[];
  readonly unrecognisedMarkKeys: readonly string[];
}

const YMARK_PREFIX = 'ymark:';
const HASHED_THREAD_KEY_PREFIX = `${COMMENT_THREAD_MARK_NAME}--`;
const MARK_HASH_BYTES = 6;

const STRUCT_GC = 0;
const STRUCT_SKIP = 10;
const BITS5 = 0b11111;
const BIT6 = 0b100000;
const BIT7 = 0b1000000;
const BIT8 = 0b10000000;

const CONTENT_DELETED = 1;
const CONTENT_JSON = 2;
const CONTENT_BINARY = 3;
const CONTENT_STRING = 4;
const CONTENT_EMBED = 5;
const CONTENT_FORMAT = 6;
const CONTENT_TYPE = 7;
const CONTENT_ANY = 8;
const CONTENT_DOC = 9;
const TYPE_REF_XML_ELEMENT = 3;
const TYPE_REF_XML_HOOK = 5;

type MarkAttrs = Readonly<Record<string, unknown>>;

interface StructId {
  readonly client: number;
  readonly clock: number;
}

type ParsedContent =
  | { readonly kind: 'format'; readonly key: string; readonly value: unknown }
  | { readonly kind: 'any'; readonly values: readonly unknown[] }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'other' };

interface ParsedItem {
  readonly id: StructId;
  readonly length: number;
  readonly origin: StructId | null;
  readonly rightOrigin: StructId | null;
  readonly parentKey: string | null;
  readonly parentSub: string | null;
  readonly start: number;
  readonly parentSubStart: number | null;
  readonly contentStart: number;
  readonly end: number;
  readonly content: ParsedContent;
}

interface ParsedGc {
  readonly id: StructId;
  readonly length: number;
}

interface ParsedUpdate {
  readonly bytes: Uint8Array;
  readonly items: readonly ParsedItem[];
  readonly gcs: readonly ParsedGc[];
}

interface UpdateSites {
  readonly update: ParsedUpdate;
  readonly sites: readonly ThreadMarkSite[];
}

interface ThreadMarkSite {
  readonly item: ParsedItem;
  readonly key: string;
  readonly carrier: 'text' | 'element';
  readonly attrs: MarkAttrs | null;
}

interface ItemRewrite {
  readonly parentSub?: string;
  readonly content?: Uint8Array;
}

export function commentThreadMarkKey(attrs: MarkAttrs): string {
  const json =
    Object.keys(attrs).length === 0
      ? { type: COMMENT_THREAD_MARK_NAME }
      : { type: COMMENT_THREAD_MARK_NAME, attrs };
  return `${HASHED_THREAD_KEY_PREFIX}${toBase64(foldDigest(digest(encodeAny(json))))}`;
}

function foldDigest(full: Uint8Array): Uint8Array {
  const folded = Uint8Array.from(full);
  for (let i = MARK_HASH_BYTES; i < folded.length; i++) {
    folded[i % MARK_HASH_BYTES] ^= folded[i];
  }
  return folded.slice(0, MARK_HASH_BYTES);
}

export function rewriteCommentThreadMarks(
  updates: readonly Uint8Array[],
  threadIds: ReadonlyMap<string, string>,
  carriedThreadIds: ReadonlySet<string> = new Set(),
): ThreadMarkRewrite {
  const sitesByUpdate = threadMarkSites(updates.map(parseUpdateV1));
  const allSites = sitesByUpdate.flatMap((entry) => entry.sites);

  const keyRewrites = new Map<string, string>();
  for (const [oldId, newId] of threadIds) {
    keyRewrites.set(
      commentThreadMarkKey({ threadId: oldId }),
      commentThreadMarkKey({ threadId: newId }),
    );
  }
  const unknownThreadIds = new Set<string>();
  const unrecognisedMarkKeys = new Set<string>();
  const explainedKeys = new Set<string>();
  for (const threadId of carriedThreadIds) explainedKeys.add(commentThreadMarkKey({ threadId }));
  for (const site of allSites) {
    if (site.attrs === null) continue;
    const threadId = site.attrs.threadId;
    if (typeof threadId !== 'string' || commentThreadMarkKey(site.attrs) !== site.key) {
      unrecognisedMarkKeys.add(site.key);
      continue;
    }
    explainedKeys.add(site.key);
    const newId = threadIds.get(threadId);
    if (newId !== undefined)
      keyRewrites.set(site.key, commentThreadMarkKey({ ...site.attrs, threadId: newId }));
    else if (!carriedThreadIds.has(threadId)) unknownThreadIds.add(threadId);
  }
  for (const site of allSites) {
    if (site.attrs === null && !keyRewrites.has(site.key) && !explainedKeys.has(site.key)) {
      unrecognisedMarkKeys.add(site.key);
    }
  }
  let rewrittenUpdates = 0;
  let rewrittenMarks = 0;
  const rewritten = sitesByUpdate.map(({ update, sites }) => {
    const plan = new Map<ParsedItem, ItemRewrite>();
    for (const site of sites) {
      if (unrecognisedMarkKeys.has(site.key)) continue;
      const newKey = keyRewrites.get(site.key);
      if (newKey === undefined) continue;
      const rewrite = rewriteSite(site, newKey, threadIds);
      if (rewrite !== null) plan.set(site.item, rewrite);
    }
    if (plan.size === 0) return update.bytes;
    rewrittenUpdates += 1;
    rewrittenMarks += plan.size;
    return spliceItems(update, plan);
  });

  return {
    updates: rewritten,
    rewrittenUpdates,
    rewrittenMarks,
    unknownThreadIds: [...unknownThreadIds],
    unrecognisedMarkKeys: [...unrecognisedMarkKeys],
  };
}

export function commentThreadIdsInUpdates(updates: readonly Uint8Array[]): readonly string[] {
  const threadIds = new Set<string>();
  for (const { sites } of threadMarkSites(updates.map(parseUpdateV1))) {
    for (const site of sites) {
      const threadId = site.attrs?.threadId;
      if (typeof threadId === 'string') threadIds.add(threadId);
    }
  }
  return [...threadIds];
}

export type DocumentLineageStamp = IdentifiedDocLineage;

export function rewriteDocumentLineage(
  updates: readonly Uint8Array[],
  lineage: DocumentLineageStamp,
): readonly Uint8Array[] {
  const stamped = new Map([
    [LINEAGE_DOC_ID_KEY, lineage.docId],
    [LINEAGE_EPOCH_KEY, lineage.epoch],
  ]);
  return updates.map((bytes) => {
    const update = parseUpdateV1(bytes);
    const plan = new Map<ParsedItem, ItemRewrite>();
    for (const item of update.items) {
      if (item.parentKey !== LIFECYCLE_ROOT || item.parentSub === null) continue;
      const value = stamped.get(item.parentSub);
      if (value === undefined || item.content.kind !== 'any') continue;
      const [current] = item.content.values;
      if (item.content.values.length === 1 && typeof current === 'string' && current !== value)
        plan.set(item, { content: singleAnyBytes(value) });
    }
    return plan.size === 0 ? bytes : spliceItems(update, plan);
  });
}

function rewriteSite(
  site: ThreadMarkSite,
  newKey: string,
  threadIds: ReadonlyMap<string, string>,
): ItemRewrite | null {
  const newAttrs = renamedAttrs(site.attrs, threadIds);
  if (newAttrs === undefined) return null;
  if (site.carrier === 'text') {
    return { content: formatContentBytes(newKey, newAttrs) };
  }
  const parentSub = site.item.parentSub === null ? undefined : `${YMARK_PREFIX}${newKey}`;
  const content =
    site.item.content.kind === 'any' && newAttrs !== null ? singleAnyBytes(newAttrs) : undefined;
  return { parentSub, content };
}

function renamedAttrs(
  attrs: MarkAttrs | null,
  threadIds: ReadonlyMap<string, string>,
): MarkAttrs | null | undefined {
  if (attrs === null) return null;
  const threadId = attrs.threadId;
  if (typeof threadId !== 'string') return undefined;
  const newId = threadIds.get(threadId);
  return newId === undefined ? undefined : { ...attrs, threadId: newId };
}

function formatContentBytes(key: string, value: MarkAttrs | null): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, key);
  encoding.writeVarString(encoder, JSON.stringify(value));
  return encoding.toUint8Array(encoder);
}

function singleAnyBytes(value: MarkAttrs | string): Uint8Array {
  return encoding.encode((encoder) => {
    encoding.writeVarUint(encoder, 1);
    encoding.writeUint8Array(encoder, encodeAny(value));
  });
}

function varStringBytes(value: string): Uint8Array {
  return encoding.encode((encoder) => encoding.writeVarString(encoder, value));
}

function spliceItems(update: ParsedUpdate, plan: ReadonlyMap<ParsedItem, ItemRewrite>): Uint8Array {
  const { bytes } = update;
  const pieces: Uint8Array[] = [];
  let cursor = 0;
  for (const item of update.items) {
    const rewrite = plan.get(item);
    if (rewrite === undefined) continue;
    pieces.push(bytes.subarray(cursor, item.start));
    const headerEnd = item.parentSubStart ?? item.contentStart;
    pieces.push(bytes.subarray(item.start, headerEnd));
    if (item.parentSubStart !== null) {
      pieces.push(
        rewrite.parentSub === undefined
          ? bytes.subarray(item.parentSubStart, item.contentStart)
          : varStringBytes(rewrite.parentSub),
      );
    }
    pieces.push(rewrite.content ?? bytes.subarray(item.contentStart, item.end));
    cursor = item.end;
  }
  pieces.push(bytes.subarray(cursor));
  const out = new Uint8Array(pieces.reduce((total, piece) => total + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    out.set(piece, offset);
    offset += piece.length;
  }
  return out;
}

function threadMarkSites(parsed: readonly ParsedUpdate[]): UpdateSites[] {
  const index = new StructIndex(parsed);
  return parsed.map((update) => ({
    update,
    sites: update.items.flatMap((item) => {
      const site = threadMarkSiteOf(item, index);
      return site === null ? [] : [site];
    }),
  }));
}

function isThreadMarkKey(key: string): boolean {
  return key === COMMENT_THREAD_MARK_NAME || key.startsWith(HASHED_THREAD_KEY_PREFIX);
}

function asMarkAttrs(value: unknown): MarkAttrs | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  if (value instanceof Uint8Array) return null;
  return Object.fromEntries(Object.entries(value));
}

function threadMarkSiteOf(item: ParsedItem, index: StructIndex): ThreadMarkSite | null {
  const { content } = item;
  if (content.kind === 'format') {
    if (!isThreadMarkKey(content.key)) return null;
    return { item, key: content.key, carrier: 'text', attrs: asMarkAttrs(content.value) };
  }
  const attrs =
    content.kind === 'any' && content.values.length === 1 ? asMarkAttrs(content.values[0]) : null;
  const attributeName = item.parentSub ?? inheritedAttributeName(item, attrs, index);
  if (attributeName === null || !attributeName.startsWith(YMARK_PREFIX)) return null;
  const key = attributeName.slice(YMARK_PREFIX.length);
  if (!isThreadMarkKey(key)) return null;
  return { item, key, carrier: 'element', attrs };
}

function inheritedAttributeName(
  item: ParsedItem,
  attrs: MarkAttrs | null,
  index: StructIndex,
): string | null {
  if (attrs === null) return null;
  const inherited = index.inheritedKey(item);
  if (inherited.kind === 'key') return inherited.key;
  if (inherited.kind !== 'missing' || typeof attrs.threadId !== 'string') return null;
  return `${YMARK_PREFIX}${HASHED_THREAD_KEY_PREFIX}unresolved-origin-of-${item.id.client}:${item.id.clock}`;
}

type InheritedKey =
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'dead' }
  | { readonly kind: 'missing' };

interface IndexEntry {
  readonly clock: number;
  readonly length: number;
  readonly item: ParsedItem | null;
}

class StructIndex {
  readonly #byClient = new Map<number, IndexEntry[]>();
  readonly #resolved = new Map<ParsedItem, InheritedKey>();

  constructor(parsed: readonly ParsedUpdate[]) {
    for (const update of parsed) {
      for (const item of update.items) this.#add(item.id, item.length, item);
      for (const gc of update.gcs) this.#add(gc.id, gc.length, null);
    }
    for (const entries of this.#byClient.values()) entries.sort((a, b) => a.clock - b.clock);
  }

  #add(id: StructId, length: number, item: ParsedItem | null): void {
    const entries = this.#byClient.get(id.client);
    const entry: IndexEntry = { clock: id.clock, length, item };
    if (entries === undefined) this.#byClient.set(id.client, [entry]);
    else entries.push(entry);
  }

  #find(id: StructId): IndexEntry | undefined {
    const entries = this.#byClient.get(id.client);
    if (entries === undefined) return undefined;
    let low = 0;
    let high = entries.length - 1;
    let candidate = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (entries[mid].clock <= id.clock) {
        candidate = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    for (let i = candidate; i >= 0; i--) {
      const entry = entries[i];
      if (id.clock < entry.clock + entry.length) return entry;
    }
    return undefined;
  }

  inheritedKey(item: ParsedItem): InheritedKey {
    const chain = new Set<ParsedItem>();
    let current: ParsedItem = item;
    let result: InheritedKey | undefined;
    while (result === undefined) {
      const known = this.#resolved.get(current);
      if (known !== undefined) {
        result = known;
        break;
      }
      chain.add(current);
      if (current.parentSub !== null) {
        result = { kind: 'key', key: current.parentSub };
        break;
      }
      const neighbour = current.origin ?? current.rightOrigin;
      if (neighbour === null) {
        result = { kind: 'none' };
        break;
      }
      const entry = this.#find(neighbour);
      if (entry === undefined) result = { kind: 'missing' };
      else if (entry.item === null || chain.has(entry.item)) result = { kind: 'dead' };
      else current = entry.item;
    }
    for (const visited of chain) this.#resolved.set(visited, result);
    return result;
  }
}

export class NotAV1UpdateError extends Error {
  constructor(reason: string) {
    super(`Not a Yjs V1 update: ${reason}`);
    this.name = 'NotAV1UpdateError';
  }
}

function readId(decoder: decoding.Decoder): StructId {
  const client = decoding.readVarUint(decoder);
  const clock = decoding.readVarUint(decoder);
  return { client, clock };
}

function parseUpdateV1(bytes: Uint8Array): ParsedUpdate {
  try {
    return readUpdateV1(bytes);
  } catch (cause) {
    if (cause instanceof NotAV1UpdateError) throw cause;
    throw new NotAV1UpdateError(cause instanceof Error ? cause.message : String(cause));
  }
}

function readUpdateV1(bytes: Uint8Array): ParsedUpdate {
  const decoder = decoding.createDecoder(bytes);
  const items: ParsedItem[] = [];
  const gcs: ParsedGc[] = [];
  const clientCount = decoding.readVarUint(decoder);
  for (let c = 0; c < clientCount; c++) {
    const structCount = decoding.readVarUint(decoder);
    const client = decoding.readVarUint(decoder);
    let clock = decoding.readVarUint(decoder);
    for (let s = 0; s < structCount; s++) {
      const start = decoder.pos;
      const info = decoding.readUint8(decoder);
      const ref = info & BITS5;
      const id = { client, clock };
      if (ref === STRUCT_GC) {
        const length = decoding.readVarUint(decoder);
        gcs.push({ id, length });
        clock += length;
        continue;
      }
      if (ref === STRUCT_SKIP) {
        clock += decoding.readVarUint(decoder);
        continue;
      }
      const origin = (info & BIT8) === BIT8 ? readId(decoder) : null;
      const rightOrigin = (info & BIT7) === BIT7 ? readId(decoder) : null;
      let parentKey: string | null = null;
      let parentSub: string | null = null;
      let parentSubStart: number | null = null;
      if ((info & (BIT7 | BIT8)) === 0) {
        if (decoding.readVarUint(decoder) === 1) parentKey = decoding.readVarString(decoder);
        else readId(decoder);
        if ((info & BIT6) === BIT6) {
          parentSubStart = decoder.pos;
          parentSub = decoding.readVarString(decoder);
        }
      }
      const contentStart = decoder.pos;
      const { content, length } = readContent(decoder, ref);
      items.push({
        id,
        length,
        origin,
        rightOrigin,
        parentKey,
        parentSub,
        start,
        parentSubStart,
        contentStart,
        end: decoder.pos,
        content,
      });
      clock += length;
    }
  }
  const deleteClients = decoding.readVarUint(decoder);
  for (let c = 0; c < deleteClients; c++) {
    decoding.readVarUint(decoder);
    const ranges = decoding.readVarUint(decoder);
    for (let r = 0; r < ranges; r++) {
      decoding.readVarUint(decoder);
      decoding.readVarUint(decoder);
    }
  }
  if (decoder.pos !== bytes.length) {
    throw new NotAV1UpdateError(`${bytes.length - decoder.pos} trailing bytes`);
  }
  return { bytes, items, gcs };
}

function readContent(
  decoder: decoding.Decoder,
  ref: number,
): { content: ParsedContent; length: number } {
  switch (ref) {
    case CONTENT_DELETED:
      return { content: { kind: 'deleted' }, length: decoding.readVarUint(decoder) };
    case CONTENT_JSON: {
      const length = decoding.readVarUint(decoder);
      for (let i = 0; i < length; i++) decoding.readVarString(decoder);
      return { content: { kind: 'other' }, length };
    }
    case CONTENT_BINARY:
      decoding.readVarUint8Array(decoder);
      return { content: { kind: 'other' }, length: 1 };
    case CONTENT_STRING:
      return { content: { kind: 'other' }, length: decoding.readVarString(decoder).length };
    case CONTENT_EMBED:
      decoding.readVarString(decoder);
      return { content: { kind: 'other' }, length: 1 };
    case CONTENT_FORMAT: {
      const key = decoding.readVarString(decoder);
      const value: unknown = JSON.parse(decoding.readVarString(decoder));
      return { content: { kind: 'format', key, value }, length: 1 };
    }
    case CONTENT_TYPE: {
      const typeRef = decoding.readVarUint(decoder);
      if (typeRef === TYPE_REF_XML_ELEMENT || typeRef === TYPE_REF_XML_HOOK) {
        decoding.readVarString(decoder);
      }
      return { content: { kind: 'other' }, length: 1 };
    }
    case CONTENT_ANY: {
      const length = decoding.readVarUint(decoder);
      const values: unknown[] = [];
      for (let i = 0; i < length; i++) values.push(decoding.readAny(decoder));
      return { content: { kind: 'any', values }, length };
    }
    case CONTENT_DOC:
      decoding.readVarString(decoder);
      decoding.readAny(decoder);
      return { content: { kind: 'other' }, length: 1 };
    default:
      throw new NotAV1UpdateError(`unknown content ref ${ref}`);
  }
}
