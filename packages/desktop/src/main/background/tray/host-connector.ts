import type { HostStopReason, LaunchLimitCause } from '@inkeep/openknowledge-core/server';

export type TrayLaunchTrigger = 'login' | 'app' | 'menu' | 'user';
type TrayUnavailableCause =
  | 'not-running'
  | 'launch-refused'
  | 'start-timeout'
  | 'newer-host'
  | 'unverified'
  | 'stopping';
export type TrayLaunchOutcome = 'launched' | 'refused' | 'newer-host' | 'unverified' | 'stopping';

const LAUNCH_CAUSE: Record<TrayLaunchOutcome, TrayUnavailableCause> = {
  launched: 'start-timeout',
  refused: 'launch-refused',
  'newer-host': 'newer-host',
  unverified: 'unverified',
  stopping: 'stopping',
};

type CloseAction = 'relaunch' | 'leave-to-app' | 'stay-down';

const STOP_ACTION: Record<HostStopReason, CloseAction> = {
  stop: 'stay-down',
  quit: 'stay-down',
  signal: 'relaunch',
  update: 'leave-to-app',
  'bundle-replaced': 'relaunch',
  replaced: 'relaunch',
  idle: 'relaunch',
};

export function parseHostStopReason(value: unknown): HostStopReason | null {
  return typeof value === 'string' && Object.hasOwn(STOP_ACTION, value)
    ? (value as HostStopReason)
    : null;
}

export function closeActionFor(reason: HostStopReason | undefined): CloseAction {
  return reason === undefined ? 'relaunch' : STOP_ACTION[reason];
}

export interface TrayHostConnectorDeps<Client> {
  readonly confirm: () => Promise<Client | null>;
  readonly launch: (trigger: TrayLaunchTrigger) => TrayLaunchOutcome;
  readonly launchEnded: () => void;
  readonly launchLimitCause: () => LaunchLimitCause;
  readonly resetLaunches: () => void;
  readonly adopt: (client: Client) => Promise<void>;
  readonly unavailable: (cause: TrayUnavailableCause) => void;
  readonly startWaitMs: number;
  readonly pollMs: number;
}

export interface TrayHostConnector {
  readonly connect: (trigger: TrayLaunchTrigger | null) => Promise<void>;
  readonly tryAgain: () => Promise<void>;
  readonly stoppedTrying: () => LaunchLimitCause | null;
  readonly holdRestarts: () => void;
  readonly stopping: (reason: HostStopReason) => void;
  readonly closed: () => Promise<void>;
}

export function createTrayHostConnector<Client>(
  deps: TrayHostConnectorDeps<Client>,
): TrayHostConnector {
  let connected = false;
  let stopping: HostStopReason | undefined;
  let pending: TrayLaunchTrigger | null = null;
  let attempt: Promise<void> | null = null;
  let launchLimit: LaunchLimitCause | null = null;
  let restartsHeld = false;
  let owed: TrayLaunchTrigger | null = null;

  const waitForStart = async (): Promise<Client | null> => {
    const deadline = Date.now() + deps.startWaitMs;
    let client: Client | null = null;
    while (!client && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, deps.pollMs));
      client = await deps.confirm();
    }
    return client;
  };

  const run = async (): Promise<void> => {
    for (;;) {
      let client = await deps.confirm();
      let cause: TrayUnavailableCause = 'not-running';
      const trigger = pending ?? owed;
      pending = null;
      if (!client && trigger !== null && !restartsHeld) {
        const outcome = deps.launch(trigger);
        launchLimit = outcome === 'refused' ? deps.launchLimitCause() : null;
        owed = outcome === 'launched' || outcome === 'refused' ? null : trigger;
        cause = LAUNCH_CAUSE[outcome];
      }
      if (cause === 'start-timeout') client ??= await waitForStart();
      if (client) {
        connected = true;
        launchLimit = null;
        pending = null;
        owed = null;
        try {
          await deps.adopt(client);
        } catch (error) {
          if (connected) throw error;
        }
        if (!connected && !restartsHeld) continue;
        return;
      }
      if (cause === 'start-timeout' && !restartsHeld) {
        deps.unavailable(cause);
        pending ??= 'menu';
      }
      if (pending === null) {
        deps.unavailable(cause);
        return;
      }
    }
  };

  const connect = (trigger: TrayLaunchTrigger | null): Promise<void> => {
    if (connected && stopping === undefined) return Promise.resolve();
    if (trigger !== null) pending ??= trigger;
    if (connected) return Promise.resolve();
    attempt ??= run().finally(() => {
      attempt = null;
    });
    return attempt;
  };

  return {
    connect,
    tryAgain: () => {
      deps.resetLaunches();
      launchLimit = null;
      return connect('user');
    },
    stoppedTrying: () => launchLimit,
    holdRestarts: () => {
      restartsHeld = true;
      owed = null;
    },
    stopping: (reason) => {
      stopping = reason;
    },
    closed: () => {
      const action = closeActionFor(stopping);
      if (stopping === undefined || stopping === 'signal') deps.launchEnded();
      connected = false;
      stopping = undefined;
      if (restartsHeld) {
        pending = null;
        return Promise.resolve();
      }
      if (action === 'leave-to-app') pending = null;
      return connect(action === 'relaunch' ? 'menu' : null);
    },
  };
}
