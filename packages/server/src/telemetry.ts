import { otlpPushEnabled } from '@inkeep/openknowledge-core/constants/product';
import type { Meter, Tracer } from '@opentelemetry/api';
import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { TELEMETRY_ATTRIBUTE_DENYLIST } from './local-sink-resolver.ts';
import { getLogger, type PinoLogger } from './logger.ts';
import { shutdownHooks } from './telemetry-api.ts';
import { FileSpanExporter, ScrubbingSpanProcessor } from './telemetry-file-sink.ts';
import { initLogsPipeline, shutdownLogsPipeline } from './telemetry-logs.ts';

export { createOtelLogStream } from './telemetry-logs.ts';

const TRACER_NAME = 'openknowledge-server';

interface FileSink {
  readonly processor: BatchSpanProcessor;
  readonly exporter: FileSpanExporter;
}

const FILE_SINK_FLUSH_DELAY_MS = 1_000;
const FILE_SINK_SPANS_PER_LINE = 128;
const FILE_SINK_EXPORT_TIMEOUT_MS = 30_000;
const FILE_SINK_QUEUE_LIMIT = Number.POSITIVE_INFINITY;

let tracerProvider: BasicTracerProvider | null = null;
let meterProvider: MeterProvider | null = null;
let fileSink: FileSink | null = null;

function noopResult(): { tracer: Tracer; meter: Meter } {
  return {
    tracer: trace.getTracer(TRACER_NAME),
    meter: metrics.getMeter(TRACER_NAME),
  };
}

export interface LocalSinkOptions {
  projectDir: string;
  home?: string;
  spansMaxBytes: number;
  attributeDenylist: readonly string[];
}

export interface InitTelemetryOptions {
  localSink?: LocalSinkOptions;
  recordingSession?: () => number | undefined;
}

export function initTelemetry(opts: InitTelemetryOptions = {}): { tracer: Tracer; meter: Meter } {
  const fileSinkEnabled = opts.localSink !== undefined;
  const pushEnabled = otlpPushEnabled(process.env);

  if (!fileSinkEnabled && !pushEnabled) {
    return noopResult();
  }

  if (tracerProvider) {
    return noopResult();
  }

  try {
    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || 'openknowledge-server',
      [ATTR_SERVICE_VERSION]: process.env.OTEL_SERVICE_VERSION || '0.2.0',
    });

    const contextManager = new AsyncLocalStorageContextManager();
    context.setGlobalContextManager(contextManager);

    const spanProcessors: SpanProcessor[] = [];
    const attributeDenylist = opts.localSink?.attributeDenylist ?? TELEMETRY_ATTRIBUTE_DENYLIST;
    spanProcessors.push(new ScrubbingSpanProcessor({ attributeDenylist }));
    if (fileSinkEnabled && opts.localSink !== undefined) {
      const exporter = new FileSpanExporter({
        projectDir: opts.localSink.projectDir,
        home: opts.localSink.home,
        maxBytes: opts.localSink.spansMaxBytes,
      });
      const processor = new BatchSpanProcessor(exporter, {
        scheduledDelayMillis: FILE_SINK_FLUSH_DELAY_MS,
        maxExportBatchSize: FILE_SINK_SPANS_PER_LINE,
        maxQueueSize: FILE_SINK_QUEUE_LIMIT,
        exportTimeoutMillis: FILE_SINK_EXPORT_TIMEOUT_MS,
      });
      fileSink = { processor, exporter };
      const currentSession = opts.recordingSession;
      const startedIn = new WeakMap<object, number>();
      spanProcessors.push(
        currentSession
          ? {
              onStart: (span, parent) => {
                const session = currentSession();
                if (session !== undefined) {
                  startedIn.set(span, session);
                  processor.onStart(span, parent);
                }
              },
              onEnd: (span) => {
                const session = currentSession();
                if (session !== undefined && startedIn.get(span) === session) processor.onEnd(span);
              },
              forceFlush: () => processor.forceFlush(),
              shutdown: () => processor.shutdown(),
            }
          : processor,
      );
    }
    if (pushEnabled) {
      spanProcessors.push(new BatchSpanProcessor(new OTLPTraceExporter()));
    }

    const tp = new BasicTracerProvider({ resource, spanProcessors });
    trace.setGlobalTracerProvider(tp);
    tracerProvider = tp;

    try {
      propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    } catch (e) {
      const log = getLogger('telemetry');
      log.warn(
        { err: e },
        'OpenTelemetry propagator init failed — file sink active, distributed trace correlation degraded',
      );
    }

    let mp: MeterProvider | null = null;
    if (pushEnabled) {
      const metricExporter = new OTLPMetricExporter();
      mp = new MeterProvider({
        resource,
        readers: [new PeriodicExportingMetricReader({ exporter: metricExporter })],
      });
      metrics.setGlobalMeterProvider(mp);
      initLogsPipeline();
    }
    meterProvider = mp;

    const log = getLogger('telemetry');
    log.info(
      {
        file_sink_enabled:
          fileSinkEnabled &&
          (opts.recordingSession === undefined || opts.recordingSession() !== undefined),
        otlp_push_enabled: pushEnabled,
        otlp_endpoint: pushEnabled
          ? process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318'
          : null,
        service_name: resource.attributes[ATTR_SERVICE_NAME],
      },
      'OpenTelemetry initialized',
    );
  } catch (e) {
    const log = getLogger('telemetry');
    if (tracerProvider !== null) {
      log.warn(
        { err: e },
        'OpenTelemetry metrics init failed — traces still active, metrics degraded',
      );
      meterProvider = null;
    } else {
      log.error({ err: e }, 'failed to initialize OpenTelemetry — falling back to no-op');
      meterProvider = null;
      fileSink = null;
    }
  }

  return noopResult();
}

