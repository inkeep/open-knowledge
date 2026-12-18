import * as actualFetchInstrumentation from '@opentelemetry/instrumentation-fetch';
import * as actualInteractionInstrumentation from '@opentelemetry/instrumentation-user-interaction';
import { expect, test, vi } from 'vitest';
import * as actualClientVersion from '@/lib/client-version';

test('Cloud traces record only while the account is signed in', async () => {
  vi.resetModules();
  const { context, propagation, ROOT_CONTEXT, trace, TraceFlags } = await import(
    '@opentelemetry/api'
  );
  const { WebTracerProvider } = await import('@opentelemetry/sdk-trace-web');
  trace.disable();
  context.disable();
  propagation.disable();

  const exported: string[] = [];
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const batch = await new Response(init.body).json();
    for (const resource of batch.resourceSpans) {
      for (const scope of resource.scopeSpans) {
        for (const span of scope.spans) exported.push(span.name);
      }
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', send);
  const providers: InstanceType<typeof WebTracerProvider>[] = [];
  const register = WebTracerProvider.prototype.register;
  vi.spyOn(WebTracerProvider.prototype, 'register').mockImplementation(function (
    this: InstanceType<typeof WebTracerProvider>,
    options,
  ) {
    providers.push(this);
    register.call(this, options);
  });

  const fetchConstructor = vi.fn(TestInstrumentation);
  const interactionConstructor = vi.fn(TestInstrumentation);
  vi.doMock('@opentelemetry/instrumentation-fetch', () => ({
    ...actualFetchInstrumentation,
    FetchInstrumentation: fetchConstructor,
  }));
  vi.doMock('@opentelemetry/instrumentation-user-interaction', () => ({
    ...actualInteractionInstrumentation,
    UserInteractionInstrumentation: interactionConstructor,
  }));
  vi.doMock('@/lib/client-version', () => ({ ...actualClientVersion, CLIENT_SURFACE: 'browser' }));
  vi.stubGlobal('window', { location: { pathname: '/', origin: 'https://app.example' } });
  vi.stubGlobal('document', {
    querySelector: () => ({ getAttribute: () => 'cloud-web' }),
  });

  try {
    const { flushSpans, setRecordingEnabled } = await import('./telemetry-impl');
    setRecordingEnabled(false);
    const initial = trace.getTracer('openknowledge-app').startSpan('before-sign-in');
    expect(initial.isRecording()).toBe(false);
    initial.end();
    expect(providers).toHaveLength(0);

    setRecordingEnabled(true);
    const [provider] = providers;
    if (!provider) throw new Error('Signing in did not register the tracer provider');
    const [fetchInstrumentation] = fetchConstructor.mock.instances;
    const [interactionInstrumentation] = interactionConstructor.mock.instances;
    if (!fetchInstrumentation || !interactionInstrumentation)
      throw new Error('Signing in did not initialize telemetry');
    const heldTracer = trace.getTracer('openknowledge-app');
    const signedIn = heldTracer.startSpan('ok.signed-in');
    expect(signedIn.isRecording()).toBe(true);
    signedIn.end();
    await provider.forceFlush();
    expect(exported).toEqual(['ok.signed-in']);
    heldTracer.startSpan('ok.ended-as-the-page-hides').end();
    await flushSpans();
    expect(exported).toEqual(['ok.signed-in', 'ok.ended-as-the-page-hides']);
    expect(fetchInstrumentation.enable).toHaveBeenCalledTimes(1);
    expect(interactionInstrumentation.enable).toHaveBeenCalledTimes(1);
    setRecordingEnabled(true);
    expect(fetchInstrumentation.enable).toHaveBeenCalledTimes(1);
    expect(interactionInstrumentation.enable).toHaveBeenCalledTimes(1);

    setRecordingEnabled(false);
    const sampledParent = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    });
    const signedOut = heldTracer.startSpan('signed-out');
    const signedOutChild = heldTracer.startSpan('signed-out-child', {}, sampledParent);
    expect(signedOut.isRecording()).toBe(false);
    expect(signedOutChild.isRecording()).toBe(false);
    signedOut.end();
    signedOutChild.end();
    expect(fetchInstrumentation.disable).toHaveBeenCalled();
    expect(interactionInstrumentation.disable).toHaveBeenCalled();

    fetchInstrumentation.enable.mockClear();
    interactionInstrumentation.enable.mockClear();
    setRecordingEnabled(true);
    const resumed = heldTracer.startSpan('ok.signed-in-again');
    expect(resumed.isRecording()).toBe(true);
    resumed.end();
    await provider.forceFlush();
    expect(exported).toEqual(['ok.signed-in', 'ok.ended-as-the-page-hides', 'ok.signed-in-again']);
    window.location.pathname = '/this-device/3f2504e0-4f89-41d3-9a0c-0305e82c3301/';
    const onThisComputer = heldTracer.startSpan('on-this-computer');
    expect(onThisComputer.isRecording()).toBe(false);
    onThisComputer.end();
    window.location.pathname = '/';
    expect(providers).toHaveLength(1);
    expect(fetchInstrumentation.enable).toHaveBeenCalled();
    expect(interactionInstrumentation.enable).toHaveBeenCalled();
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(send).toHaveBeenCalledWith(
      'https://app.example/v1/telemetry/traces',
      expect.objectContaining({
        mode: 'same-origin',
        redirect: 'error',
        keepalive: false,
      }),
    );
    for (let i = 0; i < 51; i++) heldTracer.startSpan('ok.page-hide').end();
    await flushSpans();
    expect(exported.filter((name) => name === 'ok.page-hide')).toHaveLength(51);
    send.mockClear();
    const blocked = () => {
      send.mockRejectedValueOnce(new Error('unreachable'));
    };
    const batch = async () => {
      heldTracer.startSpan('diagnostic').end();
      await flushSpans();
    };
    const slow = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(slow.promise);
    const delayed = batch();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    send.mockClear();
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_TELEMETRY_DEBUG', 'true');
    const preview = vi.spyOn(console, 'dir').mockImplementation(() => {});
    blocked();
    await expect(batch()).rejects.toEqual([new Error('unreachable')]);
    heldTracer
      .startSpan('ok.paused', { attributes: { 'doc.name': 'private.md', elapsed_ms: 5 } })
      .end();
    await expect(flushSpans()).rejects.toEqual([new Error('Trace export paused')]);
    expect(preview).toHaveBeenCalledWith({
      otel: expect.objectContaining({ name: 'ok.paused', attributes: { elapsed_ms: 5 } }),
    });
    vi.unstubAllEnvs();
    now.mockReturnValue(3849);
    await expect(batch()).rejects.toEqual([new Error('Trace export paused')]);
    expect(send).toHaveBeenCalledTimes(1);
    now.mockReturnValue(3850);
    blocked();
    await expect(batch()).rejects.toEqual([new Error('unreachable')]);
    now.mockReturnValue(11349);
    await expect(batch()).rejects.toEqual([new Error('Trace export paused')]);
    expect(send).toHaveBeenCalledTimes(2);
    now.mockReturnValue(11350);
    const recovery = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(recovery.promise);
    const probe = batch();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    await expect(batch()).rejects.toEqual([new Error('Trace export paused')]);
    expect(send).toHaveBeenCalledTimes(3);
    recovery.resolve(new Response(null, { status: 204 }));
    await probe;
    slow.reject(new Error('stale failure'));
    await expect(delayed).rejects.toEqual([new Error('stale failure')]);
    await batch();
    expect(send).toHaveBeenCalledTimes(4);
    const throttled = new Response('{}', { status: 429, headers: { 'retry-after': '60' } });
    send.mockResolvedValueOnce(throttled);
    await expect(batch()).rejects.toEqual([new Error('Trace export refused: 429')]);
    expect(throttled.bodyUsed).toBe(true);
    now.mockReturnValue(71349);
    await expect(batch()).rejects.toEqual([new Error('Trace export paused')]);
    now.mockReturnValue(71350);
    await batch();
    expect(send).toHaveBeenCalledTimes(6);
    setRecordingEnabled(false);
  } finally {
    await Promise.all(providers.map((provider) => provider.shutdown()));
    trace.disable();
    context.disable();
    propagation.disable();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.doUnmock('@opentelemetry/instrumentation-fetch');
    vi.doUnmock('@opentelemetry/instrumentation-user-interaction');
    vi.doUnmock('@/lib/client-version');
  }
});

class TestInstrumentation {
  enable = vi.fn();
  disable = vi.fn();
  getConfig = () => ({ enabled: true });
  setTracerProvider = vi.fn();
  setMeterProvider = vi.fn();
  setLoggerProvider = vi.fn();

  constructor() {
    this.enable();
  }
}
