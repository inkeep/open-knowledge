import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  type ArrivalMark,
  ArrivalMarkSchema,
  createPublicApiClient,
  type PublicApiClient,
  readArrivals,
} from '@inkeep/openknowledge-core/public-api';
import {
  CONTROL_MAX_FRAME_BYTES,
  controlEventBytes,
  type NotificationsTopicEvent,
} from '@inkeep/openknowledge-core/server';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import { z } from 'zod';
import { type HostFrontDoor, hostLogLine } from '../auth/host-auth.ts';
import { failureCode } from '../endpoint/failure-code.ts';
import { refusesToken } from '../endpoint/forward.ts';
import {
  NOTIFICATION_POLL_IDLE,
  type NotificationPollEvent,
  type NotificationPollState,
  stepNotificationPoll,
} from './poll-state.ts';

export const NOTIFICATION_ROUND_MIN_MS = 30_000;
export const NOTIFICATION_ROUND_MAX_MS = 60_000;

const UNREAD_COUNT_REQUEST = { unread: true, limit: 0, includeTotalCount: true } as const;

type Notification = NotificationsTopicEvent['items'][number];

type Marks = Readonly<Record<string, Readonly<Record<string, ArrivalMark>>>>;

const PositionsFileSchema = z.object({
  positions: z.record(z.string(), z.record(z.string(), z.unknown())),
});

export type NotificationPollAccount = Pick<
  HostFrontDoor,
  'apiToken' | 'rejectToken' | 'signedInAccount' | 'onAccountChange'
>;

export interface NotificationPollOptions {
  readonly origin: string;
  readonly account: NotificationPollAccount;
  readonly positionsPath: string;
  readonly publish: (event: NotificationsTopicEvent) => number;
  readonly log: (message: string) => void;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly random?: () => number;
}

export interface NotificationPoll {
  subscribed(connectionId: number): void;
  unsubscribed(connectionId: number): void;
  close(): Promise<void>;
}

export function serverTimeOf(date: string | null): string | null {
  const at = date === null ? Number.NaN : Date.parse(date);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

function notificationMessages(
  round: Omit<NotificationsTopicEvent, 'items'>,
  items: readonly Notification[],
): NotificationsTopicEvent[] {
  const emptyBytes = controlEventBytes('notifications', { ...round, items: [] });
  const messages: NotificationsTopicEvent[] = [];
  let carried: Notification[] = [];
  let bytes = emptyBytes;
  for (const item of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item));
    if (carried.length > 0 && bytes + 1 + itemBytes > CONTROL_MAX_FRAME_BYTES) {
      messages.push({ ...round, items: carried });
      carried = [];
      bytes = emptyBytes;
    }
    bytes += (carried.length > 0 ? 1 : 0) + itemBytes;
    carried.push(item);
  }
  messages.push({ ...round, items: carried });
  return messages;
}

function readableMarks(stored: Readonly<Record<string, Readonly<Record<string, unknown>>>>): Marks {
  return Object.fromEntries(
    Object.entries(stored).map(([origin, accounts]) => [
      origin,
      Object.fromEntries(
        Object.entries(accounts).flatMap(([accountId, position]) => {
          const mark = ArrivalMarkSchema.safeParse(position);
          return mark.success ? [[accountId, mark.data]] : [];
        }),
      ),
    ]),
  );
}

function readMarks(path: string, log: (message: string) => void): Marks {
  let reason: string;
  try {
    const stored = PositionsFileSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (stored.success) return readableMarks(stored.data.positions);
    reason = 'unexpected-shape';
  } catch (error) {
    reason = failureCode(error);
    if (reason === 'ENOENT') return {};
  }
  log(`notification positions unreadable (${reason}); each account's next round starts from now`);
  return {};
}

function sameMark(stored: ArrivalMark | undefined, mark: ArrivalMark): boolean {
  return stored !== undefined && JSON.stringify(stored) === JSON.stringify(mark);
}

async function unreadTotal(client: PublicApiClient): Promise<number> {
  const { totalCount } = await client.me.notifications.list(UNREAD_COUNT_REQUEST);
  if (totalCount === undefined)
    throw new Error('the unread count read answered without totalCount');
  return totalCount;
}

