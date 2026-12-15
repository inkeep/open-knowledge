import type { Hocuspocus } from '@hocuspocus/server';
import {
  AgentEffectEntrySchema,
  type MetricsAgentEffectsSuccess,
} from '@inkeep/openknowledge-core';
import {
  AGENT_READ_BUDGETS_MS,
  type LocalApiHandlerOutputs,
  localServerContract,
} from '@inkeep/openknowledge-core/local-api';
import { listPublicApiProcedures } from '@inkeep/openknowledge-core/public-api';
import { getOpenAPIMeta } from '@orpc/openapi';
import { type AnyProcedure, implement, type Router } from '@orpc/server';
import { Hono } from 'hono';
import { type EffectValue, effectChars } from './activity-log.ts';
import { type AgentPresenceBroadcaster, BROADCASTER_EVICTION_MS } from './agent-presence.ts';
import { isSystemDoc } from './cc1-broadcast.ts';
import { getIngressContext } from './ingress-policy.ts';
import { createLocalAgentsApi, type LocalAgentsApiDeps } from './local-server-api/agents.ts';
import {
  createLocalBrainOpenApi,
  type LocalBrainOpenApiDeps,
} from './local-server-api/brain-open.ts';
import { createLocalCommentsApi, type LocalCommentsApiDeps } from './local-server-api/comments.ts';
import {
  createLocalDocumentsApi,
  type LocalDocumentsApiDeps,
} from './local-server-api/documents.ts';
import {
  createLocalFolderSyncApi,
  type LocalFolderSyncApiDeps,
} from './local-server-api/folder-sync.ts';
import {
  incomingOf,
  type LocalServerContext,
  localAdmission,
} from './local-server-api/implementer.ts';
import { createLocalSkillsApi, type LocalSkillsApiDeps } from './local-server-api/skills.ts';
import { getLogger, type PinoLogger } from './logger.ts';
import { getMetrics } from './metrics.ts';
import {
  createPublicApiPolicyHandler,
  type PublicApiServedProcedures,
  publicApiRouteNotFound,
} from './public-api/handler.ts';
import { honoRouteLabel, type PublicApiHost } from './public-api/host.ts';
import {
  type LocalCallSemanticsOptions,
  localCallSemantics,
} from './public-api/local-call-semantics.ts';
import { createLocalApiDocs } from './public-api-docs.ts';
import { getWatcherDecisionRingSnapshot } from './watcher-decisions.ts';

export interface LocalServerApiOptions {
  readonly projectId: string;
  readonly log: PinoLogger;
  readonly hocuspocus: Pick<Hocuspocus, 'documents'>;
  readonly agentPresenceBroadcaster: Pick<AgentPresenceBroadcaster, 'getPresenceMap'> | undefined;
  readonly documents?: LocalDocumentsApiDeps;
  readonly comments?: LocalCommentsApiDeps;
  readonly folderSync?: LocalFolderSyncApiDeps;
  readonly projectOpen?: LocalBrainOpenApiDeps;
  readonly agents?: LocalAgentsApiDeps;
  readonly skills?: Partial<LocalSkillsApiDeps>;
  readonly storeBackedOperations?: ReadonlySet<string>;
  readonly semantics: Omit<LocalCallSemanticsOptions, 'previewWrites' | 'storeBackedOperations'>;
}

// oxlint-disable-next-line ok/no-hand-kept-operation-list -- local operations that preview their writes; no route metadata field declares this yet
export const PREVIEW_WRITES: ReadonlySet<string> = new Set([
  'local_clientLogs_submit',
  'local_agents_applyIntegrations',
  'local_agents_handOff',
]);
// oxlint-disable-next-line ok/no-hand-kept-operation-list -- local operations backed by the project store; no route metadata field declares this yet
export const STORE_BACKED_OPERATIONS: ReadonlySet<string> = new Set([
  'local_metrics_reconciliation_get',
  'local_metrics_agentPresence_get',
  'local_metrics_agentEffects_get',
  'local_metrics_watcherDecisions_get',
  'local_clientLogs_submit',
  'local_folderSync_get',
  'local_folderSync_switch',
  'local_brainOpen_retry',
  'local_agents_catalog_get',
  'local_agents_models_list',
  'local_agents_installed_get',
  'local_agents_applyIntegrations',
  'local_agents_handOff',
]);

