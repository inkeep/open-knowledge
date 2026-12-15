import { describe, expect, test } from 'vitest';
import { UNATTRIBUTED, type WriterAttribution } from '../db/writer-attribution.ts';
import { sha256Hex } from './archive.ts';
import {
  type ArchivedRowRecord,
  decodeObject,
  docObjectPrefix,
  docObjectPrefixesForDeletion,
  encodeObject,
  inflateObjectBody,
  OBJECT_FORMAT_MINOR,
  OBJECT_MAX_UNCOMPRESSED_BYTES,
  type ObjectHeader,
  type ObjectIdentity,
  objectKey,
  parseRowsBody,
  projectObjectPrefix,
  RowsBodyBuilder,
  type RowsObjectFormat,
  readObjectFrame,
  singleChunk,
} from './object-codec.ts';
import {
  ATTRIBUTED_GOLDEN_BODY_HEX,
  ATTRIBUTED_GOLDEN_CONTENT_SHA256,
  ATTRIBUTED_GOLDEN_STORED_HEX,
  GOLDEN_BODY_HEX,
  GOLDEN_STORED_HEX,
  WRITER_ONLY_GOLDEN_BODY_HEX,
  WRITER_ONLY_GOLDEN_CONTENT_SHA256,
  WRITER_ONLY_GOLDEN_STORED_HEX,
} from './object-golden.test-helper.ts';

const LINEAGE = { project: 'proj-1', doc: 'doc-1', epoch: 'epoch-1', archiveTimeline: 'tl-1' };

function payloadOf(seed: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index++) bytes[index] = (seed * 131 + index * 17) % 251;
  return bytes;
}

function attributionOf(seq: number): WriterAttribution {
  if (seq % 3 === 0) return UNATTRIBUTED;
  if (seq % 3 === 1)
    return {
      principalId: `person-${seq}`,
      actorClientId: `client-${seq}`,
      actorConnectionType: 'desktop_acp_mcp',
      actorSessionId: `chat-${seq}`,
      actorSessionName: 'Claude Code ✓',
    };
  return {
    principalId: `person-${seq}`,
    actorClientId: null,
    actorConnectionType: 'browser',
    actorSessionId: `tab-${seq}`,
    actorSessionName: null,
  };
}

function rowRecord(seq: number, payloadLength: number, inline = true): ArchivedRowRecord {
  return {
    seq,
    session: `session-${seq}`,
    actorTimestamp: 1_700_000_000_000 + seq,
    summary: seq === 2 ? 'Fixed the intro ✓' : null,
    attribution: attributionOf(seq),
    payloadLength,
    inline,
  };
}

function rowsBody(rows: readonly { record: ArchivedRowRecord; payload?: Uint8Array }[]) {
  const builder = new RowsBodyBuilder();
  for (const { record, payload } of rows) {
    builder.beginRow(record);
    if (record.inline && payload !== undefined) builder.appendPayload(payload);
  }
  return builder.finish();
}

async function parsedRows(stored: Uint8Array) {
  const frame = readObjectFrame(stored);
  if (frame.header.kind !== 'rows') throw new Error('not a rows object');
  const rows: ArchivedRowRecord[] = [];
  const payloads: number[][] = [];
  await parseRowsBody(
    { header: frame.header, formatMinor: frame.formatMinor },
    inflateObjectBody(frame),
    {
      onRow: (record) => {
        rows.push(record);
        payloads.push([]);
      },
      onPayload: (slice) => {
        payloads.at(-1)?.push(...slice);
      },
    },
  );
  return { rows, payloads };
}

function reframe(
  stored: Uint8Array,
  change: (header: Record<string, unknown>) => void,
): Uint8Array {
  const frame = readObjectFrame(stored);
  const header = JSON.parse(JSON.stringify(frame.header)) as Record<string, unknown>;
  change(header);
  const json = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(12 + json.byteLength + frame.body.byteLength);
  out.set(stored.subarray(0, 8));
  new DataView(out.buffer).setUint32(8, json.byteLength, true);
  out.set(json, 12);
  out.set(frame.body, 12 + json.byteLength);
  return out;
}

