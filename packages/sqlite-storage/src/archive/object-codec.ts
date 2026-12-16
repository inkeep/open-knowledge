import { createHash } from 'node:crypto';
import { ARCHIVE_MAX_TEXT_BYTES } from '@inkeep/openknowledge-core/cloud-constants';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';
import {
  UNATTRIBUTED,
  WRITER_ATTRIBUTION_FIELDS,
  type WriterAttribution,
} from '../db/writer-attribution.ts';
import { ownedBytes, sha256Hex } from './archive.ts';

export const OBJECT_FORMAT_MAJOR = 1;
export const OBJECT_FORMAT_MINOR = 2;
const FIRST_ATTRIBUTED_MINOR = 1;
const FIRST_WITHOUT_OLD_WRITER_MINOR = 2;
export const OBJECT_CODEC = 'deflate-raw';
export const OBJECT_MAX_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
export const OBJECT_KEY_PREFIX = 'v1/projects/';

const MAGIC = Uint8Array.from([0x4f, 0x4b, 0x41, 0x31]);
const FRAME_BYTES = 12;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_ARCHIVE_KEY_BYTES = 1024;
const ARCHIVE_DIGEST_LENGTH = 64;
const INFLATE_INPUT_SLICE_BYTES = 64 * 1024;
const DEFLATE_INPUT_SLICE_BYTES = 512 * 1024;

export interface ObjectLineage {
  readonly project: string;
  readonly doc: string;
  readonly epoch: string;
  readonly archiveTimeline: string;
}

export type FragmentPayload =
  | { readonly type: 'keyframe'; readonly seq: number }
  | { readonly type: 'row'; readonly seq: number };

export type ObjectContent =
  | { readonly kind: 'rows'; readonly from: number; readonly through: number }
  | {
      readonly kind: 'fragment';
      readonly payload: FragmentPayload;
      readonly index: number;
      readonly offset: number;
      readonly length: number;
      readonly total: number;
    };

export type ObjectIdentity = ObjectLineage & ObjectContent;

export type ObjectHeader = ObjectIdentity & {
  readonly codec: typeof OBJECT_CODEC;
  readonly uncompressedLength: number;
  readonly contentSha256: string;
};

export interface EncodedObject {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: string;
  readonly header: ObjectHeader;
}

export interface ArchivedRowRecord {
  readonly seq: number;
  readonly session: string;
  readonly actorTimestamp: number;
  readonly summary: string | null;
  readonly attribution: WriterAttribution;
  readonly payloadLength: number;
  readonly inline: boolean;
}

export type ObjectRefusal =
  | 'not-an-object'
  | 'unsupported-version'
  | 'truncated'
  | 'malformed'
  | 'too-large'
  | 'content-mismatch';

export class ObjectDecodeError extends Error {
  readonly reason: ObjectRefusal;

  constructor(reason: ObjectRefusal, detail: string) {
    super(`${reason}: ${detail}`);
    this.name = 'ObjectDecodeError';
    this.reason = reason;
  }
}

const seqSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const sizeSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const headerFieldsSchema = z.object({
  project: z.string().min(1),
  doc: z.string(),
  epoch: z.string().min(1),
  archiveTimeline: z.string().min(1),
  codec: z.literal(OBJECT_CODEC),
  uncompressedLength: sizeSchema.max(OBJECT_MAX_UNCOMPRESSED_BYTES),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const headerSchema = z.discriminatedUnion('kind', [
  headerFieldsSchema.extend({ kind: z.literal('rows'), from: seqSchema, through: seqSchema }),
  headerFieldsSchema.extend({
    kind: z.literal('fragment'),
    payload: z.object({ type: z.enum(['keyframe', 'row']), seq: seqSchema }),
    index: sizeSchema,
    offset: sizeSchema,
    length: sizeSchema.min(1).max(OBJECT_MAX_UNCOMPRESSED_BYTES),
    total: sizeSchema.min(1),
  }),
]);

export function brainObjectPrefix(brainId: string): string {
  if (!isSafePathSegment(brainId)) throw new TypeError('Unsafe brain segment in an archive key');
  return `${OBJECT_KEY_PREFIX}${brainId}/`;
}

function legacyDocObjectPrefix(brainPrefix: string, doc: string): string | undefined {
  if (!doc.isWellFormed() || doc.includes('\0')) return undefined;
  const prefix = `${brainPrefix}docs/${doc}/`;
  return new TextEncoder().encode(prefix).byteLength + ARCHIVE_DIGEST_LENGTH <=
    MAX_ARCHIVE_KEY_BYTES
    ? prefix
    : undefined;
}

function docObjectPrefixes(lineage: Pick<ObjectLineage, 'project' | 'doc'>) {
  const brainPrefix = brainObjectPrefix(lineage.project);
  const legacy = legacyDocObjectPrefix(brainPrefix, lineage.doc);
  if (legacy !== undefined && isSafePathSegment(lineage.doc)) return { current: legacy };

  const documentHash = createHash('sha256').update(JSON.stringify(lineage.doc)).digest('hex');
  const current = `${brainPrefix}docs-by-id/${documentHash}/`;
  return { current, legacy };
}

export function docObjectPrefix(lineage: Pick<ObjectLineage, 'project' | 'doc'>) {
  return docObjectPrefixes(lineage).current;
}

export function docObjectPrefixesForDeletion(
  lineage: Pick<ObjectLineage, 'project' | 'doc'>,
): readonly string[] {
  const { current, legacy } = docObjectPrefixes(lineage);
  return legacy === undefined ? [current] : [current, legacy];
}

export function objectKey(lineage: Pick<ObjectLineage, 'project' | 'doc'>, sha256: string): string {
  return `${docObjectPrefix(lineage)}${sha256}`;
}

function contentFields(content: ObjectContent): ObjectContent {
  if (content.kind === 'rows') {
    return { kind: 'rows', from: content.from, through: content.through };
  }
  return {
    kind: 'fragment',
    payload: { type: content.payload.type, seq: content.payload.seq },
    index: content.index,
    offset: content.offset,
    length: content.length,
    total: content.total,
  };
}

function orderedHeader(identity: ObjectIdentity, body: Uint8Array, digest: string): ObjectHeader {
  return {
    project: identity.project,
    doc: identity.doc,
    epoch: identity.epoch,
    archiveTimeline: identity.archiveTimeline,
    ...contentFields(identity),
    codec: OBJECT_CODEC,
    uncompressedLength: body.byteLength,
    contentSha256: digest,
  };
}

export function objectMetadata(header: ObjectHeader): Record<string, string> {
  return header.kind === 'rows'
    ? { kind: 'rows', epoch: header.epoch, rows: `${header.from}-${header.through}` }
    : {
        kind: 'fragment',
        epoch: header.epoch,
        payload: `${header.payload.type}:${header.payload.seq}`,
        index: String(header.index),
      };
}

export async function encodeObject(
  identity: ObjectIdentity,
  body: Uint8Array,
): Promise<EncodedObject> {
  if (body.byteLength > OBJECT_MAX_UNCOMPRESSED_BYTES) {
    throw new RangeError(
      `an archive object holds at most ${OBJECT_MAX_UNCOMPRESSED_BYTES} bytes, not ${body.byteLength}`,
    );
  }
  if (identity.kind === 'fragment' && identity.length !== body.byteLength) {
    throw new RangeError(
      `fragment ${identity.index} declares ${identity.length} bytes but carries ${body.byteLength}`,
    );
  }
  const header = orderedHeader(identity, body, await sha256Hex(body));
  const headerBytes = textEncoder.encode(JSON.stringify(header));
  const compressed = await deflateRaw(body);
  const bytes = new Uint8Array(FRAME_BYTES + headerBytes.byteLength + compressed.byteLength);
  bytes.set(MAGIC);
  const view = new DataView(bytes.buffer);
  view.setUint16(4, OBJECT_FORMAT_MAJOR, true);
  view.setUint16(6, OBJECT_FORMAT_MINOR, true);
  view.setUint32(8, headerBytes.byteLength, true);
  bytes.set(headerBytes, FRAME_BYTES);
  bytes.set(compressed, FRAME_BYTES + headerBytes.byteLength);
  return { bytes, sha256: await sha256Hex(bytes), header };
}

export interface ObjectFrame {
  readonly header: ObjectHeader;
  readonly formatMinor: number;
  readonly body: Uint8Array;
}

export function readObjectFrame(stored: Uint8Array): ObjectFrame {
  if (stored.byteLength < FRAME_BYTES || MAGIC.some((byte, index) => stored[index] !== byte)) {
    throw new ObjectDecodeError('not-an-object', 'the object does not start with the OKA1 magic');
  }
  const view = new DataView(stored.buffer, stored.byteOffset, stored.byteLength);
  const major = view.getUint16(4, true);
  if (major !== OBJECT_FORMAT_MAJOR) {
    throw new ObjectDecodeError('unsupported-version', `format major ${major} is not known`);
  }
  const headerLength = view.getUint32(8, true);
  if (headerLength > MAX_HEADER_BYTES) {
    throw new ObjectDecodeError('malformed', `a header of ${headerLength} bytes is over the limit`);
  }
  if (FRAME_BYTES + headerLength > stored.byteLength) {
    throw new ObjectDecodeError('truncated', 'the object ends inside its header');
  }
  let json: unknown;
  try {
    json = JSON.parse(
      fatalDecoder.decode(stored.subarray(FRAME_BYTES, FRAME_BYTES + headerLength)),
    );
  } catch {
    throw new ObjectDecodeError('malformed', 'the header is not UTF-8 JSON');
  }
  const parsed = headerSchema.safeParse(json);
  if (!parsed.success) {
    throw new ObjectDecodeError(
      'malformed',
      `the header is invalid: ${z.prettifyError(parsed.error)}`,
    );
  }
  const header: ObjectHeader = parsed.data;
  if (header.kind === 'rows' && header.through < header.from) {
    throw new ObjectDecodeError('malformed', 'the header names an empty row range');
  }
  if (
    header.kind === 'fragment' &&
    (header.length !== header.uncompressedLength || header.offset + header.length > header.total)
  ) {
    throw new ObjectDecodeError('malformed', 'the fragment bounds do not fit its payload');
  }
  return {
    header,
    formatMinor: view.getUint16(6, true),
    body: stored.subarray(FRAME_BYTES + headerLength),
  };
}

export async function* inflateObjectBody(frame: ObjectFrame): AsyncGenerator<Uint8Array> {
  const limit = Math.min(frame.header.uncompressedLength, OBJECT_MAX_UNCOMPRESSED_BYTES);
  const stream = new DecompressionStream(OBJECT_CODEC);
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const pump = (async () => {
    for (let offset = 0; offset < frame.body.byteLength; offset += INFLATE_INPUT_SLICE_BYTES) {
      await writer.write(
        ownedBytes(frame.body.subarray(offset, offset + INFLATE_INPUT_SLICE_BYTES)).slice(),
      );
    }
    await writer.close();
  })();
  pump.catch(() => {});
  let filled = 0;
  let finished = false;
  try {
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch {
        throw new ObjectDecodeError('malformed', 'the body is not valid deflate-raw');
      }
      if (next.done) break;
      filled += next.value.byteLength;
      if (filled > limit) {
        throw new ObjectDecodeError(
          'too-large',
          `the body inflates past its recorded ${frame.header.uncompressedLength} bytes`,
        );
      }
      yield next.value;
    }
    try {
      await pump;
    } catch {
      throw new ObjectDecodeError('malformed', 'the body is not valid deflate-raw');
    }
    if (filled !== frame.header.uncompressedLength) {
      throw new ObjectDecodeError(
        'truncated',
        `the body inflates to ${filled} of its recorded ${frame.header.uncompressedLength} bytes`,
      );
    }
    finished = true;
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {});
      await writer.abort().catch(() => {});
    }
  }
}

