import * as actualOtlpExporter from '@opentelemetry/exporter-trace-otlp-http';
import * as actualFetchInstrumentation from '@opentelemetry/instrumentation-fetch';
import * as actualInteractionInstrumentation from '@opentelemetry/instrumentation-user-interaction';
import { expect, test, vi } from 'vitest';
import * as actualClientVersion from '@/lib/client-version';

test('Cloud traces record only while the account is signed in', async () => {
  vi.resetModules();
  const { context, propagation, ROOT_CONTEXT, trace, TraceFlags } = await import(
    '@opentelemetry/api'
  );
  const { InMemorySpanExporter, WebTracerProvider } = await import('@opentelemetry/sdk-trace-web');
  trace.disable();
  context.disable();
  propagation.disable();

  const exporterConstructor = vi.fn(InMemorySpanExporter);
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
  vi.doMock('@opentelemetry/exporter-trace-otlp-http', () => ({
    ...actualOtlpExporter,
    OTLPTraceExporter: exporterConstructor,
  }));
  vi.doMock('@opentelemetry/instrumentation-fetch', () => ({
    ...actualFetchInstrumentation,
    FetchInstrumentation: fetchConstructor,
  }));
  vi.doMock('@opentelemetry/instrumentation-user-interaction', () => ({
    ...actualInteractionInstrumentation,
    UserInteractionInstrumentation: interactionConstructor,
  }));
  vi.doMock('@/lib/client-version', () => ({ ...actualClientVersion, CLIENT_SURFACE: 'browser' }));
  vi.stubGlobal('window', { location: { pathname: '/' } });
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
    expect(exporterConstructor).toHaveBeenCalledWith({ url: '/v1/telemetry/traces' });
    const [provider] = providers;
    if (!provider) throw new Error('Signing in did not register the tracer provider');
    const [exporter] = exporterConstructor.mock.instances;
    const [fetchInstrumentation] = fetchConstructor.mock.instances;
    const [interactionInstrumentation] = interactionConstructor.mock.instances;
    if (!exporter || !fetchInstrumentation || !interactionInstrumentation)
      throw new Error('Signing in did not initialize telemetry');
    const heldTracer = trace.getTracer('openknowledge-app');
    const signedIn = heldTracer.startSpan('signed-in');
    expect(signedIn.isRecording()).toBe(true);
    signedIn.end();
    await provider.forceFlush();
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(['signed-in']);
    heldTracer.startSpan('ended-as-the-page-hides').end();
    await flushSpans();
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
      'signed-in',
      'ended-as-the-page-hides',
    ]);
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
    const resumed = heldTracer.startSpan('signed-in-again');
    expect(resumed.isRecording()).toBe(true);
    resumed.end();
    await provider.forceFlush();
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
      'signed-in',
      'ended-as-the-page-hides',
      'signed-in-again',
    ]);
    window.location.pathname = '/this-device/3f2504e0-4f89-41d3-9a0c-0305e82c3301/';
    const onThisComputer = heldTracer.startSpan('on-this-computer');
    expect(onThisComputer.isRecording()).toBe(false);
    onThisComputer.end();
    window.location.pathname = '/';
    expect(providers).toHaveLength(1);
    expect(fetchInstrumentation.enable).toHaveBeenCalled();
    expect(interactionInstrumentation.enable).toHaveBeenCalled();
    setRecordingEnabled(false);
  } finally {
    await Promise.all(providers.map((provider) => provider.shutdown()));
    trace.disable();
    context.disable();
    propagation.disable();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.doUnmock('@opentelemetry/exporter-trace-otlp-http');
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
