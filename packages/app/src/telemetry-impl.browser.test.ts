import { trace } from '@opentelemetry/api';
import { afterEach, expect, test, vi } from 'vitest';
import { flushSpans, setRecordingEnabled } from './telemetry-impl';

const TRACES_PATH = '/v1/telemetry/traces';

afterEach(() => {
  setRecordingEnabled(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a workspace deletion exports the route without identifiers or query values', async () => {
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
  setRecordingEnabled(true);
  const span = trace.getTracer('openknowledge-app').startSpan('click', {
    attributes: {
      target_xpath: '/private-selector',
      'doc.name': 'private-page.md',
      event_type: 'click',
    },
  });
  span.addEvent('action', { 'doc.name': 'private-event.md' });
  span.end();

  await fetch(
    '/v1/workspaces/ws_acme?confirmation=Jane%20Doe&confirmation=Jane+Doe&other=private-value',
    {
      method: 'DELETE',
    },
  );
  await vi.waitFor(
    async () => {
      await flushSpans();
      expect(exported.join('')).toContain('/v1/workspaces/:id');
    },
    { timeout: 5_000 },
  );
  const payload = exported.join('');
  expect(payload).toContain('event_type');
  expect(payload).not.toContain('target_xpath');
  expect(payload).not.toContain('doc.name');
  expect(payload).not.toContain('private-selector');
  expect(payload).not.toContain('private-page.md');
  expect(payload).not.toContain('private-event.md');
  expect(payload).not.toContain('ws_acme');
  expect(payload).not.toContain('private-value');
  expect(payload).not.toContain('confirmation=');
  expect(payload).not.toContain('Jane');
});
