import * as Y from 'yjs';
import { sha256Hex } from '../archive/archive.ts';
import {
  type DecodedObject,
  decodeObject,
  type ObjectHeader,
  parseRowsBody,
  singleChunk,
} from '../archive/object-codec.ts';

type RowsHeader = Extract<ObjectHeader, { readonly kind: 'rows' }>;
type FragmentHeader = Extract<ObjectHeader, { readonly kind: 'fragment' }>;

interface Fetched {
  readonly key: string;
  readonly decoded: DecodedObject;
}

async function fetchVerified(
  key: string,
  fetchObject: (key: string) => Promise<Uint8Array>,
): Promise<Fetched> {
  const stored = await fetchObject(key);
  if (!key.endsWith(`/${await sha256Hex(stored)}`)) {
    throw new Error(`${key} holds bytes that do not match its key`);
  }
  return { key, decoded: await decodeObject(stored) };
}

function assemble(fragments: readonly FragmentHeader[], bodies: Map<FragmentHeader, Uint8Array>) {
  const sorted = [...fragments].sort((a, b) => a.index - b.index);
  if (sorted.length === 0) throw new Error('a payload has no committed fragments');
  const total = sorted[0]?.total ?? 0;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const [index, fragment] of sorted.entries()) {
    if (fragment.index !== index || fragment.offset !== offset || fragment.total !== total) {
      throw new Error(`fragment ${index} of payload ${fragment.payload.seq} is out of place`);
    }
    const body = bodies.get(fragment);
    if (body === undefined) throw new Error(`fragment ${index} has no body`);
    bytes.set(body, offset);
    offset += body.byteLength;
  }
  if (offset !== total) throw new Error(`a payload holds ${offset} of its ${total} bytes`);
  return bytes;
}

export async function replayFromObjects(
  keys: readonly string[],
  seq: number,
  fetchObject: (key: string) => Promise<Uint8Array>,
): Promise<Y.Doc> {
  const rows: Fetched[] = [];
  const fragments = new Map<string, FragmentHeader[]>();
  const bodies = new Map<FragmentHeader, Uint8Array>();
  for (const key of keys) {
    const fetched = await fetchVerified(key, fetchObject);
    const { header, body } = fetched.decoded;
    if (header.kind === 'rows') {
      rows.push(fetched);
      continue;
    }
    const id = `${header.payload.type}:${header.payload.seq}`;
    fragments.set(id, [...(fragments.get(id) ?? []), header]);
    bodies.set(header, body);
  }
  const anchor = Math.max(
    0,
    ...[...fragments.keys()]
      .filter((id) => id.startsWith('keyframe:'))
      .map((id) => Number(id.slice('keyframe:'.length)))
      .filter((at) => at <= seq),
  );
  const doc = new Y.Doc();
  if (anchor > 0) {
    Y.applyUpdate(doc, assemble(fragments.get(`keyframe:${anchor}`) ?? [], bodies));
  }
  const ordered = rows
    .map(
      ({ decoded }) =>
        decoded as {
          readonly header: RowsHeader;
          readonly formatMinor: number;
          readonly body: Uint8Array;
        },
    )
    .filter(({ header }) => header.through > anchor && header.from <= seq)
    .sort((a, b) => a.header.from - b.header.from);
  let next = anchor + 1;
  for (const { header, formatMinor, body } of ordered) {
    if (header.from > next) throw new Error(`no committed object holds seq ${next}`);
    const payloads = new Map<number, number[]>();
    let current: number[] | undefined;
    await parseRowsBody({ header, formatMinor }, singleChunk(body), {
      onRow: (row) => {
        current = row.inline ? [] : undefined;
        if (current !== undefined) payloads.set(row.seq, current);
      },
      onPayload: (slice) => {
        current?.push(...slice);
      },
    });
    for (let at = Math.max(next, header.from); at <= Math.min(header.through, seq); at++) {
      const inline = payloads.get(at);
      const payload =
        inline === undefined
          ? assemble(fragments.get(`row:${at}`) ?? [], bodies)
          : new Uint8Array(inline);
      Y.applyUpdate(doc, payload);
      next = at + 1;
    }
  }
  if (next <= seq) throw new Error(`no committed object holds seq ${next}`);
  return doc;
}