const SHUTDOWN_TIMEOUT_MS = 5_000;

async function flushFileSink(sink: FileSink | null, log: PinoLogger): Promise<void> {
  if (sink === null) return;
  await sink.processor.forceFlush().catch((e: unknown) => {
    log.warn({ err: e }, 'telemetry file-sink flush failed');
  });
  await sink.exporter.forceFlush();
}

async function settlesWithinShutdownTimeout(work: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    work.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), SHUTDOWN_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
  return !timedOut;
}

export async function flushLocalSpanFile(): Promise<void> {
  const log = getLogger('telemetry');
  if (!(await settlesWithinShutdownTimeout(flushFileSink(fileSink, log)))) {
    log.warn(
      {},
      `local span file flush timed out after ${SHUTDOWN_TIMEOUT_MS}ms; recent spans may be lost`,
    );
  }
}

export async function shutdownTelemetry(): Promise<void> {
  const log = getLogger('telemetry');
  for (const hook of shutdownHooks) {
    try {
      hook();
    } catch (err) {
      log.warn({ err }, 'telemetry shutdown reset hook threw; continuing teardown');
    }
  }
  if (!tracerProvider && !meterProvider) return;
  const fileFlush = flushFileSink(fileSink, log);
  const shutdownPromise = fileFlush.then(() =>
    Promise.all([
      tracerProvider?.shutdown().catch((e: unknown) => {
        log.warn({ err: e }, 'tracer provider shutdown failed');
      }),
      meterProvider?.shutdown().catch((e: unknown) => {
        log.warn({ err: e }, 'meter provider shutdown failed');
      }),
      shutdownLogsPipeline(),
    ]),
  );
  if (!(await settlesWithinShutdownTimeout(shutdownPromise))) {
    log.warn({}, `telemetry shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms — data may be lost`);
  }
  tracerProvider = null;
  meterProvider = null;
  fileSink = null;
  trace.disable();
  metrics.disable();
  context.disable();
}

export {
  getMeter,
  getTracer,
  onTelemetryShutdown,
  setActiveSpanAttributes,
  withSpan,
  withSpanSync,
} from './telemetry-api.ts';
