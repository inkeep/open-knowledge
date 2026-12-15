import {
  type BackgroundHostStatus,
  backgroundStateOf,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { createMachineTransitionLog } from '@inkeep/openknowledge-core/machine-transition-log';
import { ControlError } from '@inkeep/openknowledge-core/server';
import type {
  FolderBindingManager,
  SyncedEntry,
  SyncedItem,
  SyncedLocation,
} from '@inkeep/openknowledge-daemon/bindings';
import { z } from 'zod';
import type { DesktopLogger } from '../desktop-logger.ts';
import { errnoCode } from '../errno-code.ts';
import {
  SYNCED_AGENT_TRANSITIONS,
  type SyncedAgentEvent,
  stepSyncedAgent,
  syncedAgentStateOf,
  syncedAgentStatusEvent,
} from './synced-agent-machine.ts';
import type { CloudWindowLookup } from './types.ts';

type SyncedItemRefusal =
  | 'not-cloud-window'
  | 'not-running'
  | 'not-bound'
  | 'not-in-folder'
  | 'folder-missing'
  | 'invalid-item'
  | 'disk'
  | 'busy'
  | 'error';

export type SyncedItemResolution =
  | {
      readonly kind: 'synced';
      readonly folder: string;
      readonly relPath: string;
      readonly entry: SyncedEntry;
    }
  | { readonly kind: 'refused'; readonly reason: SyncedItemRefusal };

interface BackgroundHostStatusSource {
  status(): BackgroundHostStatus;
  onStatus(listener: (status: BackgroundHostStatus) => void): () => void;
}

interface SyncedItemResolverDeps {
  readonly windows: CloudWindowLookup;
  readonly folderBindings: Pick<FolderBindingManager, 'syncedLocation'>;
  readonly backgroundHost: BackgroundHostStatusSource | null;
  readonly logger: Pick<DesktopLogger, 'info' | 'warn'>;
}

export interface SyncedItemResolver {
  resolve(senderId: number, item: SyncedItem): Promise<SyncedItemResolution>;
  locate(brainUrl: string, item: SyncedItem): Promise<SyncedItemResolution>;
  agentAnswers(): boolean;
  onAgentAnswersChange(listener: () => void): () => void;
  dispose(): void;
}

export type SchemaPerKind<Item extends { readonly kind: string }> = {
  readonly [Kind in Item['kind']]: z.ZodType<Extract<Item, { readonly kind: Kind }>>;
};

const SYNCED_LOCATION_SCHEMAS = {
  synced: z.object({
    kind: z.literal('synced'),
    folder: z.string(),
    relPath: z.string(),
    entry: z.enum(['file', 'folder']),
  }),
  'not-bound': z.object({ kind: z.literal('not-bound') }),
  'not-in-folder': z.object({ kind: z.literal('not-in-folder') }),
  'folder-missing': z.object({ kind: z.literal('folder-missing') }),
  'disk-error': z.object({ kind: z.literal('disk-error') }),
  'invalid-item': z.object({ kind: z.literal('invalid-item') }),
  unanswered: z.object({ kind: z.literal('unanswered'), reason: z.enum(['busy', 'error']) }),
} satisfies SchemaPerKind<SyncedLocation>;

const SyncedLocationSchema = z.union(Object.values(SYNCED_LOCATION_SCHEMAS));

function refused(reason: SyncedItemRefusal): SyncedItemResolution {
  return { kind: 'refused', reason };
}

function answerKindOf(answer: unknown): string {
  const kind =
    typeof answer === 'object' && answer !== null ? Reflect.get(answer, 'kind') : undefined;
  return typeof kind === 'string' ? kind : typeof answer;
}

const CONNECTION_ENDED = 'connection-ended';

export const SYNCED_LOCATION_ANSWER_WAIT_MS = 2_000;

export const SYNCED_AGENT_CONNECT_WAIT_MS = 10_000;

const ANSWER_WAIT_EXPIRED = Symbol('answer-wait-expired');

function withinAnswerWait<T>(query: Promise<T>): Promise<T | typeof ANSWER_WAIT_EXPIRED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<typeof ANSWER_WAIT_EXPIRED>((resolve) => {
    timer = setTimeout(() => resolve(ANSWER_WAIT_EXPIRED), SYNCED_LOCATION_ANSWER_WAIT_MS);
    timer.unref?.();
  });
  return Promise.race([query, expiry]).finally(() => clearTimeout(timer));
}

