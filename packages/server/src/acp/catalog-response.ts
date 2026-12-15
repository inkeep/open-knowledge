import {
  encodeLocalListCursor,
  type LocalApiHandlerOutputs,
  readLocalListCursor,
} from '@inkeep/openknowledge-core/local-api';
import { z } from 'zod';
import type { PinoLogger } from '../logger.ts';
import { ACP_AGENT_HARNESS_CLIS, type AcpHarnessAvailability } from './harness-availability.ts';
import { type AgentModelCandidate, agentCapabilities } from './new-chat-settings/index.ts';
import {
  type AcpRegistry,
  FEATURED_AGENT_IDS,
  loadTestAgents,
  registryPlatformKey,
} from './registry.ts';
import { MAX_ACP_THREADS } from './thread-manager.ts';

export async function acpCatalogBody(deps: {
  readonly acpRegistry: AcpRegistry;
  readonly testAgentsFile?: string;
  readonly acpHarnessAvailability: () => Promise<AcpHarnessAvailability>;
}): Promise<LocalApiHandlerOutputs['agents']['catalog']['get']> {
  const platform = registryPlatformKey();
  const testAgents =
    deps.testAgentsFile === undefined ? [] : await loadTestAgents(deps.testAgentsFile);
  const registry = await deps.acpRegistry.getCatalog().catch((err: unknown) => {
    if (testAgents.length === 0) throw err;
    return null;
  });
  const harnessAvailability = await deps.acpHarnessAvailability();
  const rows = (registry?.agents ?? []).map((a) => {
    const harnessCli = ACP_AGENT_HARNESS_CLIS[a.id];
    return {
      id: a.id,
      name: a.name,
      version: a.version,
      description: a.description ?? null,
      license: a.license ?? null,
      iconUrl: a.icon ?? null,
      website: a.website ?? null,
      source: 'registry' as const,
      supported:
        a.distribution.npx !== undefined ||
        a.distribution.uvx !== undefined ||
        (platform !== null && a.distribution.binary?.[platform] !== undefined),
      featured: FEATURED_AGENT_IDS.includes(a.id),
      harness:
        harnessCli === undefined
          ? null
          : {
              cli: harnessCli,
              availability: harnessAvailability[harnessCli]?.availability ?? 'unknown',
              credentials: harnessAvailability[harnessCli]?.credentials ?? 'unknown',
            },
    };
  });
  const testRows = testAgents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    version: 'custom',
    description: null,
    license: null,
    iconUrl: null,
    website: null,
    source: 'custom' as const,
    supported: true,
    featured: false,
    harness: null,
  }));
  return {
    agents: [...rows, ...testRows],
    stale: registry?.stale ?? false,
    ...(registry === null ? { registryUnreachable: true as const } : {}),
    maxThreads: MAX_ACP_THREADS,
  };
}

export interface AcpModelsBody {
  readonly agentId: string;
  readonly reason: LocalApiHandlerOutputs['agents']['models']['list']['reason'];
  readonly candidates: readonly AgentModelCandidate[];
}

export async function acpModelsBody(
  agentId: string,
  deps: {
    readonly acpHarnessAvailability: () => Promise<AcpHarnessAvailability>;
    readonly log: PinoLogger;
  },
): Promise<AcpModelsBody> {
  const modelCatalog = agentCapabilities(agentId).modelCatalog;
  if (modelCatalog === undefined) return { agentId, candidates: [], reason: 'unsupported' };
  const catalog = await modelCatalog(deps);
  if (catalog.reason !== null) return { agentId, candidates: [], reason: catalog.reason };
  return { agentId, reason: null, candidates: catalog.candidates };
}

const ModelCursorSchema = z.tuple([z.string().min(1), z.number().int().positive()]);

export function acpModelPageStart(agentId: string, cursor: string | undefined): number | null {
  const read = readLocalListCursor(cursor, ModelCursorSchema);
  if (read.kind === 'malformed') return null;
  if (read.after === undefined) return 0;
  return read.after[0] === agentId ? read.after[1] : null;
}

export function acpModelPage(
  body: AcpModelsBody,
  start: number,
  limit: number,
): LocalApiHandlerOutputs['agents']['models']['list'] {
  const end = start + limit;
  return {
    agentId: body.agentId,
    reason: body.reason,
    items: body.candidates.slice(start, end),
    nextCursor: end < body.candidates.length ? encodeLocalListCursor([body.agentId, end]) : null,
  };
}