const READ_BUDGETS_MS: Readonly<Record<string, number>> = AGENT_READ_BUDGETS_MS;

const EDITED_AT = AgentEffectEntrySchema.shape.editedAt;

interface RefusableProcedure {
  handler(handle: () => never): AnyProcedure;
}

function isRefusableProcedure(value: unknown): value is RefusableProcedure {
  return typeof value === 'object' && value !== null && 'handler' in value;
}

function refuseUnserved(
  contract: object,
  served: object,
  api: object,
  onUnserved: (operationId: string) => void,
): Router<LocalServerContext> {
  const router: Record<string, unknown> = {};
  for (const [key, node] of Object.entries(contract)) {
    const present: unknown = Reflect.get(served, key);
    const implementer: unknown = Reflect.get(api, key);
    if (!('~orpc' in node)) {
      router[key] = refuseUnserved(
        node,
        typeof present === 'object' && present !== null ? present : {},
        typeof implementer === 'object' && implementer !== null ? implementer : {},
        onUnserved,
      );
      continue;
    }
    if (present !== undefined) {
      router[key] = present;
      continue;
    }
    const operationId = getOpenAPIMeta(node as Parameters<typeof getOpenAPIMeta>[0])?.operationId;
    if (operationId === undefined) throw new Error(`Local procedure "${key}" has no operationId`);
    onUnserved(operationId);
    if (!isRefusableProcedure(implementer))
      throw new Error(`Local procedure "${operationId}" has no implementer`);
    router[key] = implementer.handler(() => {
      throw new Error(`Unserved local procedure "${operationId}" reached a handler`);
    });
  }
  return router as Router<LocalServerContext>;
}