function failureFacts(error: unknown): {
  readonly code: string;
  readonly errCode?: string;
  readonly errName?: string;
} {
  if (error instanceof ControlError) return { code: error.code };
  const errCode = errnoCode(error);
  if (errCode !== undefined) return { code: CONNECTION_ENDED, errCode };
  return { code: 'error', errName: error instanceof Error ? error.name : typeof error };
}

function resolutionOf(location: SyncedLocation): SyncedItemResolution {
  switch (location.kind) {
    case 'synced':
      return {
        kind: 'synced',
        folder: location.folder,
        relPath: location.relPath,
        entry: location.entry,
      };
    case 'disk-error':
      return refused('disk');
    case 'unanswered':
      return refused(location.reason);
    case 'not-bound':
    case 'not-in-folder':
    case 'folder-missing':
    case 'invalid-item':
      return refused(location.kind);
  }
}

export function createSyncedItemResolver(deps: SyncedItemResolverDeps): SyncedItemResolver {
  let agent = syncedAgentStateOf(deps.backgroundHost?.status() ?? null);
  const answerListeners = new Set<() => void>();
  const transitions = createMachineTransitionLog({
    machine: 'cloud.synced-agent',
    transitions: SYNCED_AGENT_TRANSITIONS,
    logger: deps.logger,
  });
  const send = (event: SyncedAgentEvent): void => {
    const from = agent;
    const { step, next } = stepSyncedAgent(from, event);
    if (step.kind === 'refuse') transitions.refused(event.kind, from.kind, step.refusal);
    if (step.kind !== 'move') return;
    agent = next;
    transitions.moved(event.kind, from.kind, next.kind);
    for (const listener of answerListeners) listener();
  };
  const stopWatching =
    deps.backgroundHost?.onStatus((status) => send(syncedAgentStatusEvent(status))) ??
    (() => undefined);
  const agentAnswers = () => agent.kind === 'answering';

  const ask = async (
    brainUrl: string,
    item: SyncedItem,
    askedOn: number,
  ): Promise<SyncedItemResolution> => {
    let answer: unknown;
    try {
      answer = await withinAnswerWait(deps.folderBindings.syncedLocation(brainUrl, item));
    } catch (error) {
      const facts = failureFacts(error);
      const { code } = facts;
      deps.logger.warn(facts, 'synced item query failed');
      if (code === 'unsupported') {
        if (agent.kind !== 'no-host' && agent.connection === askedOn)
          send({ kind: 'query-unsupported' });
        return refused('not-running');
      }
      if (code === CONNECTION_ENDED || !agentAnswers()) return refused('not-running');
      return refused(code === 'busy' ? 'busy' : 'error');
    }
    if (answer === ANSWER_WAIT_EXPIRED) {
      deps.logger.warn(
        { code: 'answer-wait-expired', waitMs: SYNCED_LOCATION_ANSWER_WAIT_MS },
        'synced item query failed',
      );
      return refused(agentAnswers() ? 'busy' : 'not-running');
    }
    const parsed = SyncedLocationSchema.safeParse(answer);
    if (!parsed.success) {
      deps.logger.warn({ answerKind: answerKindOf(answer) }, 'synced item answer unreadable');
      return refused('error');
    }
    return resolutionOf(parsed.data);
  };

  const askIfAnswering = async (
    brainUrl: string,
    item: SyncedItem,
  ): Promise<SyncedItemResolution> =>
    agent.kind === 'answering' ? ask(brainUrl, item, agent.connection) : refused('not-running');

  const connecting = () =>
    agent.kind === 'host-down' && backgroundStateOf(agent.status) === 'starting';

  const connected = (): Promise<void> =>
    new Promise((settle) => {
      const timer = setTimeout(() => {
        deps.logger.warn(
          { code: 'connect-wait-expired', waitMs: SYNCED_AGENT_CONNECT_WAIT_MS },
          'synced item query failed',
        );
        done();
      }, SYNCED_AGENT_CONNECT_WAIT_MS);
      timer.unref?.();
      const check = () => {
        if (!connecting()) done();
      };
      answerListeners.add(check);
      function done() {
        clearTimeout(timer);
        answerListeners.delete(check);
        settle();
      }
    });

  return {
    async resolve(senderId, item) {
      const spec = deps.windows.cloudWindowSpec(senderId);
      if (spec === null) return refused('not-cloud-window');
      return askIfAnswering(spec.projectUrl, item);
    },
    async locate(brainUrl, item) {
      if (connecting()) await connected();
      return askIfAnswering(brainUrl, item);
    },
    agentAnswers,
    onAgentAnswersChange(listener) {
      answerListeners.add(listener);
      return () => {
        answerListeners.delete(listener);
      };
    },
    dispose() {
      stopWatching();
      answerListeners.clear();
    },
  };
}