const ROWS: ObjectIdentity = { ...LINEAGE, kind: 'rows', from: 1, through: 3 };

describe('a rows object', () => {
  test('round-trips its rows, attribution and inline payloads, and leaves a fragmented row payload out', async () => {
    const body = rowsBody([
      { record: rowRecord(1, 5), payload: payloadOf(1, 5) },
      { record: rowRecord(2, 9_000_000, false) },
      { record: rowRecord(3, 300), payload: payloadOf(3, 300) },
    ]);

    const encoded = await encodeObject(ROWS, body);
    const read = await parsedRows(encoded.bytes);

    expect(read.rows).toEqual([rowRecord(1, 5), rowRecord(2, 9_000_000, false), rowRecord(3, 300)]);
    expect(read.payloads).toEqual([[...payloadOf(1, 5)], [], [...payloadOf(3, 300)]]);
  });

  test('keeps a leading byte order mark in every text field', async () => {
    const marked = {
      ...rowRecord(1, 1),
      session: '\uFEFFsession',
      summary: '\uFEFFsummary',
      attribution: { ...attributionOf(1), actorSessionName: '\uFEFFClaude Code' },
    };
    const encoded = await encodeObject(
      { ...LINEAGE, kind: 'rows', from: 1, through: 1 },
      rowsBody([{ record: marked, payload: payloadOf(1, 1) }]),
    );

    expect((await parsedRows(encoded.bytes)).rows).toEqual([marked]);
  });

  test('carries every self-describing field in its header', async () => {
    const body = rowsBody([
      { record: rowRecord(1, 5), payload: payloadOf(1, 5) },
      { record: rowRecord(2, 1), payload: payloadOf(2, 1) },
      { record: rowRecord(3, 2), payload: payloadOf(3, 2) },
    ]);

    const encoded = await encodeObject(ROWS, body);

    expect(readObjectFrame(encoded.bytes).header).toEqual({
      ...LINEAGE,
      kind: 'rows',
      from: 1,
      through: 3,
      codec: 'deflate-raw',
      uncompressedLength: body.byteLength,
      contentSha256: await sha256Hex(body),
    });
    expect(encoded.sha256).toBe(await sha256Hex(encoded.bytes));
  });

  test('is keyed by the SHA-256 of its stored bytes under the v1 prefix', async () => {
    const encoded = await encodeObject(
      { ...LINEAGE, kind: 'rows', from: 1, through: 1 },
      rowsBody([{ record: rowRecord(1, 3), payload: payloadOf(1, 3) }]),
    );

    expect(objectKey(LINEAGE, encoded.sha256)).toBe(
      `v1/projects/proj-1/docs/doc-1/${encoded.sha256}`,
    );
  });

  test('encodes the same content to the same bytes', async () => {
    const body = rowsBody([{ record: rowRecord(1, 3000), payload: payloadOf(1, 3000) }]);
    const identity: ObjectIdentity = { ...LINEAGE, kind: 'rows', from: 1, through: 1 };

    const first = await encodeObject(identity, body);
    const second = await encodeObject(identity, body.slice());

    expect(second.sha256).toBe(first.sha256);
  });

  test('a body that skips a row is refused as malformed', async () => {
    const encoded = await encodeObject(
      ROWS,
      rowsBody([
        { record: rowRecord(1, 1), payload: payloadOf(1, 1) },
        { record: rowRecord(3, 1), payload: payloadOf(3, 1) },
      ]),
    );

    await expect(parsedRows(encoded.bytes)).rejects.toMatchObject({ reason: 'malformed' });
  });

  test('a body that ends before its last row is refused as truncated', async () => {
    const encoded = await encodeObject(
      ROWS,
      rowsBody([
        { record: rowRecord(1, 1), payload: payloadOf(1, 1) },
        { record: rowRecord(2, 1), payload: payloadOf(2, 1) },
      ]),
    );

    await expect(parsedRows(encoded.bytes)).rejects.toMatchObject({ reason: 'truncated' });
  });

  test('a row cut short inside its payload is refused as truncated', async () => {
    const builder = new RowsBodyBuilder();
    builder.beginRow(rowRecord(1, 10));
    builder.appendPayload(payloadOf(1, 4));
    const frame = readObjectFrame(
      (await encodeObject({ ...LINEAGE, kind: 'rows', from: 1, through: 1 }, builder.finish()))
        .bytes,
    );
    if (frame.header.kind !== 'rows') throw new Error('not a rows object');

    await expect(
      parseRowsBody(
        { header: frame.header, formatMinor: frame.formatMinor },
        inflateObjectBody(frame),
        {
          onRow: () => {},
        },
      ),
    ).rejects.toMatchObject({ reason: 'truncated' });
  });

  test('the builder refuses to grow past its capacity', () => {
    const builder = new RowsBodyBuilder(64);
    builder.beginRow(rowRecord(3, 40));

    expect(() => builder.appendPayload(payloadOf(1, 40))).toThrow(RangeError);
  });

  test('recordBytes is the encoded size of a row', () => {
    const record = rowRecord(7, 120);
    const builder = new RowsBodyBuilder();
    builder.beginRow(record);
    builder.appendPayload(payloadOf(7, 120));

    expect(RowsBodyBuilder.recordBytes(record, true)).toBe(builder.byteLength);
  });
});

