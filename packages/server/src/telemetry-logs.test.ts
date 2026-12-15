import { logs } from '@opentelemetry/api-logs';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { createOtelLogStream } from './telemetry-logs.ts';

const ORIGINAL_GATE = process.env.OTEL_SDK_DISABLED;

afterAll(() => {
  if (ORIGINAL_GATE === undefined) delete process.env.OTEL_SDK_DISABLED;
  else process.env.OTEL_SDK_DISABLED = ORIGINAL_GATE;
  logs.disable();
});

describe('with the gate off (must-not-fire)', () => {
  test('the stream factory returns null so loggers compose unchanged', () => {
    delete process.env.OTEL_SDK_DISABLED;
    expect(createOtelLogStream()).toBeNull();
  });
});

describe('with the gate on (must-fire)', () => {
  const exporter = new InMemoryLogRecordExporter();

  beforeAll(() => {
    process.env.OTEL_SDK_DISABLED = 'false';
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor(exporter)],
    });
    logs.setGlobalLoggerProvider(provider);
  });

  afterEach(() => {
    exporter.reset();
  });

  test('a pino line re-emits with mapped severity and the raw body', () => {
    const stream = createOtelLogStream();
    expect(stream).not.toBeNull();
    const line = `${JSON.stringify({
      level: 40,
      time: 1787000000000,
      name: 'sync-coordinator',
      trace_id: 'abc123def4567890abc123def4567890',
      msg: 'merge conflict recorded',
    })}\n`;
    stream?.write(line);

    const records = exporter.getFinishedLogRecords();
    expect(records).toHaveLength(1);
    expect(records[0]?.severityText).toBe('WARN');
    expect(String(records[0]?.body)).toContain('"trace_id":"abc123def4567890abc123def4567890"');
    expect(records[0]?.attributes['log.logger']).toBe('sync-coordinator');
  });

  test('a malformed line is dropped, never thrown', () => {
    const stream = createOtelLogStream();
    expect(() => stream?.write('not json at all\n')).not.toThrow();
    expect(exporter.getFinishedLogRecords()).toHaveLength(0);
  });
});
