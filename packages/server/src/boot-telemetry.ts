import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import { resolveGitDirDetailed } from '@inkeep/openknowledge-core/shadow-repo-layout';
import { context, propagation } from '@opentelemetry/api';
import { startBootTimings } from './boot-timings.ts';
import { installCrashCapture } from './crash-capture.ts';
import { normalizeFsPath } from './fs-traced.ts';
import { resolveLocalSinkConfig } from './local-sink-resolver.ts';
import { getLogger, loggerFactory } from './logger.ts';
import { installServerMemoryGauge, installServerRuntimeGauges } from './server-memory-telemetry.ts';
import { initTelemetry, shutdownTelemetry, withSpan } from './telemetry.ts';
import {
  initToleranceTelemetryWriter,
  teardownToleranceTelemetryWriter,
} from './tolerance-telemetry-writer.ts';

const PINO_REDACT_MAX_DEPTH = 5;

export interface ServerBootTelemetry {
  runBoot<T>(boot: () => Promise<T>): Promise<T>;
  uninstallCrashCapture(): void;
}

function worktreeOf(brainDir: string): { kind: 'main' | 'linked'; gitdir: string | null } {
  const result = resolveGitDirDetailed(brainDir);
  switch (result.kind) {
    case 'directory':
      return { kind: 'main', gitdir: result.path };
    case 'linked':
      return { kind: 'linked', gitdir: result.path };
    case 'malformed-pointer':
      return { kind: 'linked', gitdir: null };
    case 'inaccessible':
    case 'absent':
      return { kind: 'main', gitdir: null };
  }
}

function worktreeSpanAttributes(brainDir: string): Record<string, string> {
  const { kind, gitdir } = worktreeOf(brainDir);
  return {
    'ok.worktree.kind': kind,
    ...(gitdir === null ? {} : { 'ok.worktree.gitdir': normalizeFsPath(gitdir) }),
  };
}

export function startServerBootTelemetry(
  brainDir: string,
  options: {
    readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
    readonly recordingSession?: () => number | undefined;
    readonly home?: string;
    readonly lockDir?: string;
  },
): ServerBootTelemetry {
  const { home, lockDir, recordingSession } = options;
  startBootTimings();
  const localSinkConfig = resolveLocalSinkConfig({
    projectDir: brainDir,
    home,
    diagnosticsRecord: recordingSession !== undefined || options.diagnosticsRecord,
    knownProject: lockDir !== undefined,
  });
  if (localSinkConfig) {
    const redactPaths: string[] = [];
    for (const key of localSinkConfig.telemetry.attributeDenylist) {
      redactPaths.push(key);
      for (let depth = 1; depth <= PINO_REDACT_MAX_DEPTH; depth++) {
        redactPaths.push(`${'*.'.repeat(depth)}${key}`);
      }
    }
    loggerFactory.configure({
      pinoConfig: {
        fileSink: localSinkConfig.logs,
        recordingEnabled: recordingSession ? () => recordingSession() !== undefined : undefined,
        redactPaths,
      },
    });
  }
  initTelemetry({ localSink: localSinkConfig?.telemetry, recordingSession });
  initToleranceTelemetryWriter(brainDir, lockDir);
  installServerMemoryGauge();
  installServerRuntimeGauges();
  const attributes = worktreeSpanAttributes(brainDir);
  const crashCapture = installCrashCapture(brainDir, home, lockDir);
  return {
    runBoot(boot) {
      const span = () => withSpan('ok.boot', { attributes }, boot);
      const traceparent = process.env.OK_STARTUP_TRACEPARENT;
      if (traceparent) {
        try {
          return context.with(propagation.extract(context.active(), { traceparent }), span);
        } catch (err) {
          getLogger('boot').warn({ err }, 'ok.boot trace-join failed — starting unparented boot');
        }
      }
      return span();
    },
    uninstallCrashCapture: () => crashCapture.uninstall(),
  };
}

export const SERVER_TELEMETRY_SHUTDOWN_STEPS: readonly (readonly [string, () => Promise<void>])[] =
  [
    ['shutdownTelemetry', () => shutdownTelemetry()],
    ['teardownToleranceTelemetry', () => teardownToleranceTelemetryWriter()],
    ['flushLogFileSinks', () => loggerFactory.flushAllFileSinks()],
  ];
