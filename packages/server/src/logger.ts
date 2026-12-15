import { context, trace } from '@opentelemetry/api';
import type { LoggerOptions, Logger as PinoLoggerInstance, TransportSingleOptions } from 'pino';
import pino from 'pino';
import pinoPretty from 'pino-pretty';
import { setRuntimeLoggerFactory } from './runtime-logger.ts';
import { logAppenderOptions, PinoFileSink, type PinoFileSinkOpts } from './telemetry-file-sink.ts';
import { createOtelLogStream } from './telemetry-logs.ts';

function otelMixin(): Record<string, unknown> {
  const span = trace.getSpan(context.active());
  if (!span) return {};
  const ctx = span.spanContext();
  return {
    trace_id: ctx.traceId,
    span_id: ctx.spanId,
    trace_flags: ctx.traceFlags,
  };
}

function shouldColorize(destination: 1 | 2): boolean {
  if (process.env.NO_COLOR && process.env.NO_COLOR !== '') {
    return false;
  }
  const stream = destination === 2 ? process.stderr : process.stdout;
  return stream.isTTY ?? false;
}

const VALID_LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

function logLevelRank(level: string): number {
  if (level === 'silent') return Number.POSITIVE_INFINITY;
  return pino.levels.values[level] ?? pino.levels.values.info;
}

function mostVerboseLevel(a: string, b: string): string {
  return logLevelRank(a) <= logLevelRank(b) ? a : b;
}

export interface PinoLoggerConfig {
  options?: LoggerOptions;
  transportConfigs?: TransportSingleOptions[];
  fileSink?: PinoFileSinkOpts;
  recordingEnabled?: () => boolean;
  redactPaths?: readonly string[];
  consoleFormat?: 'pretty' | 'json';
  consoleDestination?: 1 | 2;
}

export class PinoLogger {
  private name: string;
  private consoleFormat: 'pretty' | 'json' = 'pretty';
  private transportConfigs: TransportSingleOptions[] = [];
  private fileSinkOpts: PinoFileSinkOpts | undefined;
  private redactPaths: readonly string[] | undefined;
  private consoleDestination: 1 | 2 = 1;
  private recordingEnabled?: () => boolean;
  private activeFileSink: PinoFileSink | undefined;
  private pinoInstance: PinoLoggerInstance;
  private options: LoggerOptions;

  constructor(name: string, config: PinoLoggerConfig = {}) {
    this.name = name;
    this.options = {
      name: this.name,
      level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
      serializers: {
        err: pino.stdSerializers.err,
        error: pino.stdSerializers.err,
      },
      mixin: otelMixin,
      ...config.options,
    };

    if (config.transportConfigs) {
      this.transportConfigs = config.transportConfigs;
    }

    if (config.fileSink) {
      this.fileSinkOpts = config.fileSink;
      this.recordingEnabled = config.recordingEnabled;
    }
    if (config.consoleFormat) {
      this.consoleFormat = config.consoleFormat;
    }
    if (config.consoleDestination !== undefined) {
      this.consoleDestination = config.consoleDestination;
    }
    if (config.redactPaths && config.redactPaths.length > 0) {
      this.redactPaths = config.redactPaths;
      this.options = {
        ...this.options,
        redact: { paths: [...config.redactPaths], censor: '[REDACTED]' },
      };
    }

    this.pinoInstance = this.buildInstance();
  }

  private fileStream(options: PinoFileSinkOpts): pino.DestinationStream {
    const appenderOptions = logAppenderOptions(options);
    return {
      write: (line) => {
        if (this.recordingEnabled?.() === false) return;
        this.activeFileSink ??= new PinoFileSink(appenderOptions);
        this.activeFileSink.write(line);
      },
    };
  }

  private resolveStreamLevels(): {
    fileLevel: string;
    consoleLevel: string;
    instanceLevel: string;
  } {
    const baseLevel = (this.options.level as string | undefined) ?? 'info';
    const envFile = process.env.OK_FILE_LEVEL?.toLowerCase();
    const fileLevel =
      envFile && VALID_LOG_LEVELS.has(envFile)
        ? envFile
        : baseLevel === 'silent'
          ? 'silent'
          : mostVerboseLevel(baseLevel, 'debug');
    const envConsole = process.env.OK_CONSOLE_LEVEL?.toLowerCase();
    const consoleLevel = envConsole && VALID_LOG_LEVELS.has(envConsole) ? envConsole : baseLevel;
    return { fileLevel, consoleLevel, instanceLevel: mostVerboseLevel(fileLevel, consoleLevel) };
  }