export function createLocalServerApi(
  options: LocalServerApiOptions,
): PublicApiHost & PublicApiServedProcedures {
  const { log, hocuspocus, agentPresenceBroadcaster } = options;
  const storeBackedOperations = options.storeBackedOperations ?? STORE_BACKED_OPERATIONS;
  const semantics = localCallSemantics({
    ...options.semantics,
    previewWrites: PREVIEW_WRITES,
    storeBackedOperations,
  });
  const api = implement(localServerContract)
    .$context<LocalServerContext>()
    .use(localAdmission)
    .use(semantics);
  const machineSkills = options.skills && createLocalSkillsApi(options.skills, semantics);
  const served = {
    metrics: {
      reconciliation: { get: api.metrics.reconciliation.get.handler(() => ({ ...getMetrics() })) },
      agentPresence: {
        get: api.metrics.agentPresence.get.handler(() => {
          const now = Date.now();
          const presence: LocalApiHandlerOutputs['metrics']['agentPresence']['get']['presence'] =
            {};
          for (const [agentId, entry] of Object.entries(
            agentPresenceBroadcaster?.getPresenceMap() ?? {},
          ))
            if (now - entry.ts < BROADCASTER_EVICTION_MS) {
              const { ts, ...rest } = entry;
              presence[agentId] = { ...rest, lastSeenAt: new Date(ts).toISOString() };
            }
          return { presence };
        }),
      },
      agentEffects: {
        get: api.metrics.agentEffects.get.handler(() => {
          let failingDocName: string | undefined;
          try {
            const effects: MetricsAgentEffectsSuccess['effects'] = [];
            for (const [effectsDocName, document] of hocuspocus.documents) {
              if (isSystemDoc(effectsDocName)) continue;
              if (!document.share.has('agent-effects')) continue;
              failingDocName = effectsDocName;
              const effectsMap = document.getMap<EffectValue>('agent-effects');
              if (effectsMap.size === 0) continue;
              const dated = [...effectsMap.values()].flatMap((effect) => {
                if (typeof effect.timestamp !== 'number') return [];
                const date = new Date(effect.timestamp);
                if (Number.isNaN(date.getTime())) return [];
                const editedAt = date.toISOString();
                return EDITED_AT.safeParse(editedAt).success ? [{ effect, date, editedAt }] : [];
              });
              if (dated.length < effectsMap.size)
                log.warn(
                  { 'doc.name': effectsDocName, skipped: effectsMap.size - dated.length },
                  '[metrics-agent-effects] skipped agent edits whose time is not a date',
                );
              const entries = dated
                .sort((a, b) => a.date.getTime() - b.date.getTime())
                .map(({ effect, editedAt }) => {
                  const { insertedChars, deletedChars } = effectChars(effect);
                  return {
                    sessionId: effect.sessionId,
                    agentType: effect.agent_type,
                    editedAt,
                    insertedChars,
                    deletedChars,
                  };
                });
              effects.push({ 'doc.name': effectsDocName, entries });
            }
            effects.sort((a, b) => a['doc.name'].localeCompare(b['doc.name']));
            return { effects };
          } catch (e) {
            log.error(
              { err: e, 'doc.name': failingDocName },
              '[metrics-agent-effects] handler failed',
            );
            throw e;
          }
        }),
      },
      watcherDecisions: {
        get: api.metrics.watcherDecisions.get.handler(() => ({
          decisions: getWatcherDecisionRingSnapshot().map((record) => ({
            decidedAt: new Date(record.ts).toISOString(),
            decision: record.decision,
            event: record.kind,
            'doc.name': record.path,
            pathRole: record.pathRole,
          })),
        })),
      },
    },
    clientLogs: {
      submit: api.clientLogs.submit.handler(({ input, context }) => {
        const logger = getLogger('renderer');
        const connectionType =
          context.incoming === undefined
            ? undefined
            : getIngressContext(context.incoming)?.connectionType;
        const connectionTypeField = connectionType === undefined ? {} : { connectionType };
        if (input.droppedSinceLastFlush !== undefined && input.droppedSinceLastFlush > 0) {
          logger.warn(
            {
              source: 'renderer-console',
              transport: 'web',
              ...connectionTypeField,
              event: 'client-log-entries-dropped',
              droppedSinceLastFlush: input.droppedSinceLastFlush,
            },
            'client-log-entries-dropped',
          );
        }
        for (const entry of input.entries) {
          try {
            const { source: eventSource, ...fields } = entry.fields ?? {};
            logger[entry.level](
              {
                ...fields,
                ...(eventSource !== undefined ? { eventSource } : {}),
                source: 'renderer-console',
                transport: 'web',
                ...connectionTypeField,
                ...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
                ...(entry.lineNumber !== undefined ? { lineNumber: entry.lineNumber } : {}),
                ...(entry.loggedAt !== undefined ? { clientTs: Date.parse(entry.loggedAt) } : {}),
              },
              entry.event ?? entry.message,
            );
          } catch {}
        }
        return { accepted: input.entries.length };
      }),
    },
    ...(options.documents && createLocalDocumentsApi(options.documents, semantics)),
    ...(options.comments && createLocalCommentsApi(options.comments, semantics)),
    ...createLocalFolderSyncApi(options.folderSync, semantics),
    ...createLocalBrainOpenApi(options.projectOpen, semantics),
    ...(options.agents && createLocalAgentsApi(options.agents, semantics)),
    ...machineSkills,
  };
  const contractIds = new Set(
    listPublicApiProcedures(localServerContract).map(({ route }) => route.operationId),
  );
  for (const operationId of storeBackedOperations)
    if (!contractIds.has(operationId))
      throw new Error(
        `Local procedure "${operationId}" is admitted on the store-backed profile but the contract defines no such operation`,
      );
  const router = refuseUnserved(localServerContract, served, api, (operationId) => {
    if (storeBackedOperations.has(operationId))
      throw new Error(
        `Local procedure "${operationId}" is admitted on the store-backed profile but this server does not serve it`,
      );
  });
  const handler = createPublicApiPolicyHandler(router, {
    authorization: localAdmission,
    timeoutMs: ({ procedure }) => {
      const operationId = getOpenAPIMeta(procedure)?.operationId;
      return operationId === undefined ? undefined : READ_BUDGETS_MS[operationId];
    },
  });
  const docs = createLocalApiDocs();
  const app = new Hono();
  app.route('/', docs);
  app.all('/v1/local/*', async (context) => {
    const incoming = incomingOf(context.env);
    return (
      (await handler.handle(
        context.req.raw,
        incoming === undefined
          ? { request: context.req.raw }
          : { request: context.req.raw, incoming },
      )) ?? publicApiRouteNotFound()
    );
  });
  const docsRouteLabel = honoRouteLabel(docs);
  return {
    app,
    procedures: handler.procedures,
    routeLabel: async (method, pathname) =>
      (await docsRouteLabel(method, pathname)) ?? (await handler.routeLabel(method, pathname)),
  };
}