export interface DecodedObject {
  readonly header: ObjectHeader;
  readonly formatMinor: number;
  readonly body: Uint8Array<ArrayBuffer>;
}

export async function decodeObject(stored: Uint8Array): Promise<DecodedObject> {
  const frame = readObjectFrame(stored);
  const body = new Uint8Array(frame.header.uncompressedLength);
  let filled = 0;
  for await (const chunk of inflateObjectBody(frame)) {
    body.set(chunk, filled);
    filled += chunk.byteLength;
  }
  if ((await sha256Hex(body)) !== frame.header.contentSha256) {
    throw new ObjectDecodeError('content-mismatch', 'the body does not match its content SHA-256');
  }
  return { header: frame.header, formatMinor: frame.formatMinor, body };
}

export class RowsBodyBuilder {
  private buffer: Uint8Array<ArrayBuffer>;
  private length = 0;
  private readonly capacity: number;

  constructor(capacity = OBJECT_MAX_UNCOMPRESSED_BYTES) {
    this.capacity = capacity;
    this.buffer = new Uint8Array(Math.min(capacity, 64 * 1024));
  }

  get byteLength(): number {
    return this.length;
  }

  get allocatedBytes(): number {
    return this.buffer.byteLength;
  }

  static recordBytes(record: Omit<ArchivedRowRecord, 'inline'>, inline: boolean): number {
    return encodeRecord({ ...record, inline }).byteLength + (inline ? record.payloadLength : 0);
  }

