import { telemetryUrlRoute } from '@inkeep/openknowledge-core/cloud-page-route';
import { ExportResultCode } from '@opentelemetry/core';
import { type Instrumentation, registerInstrumentations } from '@opentelemetry/instrumentation';
import { FetchInstrumentation } from '@opentelemetry/instrumentation-fetch';
import { UserInteractionInstrumentation } from '@opentelemetry/instrumentation-user-interaction';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  type ReadableSpan,
  SamplingDecision,
  type SpanExporter,
  WebTracerProvider,
} from '@opentelemetry/sdk-trace-web';
import { pathOnThisComputer } from '@/cloud-web/this-computer-paths';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { frontendTelemetryResource } from './telemetry-resource';

const parentSampler = new ParentBasedSampler({ root: new AlwaysOnSampler() });

let installed = false;
// precedent #project-scope-as-one-unit app-wide: recording follows the signed-in account, not the open project
let recordingEnabled = false;
// precedent #project-scope-as-one-unit app-wide: one set of browser instrumentations per page
let instrumentations: Instrumentation[] = [];
// precedent #project-scope-as-one-unit app-wide: one tracer provider per page
let activeProvider: WebTracerProvider | null = null;

const CONFIRMATION_VALUE = /((?:^|[?&])confirmation=)[^&#\s]*/g;

function withoutConfirmation<Value>(value: Value): Value;
function withoutConfirmation(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(CONFIRMATION_VALUE, '$1REDACTED');
  if (Array.isArray(value)) return value.map((entry) => withoutConfirmation(entry));
  return value;
}

function attributesWithoutConfirmation<Attributes extends object>(attributes: Attributes) {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'target_xpath' || key === 'doc.name') continue;
    if (key === 'http.url' || key === 'url.full') {
      if (typeof value === 'string') {
        const route = telemetryUrlRoute(value, window.location.origin);
        if (route !== undefined) safe[key] = route;
      }
    } else safe[key] = withoutConfirmation(value);
  }
  return safe;
}

function spanWithoutConfirmation(span: ReadableSpan): ReadableSpan {
  return Object.create(span, {
    name: { value: withoutConfirmation(span.name) },
    attributes: { value: attributesWithoutConfirmation(span.attributes) },
    links: {
      value: span.links.map((link) => ({
        ...link,
        attributes: link.attributes && attributesWithoutConfirmation(link.attributes),
      })),
    },
    events: {
      value: span.events.map((event) => ({
        ...event,
        name: withoutConfirmation(event.name),
        attributes: event.attributes && attributesWithoutConfirmation(event.attributes),
      })),
    },
  });
}

function browserTraceExporter(url: string): SpanExporter {
  let availableAt = 0;
  let delayMs = 5_000;
  let closed = false;
  let generation = 0;
  let keepaliveBytes = 0;
  async function send(spans: ReadableSpan[]) {
    if (closed || !recordingEnabled || performance.now() < availableAt) {
      throw new Error('Trace export paused');
    }
    const body = JsonTraceSerializer.serializeRequest(spans.map(spanWithoutConfirmation));
    if (!body) throw new Error('Could not serialize trace batch');
    const keepalive =
      document.visibilityState === 'hidden' && keepaliveBytes + body.byteLength <= 65_536;
    if (keepalive) keepaliveBytes += body.byteLength;
    const startedIn = generation;
    const probing = availableAt > 0;
    if (probing) availableAt = Infinity;
    let retryAfterMs = 0;
    try {
      const response = await fetch(url, {
        method: 'POST',
        mode: 'same-origin',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: new Uint8Array(body),
        keepalive,
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (!response.ok) {
        const seconds = Number(response.headers.get('retry-after'));
        if (Number.isFinite(seconds) && seconds > 0) retryAfterMs = seconds * 1000;
        throw new Error('Trace export refused: ' + response.status);
      }
      if (probing) {
        generation++;
        availableAt = 0;
        delayMs = 5_000;
      }
    } catch (error) {
      if (startedIn !== generation) throw error;
      const now = performance.now();
      if (probing || availableAt === 0) {
        availableAt = now + delayMs * (0.5 + Math.random() * 0.5);
        delayMs = Math.min(delayMs * 2, 300_000);
      }
      availableAt = Math.max(availableAt, now + retryAfterMs);
      throw error;
    } finally {
      if (keepalive) keepaliveBytes -= body.byteLength;
    }
  }
  return {
    export(spans, done) {
      void send(spans).then(
        () => done({ code: ExportResultCode.SUCCESS }),
        (error: unknown) =>
          done({
            code: ExportResultCode.FAILED,
            error: error instanceof Error ? error : undefined,
          }),
      );
    },
    async shutdown() {
      closed = true;
    },
  };
}

function install(): void {
  if (installed) return;
  installed = true;

  let provider: WebTracerProvider | null = null;
  let registered = false;
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    const url = new URL('/v1/telemetry/traces', window.location.origin).href;
    provider = new WebTracerProvider({
      sampler: {
        shouldSample(...args) {
          return recordingEnabled && !pathOnThisComputer(window.location.pathname)
            ? parentSampler.shouldSample(...args)
            : { decision: SamplingDecision.NOT_RECORD };
        },
        toString: () => 'AuthenticatedSessionSampler',
      },
      resource: frontendTelemetryResource({
        version: env?.VITE_APP_VERSION,
        mode: env?.MODE,
        connectionType: APP_CONNECTION_TYPE,
      }),
      spanProcessors: [
        new BatchSpanProcessor(browserTraceExporter(url), {
          maxQueueSize: 2048,
          maxExportBatchSize: 50,
          scheduledDelayMillis: 2_000,
        }),
      ],
    });
    provider.register();
    registered = true;
    activeProvider = provider;

    instrumentations = [
      new UserInteractionInstrumentation({
        eventNames: ['click', 'submit'],
      }),
      new FetchInstrumentation({
        ignoreUrls: [url],
        propagateTraceHeaderCorsUrls: [
          /^https?:\/\/localhost(:\d+)?\/api\//,
          /^https?:\/\/127\.0\.0\.1(:\d+)?\/api\//,
          /^\/api\//,
        ],
        clearTimingResources: true,
      }),
    ];
    registerInstrumentations({ instrumentations });
    console.info(`[otel] frontend telemetry initialized: OTLP/HTTP ${url}`);
  } catch (err) {
    console.warn('[otel] frontend telemetry init failed — continuing without', err);
    if (registered && provider) {
      void provider.shutdown().catch(() => {});
    }
    activeProvider = null;
    installed = false;
  }
}

export function setRecordingEnabled(enabled: boolean): void {
  if (!installed) {
    recordingEnabled = enabled;
    if (enabled) install();
    return;
  }
  if (recordingEnabled === enabled) return;
  recordingEnabled = enabled;
  for (const instrumentation of instrumentations) {
    if (enabled) instrumentation.enable();
    else instrumentation.disable();
  }
}

export function flushSpans(): Promise<void> {
  return activeProvider?.forceFlush() ?? Promise.resolve();
}
