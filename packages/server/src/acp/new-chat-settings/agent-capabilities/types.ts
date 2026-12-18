import type { PinoLogger } from '../../../logger.ts';
import type { AcpHarnessAvailability } from '../../harness-availability.ts';
import type { codexCandidates } from '../../model-discovery/candidates.ts';

type ModelCandidate = ReturnType<typeof codexCandidates>[number];

export interface AgentModelCandidate {
  readonly value: ModelCandidate['value'];
  readonly label: ModelCandidate['label'];
  readonly description: ModelCandidate['description'];
  readonly group: ModelCandidate['group'];
  readonly contextChoices: ModelCandidate['contextChoices'][number][];
  readonly context: ModelCandidate['context'];
  readonly selectability: ModelCandidate['selectability'];
  readonly setPhase: ModelCandidate['setPhase'];
}

export type AgentModelCatalog =
  | { readonly reason: null; readonly candidates: readonly AgentModelCandidate[] }
  | { readonly reason: 'unavailable' };

export interface AgentCapabilityDeps {
  readonly log: PinoLogger;
  readonly acpHarnessAvailability?: () => Promise<AcpHarnessAvailability>;
}

export interface AgentCapabilities {
  readonly modelCatalog?: (deps: AgentCapabilityDeps) => Promise<AgentModelCatalog>;
  readonly contextWindowLaunchEnv?: (
    env: Record<string, string>,
    tokens: number,
  ) => Record<string, string>;
  readonly steering?: 'concurrent-prompt';
}