  beginRow(record: ArchivedRowRecord): void {
    this.write(encodeRecord(record));
  }

  appendPayload(slice: Uint8Array): void {
    this.write(slice);
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.buffer.subarray(0, this.length);
  }

  private write(bytes: Uint8Array): void {
    const needed = this.length + bytes.byteLength;
    if (needed > this.capacity) {
      throw new RangeError(`a rows body holds at most ${this.capacity} bytes`);
    }
    if (needed > this.buffer.byteLength) {
      const grown = new Uint8Array(
        Math.min(this.capacity, Math.max(needed, this.buffer.byteLength * 2)),
      );
      grown.set(this.buffer.subarray(0, this.length));
      this.buffer = grown;
    }
    this.buffer.set(bytes, this.length);
    this.length = needed;
  }
}

function encodeRecord(record: ArchivedRowRecord): Uint8Array<ArrayBuffer> {
  return concat([
    varUint(record.seq),
    lengthPrefixed(utf8(record.session)),
    varUint(record.actorTimestamp),
    optionalText(record.summary),
    ...WRITER_ATTRIBUTION_FIELDS.map((field) => optionalText(record.attribution[field])),
    varUint(record.payloadLength),
    Uint8Array.of(record.inline ? 1 : 0),
  ]);
}

export class ByteCursor {
  private readonly source: AsyncIterator<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array(0);
  private position = 0;
  private ended = false;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.source = source[Symbol.asyncIterator]();
  }

  async atEnd(): Promise<boolean> {
    return !(await this.fill());
  }

  async byte(): Promise<number> {
    if (!(await this.fill())) throw new ObjectDecodeError('truncated', 'the body ends mid-record');
    const value = this.chunk[this.position] ?? 0;
    this.position += 1;
    return value;
  }

  async uleb(): Promise<number> {
    let value = 0;
    let scale = 1;
    for (let index = 0; index < 8; index++) {
      const byte = await this.byte();
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) {
        if (!Number.isSafeInteger(value)) break;
        return value;
      }
      scale *= 0x80;
    }
    throw new ObjectDecodeError('malformed', 'a length or number does not fit');
  }

  async text(): Promise<string> {
    const length = await this.uleb();
    if (length > ARCHIVE_MAX_TEXT_BYTES) {
      throw new ObjectDecodeError('malformed', `a text field of ${length} bytes is over the limit`);
    }
    const bytes = new Uint8Array(length);
    await this.take(length, (slice, offset) => bytes.set(slice, offset));
    try {
      return fatalDecoder.decode(bytes);
    } catch {
      throw new ObjectDecodeError('malformed', 'a text field is not UTF-8');
    }
  }

  async optionalText(): Promise<string | null> {
    const flag = await this.byte();
    if (flag === 0) return null;
    if (flag !== 1) throw new ObjectDecodeError('malformed', `an optional flag is ${flag}`);
    return this.text();
  }

  async take(
    length: number,
    onSlice: (slice: Uint8Array, offset: number) => void | Promise<void>,
  ): Promise<void> {
    let taken = 0;
    while (taken < length) {
      if (!(await this.fill())) {
        throw new ObjectDecodeError('truncated', 'the body ends inside a payload');
      }
      const slice = this.chunk.subarray(this.position, this.position + (length - taken));
      await onSlice(slice, taken);
      taken += slice.byteLength;
      this.position += slice.byteLength;
    }
  }

  private async fill(): Promise<boolean> {
    while (this.position >= this.chunk.byteLength) {
      if (this.ended) return false;
      const next = await this.source.next();
      if (next.done) {
        this.ended = true;
        return false;
      }
      this.chunk = next.value;
      this.position = 0;
    }
    return true;
  }
}

