import { once } from 'node:events';
import http, { createServer } from 'node:http';
import https from 'node:https';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { installNetConnectGuard } from './no-net-connect-guard';

const settledFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = settledFetch;
});

function recordingGuard() {
  const requested: string[] = [];
  const uninstall = installNetConnectGuard({
    owner: Symbol('a recording guard'),
    blockerForRequest: () => (hostname) => {
      requested.push(hostname);
      return new Error(`refused ${hostname}`);
    },
  });
  return { requested, uninstall };
}

function requestFunctions() {
  return [http.request, http.get, https.request, https.get];
}

test('removing a guard puts back the fetch and request functions that stood before it', async () => {
  const reached: typeof globalThis.fetch = async () => new Response('reached');
  globalThis.fetch = reached;
  const before = requestFunctions();
  const guard = recordingGuard();
  await expect(fetch('https://outside.invalid/')).rejects.toThrow('refused outside.invalid');
  expect(guard.requested).toEqual(['outside.invalid']);

  guard.uninstall();

  expect(globalThis.fetch).toBe(reached);
  expect(requestFunctions()).toEqual(before);
});

test('removing a guard that something else wrapped refuses instead of dropping the wrapper', () => {
  globalThis.fetch = async () => new Response('reached');
  const guard = recordingGuard();
  const guarded = globalThis.fetch;
  globalThis.fetch = (input, init) => guarded(input, init);

  expect(() => guard.uninstall()).toThrow(
    'Something replaced fetch over the network guard and did not restore it',
  );

  globalThis.fetch = guarded;
  guard.uninstall();
});

test('a later owner takes fetch over from an earlier owner, and removing it puts the earlier guard back', async () => {
  const earlier = recordingGuard();
  const earlierFetch = globalThis.fetch;
  const later = recordingGuard();
  expect(globalThis.fetch).not.toBe(earlierFetch);
  await expect(fetch('https://outside.invalid/')).rejects.toThrow('refused outside.invalid');
  expect(later.requested).toEqual(['outside.invalid']);
  expect(earlier.requested).toEqual([]);

  later.uninstall();

  expect(globalThis.fetch).toBe(earlierFetch);
  earlier.uninstall();
});

test('a redirect off loopback is blocked and recorded by the later owner alone', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(302, { location: 'http://outside.invalid/' });
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Server has no TCP port');
  const earlier = recordingGuard();
  const later = recordingGuard();

  await expect(fetch(`http://127.0.0.1:${address.port}/start`)).rejects.toThrow(
    'refused outside.invalid',
  );
  expect(later.requested).toEqual(['outside.invalid']);
  expect(earlier.requested).toEqual([]);

  later.uninstall();
  earlier.uninstall();
});
