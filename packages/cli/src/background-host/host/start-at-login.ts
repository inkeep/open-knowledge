import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DESKTOP_PRODUCTS, resolveDesktopProductName } from '@inkeep/openknowledge-core';
import {
  START_AT_LOGIN_SYSTEM_STATES,
  type StartAtLoginChoice,
  type StartAtLoginSystem,
} from '@inkeep/openknowledge-core/local-api';
import {
  type BackgroundHostPaths,
  type LinuxAutostartTarget,
  linuxAutostartRegistered,
  readStartAtLoginChoice,
  sandboxedTestStateRoot,
  startAtLoginDiagnosticLabel,
  writeLinuxAutostart,
  writeStartAtLoginChoice,
} from '@inkeep/openknowledge-core/server';
import type {
  LocalEndpointStartAtLogin,
  LocalEndpointStartAtLoginChange,
} from '../endpoint/local-endpoint.ts';
import { packagedAppRoot } from './launch.ts';

export const TEST_LOGIN_ITEM_TOOL_ENV = 'OK_TEST_LOGIN_ITEM_TOOL';

export const LOGIN_PROGRAM_WAIT_MS = 20_000;

export const START_AT_LOGIN_CUT_MS = 1_000;

export const START_AT_LOGIN_WINDOWS_ARGUMENT = '--start-at-login';

type OnMode = Exclude<StartAtLoginChoice, 'off'>;

export type SystemChange =
  | { readonly outcome: 'answered'; readonly system: StartAtLoginSystem; readonly starts?: OnMode }
  | { readonly outcome: 'refused'; readonly system: StartAtLoginSystem; readonly cause: string }
  | { readonly outcome: 'unanswered'; readonly cause: string };

export type ChosenReading =
  | { readonly outcome: 'meets'; readonly system: StartAtLoginSystem }
  | { readonly outcome: 'differs'; readonly system: StartAtLoginSystem }
  | { readonly outcome: 'unknown' };

export interface LoginRegistration {
  read(cut: AbortSignal): Promise<StartAtLoginSystem>;
  readAgainst(chosen: StartAtLoginChoice, cut: AbortSignal): Promise<ChosenReading>;
  change(chosen: StartAtLoginChoice, cut: AbortSignal): Promise<SystemChange>;
}

type StartAtLoginChange = LocalEndpointStartAtLoginChange;

export interface StartAtLoginOperation extends LocalEndpointStartAtLogin {
  iconChange<T>(write: () => Promise<T>, iconOn: () => boolean | undefined): Promise<T>;
  iconTurnedOff(): Promise<void>;
  settledWithin(waitMs: number): Promise<void>;
}

type StartAtLoginLog = (fields: { readonly [field: string]: unknown }, message: string) => void;

function systemState(value: unknown): StartAtLoginSystem {
  return START_AT_LOGIN_SYSTEM_STATES.find((state) => state === value) ?? 'unknown';
}

function meets(chosen: StartAtLoginChoice, system: StartAtLoginSystem): boolean {
  if (chosen === 'off') return system === 'not_registered';
  return system === 'registered' || system === 'needs_approval';
}

function judged(chosen: StartAtLoginChoice, system: StartAtLoginSystem): ChosenReading {
  if (system === 'unknown') return { outcome: 'unknown' };
  return { outcome: meets(chosen, system) ? 'meets' : 'differs', system };
}

function onMode(value: unknown): OnMode | undefined {
  return value === 'background' || value === 'app' ? value : undefined;
}

const programAnswer = (stdout: string) => {
  const line = stdout.trim().split(/\r?\n/).at(-1);
  if (line === undefined || line === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || !('system' in parsed)) return undefined;
    const answer = parsed as {
      readonly system: unknown;
      readonly starts?: unknown;
      readonly error?: unknown;
    };
    const error = answer.error as { readonly description?: unknown } | undefined;
    const starts = onMode(answer.starts);
    return {
      system: systemState(answer.system),
      ...(starts === undefined ? {} : { starts }),
      ...(typeof error?.description === 'string' ? { error: error.description } : {}),
    };
  } catch {
    return undefined;
  }
};