export interface RowsBodyVisitor {
  onRow(record: ArchivedRowRecord): void;
  onPayload?(slice: Uint8Array, offset: number): void | Promise<void>;
}

export interface RowsObjectFormat {
  readonly header: Extract<ObjectHeader, { readonly kind: 'rows' }>;
  readonly formatMinor: number;
}

async function readAttribution(cursor: ByteCursor): Promise<WriterAttribution> {
  return {
    principalId: await cursor.optionalText(),
    actorClientId: await cursor.optionalText(),
    actorConnectionType: await cursor.optionalText(),
    actorSessionId: await cursor.optionalText(),
    actorSessionName: await cursor.optionalText(),
  };
}

export async function parseRowsBody(
  format: RowsObjectFormat,
  body: AsyncIterable<Uint8Array>,
  visitor: RowsBodyVisitor,
): Promise<void> {
  const { header, formatMinor } = format;
  if (formatMinor > OBJECT_FORMAT_MINOR) {
    throw new ObjectDecodeError(
      'unsupported-version',
      `rows of format minor ${formatMinor} are not known`,
    );
  }
  const attributed = formatMinor >= FIRST_ATTRIBUTED_MINOR;
  const oldWriter = formatMinor < FIRST_WITHOUT_OLD_WRITER_MINOR;
  const cursor = new ByteCursor(body);
  let expected = header.from;
  while (!(await cursor.atEnd())) {
    const seq = await cursor.uleb();
    if (seq !== expected || seq > header.through) {
      throw new ObjectDecodeError('malformed', `row ${seq} is out of order; expected ${expected}`);
    }
    if (oldWriter) {
      await cursor.text();
      await cursor.optionalText();
    }
    const session = await cursor.text();
    const actorTimestamp = await cursor.uleb();
    const summary = await cursor.optionalText();
    const attribution = attributed ? await readAttribution(cursor) : UNATTRIBUTED;
    const payloadLength = await cursor.uleb();
    const inlineFlag = await cursor.byte();
    if (inlineFlag > 1) throw new ObjectDecodeError('malformed', `an inline flag is ${inlineFlag}`);
    const inline = inlineFlag === 1;
    visitor.onRow({
      seq,
      session,
      actorTimestamp,
      summary,
      attribution,
      payloadLength,
      inline,
    });
    if (inline) {
      await cursor.take(payloadLength, (slice, offset) => visitor.onPayload?.(slice, offset));
    }
    expected += 1;
  }
  if (expected !== header.through + 1) {
    throw new ObjectDecodeError(
      'truncated',
      `the body holds rows ${header.from}-${expected - 1} of ${header.from}-${header.through}`,
    );
  }
}

export async function* singleChunk(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

async function deflateRaw(raw: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new CompressionStream(OBJECT_CODEC);
  const writer = stream.writable.getWriter();
  const pump = (async () => {
    for (let offset = 0; offset < raw.byteLength; offset += DEFLATE_INPUT_SLICE_BYTES) {
      await writer.write(
        ownedBytes(raw.subarray(offset, offset + DEFLATE_INPUT_SLICE_BYTES)).slice(),
      );
    }
    await writer.close();
  })();
  const compressed = new Uint8Array(await new Response(stream.readable).arrayBuffer());
  await pump;
  return compressed;
}

const textEncoder = new TextEncoder();
const fatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function utf8(text: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(textEncoder.encode(text));
  if (bytes.byteLength > ARCHIVE_MAX_TEXT_BYTES) {
    throw new RangeError(`a text field of ${bytes.byteLength} bytes is over the limit`);
  }
  return bytes;
}

function varUint(value: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${value} is not an unsigned safe integer`);
  }
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Uint8Array.from(bytes);
}

function lengthPrefixed(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat([varUint(bytes.byteLength), bytes]);
}

function optionalText(text: string | null): Uint8Array<ArrayBuffer> {
  return text === null ? Uint8Array.of(0) : concat([Uint8Array.of(1), lengthPrefixed(utf8(text))]);
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}
