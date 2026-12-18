import { otlpPushEnabled } from '@inkeep/openknowledge-core/constants/product';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

const LOGGER_NAME = 'openknowledge';

let loggerProvider: LoggerProvider | null = null;

function otlpLogsEnabled(): boolean {
  return otlpPushEnabled(process.env);
}

export function initLogsPipeline(): void {
  if (loggerProvider !== null) return;
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || 'openknowledge-server',
    [ATTR_SERVICE_VERSION]: process.env.OTEL_SERVICE_VERSION || '0.2.0',
  });
  const provider = new LoggerProvider({
    resource,
    processors: [new BatchLogRecordProcessor(new OTLPLogExporter())],
  });
  logs.setGlobalLoggerProvider(provider);
  loggerProvider = provider;
}

export async function shutdownLogsPipeline(): Promise<void> {
  if (loggerProvider === null) return;
  const provider = loggerProvider;
  loggerProvider = null;
  await provider.shutdown().catch(() => {});
  logs.disable();
}

function severityFor(level: unknown): { num: SeverityNumber; text: string } {
  const n = typeof level === 'number' ? level : 30;
  if (n >= 60) return { num: SeverityNumber.FATAL, text: 'FATAL' };
  if (n >= 50) return { num: SeverityNumber.ERROR, text: 'ERROR' };
  if (n >= 40) return { num: SeverityNumber.WARN, text: 'WARN' };
  if (n >= 30) return { num: SeverityNumber.INFO, text: 'INFO' };
  if (n >= 20) return { num: SeverityNumber.DEBUG, text: 'DEBUG' };
  return { num: SeverityNumber.TRACE, text: 'TRACE' };
}

export function createOtelLogStream(): { write: (line: string) => void } | null {
  if (!otlpLogsEnabled()) return null;
  return {
    write(line: string): void {
      try {
        const record = JSON.parse(line) as {
          level?: unknown;
          time?: unknown;
          name?: unknown;
        };
        const { num, text } = severityFor(record.level);
        logs.getLogger(LOGGER_NAME).emit({
          severityNumber: num,
          severityText: text,
          body: line.endsWith('\n') ? line.slice(0, -1) : line,
          ...(typeof record.time === 'number' && { timestamp: record.time }),
          attributes: {
            ...(typeof record.name === 'string' && { 'log.logger': record.name }),
          },
        });
      } catch {}
    },
  };
}