interface ProgramRun {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

type LoginProgram = (args: readonly string[], cut: AbortSignal) => Promise<SystemChange>;

function runLoginProgram(run: ProgramRun, cut: AbortSignal): Promise<SystemChange> {
  cut.throwIfAborted();
  return new Promise((settle, fail) => {
    const child = execFile(
      run.file,
      [...run.args],
      { env: run.env, timeout: LOGIN_PROGRAM_WAIT_MS, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        cut.removeEventListener('abort', end);
        if (cut.aborted) return;
        const answer = programAnswer(stdout);
        if (error === null && answer !== undefined) {
          settle({
            outcome: 'answered',
            system: answer.system,
            ...(answer.starts === undefined ? {} : { starts: answer.starts }),
          });
          return;
        }
        const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        const exitCode = typeof failure?.code === 'number' ? failure.code : undefined;
        if (exitCode === 1 && answer !== undefined) {
          settle({
            outcome: 'refused',
            system: answer.system,
            cause:
              answer.error ?? `the system left it ${startAtLoginDiagnosticLabel(answer.system)}`,
          });
          return;
        }
        if (!failure?.killed && typeof failure?.code === 'string') {
          settle({
            outcome: 'refused',
            system: 'unknown',
            cause: `the program that changes it could not run (${failure.code})`,
          });
          return;
        }
        settle({
          outcome: 'unanswered',
          cause: failure?.killed
            ? `the program that changes it did not answer within ${LOGIN_PROGRAM_WAIT_MS / 1000} seconds`
            : `the program that changes it answered in a form that could not be read${stderr.trim() === '' ? '' : `: ${stderr.trim().split(/\r?\n/).at(-1)}`}`,
        });
      },
    );
    const end = () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        fail(cut.reason);
        return;
      }
      child.once('exit', () => fail(cut.reason));
      child.kill('SIGKILL');
    };
    cut.addEventListener('abort', end, { once: true });
  });
}

function systemRead(change: SystemChange): StartAtLoginSystem {
  return change.outcome === 'unanswered' ? 'unknown' : change.system;
}

function macLoginItemTool(run: LoginProgram): LoginRegistration {
  const read = async (cut: AbortSignal) => systemRead(await run(['status'], cut));
  return {
    read,
    readAgainst: async (chosen, cut) => judged(chosen, await read(cut)),
    change: async (chosen, cut) => {
      if (chosen === 'off') return run(['unregister'], cut);
      const current = await run(['status'], cut);
      if (current.outcome === 'answered' && meets(chosen, current.system)) return current;
      return run(['register'], cut);
    },
  };
}

function windowsAppExecutable(run: LoginProgram): LoginRegistration {
  const status = (cut: AbortSignal) => run([`${START_AT_LOGIN_WINDOWS_ARGUMENT}=status`], cut);
  return {
    read: async (cut) => systemRead(await status(cut)),
    readAgainst: async (chosen, cut) => {
      const answer = await status(cut);
      const system = systemRead(answer);
      if (chosen === 'off' || system !== 'registered') return judged(chosen, system);
      const starts = answer.outcome === 'answered' ? answer.starts : undefined;
      if (starts === undefined) return { outcome: 'unknown' };
      return { outcome: starts === chosen ? 'meets' : 'differs', system };
    },
    change: (chosen, cut) => run([`${START_AT_LOGIN_WINDOWS_ARGUMENT}=${chosen}`], cut),
  };
}

export function windowsAppExecutableForTests(program: ProgramRun): LoginRegistration {
  return windowsAppExecutable((args, cut) =>
    runLoginProgram({ ...program, args: [...program.args, ...args] }, cut),
  );
}

function linuxAutostart(target: LinuxAutostartTarget): LoginRegistration {
  const read = (): StartAtLoginSystem => {
    try {
      return linuxAutostartRegistered(target) ? 'registered' : 'not_registered';
    } catch {
      return 'unknown';
    }
  };
  return {
    read: async () => read(),
    readAgainst: async (chosen) => judged(chosen, read()),
    change: async (chosen) => {
      try {
        writeLinuxAutostart(target, chosen);
      } catch (error) {
        return {
          outcome: 'refused',
          system: read(),
          cause: `the login entry could not be written (${error instanceof Error ? error.message : String(error)})`,
        };
      }
      const system = read();
      return meets(chosen, system)
        ? { outcome: 'answered', system }
        : {
            outcome: 'refused',
            system,
            cause: `the login entry reads ${startAtLoginDiagnosticLabel(system)} after it was written`,
          };
    },
  };
}

