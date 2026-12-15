import { AGENT_READ_BUDGETS_MS } from '@inkeep/openknowledge-core/local-api';
import {
  classifyPublicApiError,
  PAGE_LIMIT_MAX,
  paginate,
} from '@inkeep/openknowledge-core/public-api';
import {
  type AcpModelsSuccess,
  AcpModelsSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { useEffect, useState } from 'react';
import { serverServesAgentThreads } from '@/lib/brain-capabilities';
import { connectLocalApi } from '@/lib/local-api-client';
import { agentApiUrl, desktopHostsAgents } from './agent-host';

export interface RemoteModelCandidate {
  readonly value: string;
  readonly label: string;
  readonly contextChoices: readonly number[];
  readonly context: { readonly effectiveTokens: number; readonly origin: string } | null;
}

// precedent #project-scope-as-one-unit app-wide: the models an agent offers come from the agent installed on this computer, not from the open project
const cache = new Map<string, ModelsRead>();

type ModelsAnswer = Pick<AcpModelsSuccess, 'reason' | 'candidates'>;

function authoritativeCandidates(
  agentId: string,
  answer: ModelsAnswer,
): readonly RemoteModelCandidate[] | null {
  if (answer.reason === null || answer.reason === 'unsupported') return answer.candidates;
  if (answer.reason !== 'unavailable') {
    console.warn('[agent-models] the models answer gave a reason this app does not know', {
      agentId,
      reason: answer.reason,
    });
  }
  return null;
}

async function agentHostModelCandidates(
  agentId: string,
): Promise<readonly RemoteModelCandidate[] | null> {
  const res = await fetch(
    await agentApiUrl(`/api/acp/models?agent=${encodeURIComponent(agentId)}`),
  );
  if (!res.ok) {
    console.warn('[agent-models] the agent host did not list models', {
      agentId,
      status: res.status,
    });
    return null;
  }
  const body = AcpModelsSuccessSchema.safeParse(await res.json());
  if (!body.success) {
    console.warn('[agent-models] the agent host listed models in an unknown shape', {
      agentId,
      issues: body.error.issues,
    });
    return null;
  }
  return authoritativeCandidates(agentId, body.data);
}

interface ModelsRead {
  readonly rows: readonly RemoteModelCandidate[];
  readonly pages: 'one' | 'every' | 'some';
}

async function localModelCandidates(agentId: string): Promise<ModelsRead | null> {
  if (!serverServesAgentThreads()) return null;
  const api = await connectLocalApi({
    validation: 'except-outputs',
    timeoutMs: AGENT_READ_BUDGETS_MS.local_agents_models_list + 5_000,
  });
  if (api === undefined) return null;
  let first: ModelsAnswer['reason'] | undefined;
  let pagesRead = 0;
  let interrupted = false;
  const candidates: ModelsAnswer['candidates'] = [];
  try {
    const pages = paginate(
      async (input) => {
        const page = await api.agents.models.list(input);
        pagesRead += 1;
        if (first === undefined) first = page.reason;
        else if (page.reason !== null) interrupted = true;
        return page;
      },
      { agent: agentId, limit: PAGE_LIMIT_MAX },
    );
    for await (const candidate of pages) candidates.push(candidate);
  } catch (error) {
    if (first === undefined) {
      if (classifyPublicApiError(error).source === 'api') return null;
      throw error;
    }
    console.warn('[agent-models] a later page of models was not read', { agentId, error });
    interrupted = true;
  }
  const rows = authoritativeCandidates(agentId, { reason: first ?? null, candidates });
  if (rows === null) return null;
  if (interrupted) return { rows, pages: 'some' };
  return { rows, pages: pagesRead === 1 ? 'one' : 'every' };
}

async function loadModelCandidates(agentId: string): Promise<ModelsRead | null> {
  if (!desktopHostsAgents()) return localModelCandidates(agentId);
  const rows = await agentHostModelCandidates(agentId);
  return rows === null ? null : { rows, pages: 'one' };
}

function remember(agentId: string, read: ModelsRead | null): ModelsRead | undefined {
  const known = cache.get(agentId);
  if (read === null) return known;
  if (read.pages === 'some' && known !== undefined && known.pages !== 'some') return known;
  cache.set(agentId, read);
  return read;
}

export function useModelCandidates(agentId: string | null): readonly RemoteModelCandidate[] {
  const [candidates, setCandidates] = useState<readonly RemoteModelCandidate[]>(() =>
    agentId === null ? [] : (cache.get(agentId)?.rows ?? []),
  );
  useEffect(() => {
    if (agentId === null) return;
    const cached = cache.get(agentId);
    if (cached !== undefined) setCandidates(cached.rows);
    if (cached?.pages === 'one') return;
    let ignore = false;
    void loadModelCandidates(agentId)
      .then((read) => {
        const kept = remember(agentId, read);
        if (!ignore) setCandidates(kept?.rows ?? []);
      })
      .catch((error: unknown) => {
        console.warn('[agent-models] models unread', { agentId, error });
        if (!ignore) setCandidates(cache.get(agentId)?.rows ?? []);
      });
    return () => {
      ignore = true;
    };
  }, [agentId]);
  return candidates;
}

export function contextChoicesForModel(
  candidates: readonly RemoteModelCandidate[],
  modelValue: string | null,
): readonly number[] {
  if (modelValue === null) return [];
  return candidates.find((candidate) => candidate.value === modelValue)?.contextChoices ?? [];
}

export function cachedModelCandidates(agentId: string): readonly RemoteModelCandidate[] {
  return cache.get(agentId)?.rows ?? [];
}

export function largerContextWindow(
  candidates: readonly RemoteModelCandidate[],
  model: string | null,
): { normal: number; largest: number } | null {
  const choices = contextChoicesForModel(candidates, model);
  if (choices.length < 2) return null;
  const normal = Math.min(...choices);
  const largest = Math.max(...choices);
  return largest > normal ? { normal, largest } : null;
}
