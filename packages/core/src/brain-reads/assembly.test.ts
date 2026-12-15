import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createBrainReadsClient, rawBrainReadClient, streamDocumentTexts } from './index.ts';

const version = { epoch: 'epoch', seq: 7 };

describe('streamed document texts', () => {
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  function streamingClient(events: () => AsyncGenerator<unknown>, log: string[] = []) {
    return createBrainReadsClient({
      link: {
        async call(path) {
          log.push(String(path[0]));
          if (path[0] === 'streamDocumentTexts') return events();
          throw new Error('request/response read was not expected');
        },
      },
    });
  }
  const begin = (documentId: string, text: string) => ({
    kind: 'begin',
    documentId,
    source: 'persisted',
    version,
    totalBytes: Buffer.byteLength(text),
  });
  const chunk = (documentId: string, offsetBytes: number, text: string) => ({
    kind: 'chunk',
    documentId,
    offsetBytes,
    text,
  });
  const end = (documentId: string, text: string) => ({
    kind: 'end',
    documentId,
    totalBytes: Buffer.byteLength(text),
    sha256: sha(text),
  });
  const input = { documents: [{ documentId: 'a' }, { documentId: 'b' }, { documentId: 'c' }] };

  it('hands over each document when its end arrives, before later events are produced', async () => {
    const log: string[] = [];
    const client = streamingClient(async function* () {
      log.push('produce-a');
      yield begin('a', 'first');
      yield chunk('a', 0, 'fir');
      yield chunk('a', 3, 'st');
      yield end('a', 'first');
      log.push('produce-b');
      yield { kind: 'result', document: { status: 'not-found', documentId: 'b' } };
      log.push('produce-c');
      yield begin('c', 'third');
      yield chunk('c', 0, 'third');
      yield end('c', 'third');
    }, log);
    const seen: string[] = [];
    for await (const document of streamDocumentTexts(client, input)) {
      seen.push(document.status === 'ok' ? document.text : document.status);
      log.push(`yield-${document.documentId}`);
    }
    expect(seen).toEqual(['first', 'not-found', 'third']);
    expect(log).toEqual([
      'streamDocumentTexts',
      'produce-a',
      'yield-a',
      'produce-b',
      'yield-b',
      'produce-c',
      'yield-c',
    ]);
  });

  const complete = (documentId: string, text: string) => [
    begin(documentId, text),
    chunk(documentId, 0, text),
    end(documentId, text),
  ];
  it.each([
    [
      'a checksum mismatch',
      [
        begin('a', 'first'),
        chunk('a', 0, 'first'),
        { ...end('a', 'first'), sha256: '0'.repeat(64) },
      ],
      'The project read document failed its integrity check.',
    ],
    [
      'a gap between pieces',
      [begin('a', 'first'), chunk('a', 1, 'irst'), end('a', 'first')],
      'The streamed project read made invalid progress.',
    ],
    [
      'a piece past the announced size',
      [begin('a', 'first'), chunk('a', 0, 'first!'), end('a', 'first')],
      'The streamed project read made invalid progress.',
    ],
    [
      'another document mid-stream',
      [begin('a', 'first'), chunk('b', 0, 'first'), end('a', 'first')],
      'The streamed project read does not match its document.',
    ],
    [
      'an end whose size differs from its begin',
      [begin('a', 'first'), chunk('a', 0, 'first'), { ...end('a', 'first'), totalBytes: 4 }],
      'The streamed project read does not match its document.',
    ],
    [
      'a missing document',
      complete('a', 'first'),
      'The streamed project read does not match the requested documents.',
    ],
    [
      'a document after the requested ones',
      [
        ...complete('a', 'first'),
        ...complete('b', 'second'),
        ...complete('c', 'third'),
        ...complete('d', 'extra'),
      ],
      'The streamed project read sent more documents than were requested.',
    ],
    [
      'a document from another source',
      [{ ...begin('a', 'first'), source: 'mirror' }, chunk('a', 0, 'first'), end('a', 'first')],
      'The project read response does not match the requested source or version.',
    ],
  ])('rejects %s', async (_name, events, message) => {
    const client = streamingClient(async function* () {
      yield* events;
    });
    await expect(client.readDocumentTexts(input)).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message,
    });
  });

  it('refuses a begin larger than the request or the assembly limit allows', async () => {
    const events = async function* () {
      yield* complete('a', 'first');
    };
    await expect(
      streamingClient(events).readDocumentTexts({ documents: [{ documentId: 'a', maxBytes: 4 }] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
    const limited = createBrainReadsClient({
      maxAssembledBytes: 4,
      link: {
        async call() {
          return events();
        },
      },
    });
    await expect(
      limited.readDocumentTexts({ documents: [{ documentId: 'a' }] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });

  it('refuses an event kind it does not know', async () => {
    const client = streamingClient(async function* () {
      yield { kind: 'preview', documentId: 'a' };
    });
    await expect(client.readDocumentTexts(input)).rejects.toMatchObject({
      code: 'ASYNC_ITERATOR_OBJECT_VALIDATION_FAILED',
    });
  });

  it('assembles the same documents through readDocumentTexts', async () => {
    const client = streamingClient(async function* () {
      yield begin('a', 'first');
      yield chunk('a', 0, 'fir');
      yield chunk('a', 3, 'st');
      yield end('a', 'first');
      yield { kind: 'result', document: { status: 'not-found', documentId: 'b' } };
      yield begin('c', 'thi🙂');
      yield chunk('c', 0, 'thi🙂');
      yield end('c', 'thi🙂');
    });
    expect(await client.readDocumentTexts(input)).toEqual({
      documents: [
        {
          status: 'ok',
          documentId: 'a',
          source: 'persisted',
          version,
          text: 'first',
          totalBytes: 5,
          sha256: sha('first'),
        },
        { status: 'not-found', documentId: 'b' },
        {
          status: 'ok',
          documentId: 'c',
          source: 'persisted',
          version,
          text: 'thi🙂',
          totalBytes: 7,
          sha256: sha('thi🙂'),
        },
      ],
    });
  });

  it('returns the client underneath a collecting client, and a raw client unchanged', async () => {
    const log: string[] = [];
    const complete = createBrainReadsClient({
      link: {
        async call(path) {
          log.push(String(path[0]));
          return { documents: [{ status: 'not-found', documentId: 'a' }] };
        },
      },
    });
    const raw = rawBrainReadClient(complete);
    expect(raw).not.toBe(complete);
    expect(rawBrainReadClient(raw)).toBe(raw);
    expect(await raw.readDocumentTexts({ documents: [{ documentId: 'a' }] })).toEqual({
      documents: [{ status: 'not-found', documentId: 'a' }],
    });
    expect(log).toEqual(['readDocumentTexts']);
  });
});