export { linuxAutostart as linuxAutostartForTests };

export function loginRegistrationFor(options: {
  readonly cliEntry: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): LoginRegistration | null {
  const { env } = options;
  const platform = options.platform ?? process.platform;
  const standIn = env[TEST_LOGIN_ITEM_TOOL_ENV];
  if (standIn && sandboxedTestStateRoot(env) !== undefined)
    return macLoginItemTool((args, cut) =>
      runLoginProgram({ file: process.execPath, args: [standIn, ...args], env }, cut),
    );
  const root = packagedAppRoot(options.cliEntry);
  if (root === null) return null;
  if (platform === 'darwin') {
    const tool = join(dirname(root), 'MacOS', 'login-item');
    return existsSync(tool)
      ? macLoginItemTool((args, cut) => runLoginProgram({ file: tool, args, env }, cut))
      : null;
  }
  if (process.versions.electron === undefined) return null;
  if (platform === 'win32') {
    const { ELECTRON_RUN_AS_NODE: _asNode, ...appEnv } = env;
    return windowsAppExecutable((args, cut) =>
      runLoginProgram({ file: process.execPath, args, env: appEnv }, cut),
    );
  }
  if (platform !== 'linux') return null;
  const product = DESKTOP_PRODUCTS[resolveDesktopProductName(env)];
  return linuxAutostart({
    executable: process.execPath,
    productName: product.productName,
    linuxExecutableName: product.linuxExecutableName,
    env,
  });
}

function refusedText(cause: string): string {
  return `The system did not change Start at login: ${cause.replace(/\.$/, '')}.`;
}

function unknownText(cause: string): string {
  return `It is not known whether Start at login changed: ${cause.replace(/\.$/, '')}. Read it again to see what the system has.`;
}

type SettledChange =
  | { readonly kind: 'changed'; readonly system: StartAtLoginSystem }
  | { readonly kind: 'refused'; readonly system: StartAtLoginSystem; readonly cause: string }
  | { readonly kind: 'unknown'; readonly cause: string };

export function createStartAtLoginOperation(deps: {
  readonly paths: Pick<BackgroundHostPaths, 'dataDir'>;
  readonly registration: LoginRegistration;
  readonly iconOn: () => Promise<boolean | undefined>;
  readonly changed: () => void;
  readonly record: StartAtLoginLog;
}): StartAtLoginOperation {
  const stopping = new AbortController();
  const cut = stopping.signal;
  let queue: Promise<unknown> = Promise.resolve();
  let taking = true;
  let running:
    | {
        readonly chosen: StartAtLoginChoice;
        readonly previous: StartAtLoginChoice;
        readonly kept: StartAtLoginChoice;
      }
    | undefined;
  const oneAtATime = <T>(step: () => Promise<T>): Promise<T> => {
    if (!taking)
      return Promise.reject(new DOMException('This operation was aborted', 'AbortError'));
    const run = queue.then(() => {
      cut.throwIfAborted();
      return step();
    });
    queue = run.catch(() => undefined);
    return run;
  };
  const noticeUnlessCut = () => {
    if (!cut.aborted) deps.changed();
  };

  const settle = async (
    chosen: StartAtLoginChoice,
    change: SystemChange,
  ): Promise<SettledChange> => {
    switch (change.outcome) {
      case 'answered':
        return { kind: 'changed', system: change.system };
      case 'refused':
        return { kind: 'refused', system: change.system, cause: change.cause };
      case 'unanswered': {
        cut.throwIfAborted();
        const reading = await deps.registration.readAgainst(chosen, cut);
        switch (reading.outcome) {
          case 'unknown':
            return { kind: 'unknown', cause: change.cause };
          case 'meets':
            return { kind: 'changed', system: reading.system };
          case 'differs':
            return {
              kind: 'refused',
              system: reading.system,
              cause: `${change.cause}, and a read after it found it ${startAtLoginDiagnosticLabel(reading.system)}`,
            };
          default:
            return reading satisfies never;
        }
      }
      default:
        return change satisfies never;
    }
  };

  const apply = async (
    chosen: StartAtLoginChoice,
    previous: StartAtLoginChoice,
    kept: StartAtLoginChoice,
  ): Promise<SettledChange> => {
    cut.throwIfAborted();
    writeStartAtLoginChoice(deps.paths, chosen);
    const attempt = { chosen, previous, kept };
    running = attempt;
    let settled: SettledChange;
    try {
      settled = await settle(chosen, await deps.registration.change(chosen, cut));
      cut.throwIfAborted();
    } finally {
      if (running === attempt) running = undefined;
    }
    deps.record(
      {
        event: 'background-host.start-at-login.changed',
        chosen,
        previous,
        system: settled.kind === 'unknown' ? 'unknown' : settled.system,
        outcome: settled.kind,
        ...(settled.kind === 'changed' ? {} : { cause: settled.cause }),
      },
      settled.kind === 'changed'
        ? 'the system answered a change to Start at login'
        : settled.kind === 'refused'
          ? 'the system did not change Start at login'
          : 'it is not known whether the system changed Start at login',
    );
    return settled;
  };

  const offWithTheIcon = async () => {
    if (readStartAtLoginChoice(deps.paths) !== 'background') return;
    try {
      await apply('off', 'background', 'off');
    } finally {
      noticeUnlessCut();
    }
  };

  oneAtATime(async () => {
    if (readStartAtLoginChoice(deps.paths) !== 'background') return;
    if ((await deps.iconOn()) !== false) return;
    await offWithTheIcon();
  }).catch((err: unknown) => {
    if (!cut.aborted)
      deps.record(
        { event: 'background-host.start-at-login.icon-off-failed', err },
        'Start at login could not be set to Off for the icon setting that is off',
      );
  });

  return {
    read: () =>
      oneAtATime(async () => ({
        chosen: readStartAtLoginChoice(deps.paths),
        system: await deps.registration.read(cut),
      })),
    change: (chosen) =>
      oneAtATime(async (): Promise<StartAtLoginChange> => {
        if (chosen === 'background' && (await deps.iconOn()) !== true)
          return {
            kind: 'refused',
            reason: 'icon_off',
            message:
              'Start at login was not changed: it can start only the icon while the icon setting is on. Turn the icon on first.',
          };
        const previous = readStartAtLoginChoice(deps.paths);
        try {
          const settled = await apply(chosen, previous, previous);
          if (settled.kind === 'changed')
            return { kind: 'changed', answer: { chosen, system: settled.system } };
          writeStartAtLoginChoice(deps.paths, previous);
          return settled.kind === 'refused'
            ? { kind: 'refused', reason: 'system_refused', message: refusedText(settled.cause) }
            : { kind: 'unconfirmed', message: unknownText(settled.cause) };
        } finally {
          noticeUnlessCut();
        }
      }),
    iconChange: (write, iconOn) =>
      oneAtATime(async () => {
        const written = await write();
        if (iconOn() === false) await offWithTheIcon();
        return written;
      }),
    iconTurnedOff: () => oneAtATime(offWithTheIcon),
    settledWithin: async (waitMs) => {
      taking = false;
      if (running !== undefined)
        deps.record(
          { event: 'background-host.start-at-login.stop-waits', chosen: running.chosen, waitMs },
          'the stop waits for a change to Start at login',
        );
      const deadline = performance.now() + waitMs;
      const idleBy = (until: number) => {
        const idle = queue.then(() => true);
        return new Promise<boolean>((resolve) => {
          const waited = setTimeout(() => resolve(false), Math.max(until - performance.now(), 0));
          void idle.then(() => {
            clearTimeout(waited);
            resolve(true);
          });
        });
      };
      if (waitMs > START_AT_LOGIN_CUT_MS && (await idleBy(deadline - START_AT_LOGIN_CUT_MS))) {
        stopping.abort();
        return;
      }
      const stopped = running;
      running = undefined;
      stopping.abort();
      if (!(await idleBy(deadline)))
        deps.record(
          {
            event: 'background-host.start-at-login.left-unfinished',
            ...(stopped === undefined ? {} : { chosen: stopped.chosen }),
          },
          'the stop left a Start at login step unfinished after it stopped waiting',
        );
      if (stopped === undefined) return;
      writeStartAtLoginChoice(deps.paths, stopped.kept);
      deps.record(
        {
          event: 'background-host.start-at-login.changed',
          chosen: stopped.chosen,
          previous: stopped.previous,
          system: 'unknown',
          outcome: 'unknown',
          cause: 'the background process stopped before the system answered',
        },
        'it is not known whether the system changed Start at login',
      );
    },
  };
}
