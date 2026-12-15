import * as z from 'zod';

export type NewChatConfigValue = string | boolean;

export const LARGEST_CONTEXT_WINDOW = 'largest';

export const agentNewChatSettingsSchema = z.object({
  configOptions: z
    .record(z.string(), z.union([z.string(), z.boolean(), z.null()]))
    .optional()
    .describe(
      'Maps each ACP session option ID to a value the agent supports; `null` uses the agent’s default. A chat saves a value once the agent confirms it; the composer can save it before the first chat.',
    ),
  mode: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      'ACP session mode ID for agents that support modes. Use `null` for the agent’s default.',
    ),
  contextWindow: z
    .literal(LARGEST_CONTEXT_WINDOW)
    .nullable()
    .optional()
    .describe(
      'Set to `largest` to start chats with the largest context window the model supports, if the agent allows it. Use `null` for the agent’s default.',
    ),
});

export const newChatSettingsDocumentSchema = z.record(z.string(), agentNewChatSettingsSchema);

export type AgentNewChatSettings = z.output<typeof agentNewChatSettingsSchema>;

export type NewChatSettingsDocument = z.output<typeof newChatSettingsDocumentSchema>;

export const resolvedNewChatSettingsSchema = z.object({
  configOptions: z.record(z.string(), z.union([z.string(), z.boolean()])),
  mode: z.string().min(1).optional(),
  contextWindow: z.literal(LARGEST_CONTEXT_WINDOW).optional(),
});

export type ResolvedNewChatSettings = z.output<typeof resolvedNewChatSettingsSchema>;

export type StaleNewChatSetting =
  | {
      readonly kind: 'config-option';
      readonly optionId: string;
      readonly optionName?: string;
      readonly saved: NewChatConfigValue;
      readonly nowUsing?: string;
    }
  | { readonly kind: 'mode'; readonly saved: string; readonly nowUsing?: string }
  | { readonly kind: 'context-window' };
