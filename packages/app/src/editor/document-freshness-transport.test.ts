import { createServer } from 'node:http';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { dismissDocNotice, fetchDocNotices } from '../hooks/use-doc-notices';
import { switchBrainScope } from '../lib/brain-scope';
import { installClientFetchWrapper } from '../lib/client-fetch';
import { refreshDocumentsFromDisk } from './refresh-documents-from-disk';

const requests: {
  path: string;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}[] = [];
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  requests.push({
    path: req.url ?? '',
    body: Buffer.concat(chunks).toString(),
    headers: req.headers,
  });
  res.setHeader('content-type', 'application/json');
  switch (new URL(req.url ?? '/', 'http://127.0.0.1').pathname) {
    case '/v1/local/doc-notices':
      res.end(JSON.stringify({ items: [], nextCursor: null }));
      return;
    case '/v1/local/doc-notices/dismiss':
      res.end(JSON.stringify({ dismissed: true }));
      return;
    case '/v1/local/documents/refresh':
      res.end(JSON.stringify({ found: 1 }));
      return;
    default:
      res.writeHead(404).end();
  }
});
let origin: string;
const nativeFetch = globalThis.fetch;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing HTTP address');
  origin = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal('window', {
    Event: globalThis.Event,
    fetch: nativeFetch,
    dispatchEvent: () => true,
    location: new URL('file:///Applications/OpenKnowledge.app/renderer/index.html'),
    okDesktop: {},
  });
  enterListedBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: origin,
    name: 'Field notes',
    folder: '/Users/a/notes',
  });
  installClientFetchWrapper();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

test.each([
  {
    name: 'list',
    path: '/v1/local/doc-notices?limit=100',
    call: () => fetchDocNotices(),
    expected: [],
    body: undefined,
  },
  {
    name: 'dismiss',
    path: '/v1/local/doc-notices/dismiss',
    call: () => dismissDocNotice('notes.md', 'notice-1'),
    expected: true,
    body: { path: 'notes.md', id: 'notice-1' },
  },
  {
    name: 'refresh',
    path: '/v1/local/documents/refresh',
    call: () => refreshDocumentsFromDisk(['notes.md']),
    expected: undefined,
    body: { paths: ['notes.md'] },
  },
])(
  'sends $name from a file renderer to its brain origin with client headers',
  async ({ path, call, expected, body }) => {
    expect(await call()).toEqual(expected);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe(path);
    expect(requests[0]?.headers['openknowledge-client-protocol']).toBeDefined();
    expect(requests[0]?.headers['openknowledge-client-runtime']).toBeDefined();
    expect(requests[0]?.headers['openknowledge-connection-type']).toBeDefined();
    if (body !== undefined) expect(JSON.parse(requests[0]?.body ?? '')).toEqual(body);
    expect(console.warn).not.toHaveBeenCalled();
  },
);