describe('brain and document ids in an object', () => {
  const uuidLineage = {
    project: '6c1f7a0e-1111-4222-8333-444455556666',
    doc: '9d428151-cd9d-4863-96e9-9c2760565891',
    epoch: '0c4f2d1e-5a6b-4c7d-8e9f-a0b1c2d3e4f5',
    archiveTimeline: 'tl-1',
  };
  const prefixedLineage = {
    ...uuidLineage,
    project: 'brn_01h455vb4pex5vsknk084sn02q',
    doc: 'doc_4x8a0n3kcx91hsdtcw4xg5cp4h',
  };

  test('opaque identifiers that are safe archive segments keep their exact spelling', () => {
    expect(docObjectPrefix({ project: 'Imported Brain', doc: 'Page É' })).toBe(
      'v1/projects/Imported Brain/docs/Page É/',
    );
  });

  test('a prefix builder refuses an unsafe project segment', () => {
    expect(() => projectObjectPrefix('')).toThrow(TypeError);
  });

  test('a previously stored unsafe document uses a disjoint prefix and retains access to its legacy prefix', () => {
    const lineage = { ...prefixedLineage, doc: '.' };
    const prefix = docObjectPrefix(lineage);
    expect(prefix).toMatch(/\/docs-by-id\/[0-9a-f]{64}\/$/);
    expect(docObjectPrefixesForDeletion(lineage)).toEqual([
      prefix,
      `${projectObjectPrefix(lineage.project)}docs/./`,
    ]);
  });

  test('a previously stored document whose identifier is too long for an R2 key has only a bounded prefix', () => {
    const lineage = { ...prefixedLineage, doc: '🧭'.repeat(300) };
    const prefix = docObjectPrefix(lineage);
    const key = objectKey(lineage, 'a'.repeat(64));
    expect(prefix).toMatch(/\/docs-by-id\/[0-9a-f]{64}\/$/);
    expect(new TextEncoder().encode(key).byteLength).toBeLessThan(1024);
    expect(docObjectPrefixesForDeletion(lineage)).toEqual([prefix]);
  });

  test('a uuid-keyed object keeps the key layout existing objects were stored under', async () => {
    const encoded = await encodeObject(
      { ...uuidLineage, kind: 'rows', from: 1, through: 1 },
      rowsBody([{ record: rowRecord(1, 3), payload: payloadOf(1, 3) }]),
    );

    expect(objectKey(uuidLineage, encoded.sha256)).toBe(
      `v1/projects/6c1f7a0e-1111-4222-8333-444455556666/docs/9d428151-cd9d-4863-96e9-9c2760565891/${encoded.sha256}`,
    );
  });

  test('a prefixed brain and document round-trip through the header and the key', async () => {
    const body = rowsBody([{ record: rowRecord(1, 3), payload: payloadOf(1, 3) }]);
    const encoded = await encodeObject(
      { ...prefixedLineage, kind: 'rows', from: 1, through: 1 },
      body,
    );
    const decoded = await decodeObject(encoded.bytes);

    expect(decoded.header).toMatchObject({
      project: 'brn_01h455vb4pex5vsknk084sn02q',
      doc: 'doc_4x8a0n3kcx91hsdtcw4xg5cp4h',
    });
    expect([...decoded.body]).toEqual([...body]);
    expect(objectKey(prefixedLineage, encoded.sha256)).toBe(
      `v1/projects/brn_01h455vb4pex5vsknk084sn02q/docs/doc_4x8a0n3kcx91hsdtcw4xg5cp4h/${encoded.sha256}`,
    );
  });
});

