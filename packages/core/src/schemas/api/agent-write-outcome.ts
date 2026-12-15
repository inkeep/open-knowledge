import * as z from 'zod';

export const AGENT_WRITE_OUTCOMES = [
  'applied',
  'merged-first',
  'both-kept',
  'refused',
  'projection-held',
] as const;
export type AgentWriteOutcome = (typeof AGENT_WRITE_OUTCOMES)[number];

export const AGENT_WRITE_NEXT_STEPS = ['retry', 're-read', 'none'] as const;
export type AgentWriteNextStep = (typeof AGENT_WRITE_NEXT_STEPS)[number];

export const PUBLIC_WRITE_OUTCOMES = [
  'applied',
  'merged_first',
  'both_kept',
  'refused',
  'projection_held',
] as const satisfies readonly SnakeCased<AgentWriteOutcome>[];

export const PUBLIC_WRITE_NEXT_STEPS = [
  'retry',
  're_read',
  'none',
] as const satisfies readonly SnakeCased<AgentWriteNextStep>[];

type SnakeCased<Value extends string> = Value extends `${infer Head}-${infer Rest}`
  ? `${Head}_${SnakeCased<Rest>}`
  : Value;

export interface AgentWriteOutcomeFields {
  readonly outcome: AgentWriteOutcome;
  readonly saved: boolean;
  readonly nextStep: AgentWriteNextStep;
}

export const AGENT_WRITE_OUTCOME_MEANINGS: Readonly<Record<AgentWriteOutcome, string>> = {
  applied:
    'the write landed and is saved to the file; carry on, or re-read first when nextStep says re-read (the stored text differs from what was sent)',
  'merged-first':
    'an outside change to the file was handled before the write was saved (merged in; when it could not be merged, the outside version of a skill went to the backup folder and that of a page was not kept); the write landed; re-read before the next edit',
  'both-kept':
    'the write landed and is saved, and for a block changed both here and outside both versions are in the document, this side first; never retry it; re-read and tidy the duplicate with an ordinary edit if the task calls for it',
  refused:
    'not saved; OpenKnowledge saves it only after someone acts: the agent, as nextStep says, or the user; follow nextStep',
  'projection-held':
    'the write is in the document but not yet in its file, and OpenKnowledge saves it on its own (a held local save, a held cloud projection, or a save waiting for folder sync to resume); never retry it; follow nextStep: with re-read, re-read before the next edit',
};

export const AGENT_WRITE_NEXT_STEP_MEANINGS: Readonly<Record<AgentWriteNextStep, string>> = {
  retry:
    'the write did not land; send it again, corrected the way the detail says or after the wait it names',
  're-read': 're-read the document before doing anything further with it',
  none: 'nothing more to send for this write: with applied, carry on; with refused, nothing the agent sends changes it, so tell the user what the detail says; with projection-held, OpenKnowledge saves it once the hold the detail names ends, and the file does not show the edit until then, so tell the user what the detail says and do not read the file to check the edit',
};

export function isAgentWriteOutcome(value: unknown): value is AgentWriteOutcome {
  return (AGENT_WRITE_OUTCOMES as readonly unknown[]).includes(value);
}

export function isAgentWriteNextStep(value: unknown): value is AgentWriteNextStep {
  return (AGENT_WRITE_NEXT_STEPS as readonly unknown[]).includes(value);
}

export const agentWriteOutcomeWireFields = {
  outcome: z.string().optional().meta({
    description:
      'What happened to the write: applied, merged-first, both-kept, refused or projection-held. Absent when the server does not report write outcomes.',
  }),
  saved: z.boolean().optional().meta({
    description:
      'Whether the write is saved to its file. Absent when the server does not report write outcomes.',
  }),
  nextStep: z.string().optional().meta({
    description:
      'What the caller should do next: retry, re-read or none. Absent when the server does not report write outcomes.',
  }),
} as const;

export interface NormalizedAgentWriteOutcome {
  readonly outcome: AgentWriteOutcome;
  readonly saved?: boolean;
  readonly nextStep?: AgentWriteNextStep;
  readonly unknownOutcome?: string;
  readonly unknownNextStep?: string;
}

function normalizedNextStep(
  raw: unknown,
): Pick<NormalizedAgentWriteOutcome, 'nextStep' | 'unknownNextStep'> {
  if (raw === undefined) return {};
  if (isAgentWriteNextStep(raw)) return { nextStep: raw };
  return { nextStep: 're-read', unknownNextStep: String(raw) };
}

export function normalizeAgentWriteOutcome(raw: {
  readonly outcome?: unknown;
  readonly saved?: unknown;
  readonly nextStep?: unknown;
}): NormalizedAgentWriteOutcome | undefined {
  if (raw.outcome === undefined) return undefined;
  const saved = typeof raw.saved === 'boolean' ? { saved: raw.saved } : {};
  if (!isAgentWriteOutcome(raw.outcome)) {
    return {
      outcome: raw.saved === true ? 'merged-first' : 'refused',
      ...saved,
      ...normalizedNextStep(raw.nextStep),
      nextStep: 're-read',
      unknownOutcome: String(raw.outcome),
    };
  }
  return { outcome: raw.outcome, ...saved, ...normalizedNextStep(raw.nextStep) };
}
