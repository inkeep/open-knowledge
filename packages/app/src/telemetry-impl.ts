import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { type Instrumentation, registerInstrumentations } from '@opentelemetry/instrumentation';
import { FetchInstrumentation } from '@opentelemetry/instrumentation-fetch';
import { UserInteractionInstrumentation } from '@opentelemetry/instrumentation-user-interaction';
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
  return Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => [key, withoutConfirmation(value)]),
  ) as Attributes;
}

function spanWithoutConfirmation(span: ReadableSpan): ReadableSpan {
  return Object.create(span, {
    name: { value: withoutConfirmation(span.name) },
    attributes: { value: attributesWithoutConfirmation(span.attributes) },
    events: {
      value: span.events.map((event) => ({
        ...event,
        name: withoutConfirmation(event.name),
        attributes: event.attributes && attributesWithoutConfirmation(event.attributes),
      })),
    },
  });
}

function redactingExporter(exporter: SpanExporter): SpanExporter {
  return {
    export: (spans, done) => exporter.export(spans.map(spanWithoutConfirmation), done),
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
  };
}

function install(): void {
  if (installed) return;
  installed = true;

  let provider: WebTracerProvider | null = null;
  let registered = false;
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    const url = '/v1/telemetry/traces';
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
        new BatchSpanProcessor(redactingExporter(new OTLPTraceExporter({ url })), {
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
