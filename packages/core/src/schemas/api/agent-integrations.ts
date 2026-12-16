import { z } from 'zod';
import { PLAN_CONFLICT_KINDS } from '../../agent-registry/intents.ts';
import { ENV_TIERS } from '../../agent-registry/snapshot.ts';
import {
  APPLY_ACTIONS,
  INTENT_DESIRES,
  PROBE_STRICTNESS_KEYS,
  SATISFIER_KINDS,
} from '../../agent-registry/vocabulary.ts';
import { responseEnum } from '../../public-api/response-enum.ts';

export const AgentIntegrationsIntentSchema = z
  .object({
    satisfierId: z.string().min(1),
    desired: z.enum(INTENT_DESIRES),
  })
  .loose();
export type AgentIntegrationsIntentWire = z.infer<typeof AgentIntegrationsIntentSchema>;

export const AgentIntegrationsAppliedStepSchema = z
  .object({
    satisfierId: z.string(),
    agentId: z.string(),
    piece: z.string(),
    scope: z.string(),
    method: z.string().meta({
      description: `How the agent connects. Current methods include ${SATISFIER_KINDS.join(', ')}.`,
    }),
    pathId: z.string().optional().meta({
      'x-openknowledge-omitted-when': 'not_applicable',
      description: 'Shared configuration path when the integration uses one.',
    }),
    desired: responseEnum(INTENT_DESIRES),
    action: responseEnum(APPLY_ACTIONS),
    errorId: z.string().nullable().meta({
      description:
        'Why a failed or skipped action did not apply, or `null` when the action reports no reason.',
    }),
  })
  .loose();

export const AgentIntegrationsPlanConflictSchema = z
  .object({
    code: z.string().meta({
      description: `Why the plan conflicts. Current codes include ${PLAN_CONFLICT_KINDS.join(', ')}.`,
    }),
    satisfiers: z.array(z.object({ satisfierId: z.string() })),
    agents: z.array(z.object({ agentId: z.string() })),
    pathId: z.string().optional().meta({
      'x-openknowledge-omitted-when': 'not_applicable',
      description: 'Shared configuration path when the integration uses one.',
    }),
    blockedReason: z.string().optional().meta({
      'x-openknowledge-omitted-when': 'not_applicable',
      description: 'Unmet prerequisite for a blocked integration.',
    }),
  })
  .loose();

export const AgentIntegrationsProbeSchema = z
  .object({
    state: z.string(),
    strictness: z.array(responseEnum(PROBE_STRICTNESS_KEYS)),
  })
  .loose();

export const AgentIntegrationsSnapshotSchema = z
  .object({
    probes: z
      .object({
        env: responseEnum(ENV_TIERS),
        satisfiers: z.record(z.string(), AgentIntegrationsProbeSchema),
      })
      .loose(),
    detection: z
      .object({
        detected: z.array(z.string()),
        probed: z.boolean(),
      })
      .loose(),
  })
  .loose();

export const AgentIntegrationsApplySuccessSchema = z
  .object({
    actions: z.array(AgentIntegrationsAppliedStepSchema),
    conflicts: z.array(AgentIntegrationsPlanConflictSchema),
    withheld: z.array(z.string()),
    snapshot: AgentIntegrationsSnapshotSchema,
  })
  .loose();
export type AgentIntegrationsApplySuccess = z.infer<typeof AgentIntegrationsApplySuccessSchema>;
