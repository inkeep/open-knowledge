import { describe, expect, it } from 'vitest';
import { CLOUD_STARTUP_GLOBAL, cloudWebShellHtml, launcherShellHtml } from './launcher-shell.ts';

describe('launcher shell marker', () => {
  it('adds the marker as the first element of <head>', () => {
    expect(launcherShellHtml('<html><head lang="en"><title>x</title></head></html>')).toBe(
      '<html><head lang="en"><meta name="ok-shell" content="launcher"><title>x</title></head></html>',
    );
  });
});

function runStartupScript(html: string, page: Record<string, unknown> = {}) {
  const script = /<script>(.*?)<\/script>/s.exec(html)?.[1];
  const requests: Array<[string, RequestInit | undefined]> = [];
  const sockets: string[] = [];
  class PageSocket extends EventTarget {
    binaryType = 'blob';
    constructor(url: string) {
      super();
      sockets.push(url);
    }
  }
  if (script !== undefined)
    new Function('window', 'fetch', 'location', 'WebSocket', script)(
      page,
      (url: string, init?: RequestInit) => {
        requests.push([url, init]);
        return Promise.resolve(new Response('{"parts":[]}'));
      },
      { origin: 'https://app.example.test' },
      PageSocket,
    );
  return {
    requests,
    sockets,
    startup: page[CLOUD_STARTUP_GLOBAL] as
      | {
          path: string;
          deadline: AbortSignal;
          answer: Promise<unknown>;
          respondedAt: unknown;
          socket: { socket: PageSocket; traceparent: string; received: unknown[] } | null;
        }
      | undefined,
  };
}

describe('cloud web shell startup request', () => {
  it('records when the startup answer arrived, before anything reads it', async () => {
    const { startup } = runStartupScript(
      cloudWebShellHtml('<html><head><title>x</title></head></html>', undefined, '/acme/notes'),
    );
    await startup?.answer;
    expect(startup?.respondedAt).toEqual(expect.any(Number));
  });

  it('starts the brain page startup request and its collaboration socket while the page is still parsing', () => {
    const { requests, sockets, startup } = runStartupScript(
      cloudWebShellHtml('<html><head><title>x</title></head></html>', undefined, '/acme/notes'),
    );
    expect(requests).toEqual([
      [
        '/v1/workspaces/acme/brains/notes/startup',
        {
          signal: expect.any(AbortSignal),
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json', 'openknowledge-connection-type': 'browser' },
        },
      ],
    ]);
    expect(requests[0]?.[1]?.signal).toBe(startup?.deadline);
    expect(startup?.path).toBe('/acme/notes');
    expect(startup?.respondedAt).toBeUndefined();
    const [socketUrl] = sockets.map((url) => new URL(url));
    expect(`${socketUrl?.origin}${socketUrl?.pathname}`).toBe(
      'wss://app.example.test/acme/notes/collab',
    );
    expect(socketUrl?.searchParams.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(startup?.socket?.traceparent).toBe(socketUrl?.searchParams.get('traceparent'));
    startup?.socket?.socket.dispatchEvent(new MessageEvent('message', { data: 'early' }));
    expect(startup?.socket?.received.map((event) => (event as MessageEvent).data)).toEqual([
      'early',
    ]);
  });

  it('labels the startup request as the desktop app inside the desktop app', () => {
    const { requests } = runStartupScript(
      cloudWebShellHtml('<html><head></head></html>', undefined, '/acme/notes'),
      { okDesktop: {} },
    );
    expect(requests.map(([, init]) => init?.headers)).toEqual([
      { accept: 'application/json', 'openknowledge-connection-type': 'desktop' },
    ]);
  });

  it.each([
    ['no brain page', undefined],
    ['a deeper path', '/acme/notes/extra'],
    ['a path that could close the script', '/acme/</script>'],
  ])('starts nothing for %s', (_label, brainPath) => {
    const { requests, sockets } = runStartupScript(
      cloudWebShellHtml('<html><head></head></html>', undefined, brainPath),
    );
    expect([requests, sockets]).toEqual([[], []]);
  });
});