  private buildInstance(): PinoLoggerInstance {
    this.activeFileSink = undefined;

    const { fileLevel, consoleLevel, instanceLevel } = this.resolveStreamLevels();

    const otelStream = createOtelLogStream();
    const otelEntry = otelStream ? [{ stream: otelStream, level: 'info' as const }] : [];

    if (this.transportConfigs.length > 0) {
      return pino(this.options, pino.transport({ targets: this.transportConfigs }));
    }

    const consoleStdStream = this.consoleDestination === 2 ? process.stderr : process.stdout;
    let consoleStream: pino.DestinationStream;
    try {
      consoleStream =
        this.consoleFormat === 'json'
          ? consoleStdStream
          : pinoPretty({
              colorize: shouldColorize(this.consoleDestination),
              translateTime: 'HH:MM:ss',
              ignore: 'pid,hostname',
              destination: this.consoleDestination,
            });
    } catch (err) {
      console.warn('[PinoLogger] pino-pretty failed, falling back to JSON:', err);
      if (this.fileSinkOpts) {
        const fileSink = this.fileStream(this.fileSinkOpts);
        return pino(
          { ...this.options, level: instanceLevel },
          pino.multistream([{ stream: fileSink, level: fileLevel }, ...otelEntry]),
        );
      }
      if (otelEntry.length > 0) {
        return pino(
          { ...this.options, level: consoleLevel },
          pino.multistream([{ stream: consoleStdStream, level: consoleLevel }, ...otelEntry]),
        );
      }
      return pino(
        { ...this.options, level: consoleLevel },
        pino.destination(this.consoleDestination),
      );
    }

    if (this.fileSinkOpts) {
      const fileSink = this.fileStream(this.fileSinkOpts);
      return pino(
        { ...this.options, level: instanceLevel },
        pino.multistream([
          { stream: consoleStream, level: consoleLevel },
          { stream: fileSink, level: fileLevel },
          ...otelEntry,
        ]),
      );
    }
    if (otelEntry.length > 0) {
      return pino(
        { ...this.options, level: mostVerboseLevel(consoleLevel, 'info') },
        pino.multistream([{ stream: consoleStream, level: consoleLevel }, ...otelEntry]),
      );
    }
    return pino({ ...this.options, level: consoleLevel }, consoleStream);
  }

  private recreateInstance(): void {
    if (typeof this.pinoInstance.flush === 'function') {
      this.pinoInstance.flush();
    }
    this.pinoInstance = this.buildInstance();
  }

  addTransport(transportConfig: TransportSingleOptions): void {
    this.transportConfigs.push(transportConfig);
    this.recreateInstance();
  }

  removeTransport(index: number): void {
    if (index >= 0 && index < this.transportConfigs.length) {
      this.transportConfigs.splice(index, 1);
      this.recreateInstance();
    }
  }

  getTransports(): TransportSingleOptions[] {
    return [...this.transportConfigs];
  }

  updateOptions(options: Partial<LoggerOptions>): void {
    this.options = { ...this.options, ...options };
    this.recreateInstance();
  }

  reconfigure(config: PinoLoggerConfig): void {
    if (config.options) {
      this.options = { ...this.options, ...config.options };
    }
    if (config.transportConfigs) {
      this.transportConfigs = config.transportConfigs;
    }
    if (config.fileSink) {
      this.fileSinkOpts = config.fileSink;
      this.recordingEnabled = config.recordingEnabled;
    }
    if (config.consoleFormat) {
      this.consoleFormat = config.consoleFormat;
    }
    if (config.consoleDestination !== undefined) {
      this.consoleDestination = config.consoleDestination;
    }
    if (config.redactPaths && config.redactPaths.length > 0) {
      this.redactPaths = config.redactPaths;
      this.options = {
        ...this.options,
        redact: { paths: [...config.redactPaths], censor: '[REDACTED]' },
      };
    }
    this.recreateInstance();
  }

  getPinoInstance(): PinoLoggerInstance {
    return this.pinoInstance;
  }

  async flushFileSink(): Promise<void> {
    if (this.activeFileSink) {
      await this.activeFileSink.drain();
    }
  }

  error(data: unknown, message: string): void {
    this.pinoInstance.error(data, message);
  }

  warn(data: unknown, message: string): void {
    this.pinoInstance.warn(data, message);
  }

  info(data: unknown, message: string): void {
    this.pinoInstance.info(data, message);
  }

  debug(data: unknown, message: string): void {
    this.pinoInstance.debug(data, message);
  }
}

export interface LoggerFactoryConfig {
  defaultLogger?: PinoLogger;
  loggerFactory?: (name: string) => PinoLogger;
  pinoConfig?: PinoLoggerConfig;
}

class LoggerFactory {
  private config: LoggerFactoryConfig = {};
  private loggers = new Map<string, PinoLogger>();

  configure(config: LoggerFactoryConfig): void {
    this.config = config;
    if (config.pinoConfig && !config.defaultLogger && !config.loggerFactory) {
      for (const logger of this.loggers.values()) {
        logger.reconfigure(config.pinoConfig);
      }
      return;
    }
    this.loggers.clear();
  }

  getLogger(name: string): PinoLogger {
    const cached = this.loggers.get(name);
    if (cached) return cached;

    let logger: PinoLogger;
    if (this.config.loggerFactory) {
      logger = this.config.loggerFactory(name);
    } else if (this.config.defaultLogger) {
      logger = this.config.defaultLogger;
    } else {
      logger = new PinoLogger(name, this.config.pinoConfig);
    }

    this.loggers.set(name, logger);
    return logger;
  }

  reset(): void {
    this.config = {};
    this.loggers.clear();
  }

  async flushAllFileSinks(): Promise<void> {
    const drains: Promise<void>[] = [];
    for (const logger of this.loggers.values()) {
      drains.push(logger.flushFileSink());
    }
    await Promise.all(drains);
  }
}

export const loggerFactory = new LoggerFactory();

export function getLogger(name: string): PinoLogger {
  return loggerFactory.getLogger(name);
}

export function createTestLogger(name = 'test'): PinoLogger {
  return new PinoLogger(name, { options: { level: 'silent' } });
}

export function installTestLoggers(): void {
  loggerFactory.configure({
    pinoConfig: { options: { level: 'silent' } },
  });
}

setRuntimeLoggerFactory(getLogger);
