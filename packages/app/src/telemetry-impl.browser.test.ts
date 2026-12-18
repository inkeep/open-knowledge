import { SpanStatusCode, trace } from '@opentelemetry/api';
import { afterEach, expect, test, vi } from 'vitest';
import { flushSpans, setRecordingEnabled } from './telemetry-impl';

const TRACES_PATH = '/v1/telemetry/traces';

afterEach(() => {
  setRecordingEnabled(false);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('browser traces leave the page with route templates and no document or element paths', async () => {
  vi.stubEnv('DEV', true);
  vi.stubEnv('VITE_TELEMETRY_DEBUG', 'true');
  const preview = vi.spyOn(console, 'dir').mockImplementation(() => {});
  const exported: unknown[] = [];
  const read = async (body: unknown) => {
    const batch = await new Response(body as BodyInit).json();
    for (const resource of batch.resourceSpans) {
      for (const scope of resource.scopeSpans) exported.push(...scope.spans);
    }
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname !== TRACES_PATH) return Response.json({}, { status: 202 });
    await read(input instanceof Request ? await input.arrayBuffer() : init?.body);
    return new Response(null, { status: 204 });
  });
  setRecordingEnabled(true);

  const tracer = trace.getTracer('openknowledge-app');
  const click = tracer.startSpan('click', {
    attributes: {
      target_xpath: '/private-selector',
      'doc.name': 'private-page.md',
      event_type: 'click',
    },
  });
  click.addEvent('action', { 'doc.name': 'private-event.md' });
  click.end();

  const span = tracer.startSpan('ok.sync-promise', {
    attributes: {
      'http.url': `${location.origin}/acme-team/strategy/~/private-plan.md?token=secret#heading`,
      'url.query': 'private-query',
      'url.fragment': 'private-fragment',
      'doc.name': 'private-plan.md',
      target_xpath: '//*[@id="private-button"]',
      'future.attribute': 'private-filename.md',
      cause: 'private free text',
      'mount.id': 'mnt_123',
      elapsed_ms: 42,
    },
  });
  span.addEvent('fetchStart', { 'url.full': 'https://files.example/private-asset?sig=secret' });
  span.recordException({ name: 'TypeError', message: 'private-error.md', stack: 'private-stack' });
  const linkAttributes = {
    'doc.name': 'linked-plan.md',
    'url.full': 'private-invalid-url',
    ...Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`private-field-${i}`, i])),
  };
  span.addLink({ context: span.spanContext(), attributes: linkAttributes });
  span.setStatus({ code: SpanStatusCode.ERROR, message: 'Failed to load hidden-plan.md' });
  span.end();
  tracer.startSpan('Navigation: /acme-team/strategy/~/private-plan.md').end();
  tracer.startSpan('private-filename.md').end();

  await fetch(
    '/v1/workspaces/ws_acme?confirmation=Jane%20Doe&confirmation=Jane+Doe&other=private-value',
    {
      method: 'DELETE',
    },
  );
  await vi.waitFor(
    async () => {
      await flushSpans();
      expect(exported).toHaveLength(5);
    },
    { timeout: 5_000 },
  );
  expect(exported).toContainEqual(
    expect.objectContaining({
      name: 'HTTP DELETE',
      attributes: expect.arrayContaining([
        {
          key: 'http.user_agent',
          value: { stringValue: expect.stringMatching(/^Chrome \d+ on (?:macOS|Linux|Windows)$/) },
        },
      ]),
    }),
  );
  expect(exported).toContainEqual(
    expect.objectContaining({
      name: 'ok.sync-promise',
      droppedAttributesCount: 6,
      status: { code: SpanStatusCode.ERROR },
      events: expect.arrayContaining([
        expect.objectContaining({ name: 'exception', droppedAttributesCount: 2 }),
      ]),
      links: [
        expect.objectContaining({ droppedAttributesCount: Object.keys(linkAttributes).length }),
      ],
    }),
  );
  const payload = JSON.stringify(exported);
  expect(payload).toContain('/v1/workspaces/:id');
  expect(payload).toContain(`${location.origin}/:workspace/:brain/~`);
  expect(payload).toContain('https://files.example');
  expect(payload).toContain('mnt_123');
  expect(payload).toContain('event_type');
  expect(payload).toContain('elapsed_ms');
  expect(payload).toContain('TypeError');
  expect(preview).toHaveBeenCalledWith({
    otel: expect.objectContaining({
      name: 'ok.sync-promise',
      attributes: {
        'http.url': `${location.origin}/:workspace/:brain/~`,
        'mount.id': 'mnt_123',
        elapsed_ms: 42,
      },
    }),
  });
  for (const output of [payload, JSON.stringify(preview.mock.calls)]) {
    expect(output).not.toMatch(
      /ws_acme|confirmation|Jane|acme-team|strategy|private-|secret|heading/,
    );
    expect(output).not.toMatch(/doc\.name|target_xpath|linked-plan|hidden-plan/);
    expect(output).not.toContain(navigator.userAgent);
  }
});
