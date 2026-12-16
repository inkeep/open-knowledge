import { homedir } from 'node:os';
import type { ApplyReport, EnvTier, HostSnapshot } from '@inkeep/openknowledge-core';
import {
  AGENT_READ_BUDGETS_MS,
  type LocalApiHandlerOutputs,
  localApiContract,
} from '@inkeep/openknowledge-core/local-api';
import { getOpenAPIMeta } from '@orpc/openapi';
import { type AnyProcedure, implement } from '@orpc/server';
import {
  type AcpModelsBody,
  acpCatalogBody,
  acpModelPage,
  acpModelPageStart,
  acpModelsBody,
} from '../acp/catalog-response.ts';
import type { AcpHarnessAvailability } from '../acp/harness-availability.ts';
import type { AcpRegistry } from '../acp/registry.ts';
import { type AgentRegistryHostSeam, applyAgentRegistryIntents } from '../agent-registry-apply.ts';
import { collectServerHostSnapshot } from '../agent-registry-probes.ts';
import { extractActorIdentity } from '../extract-actor-identity.ts';
import type { createInstalledAgentsProbe } from '../handoff-api.ts';
import { type HandoffDispatchDeps, runHandoffDispatch } from '../handoff-dispatch-api.ts';
import { isLoopbackRequest } from '../local-op-security.ts';
import type { PinoLogger } from '../logger.ts';
import type { LocalPrincipal } from '../principal.ts';
import { withoutRetryAfter } from '../public-api/handler.ts';
import { localRequestAgent } from '../public-api/request-agent-fields.ts';
import { type LocalCallSemantics, type LocalServerContext, localAdmission } from './implementer.ts';

export interface LocalAgentsApiDeps {
  readonly log: PinoLogger;
  readonly contentDir: string;
  readonly projectDir: string | undefined;
  readonly homeDirOverride: string | undefined;
  readonly getPrincipal: (() => LocalPrincipal | null) | undefined;
  readonly acpRegistry: AcpRegistry | undefined;
  readonly testAgentsFile?: string;
  readonly acpHarnessAvailability: () => Promise<AcpHarnessAvailability>;
  readonly installedAgentsCache: Pick<
    ReturnType<typeof createInstalledAgentsProbe>,
    'probeAll' | 'probeWithCache'
  >;
  readonly agentIntegrations: AgentRegistryHostSeam | undefined;
  readonly handoff?: Partial<Omit<HandoffDispatchDeps, 'contentDir'>>;
}

type AppliedIntegrationsBody = LocalApiHandlerOutputs['agents']['applyIntegrations'];
type WireSatisfiers = AppliedIntegrationsBody['snapshot']['probes']['satisfiers'];

function wireSatisfiers(satisfiers: HostSnapshot['probes']['satisfiers']): WireSatisfiers {
  const wire: WireSatisfiers = {};
  for (const [satisfierId, probe] of Object.entries(satisfiers)) {
    if (probe === undefined) continue;
    wire[satisfierId] = { ...probe, strictness: probe.strictness ? [...probe.strictness] : [] };
  }
  return wire;
}

function appliedIntegrationsBody(
  report: ApplyReport,
  snapshot: HostSnapshot,
): AppliedIntegrationsBody {
  return {
    actions: report.actions.map(({ kind, errorId, ...step }) => ({
      ...step,
      method: kind,
      errorId: errorId ?? null,
    })),
    conflicts: report.conflicts.map(({ kind, satisfierIds, agentIds, ...conflict }) => ({
      ...conflict,
      code: kind,
      satisfiers: satisfierIds.map((satisfierId) => ({ satisfierId })),
      agents: agentIds.map((agentId) => ({ agentId })),
    })),
    withheld: [...report.withheld],
    snapshot: {
      ...snapshot,
      probes: {
        ...snapshot.probes,
        satisfiers: wireSatisfiers(snapshot.probes.satisfiers),
      },
      detection: { ...snapshot.detection, detected: [...snapshot.detection.detected] },
    },
  };
}

export interface LocalAgentReadsDeps {
  readonly log: PinoLogger;
  readonly catalog: (() => Promise<LocalApiHandlerOutputs['agents']['catalog']['get']>) | undefined;
  readonly models: (agentId: string) => Promise<AcpModelsBody>;
}

const READ_BUDGETS_MS: Readonly<Record<string, number>> = AGENT_READ_BUDGETS_MS;

export function agentReadBudgetMs({ procedure }: { readonly procedure: AnyProcedure }) {
  const operationId = getOpenAPIMeta(procedure)?.operationId;
  return operationId === undefined ? undefined : READ_BUDGETS_MS[operationId];
}

