import type { CloudSnapshot, RemoteBrains } from '../../mcp/brain/federated-brains.ts';
import { type CloudReachCheck, hostLogLine } from '../auth/host-auth.ts';
import {
  type CloudAccountStatus,
  type CloudMenuEvent,
  type CloudMenuSnapshot,
  cloudMenuView,
  startCloudMenu,
  stepCloudMenu,
} from './menu-state.ts';

interface CloudMenuAccountSource {
  origin(): string;
  status(origin: string): Promise<CloudAccountStatus>;
  reachable(origin: string): Promise<CloudReachCheck>;
  onChange(listener: () => void): void;
}

export interface CloudMenuOptions {
  readonly brains: Pick<RemoteBrains, 'list' | 'snapshot'>;
  readonly account?: CloudMenuAccountSource;
  readonly changed: () => void;
  readonly log: (message: string) => void;
  readonly now?: () => number;
}

interface CloudMenuRequest {
  readonly menuOpen: boolean;
}

export interface CloudMenu {
  snapshot(request: CloudMenuRequest): CloudMenuSnapshot | undefined;
}

const viewKey = (snapshot: CloudSnapshot | undefined) =>
  JSON.stringify([snapshot?.reach, snapshot?.origin, snapshot?.brains]);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createCloudMenu(options: CloudMenuOptions): CloudMenu {
  const { brains, account, changed, log } = options;
  const now = options.now ?? Date.now;
  let state = startCloudMenu(account !== undefined);

  const relist = () => {
    const before = brains.snapshot?.();
    void brains
      .list({ signIn: 'never' })
      .finally(() => {
        const listed = brains.snapshot?.();
        if (viewKey(listed) === viewKey(before)) return;
        log(
          `cloud project list changed: ${before?.reach ?? 'unknown'} -> ${listed?.reach ?? 'unknown'}, ${listed?.brains.length ?? 0} project(s)`,
        );
        changed();
      })
      .catch((error: unknown) => log(`cloud project list refresh failed: ${message(error)}`));
  };

  const listedSignedOut = () => brains.snapshot?.()?.reach === 'signed-out';

  const send = (event: CloudMenuEvent): void => {
    const before = state;
    const { step, next, effects } = stepCloudMenu(before, event);
    if (step.kind === 'refuse')
      log(
        hostLogLine(
          'cloud-menu',
          'warn',
          {
            event: 'background-host.cloud-menu.refused',
            trigger: event.kind,
            state: before.kind,
            refusal: step.refusal,
            ...('message' in event ? { cause: event.message } : {}),
          },
          'cloud menu refused an event',
        ),
      );
    state = next;
    for (const effect of effects)
      switch (effect.kind) {
        case 'read-account':
          if (account === undefined)
            throw new Error('the cloud menu read an account it was not given');
          void Promise.resolve()
            .then(() => account.status(account.origin()))
            .then(
              (status) =>
                send({
                  kind: 'account-read',
                  now: now(),
                  status,
                  listedSignedOut: listedSignedOut(),
                }),
              (error: unknown) =>
                send({ kind: 'account-unreadable', now: now(), message: message(error) }),
            );
          break;
        case 'check-reach': {
          if (account === undefined)
            throw new Error('the cloud menu checked reach for an account it was not given');
          const { check } = effect;
          void Promise.resolve()
            .then(() => account.reachable(account.origin()))
            .then(
              (reach) => send({ kind: 'reach-checked', check, reach }),
              (error: unknown) =>
                send({ kind: 'reach-check-failed', check, message: message(error) }),
            );
          break;
        }
        case 'relist':
          relist();
          break;
        case 'push':
          changed();
          break;
        case 'log':
          log(effect.message);
          break;
        default: {
          const unhandled: never = effect;
          throw new Error(`unhandled cloud menu effect: ${JSON.stringify(unhandled)}`);
        }
      }
  };

  account?.onChange(() => send({ kind: 'account-changed', now: now() }));

  return {
    snapshot({ menuOpen }) {
      const listed = brains.snapshot?.();
      if (menuOpen) send({ kind: 'opened', now: now(), listed });
      return cloudMenuView(state, listed);
    },
  };
}
