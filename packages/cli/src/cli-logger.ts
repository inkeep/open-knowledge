import { cpus } from 'node:os';
import { closeFileLogger, createFileLogger } from '@inkeep/openknowledge-server/cli-support';
import type { Logger as PinoLoggerInstance } from 'pino';

let cliLogger: PinoLoggerInstance | undefined;

interface CliTiming {
  readonly sinceProcessStartMs: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
  readonly wallSincePreviousMs: number;
  readonly cpuSincePreviousMs: number;
  readonly hostCpuCount?: number;
  readonly hostBusyMsSincePrevious?: number;
  readonly hostIdleMsSincePrevious?: number;
  readonly hostBusyPercentSincePrevious?: number;
}

interface CliPhaseMark extends CliTiming {
  readonly phase: string;
}

interface HostCpu {
  readonly cpuCount: number;
  readonly busyMs: number;
  readonly idleMs: number;
}

interface Reading {
  readonly wallMs: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
  readonly host: HostCpu | null;
}

function readHostCpu(): HostCpu | null {
  const perCpu = cpus();
  if (perCpu.length === 0) return null;
  let busyMs = 0;
  let idleMs = 0;
  for (const { times } of perCpu) {
    busyMs += times.user + times.nice + times.sys + times.irq;
    idleMs += times.idle;
  }
  return { cpuCount: perCpu.length, busyMs, idleMs };
}

function hostSincePrevious(now: HostCpu | null, previous: HostCpu | null) {
  if (now === null || previous === null) return {};
  const busyMs = now.busyMs - previous.busyMs;
  const idleMs = now.idleMs - previous.idleMs;
  return {
    hostCpuCount: now.cpuCount,
    hostBusyMsSincePrevious: busyMs,
    hostIdleMsSincePrevious: idleMs,
    ...(busyMs + idleMs > 0
      ? { hostBusyPercentSincePrevious: Math.round((100 * busyMs) / (busyMs + idleMs)) }
      : {}),
  };
}

function read(): Reading {
  const { user, system } = process.cpuUsage();
  return {
    wallMs: performance.now(),
    cpuUserMs: user / 1000,
    cpuSystemMs: system / 1000,
    host: readHostCpu(),
  };
}

const hostBaselineSinceProcessStartMs = Math.round(performance.now());
let previousReading: Reading = { wallMs: 0, cpuUserMs: 0, cpuSystemMs: 0, host: readHostCpu() };

function readTiming(): CliTiming {
  const now = read();
  const previous = previousReading;
  previousReading = now;
  return {
    sinceProcessStartMs: Math.round(now.wallMs),
    cpuUserMs: Math.round(now.cpuUserMs),
    cpuSystemMs: Math.round(now.cpuSystemMs),
    wallSincePreviousMs: Math.round(now.wallMs - previous.wallMs),
    cpuSincePreviousMs: Math.round(
      now.cpuUserMs + now.cpuSystemMs - previous.cpuUserMs - previous.cpuSystemMs,
    ),
    ...hostSincePrevious(now.host, previous.host),
  };
}

const phasesBeforeLogger: CliPhaseMark[] = [];

function writePhase(logger: PinoLoggerInstance, mark: CliPhaseMark): void {
  logger.info({ event: 'cli-phase', ...mark }, 'cli phase reached');
}

export function logCliPhase(phase: string): void {
  const mark = { phase, ...readTiming() };
  if (cliLogger === undefined) phasesBeforeLogger.push(mark);
  else writePhase(cliLogger, mark);
}

export function getCliLogger(): PinoLoggerInstance | undefined {
  return cliLogger;
}

export interface InitCliLoggerOptions {
  command: string;
  cwd: string;
}

export function initCliLogger(opts: InitCliLoggerOptions): PinoLoggerInstance | undefined {
  const logger = createFileLogger({ name: 'cli' });
  cliLogger = logger;
  if (logger === undefined) {
    phasesBeforeLogger.length = 0;
    return undefined;
  }
  logger.info(
    {
      command: opts.command,
      cwd: opts.cwd,
      processStartedAt: new Date(performance.timeOrigin).toISOString(),
      hostBaselineSinceProcessStartMs,
      ...readTiming(),
    },
    'cli command started',
  );
  for (const mark of phasesBeforeLogger.splice(0)) writePhase(logger, mark);
  return logger;
}

export async function closeCliLogger(): Promise<boolean> {
  const active = cliLogger;
  cliLogger = undefined;
  phasesBeforeLogger.length = 0;
  return closeFileLogger(active);
}