describe('a fragment object', () => {
  const FRAGMENT: ObjectIdentity = {
    ...LINEAGE,
    kind: 'fragment',
    payload: { type: 'keyframe', seq: 40 },
    index: 1,
    offset: 1000,
    length: 500,
    total: 1700,
  };

  test('round-trips its slice and its position in the payload', async () => {
    const slice = payloadOf(9, 500);

    const decoded = await decodeObject((await encodeObject(FRAGMENT, slice)).bytes);

    expect(decoded.body).toEqual(slice);
    expect(decoded.header).toMatchObject({
      kind: 'fragment',
      payload: { type: 'keyframe', seq: 40 },
      index: 1,
      offset: 1000,
      length: 500,
      total: 1700,
    });
  });

  test('a slice that differs from its declared length is not encoded', async () => {
    await expect(encodeObject(FRAGMENT, payloadOf(9, 499))).rejects.toThrow(RangeError);
  });

  test('a fragment that runs past its payload total is refused', async () => {
    const encoded = await encodeObject(FRAGMENT, payloadOf(9, 500));

    expect(() =>
      readObjectFrame(reframe(encoded.bytes, (header) => Object.assign(header, { total: 1400 }))),
    ).toThrow(expect.objectContaining({ reason: 'malformed' }));
  });
});

describe('the size cap', () => {
  test('an object over 8 MiB uncompressed is not encoded', async () => {
    await expect(
      encodeObject(
        {
          ...LINEAGE,
          kind: 'fragment',
          payload: { type: 'row', seq: 1 },
          index: 0,
          offset: 0,
          length: OBJECT_MAX_UNCOMPRESSED_BYTES + 1,
          total: OBJECT_MAX_UNCOMPRESSED_BYTES + 1,
        },
        new Uint8Array(OBJECT_MAX_UNCOMPRESSED_BYTES + 1),
      ),
    ).rejects.toThrow(RangeError);
  });

  test('an object at exactly 8 MiB round-trips', async () => {
    const slice = payloadOf(4, OBJECT_MAX_UNCOMPRESSED_BYTES);
    const identity: ObjectIdentity = {
      ...LINEAGE,
      kind: 'fragment',
      payload: { type: 'row', seq: 1 },
      index: 0,
      offset: 0,
      length: slice.byteLength,
      total: slice.byteLength,
    };

    expect((await decodeObject((await encodeObject(identity, slice)).bytes)).body).toEqual(slice);
  });

  test('a header that records more than 8 MiB is refused before inflating', async () => {
    const encoded = await encodeObject(
      { ...LINEAGE, kind: 'rows', from: 1, through: 1 },
      rowsBody([{ record: rowRecord(1, 3), payload: payloadOf(1, 3) }]),
    );

    expect(() =>
      readObjectFrame(
        reframe(encoded.bytes, (header) =>
          Object.assign(header, { uncompressedLength: OBJECT_MAX_UNCOMPRESSED_BYTES + 1 }),
        ),
      ),
    ).toThrow(expect.objectContaining({ reason: 'malformed' }));
  });
});

