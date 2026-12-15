import { type ControlConnection, ICON_CLOSE_ASK } from '@inkeep/openknowledge-core/server';

export const ICON_SETTING = 'background.showIcon';

export const ICON_ANSWER_WAIT_MS = 20_000;

export const ICON_CLOSE_WAIT_MS = 5_000;

type IconLog = (fields: { readonly [field: string]: unknown }, message: string) => void;

export interface IconProgram {
  open(): void;
  answered(): Promise<boolean>;
  close(only?: ControlConnection): Promise<void>;
}

export interface IconSetting {
  start(): void;
  requesting(): (on: boolean | undefined) => void;
  changed(): void;
  otherBuild(program: ControlConnection): 'replacing' | 'kept';
  idle(): Promise<void>;
}

export function namesIconSetting(request: unknown): boolean {
  if (typeof request !== 'object' || request === null) return false;
  const { set, reset } = request as { readonly set?: unknown; readonly reset?: unknown };
  return (
    (typeof set === 'object' && set !== null && Object.hasOwn(set, ICON_SETTING)) ||
    (Array.isArray(reset) && reset.includes(ICON_SETTING))
  );
}

export function createIconSetting(deps: {
  readonly read: () => Promise<boolean | undefined>;
  readonly program: IconProgram;
  readonly record: IconLog;
  readonly turnedOff?: () => Promise<void>;
}): IconSetting {
  let seen: boolean | undefined;
  let otherBuildReplaced = false;
  let requests = 0;
  let requestsUnderWay = 0;
  let queue = Promise.resolve();

  const open = async () => {
    deps.program.open();
    if (!(await deps.program.answered()))
      deps.record(
        { event: 'background-host.icon.unanswered', waitMs: ICON_ANSWER_WAIT_MS },
        'the icon program did not answer after it was opened',
      );
  };

  const apply = async (on: boolean, by: 'request' | 'file') => {
    deps.record({ event: 'background-host.icon.apply', on, by }, 'applying the icon setting');
    if (!on) {
      if (by === 'file') await deps.turnedOff?.();
      return deps.program.close();
    }
    await open();
  };

  const readFile = (): (() => Promise<void>) => {
    if (requestsUnderWay > 0) return async () => undefined;
    const requestsBeforeRead = requests;
    return () => readSettled(requestsBeforeRead);
  };

  const readSettled = async (requestsBeforeRead: number) => {
    const stored = await deps.read();
    if (requests !== requestsBeforeRead) return;
    if (stored === undefined) {
      deps.record(
        { event: 'background-host.icon.unreadable' },
        'this computer’s settings could not be read, so the icon was left as it was',
      );
      return;
    }
    if (seen === undefined) {
      seen = stored;
      return;
    }
    if (stored === seen) return;
    seen = stored;
    await apply(stored, 'file');
  };

  const enqueue = (step: () => Promise<void>) => {
    queue = queue
      .then(step)
      .catch((err: unknown) =>
        deps.record(
          { event: 'background-host.icon.failed', err },
          'the icon setting could not be applied',
        ),
      );
  };

  return {
    start: () => enqueue(readFile()),
    requesting: () => {
      requests += 1;
      requestsUnderWay += 1;
      return (on) => {
        requestsUnderWay -= 1;
        if (on !== undefined)
          enqueue(() => {
            seen = on;
            return apply(on, 'request');
          });
        enqueue(readFile());
      };
    },
    changed: () => enqueue(readFile()),
    otherBuild: (program) => {
      const build = program.version ?? null;
      if (otherBuildReplaced) {
        deps.record(
          { event: 'background-host.icon.other-build-kept', build },
          'the icon program opened in place of another build’s greeted as another build too; it is kept',
        );
        return 'kept';
      }
      otherBuildReplaced = true;
      enqueue(async () => {
        deps.record(
          { event: 'background-host.icon.other-build', build },
          'an icon program of another build connected; closing it and opening this build’s',
        );
        await deps.program.close(program);
        if ((await deps.read()) === false) {
          deps.record(
            { event: 'background-host.icon.other-build-not-reopened' },
            'the icon was turned off meanwhile, so this build’s icon program was not opened',
          );
          return;
        }
        await open();
      });
      return 'replacing';
    },
    idle: () => queue,
  };
}

export function createIconProgram(deps: {
  readonly launch: () => void;
  readonly connections: () => readonly ControlConnection[];
  readonly holding: () => boolean;
  readonly record: IconLog;
}): IconProgram & {
  held(): void;
  closed(connection: ControlConnection): void;
} {
  const heldWaiters = new Set<() => void>();
  const closeWaiters = new Map<number, () => void>();
  const bounded = (ms: number, wait: (settle: () => void) => () => void) =>
    new Promise<'settled' | 'timed-out'>((settle) => {
      const timer = setTimeout(() => {
        stop();
        settle('timed-out');
      }, ms);
      timer.unref?.();
      const stop = wait(() => {
        clearTimeout(timer);
        stop();
        settle('settled');
      });
    });

  return {
    open: deps.launch,
    async answered() {
      if (deps.holding()) return true;
      await bounded(ICON_ANSWER_WAIT_MS, (settle) => {
        heldWaiters.add(settle);
        return () => heldWaiters.delete(settle);
      });
      return deps.holding();
    },
    async close(only) {
      const icons = deps
        .connections()
        .filter(
          (connection) =>
            connection.client === 'tray' && (only === undefined || connection === only),
        );
      const outcomes = await Promise.all(
        icons.map((icon) =>
          bounded(ICON_CLOSE_WAIT_MS, (settle) => {
            closeWaiters.set(icon.id, settle);
            void icon.ask(ICON_CLOSE_ASK, {});
            return () => closeWaiters.delete(icon.id);
          }),
        ),
      );
      const open = outcomes.filter((outcome) => outcome === 'timed-out').length;
      if (open > 0)
        deps.record(
          { event: 'background-host.icon.close-still-connected', open, waitMs: ICON_CLOSE_WAIT_MS },
          'the icon program was asked to close and its connection was still open',
        );
    },
    held: () => {
      for (const settle of heldWaiters) settle();
    },
    closed: (connection) => closeWaiters.get(connection.id)?.(),
  };
}
