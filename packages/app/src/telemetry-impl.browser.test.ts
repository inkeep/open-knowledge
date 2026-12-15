import { afterEach, expect, test, vi } from 'vitest';
import { flushSpans, setRecordingEnabled } from './telemetry-impl';

const TRACES_PATH = '/v1/telemetry/traces';

afterEach(() => {
  setRecordingEnabled(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('the span of a workspace deletion leaves the page without the confirmation value', async () => {
  const exported: string[] = [];
  const read = async (body: unknown) => {
    exported.push(await new Response(body as BodyInit).text());
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname !== TRACES_PATH) return Response.json({}, { status: 202 });
    await read(input instanceof Request ? await input.arrayBuffer() : init?.body);
    return new Response(null, { status: 204 });
  });
  vi.spyOn(navigator, 'sendBeacon').mockImplementation((_url, body) => {
    void read(body);
    return true;
  });
  setRecordingEnabled(true);

  await fetch('/v1/workspaces/ws_acme?confirmation=Jane%20Doe&confirmation=Jane+Doe', {
    method: 'DELETE',
  });
  await vi.waitFor(
    async () => {
      await flushSpans();
      expect(exported.join('')).toContain('/v1/workspaces/ws_acme');
    },
    { timeout: 5_000 },
  );
  const payload = exported.join('');
  expect(payload).toContain('confirmation=REDACTED');
  expect(payload).not.toContain('Jane');
});
