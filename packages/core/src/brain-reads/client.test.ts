import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createBrainReadsClient } from './index.ts';

const version = { epoch: 'epoch', seq: 7 };
const text = 'café🙂';
const sha256 = createHash('sha256').update(text).digest('hex');

function streamingClient(events: () => unknown[]) {
  return createBrainReadsClient({
    link: {
      async call(path) {
        if (path[0] !== 'streamDocumentTexts') throw new Error('Only streamed reads are expected.');
        return (async function* () {
          yield* events();
        })();
      },
    },
  });
}

function clientFor(source: 'mirror' | 'persisted', changed?: 'version' | 'hash') {
  return streamingClient(() => [
    {
      kind: 'begin',
      documentId: 'doc',
      source,
      version: changed === 'version' ? { ...version, seq: 8 } : version,
      totalBytes: 9,
    },
    { kind: 'chunk', documentId: 'doc', offsetBytes: 0, text: 'café' },
    { kind: 'chunk', documentId: 'doc', offsetBytes: 5, text: '🙂' },
    {
      kind: 'end',
      documentId: 'doc',
      totalBytes: 9,
      sha256: changed === 'hash' ? '0'.repeat(64) : sha256,
    },
  ]);
}

describe('explicit mirror fallback client', () => {
  it.each(['mirror', 'persisted'] as const)(
    'accepts actual %s source with verified Unicode pieces',
    async (source) => {
      const result = await clientFor(source).readDocumentTexts({
        documents: [{ documentId: 'doc', source: 'mirror-or-persisted' }],
      });
      expect(result.documents).toEqual([
        { status: 'ok', documentId: 'doc', source, version, text, totalBytes: 9, sha256 },
      ]);
    },
  );

  it.each(['version', 'hash'] as const)(
    'rejects a document whose %s differs from the requested one',
    async (changed) => {
      await expect(
        clientFor('persisted', changed).readDocumentTexts({
          documents: [{ documentId: 'doc', version }],
        }),
      ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    },
  );

  it.each(['mirror', 'persisted'] as const)(
    'keeps strict %s requests strict',
    async (requested) => {
      const actual = requested === 'mirror' ? 'persisted' : 'mirror';
      await expect(
        clientFor(actual).readDocumentTexts({
          documents: [{ documentId: 'doc', source: requested }],
        }),
      ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    },
  );

  it('rejects successful text exceeding the requested acquisition size', async () => {
    await expect(
      clientFor('persisted').readDocumentTexts({ documents: [{ documentId: 'doc', maxBytes: 8 }] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });

  it('preserves explicit too-large outcomes and rejects mismatched document identity', async () => {
    let documentId = 'doc';
    const client = streamingClient(() => [
      { kind: 'result', document: { status: 'too-large', documentId, totalBytes: 9 } },
    ]);
    const input = { documents: [{ documentId: 'doc', maxBytes: 8 }] };
    expect(await client.readDocumentTexts(input)).toEqual({
      documents: [{ status: 'too-large', documentId: 'doc', totalBytes: 9 }],
    });
    documentId = 'other';
    await expect(client.readDocumentTexts(input)).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });

  it('rejects a result kind from a newer server instead of reading it', async () => {
    const client = streamingClient(() => [
      { kind: 'result', document: { status: 'archived', documentId: 'doc' } },
    ]);
    await expect(
      client.readDocumentTexts({ documents: [{ documentId: 'doc' }] }),
    ).rejects.toBeInstanceOf(Error);
  });

  it('keeps omitted source persisted', async () => {
    await expect(
      clientFor('mirror').readDocumentTexts({ documents: [{ documentId: 'doc' }] }),
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });
});

describe('HTTP requests', () => {
  it('ask fetch to hand back a redirect rather than follow it', async () => {
    const redirects: (RequestRedirect | undefined)[] = [];
    const client = createBrainReadsClient({
      url: 'http://internal/brain-reads',
      fetch: async (_url, init) => {
        redirects.push(init.redirect);
        return new Response(null, { status: 302, headers: { location: '/elsewhere' } });
      },
    });
    await expect(
      client.readDocumentTexts({ documents: [{ documentId: 'a' }] }),
    ).rejects.toBeInstanceOf(Error);
    expect(redirects).toEqual(['manual']);
  });
});

describe('HTTP event streams', () => {
  it('refuses a single streamed event larger than the response limit', async () => {
    const event = `event: message\ndata: ${JSON.stringify({ json: { kind: 'chunk', text: 'x'.repeat(4096) } })}\n\n`;
    const client = createBrainReadsClient({
      url: 'http://internal/brain-reads',
      maxResponseBytes: 1024,
      fetch: async () => new Response(event, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const consume = async () => {
      for await (const _event of await client.streamDocumentTexts({
        documents: [{ documentId: 'a' }],
      }));
    };
    await expect(consume()).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });
});

describe('link event streams', () => {
  it('refuses a single streamed event larger than the response limit', async () => {
    const text = 'x'.repeat(4096);
    const client = createBrainReadsClient({
      maxResponseBytes: 1024,
      link: {
        async call() {
          return (async function* () {
            yield {
              kind: 'begin',
              documentId: 'a',
              source: 'persisted',
              version: { epoch: 'e', seq: 1 },
              totalBytes: 4096,
            };
            yield { kind: 'chunk', documentId: 'a', offsetBytes: 0, text };
            yield {
              kind: 'end',
              documentId: 'a',
              totalBytes: 4096,
              sha256: createHash('sha256').update(text).digest('hex'),
            };
          })();
        },
      },
    });
    const consume = async () => {
      for await (const _event of await client.streamDocumentTexts({
        documents: [{ documentId: 'a' }],
      }));
    };
    await expect(consume()).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });
});
