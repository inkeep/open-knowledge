import {
  type ApplyReport,
  buildConnectionsView,
  EMPTY_DETECTION_SNAPSHOT,
  type EnvTier,
  emptyProbeSnapshot,
  executePlan,
  type HostSnapshot,
  type ProbeResolver,
  planIntents,
  type SatisfierId,
  type StepExecutor,
} from '@inkeep/openknowledge-core';
import { getLogger } from './logger.ts';

const log = getLogger('agent-registry-apply');

export interface AgentRegistryHostSeam {
  readonly execute?: StepExecutor;
  readonly probe?: ProbeResolver;
}

function emptyHostSnapshot(env: EnvTier): HostSnapshot {
  return { probes: emptyProbeSnapshot(env), detection: EMPTY_DETECTION_SNAPSHOT };
}

export const NO_WRITER_EXECUTOR: StepExecutor = () => ({
  action: 'skipped_unsupported',
  errorId: 'no-writer',
});

export interface AgentRegistryIntentInput {
  readonly satisfierId?: unknown;
  readonly desired?: unknown;
}

export interface AgentRegistryApplyOptions {
  readonly execute?: StepExecutor;
  readonly snapshot: () => Promise<HostSnapshot>;
  readonly env: EnvTier;
}

async function safeSnapshot(
  take: () => Promise<HostSnapshot>,
  env: EnvTier,
): Promise<HostSnapshot> {
  try {
    return await take();
  } catch (err) {
    log.warn({ err }, 'host snapshot failed; claiming nothing');
    return emptyHostSnapshot(env);
  }
}

export async function applyAgentRegistryIntents(
  intents: readonly AgentRegistryIntentInput[],
  options: AgentRegistryApplyOptions,
): Promise<{ report: ApplyReport; snapshot: HostSnapshot }> {
  const before = await safeSnapshot(options.snapshot, options.env);
  const view = buildConnectionsView({ probes: before.probes, detection: before.detection });

  const plan = planIntents(
    intents.map((intent) => ({
      satisfierId: intent?.satisfierId as SatisfierId,
      desired: intent?.desired as 'present' | 'absent',
    })),
    view,
  );

  const report = await executePlan(plan, options.execute ?? NO_WRITER_EXECUTOR);

  return { report, snapshot: await safeSnapshot(options.snapshot, options.env) };
}
