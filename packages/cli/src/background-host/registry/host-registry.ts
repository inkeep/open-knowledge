import {
  type BackgroundHostPaths,
  type HoldWait,
  type HostProcessKind,
  type RegisteredProcess,
  registeredStartMs,
  registerHostProcess,
  scanRegisteredProcesses,
  unregisterHostProcess,
} from '@inkeep/openknowledge-core/server';
import {
  type HolderProcessStartOptions,
  readHolderProcessStart,
} from '../../commands/holder-process-start.ts';

export const START_QUERY_FAILED = 'the OS process-start query failed or is unavailable';

export function readRegisteredProcessStart(
  pid: number,
  options: HolderProcessStartOptions = {},
): number | null {
  return registeredStartMs(readHolderProcessStart(pid, options));
}

interface RegisteredBrain {
  readonly alias: string;
  readonly root: string | null;
  readonly lockDir?: string;
}

export interface HostProcessRegistry {
  add(pid: number, kind: HostProcessKind, brain?: RegisteredBrain): void;
  remove(pid: number): void;
}

export type Adoption = 'settled' | 'unsettled';

export interface BrainServerRegistry extends HostProcessRegistry {
  adopt(pid: number): Adoption;
}

export function createHostProcessRegistry(
  paths: Pick<BackgroundHostPaths, 'home' | 'runDir'>,
  log: (message: string) => void,
  readStart: (
    pid: number,
    options: HolderProcessStartOptions,
  ) => number | null = readRegisteredProcessStart,
): BrainServerRegistry {
  return {
    add(pid, kind, brain) {
      const failures: string[] = [];
      const osStartedAt = readStart(pid, {
        onNativeFailure: (failure) => failures.push(failure.reason),
      });
      if (osStartedAt === null)
        log(
          `${kind} pid ${pid} was registered without a start time, so it cannot be ended as a leftover: ${START_QUERY_FAILED}${failures.length > 0 ? ` (${failures.join('; ')})` : ''}`,
        );
      try {
        registerHostProcess(paths, {
          pid,
          kind,
          ...(brain === undefined
            ? {}
            : {
                project: brain.alias,
                projectRoot: brain.root,
                ...(brain.lockDir === undefined ? {} : { lockDir: brain.lockDir }),
              }),
          hostPid: process.pid,
          osStartedAt,
          startedAt: new Date().toISOString(),
        });
      } catch (error) {
        log(
          `process ${pid} could not be registered: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
    remove(pid) {
      try {
        unregisterHostProcess(paths, pid);
      } catch {}
    },
    adopt(pid) {
      const unsettled = (reason: string): Adoption => {
        log(`process ${pid} could not be recorded as run by this background process: ${reason}`);
        return 'unsettled';
      };
      const scan = scanRegisteredProcesses(paths);
      const entry = scan.entries.find((registered) => registered.pid === pid);
      if (entry === undefined)
        return scan.issues.length === 0 ? 'settled' : unsettled(scan.issues.join('; '));
      if (entry.hostPid === process.pid) return 'settled';
      try {
        registerHostProcess(paths, { ...entry, hostPid: process.pid });
        return 'settled';
      } catch (error) {
        return unsettled(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function recordLeftRegistered(
  paths: Pick<BackgroundHostPaths, 'home' | 'runDir'>,
  left: readonly {
    readonly entry: RegisteredProcess;
    readonly reason: string;
    readonly endManually: boolean;
    readonly wait?: HoldWait;
  }[],
  by: number,
  log: (message: string) => void,
): void {
  for (const { entry, reason, endManually, wait } of left) {
    log(`${entry.kind} pid ${entry.pid} was not ended: ${reason}`);
    try {
      registerHostProcess(paths, {
        ...entry,
        held: { by, reason, endManually, ...(wait === undefined ? {} : { wait }) },
      });
    } catch (error) {
      log(
        `${entry.kind} pid ${entry.pid} was not recorded as held: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