export function startNotificationPoll(options: NotificationPollOptions): NotificationPoll {
  const { origin, account } = options;
  const setTimer =
    options.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms).unref());
  const clearTimer =
    options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
  const random = options.random ?? Math.random;
  const subscribers = new Set<number>();
  let loop: NotificationPollState = NOTIFICATION_POLL_IDLE;
  let timer: unknown;
  let inFlight: { readonly done: Promise<void>; readonly controller: AbortController } | undefined;
  let owed = false;
  let accountEpoch = 0;
  let lastPublished: { readonly key: string; readonly unread: number } | undefined;
  let marks: Marks | undefined;
  const stopAccountChanges = account.onAccountChange(() => {
    accountEpoch += 1;
  });

  const storedMarks = () => {
    marks ??= readMarks(options.positionsPath, options.log);
    return marks;
  };

  const storeMark = (accountId: string, mark: ArrivalMark) => {
    const all = storedMarks();
    if (sameMark(all[origin]?.[accountId], mark)) return;
    marks = { ...all, [origin]: { ...all[origin], [accountId]: mark } };
    mkdirSync(dirname(options.positionsPath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(options.positionsPath, `${JSON.stringify({ positions: marks })}\n`, {
      mode: 0o600,
    });
  };

  const runRound = async (signal: AbortSignal): Promise<void> => {
    const epoch = accountEpoch;
    const current = () => !signal.aborted && epoch === accountEpoch;
    const signedIn = await account.signedInAccount(origin);
    if (signedIn.status !== 'signed-in' || !current()) return;
    const token = await account.apiToken(origin, { interactive: false, signal });
    if (token.kind !== 'token' || !current()) return;
    const signedInNow = await account.signedInAccount(origin);
    if (
      signedInNow.status !== 'signed-in' ||
      signedInNow.accountId !== signedIn.accountId ||
      !current()
    )
      return;
    const accessToken = token.token.accessToken;
    let serverTime: string | null = null;
    const client = createPublicApiClient({
      connection: { connectionType: 'desktop' },
      origin,
      validation: 'except-outputs',
      token: () => accessToken,
      fetch: async (url, init) => {
        const answer = await globalThis.fetch(String(url), {
          ...init,
          signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal,
        });
        if (refusesToken(answer.status, answer.headers.get('www-authenticate')))
          account.rejectToken(origin, accessToken);
        serverTime = serverTimeOf(answer.headers.get('date'));
        return answer;
      },
    });
    const { accountId } = signedIn;
    const { items, mark } = await readArrivals(
      (request) => client.me.notifications.list(request),
      storedMarks()[origin]?.[accountId],
    );
    const unread = await unreadTotal(client);
    if (!current() || loop.kind === 'closed') return;
    const key = JSON.stringify([origin, accountId]);
    const changed = lastPublished?.key !== key || lastPublished.unread !== unread;
    if (items.length === 0 && !changed && !owed) return;
    const reached = notificationMessages(
      { kind: 'update', cloudOrigin: origin, accountId, serverTime, unread },
      items,
    ).map((message) => options.publish(message));
    if (Math.min(...reached) === 0) return;
    owed = false;
    lastPublished = { key, unread };
    storeMark(accountId, mark);
  };

  const startRound = () => {
    const controller = new AbortController();
    const done = runRound(controller.signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          options.log(`notification round failed (${failureCode(error)})`);
      })
      .finally(() => {
        inFlight = undefined;
        send({ kind: 'round-ended' });
      });
    inFlight = { done, controller };
  };

  const send = (event: NotificationPollEvent) => {
    const { step, next } = stepNotificationPoll(loop, event);
    if (step.kind === 'refuse')
      options.log(
        hostLogLine(
          'notifications',
          'warn',
          {
            event: 'background-host.notification-poll.refused',
            trigger: event.kind,
            state: loop.kind,
            refusal: step.refusal,
          },
          'notification poll refused an event',
        ),
      );
    loop = next;
    if (step.kind !== 'move') return;
    for (const effect of step.effects)
      switch (effect) {
        case 'cancel-timer':
          if (timer !== undefined) clearTimer(timer);
          timer = undefined;
          break;
        case 'arm':
          timer = setTimer(
            () => {
              timer = undefined;
              send({ kind: 'due' });
            },
            NOTIFICATION_ROUND_MIN_MS +
              Math.floor(random() * (NOTIFICATION_ROUND_MAX_MS - NOTIFICATION_ROUND_MIN_MS)),
          );
          break;
        case 'abort-round':
          inFlight?.controller.abort();
          break;
        case 'start-round':
          startRound();
          break;
        default: {
          const unhandled: never = effect;
          throw new Error(`unhandled notification poll effect: ${String(unhandled)}`);
        }
      }
  };

  return {
    subscribed(connectionId) {
      if (loop.kind === 'closed' || subscribers.has(connectionId)) return;
      subscribers.add(connectionId);
      owed = true;
      send({ kind: 'subscribed' });
    },
    unsubscribed(connectionId) {
      if (!subscribers.delete(connectionId) || subscribers.size > 0) return;
      send({ kind: 'emptied' });
    },
    async close() {
      send({ kind: 'closed' });
      stopAccountChanges();
      await inFlight?.done;
    },
  };
}