describe('decoding refuses a damaged object', () => {
  async function storedFragment(): Promise<Uint8Array> {
    return (
      await encodeObject(
        {
          ...LINEAGE,
          kind: 'fragment',
          payload: { type: 'row', seq: 3 },
          index: 0,
          offset: 0,
          length: 4096,
          total: 4096,
        },
        payloadOf(5, 4096),
      )
    ).bytes;
  }

  test('without the OKA1 magic', async () => {
    const stored = await storedFragment();
    stored[0] = 0x00;

    await expect(decodeObject(stored)).rejects.toMatchObject({ reason: 'not-an-object' });
  });

  test('with an unknown format major', async () => {
    const stored = await storedFragment();
    new DataView(stored.buffer).setUint16(4, 9, true);

    await expect(decodeObject(stored)).rejects.toMatchObject({ reason: 'unsupported-version' });
  });

  test('ending inside its header', async () => {
    const stored = await storedFragment();

    await expect(decodeObject(stored.subarray(0, 40))).rejects.toMatchObject({
      reason: 'truncated',
    });
  });

  test('that inflates past its recorded length', async () => {
    const stored = reframe(await storedFragment(), (header) =>
      Object.assign(header, { uncompressedLength: 1000, length: 1000 }),
    );

    await expect(decodeObject(stored)).rejects.toMatchObject({ reason: 'too-large' });
  });

  test('that inflates short of its recorded length', async () => {
    const stored = await storedFragment();

    await expect(decodeObject(stored.subarray(0, stored.byteLength - 200))).rejects.toMatchObject({
      reason: expect.stringMatching(/^(truncated|malformed)$/),
    });
  });

  test('whose content does not match its content SHA-256', async () => {
    const stored = reframe(await storedFragment(), (header) =>
      Object.assign(header, { contentSha256: '0'.repeat(64) }),
    );

    await expect(decodeObject(stored)).rejects.toMatchObject({ reason: 'content-mismatch' });
  });

  test('whose body is not deflate-raw', async () => {
    const frame = readObjectFrame(await storedFragment());
    const stored = await storedFragment();
    stored.fill(0xff, stored.byteLength - frame.body.byteLength);

    await expect(decodeObject(stored)).rejects.toMatchObject({ reason: 'malformed' });
  });

  test('whose header is not JSON', async () => {
    const stored = await storedFragment();
    stored[12] = 0x7b + 1;

    await expect(decodeObject(stored)).rejects.toMatchObject({ reason: 'malformed' });
  });
});

