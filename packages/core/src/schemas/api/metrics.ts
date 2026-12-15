import * as z from 'zod';
import { responseEnum } from '../../public-api/response-enum.ts';
import { timestampSchema } from '../../public-api/timestamps.ts';

export const TestResetSuccessSchema = z.object({}).loose();
export type TestResetSuccess = z.infer<typeof TestResetSuccessSchema>;

export const TestRescanBacklinksSuccessSchema = z.object({}).loose();
export type TestRescanBacklinksSuccess = z.infer<typeof TestRescanBacklinksSuccessSchema>;

export const TestRescanFilesSuccessSchema = z.object({}).loose();
export type TestRescanFilesSuccess = z.infer<typeof TestRescanFilesSuccessSchema>;

export const TestFlushGitSuccessSchema = z.object({}).loose();
export type TestFlushGitSuccess = z.infer<typeof TestFlushGitSuccessSchema>;

export const MetricsReconciliationSuccessSchema = z.object({}).loose();
export type MetricsReconciliationSuccess = z.infer<typeof MetricsReconciliationSuccessSchema>;

export const AgentPresenceEntrySchema = z
  .object({
    displayName: z.string().min(1),
    icon: z.string(),
    color: z.string().min(1),
    currentDoc: z.string().nullable(),
    mode: responseEnum(['idle', 'writing']),
    lastSeenAt: timestampSchema('When the agent was last seen.'),
  })
  .loose();
export type AgentPresenceEntryWire = z.infer<typeof AgentPresenceEntrySchema>;

export const MetricsAgentPresenceSuccessSchema = z
  .object({
    presence: z.record(z.string().min(1), AgentPresenceEntrySchema),
  })
  .loose();
export type MetricsAgentPresenceSuccess = z.infer<typeof MetricsAgentPresenceSuccessSchema>;

export const AgentEffectEntrySchema = z
  .object({
    sessionId: z.string().min(1),
    agentType: z.string().min(1),
    editedAt: timestampSchema('When the agent made the edit.'),
    insertedChars: z.number().int().min(0),
    deletedChars: z.number().int().min(0),
  })
  .loose();
export type AgentEffectEntryWire = z.infer<typeof AgentEffectEntrySchema>;

export const AgentEffectsDocSchema = z
  .object({
    'doc.name': z.string().min(1),
    entries: z.array(AgentEffectEntrySchema),
  })
  .loose();
export type AgentEffectsDocWire = z.infer<typeof AgentEffectsDocSchema>;

export const MetricsAgentEffectsSuccessSchema = z
  .object({
    effects: z.array(AgentEffectsDocSchema),
  })
  .loose();
export type MetricsAgentEffectsSuccess = z.infer<typeof MetricsAgentEffectsSuccessSchema>;

export const WatcherDecisionEntrySchema = z
  .object({
    decidedAt: timestampSchema('When the file watcher made the decision.'),
    decision: z.string().min(1),
    event: z.string().min(1),
    'doc.name': z.string().min(1),
    pathRole: z.string().min(1),
  })
  .loose();
export type WatcherDecisionEntryWire = z.infer<typeof WatcherDecisionEntrySchema>;

export const MetricsWatcherRecentSuccessSchema = z
  .object({
    decisions: z.array(WatcherDecisionEntrySchema),
  })
  .loose();
export type MetricsWatcherRecentSuccess = z.infer<typeof MetricsWatcherRecentSuccessSchema>;

export const InstalledAgentsSuccessSchema = z.record(z.string().min(1), z.boolean()).meta({
  description:
    'Flat boolean record keyed by agent-scheme name (claude / codex / cursor). True = installed.',
});
export type InstalledAgentsSuccess = z.infer<typeof InstalledAgentsSuccessSchema>;