export function createLocalAgentReads(deps: LocalAgentReadsDeps, semantics: LocalCallSemantics) {
  const { catalog, models } = localApiContract.agents;
  const api = implement({ catalog, models })
    .$context<LocalServerContext>()
    .use(localAdmission)
    .use(semantics);
  return {
    catalog: {
      get: api.catalog.get.handler(async ({ errors }) => {
        if (deps.catalog === undefined)
          throw errors.NOT_FOUND({ message: 'This server runs no agents.' });
        try {
          return await deps.catalog();
        } catch (err) {
          deps.log.warn({ err }, '[acp-catalog] agent registry unreachable');
          throw errors.SERVICE_UNAVAILABLE({
            message: 'Agent registry unreachable.',
            cause: err,
          });
        }
      }),
    },
    models: {
      list: api.models.list.handler(async ({ input, errors }) => {
        const start = acpModelPageStart(input.agent, input.cursor);
        if (start === null)
          throw errors.BAD_REQUEST({
            message: `This cursor is not a nextCursor from the model list of agent ${input.agent}.`,
          });
        const body = await deps.models(input.agent);
        const page = acpModelPage(body, start, input.limit);
        return input.includeTotalCount ? { ...page, totalCount: body.candidates.length } : page;
      }),
    },
  };
}

export function createLocalAgentsApi(deps: LocalAgentsApiDeps, semantics: LocalCallSemantics) {
  const {
    log,
    contentDir,
    projectDir: brainDir,
    homeDirOverride,
    getPrincipal,
    acpRegistry,
    testAgentsFile,
    acpHarnessAvailability,
    installedAgentsCache,
    agentIntegrations,
  } = deps;
  const api = implement({ agents: localApiContract.agents })
    .$context<LocalServerContext>()
    .use(localAdmission)
    .use(semantics);

  return {
    agents: {
      ...createLocalAgentReads(
        {
          log,
          catalog:
            acpRegistry &&
            (() => acpCatalogBody({ acpRegistry, testAgentsFile, acpHarnessAvailability })),
          models: (agentId) => acpModelsBody(agentId, { acpHarnessAvailability, log }),
        },
        semantics,
      ),
      installed: {
        get: api.agents.installed.get.handler(() => installedAgentsCache.probeAll()),
      },
      applyIntegrations: api.agents.applyIntegrations.handler(async ({ input, context }) => {
        const actor = extractActorIdentity(localRequestAgent(context.request), getPrincipal);
        const env: EnvTier =
          context.incoming !== undefined && isLoopbackRequest(context.incoming)
            ? 'local_web'
            : 'remote_web';
        const { report, snapshot } = await applyAgentRegistryIntents(input.intents, {
          execute: agentIntegrations?.execute,
          env,
          snapshot: () => collectServerHostSnapshot({ env, resolve: agentIntegrations?.probe }),
          decisionHome: homeDirOverride ?? homedir(),
          ...(agentIntegrations?.userSkillPresentAnywhere !== undefined
            ? { userSkillPresentAnywhere: agentIntegrations.userSkillPresentAnywhere }
            : {}),
          projectDir: brainDir,
        });
        log.info(
          {
            actor: actor.kind,
            applied: report.actions.length,
            failed: report.actions.filter((action) => action.errorId !== undefined).length,
            conflicts: report.conflicts.map((conflict) => conflict.kind),
          },
          '[agent-integrations] batch applied',
        );
        return appliedIntegrationsBody(report, snapshot);
      }),
      handOff: api.agents.handOff.handler(async ({ input, errors }) => {
        const result = await runHandoffDispatch(input, {
          contentDir,
          platform: process.platform,
          isSchemeRegistered: installedAgentsCache.probeWithCache,
          hostSnapshot: () =>
            collectServerHostSnapshot({ env: 'local_web', resolve: agentIntegrations?.probe }),
          ...deps.handoff,
        });
        if (result.ok) return {};
        switch (result.reason) {
          case 'invalid-request':
            throw errors.BAD_REQUEST({ message: result.message });
          case 'path-escape':
            throw errors.FORBIDDEN({ message: 'Path escapes the content directory.' });
          case 'not-installed':
            throw errors.NOT_FOUND({ message: result.message, data: { target: result.target } });
          case 'timeout':
          case 'spawn-error':
            throw withoutRetryAfter(errors.SERVICE_UNAVAILABLE({ message: result.message }));
          default:
            throw new Error(`Unhandled handoff result: ${String(result satisfies never)}`);
        }
      }),
    },
  };
}