describe('the archive format is pinned', () => {
  function goldenBody() {
    return rowsBody([
      { record: rowRecord(1, 3), payload: Uint8Array.of(1, 2, 3) },
      { record: rowRecord(2, 2), payload: Uint8Array.of(4, 5) },
    ]);
  }

  test('a format 1.2 body, header and frame match the pinned layout', async () => {
    const body = goldenBody();
    const encoded = await encodeObject({ ...LINEAGE, kind: 'rows', from: 1, through: 2 }, body);
    const headerLength = new DataView(encoded.bytes.buffer).getUint32(8, true);

    expect(Buffer.from(body).toString('hex')).toBe(WRITER_ONLY_GOLDEN_BODY_HEX);
    expect(encoded.header.contentSha256).toBe(WRITER_ONLY_GOLDEN_CONTENT_SHA256);
    expect(Buffer.from(encoded.bytes.subarray(0, 12 + headerLength)).toString('hex')).toBe(
      WRITER_ONLY_GOLDEN_STORED_HEX.slice(0, (12 + headerLength) * 2),
    );
  });

  test('a pinned format 1.2 object decodes to its rows with all five writer fields', async () => {
    const stored = Uint8Array.from(Buffer.from(WRITER_ONLY_GOLDEN_STORED_HEX, 'hex'));

    const decoded = await decodeObject(stored);
    const read = await parsedRows(stored);

    expect(decoded.formatMinor).toBe(2);
    expect(Buffer.from(decoded.body).toString('hex')).toBe(WRITER_ONLY_GOLDEN_BODY_HEX);
    expect(read.rows).toEqual([rowRecord(1, 3), rowRecord(2, 2)]);
    expect(read.payloads).toEqual([
      [1, 2, 3],
      [4, 5],
    ]);
  });

  test('a pinned format 1.1 object decodes to its rows with all five writer fields', async () => {
    const stored = Uint8Array.from(Buffer.from(ATTRIBUTED_GOLDEN_STORED_HEX, 'hex'));

    const decoded = await decodeObject(stored);
    const read = await parsedRows(stored);

    expect(decoded.formatMinor).toBe(1);
    expect(decoded.header).toMatchObject({ contentSha256: ATTRIBUTED_GOLDEN_CONTENT_SHA256 });
    expect(Buffer.from(decoded.body).toString('hex')).toBe(ATTRIBUTED_GOLDEN_BODY_HEX);
    expect(read.rows).toEqual([rowRecord(1, 3), rowRecord(2, 2)]);
    expect(read.payloads).toEqual([
      [1, 2, 3],
      [4, 5],
    ]);
  });

  test('a pinned format 1.0 object, sealed before the writer fields existed, decodes with none', async () => {
    const stored = Uint8Array.from(Buffer.from(GOLDEN_STORED_HEX, 'hex'));

    const decoded = await decodeObject(stored);
    const read = await parsedRows(stored);

    expect(decoded.formatMinor).toBe(0);
    expect(decoded.header as ObjectHeader).toMatchObject({ kind: 'rows', from: 1, through: 2 });
    expect(Buffer.from(decoded.body).toString('hex')).toBe(GOLDEN_BODY_HEX);
    expect(read.rows).toEqual([
      { ...rowRecord(1, 3), attribution: UNATTRIBUTED },
      { ...rowRecord(2, 2), attribution: UNATTRIBUTED },
    ]);
    expect(read.payloads).toEqual([
      [1, 2, 3],
      [4, 5],
    ]);
  });

  test('rows of a later format minor than this release knows are refused', async () => {
    const body = goldenBody();

    await expect(
      parseRowsBody(
        { header: goldenRowsHeader(body), formatMinor: OBJECT_FORMAT_MINOR + 1 },
        singleChunk(body),
        { onRow: () => {} },
      ),
    ).rejects.toMatchObject({ reason: 'unsupported-version' });
  });

  test('a body read in one chunk parses the same as in inflated chunks', async () => {
    const body = goldenBody();
    const rows: ArchivedRowRecord[] = [];

    await parseRowsBody(
      { header: goldenRowsHeader(body), formatMinor: OBJECT_FORMAT_MINOR },
      singleChunk(body),
      { onRow: (record) => rows.push(record) },
    );

    expect(rows).toEqual([rowRecord(1, 3), rowRecord(2, 2)]);
  });
});

function goldenRowsHeader(body: Uint8Array): RowsObjectFormat['header'] {
  return {
    ...LINEAGE,
    kind: 'rows',
    from: 1,
    through: 2,
    codec: 'deflate-raw',
    uncompressedLength: body.byteLength,
    contentSha256: WRITER_ONLY_GOLDEN_CONTENT_SHA256,
  };
}
