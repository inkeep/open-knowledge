import { closeSync, constants, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CONTROL_ERROR_CODES,
  ControlError,
  type ControlErrorCode,
  GATEWAY_OWNER_FAILURES,
} from '../control/control.ts';
import type { BackgroundHostPaths } from '../paths.ts';
import type { UnansweredHostOutcome } from './unanswered-host.ts';

const CONTROL_CAUSES = CONTROL_ERROR_CODES.map(
  (code): `control-${ControlErrorCode}` => `control-${code}`,
);
const SHUTDOWN_CAUSES = [
  'timeout',
  'owner-unverified',
  'owner-too-new',
  'unexpected',
  ...CONTROL_CAUSES,
] as const;
const OWNER_CAUSES = [...GATEWAY_OWNER_FAILURES, 'owner-unverified'] as const;

export type HostShutdownCause = (typeof SHUTDOWN_CAUSES)[number];
export type HostShutdownReason = 'recovery-held' | 'incomplete';

export function hostShutdownCause(error: unknown): HostShutdownCause {
  if (!(error instanceof ControlError)) return 'unexpected';
  const code = CONTROL_ERROR_CODES.find((code) => code === error.code);
  return code === undefined ? 'unexpected' : `control-${code}`;
}

export type HostSafetyDiagnostic = {
  readonly observer: 'app' | 'cli' | 'tray' | 'menu-bar';
  readonly pid: number;
} & (
  | {
      readonly state: 'unverified';
      readonly phase: 'owner-verification';
      readonly cause: (typeof OWNER_CAUSES)[number];
    }
  | {
      readonly state: 'shutdown-unconfirmed';
      readonly phase: 'version-replacement' | 'recovery-reattach';
      readonly reason: HostShutdownReason;
      readonly cause: HostShutdownCause;
    }
  | {
      readonly state: 'unanswered';
      readonly phase: 'unanswered-end';
      readonly cause: 'control-unanswered';
      readonly outcome: UnansweredHostOutcome;
    }
);

const CAUSES = new Set<string>([...OWNER_CAUSES, ...SHUTDOWN_CAUSES]);

export function writeHostSafetyDiagnostic(
  paths: Pick<BackgroundHostPaths, 'logPath'>,
  diagnostic: HostSafetyDiagnostic,
): boolean {
  try {
    mkdirSync(dirname(paths.logPath), { recursive: true, mode: 0o700 });
    const fd = openSync(
      paths.logPath,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(
        fd,
        `${JSON.stringify({
          level: 40,
          time: new Date().toISOString(),
          name: 'background-host',
          event: 'background-host-safety',
          observer: diagnostic.observer,
          pid: diagnostic.pid,
          state: diagnostic.state,
          phase: diagnostic.phase,
          cause: CAUSES.has(diagnostic.cause) ? diagnostic.cause : 'unexpected',
          ...(diagnostic.state === 'shutdown-unconfirmed' ? { reason: diagnostic.reason } : {}),
          ...(diagnostic.state === 'unanswered' ? { outcome: diagnostic.outcome } : {}),
        })}\n`,
      );
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}
