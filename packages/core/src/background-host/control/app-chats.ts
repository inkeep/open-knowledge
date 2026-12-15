import { z } from 'zod';
import { type ThreadInfo, type ThreadTabState, threadTabState } from '../../acp/thread-protocol.ts';
import { PlaceRefSchema } from '../../names/schemas.ts';
import { graphemePrefix } from '../../utils/grapheme-clip.ts';
import { BrainIdSchema } from './brain-server.ts';

export const APP_CHATS_REQUEST = 'app-chats';

export const APP_CHATS_MAX = 200;

const TITLE_MAX = 500;
const AGENT_FIELD_MAX = 200;

export const APP_CHAT_STATES = [
  'working',
  'needs-you',
  'ready',
] as const satisfies readonly ThreadTabState[];
export type AppChatState = (typeof APP_CHAT_STATES)[number];

const AppChatSchema = z.strictObject({
  threadId: z.string().min(1).max(200),
  title: z.string().max(TITLE_MAX),
  agentId: z.string().max(AGENT_FIELD_MAX),
  agentName: z.string().max(AGENT_FIELD_MAX),
  brain: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('cloud'), brainId: BrainIdSchema }),
    z.strictObject({ kind: z.literal('folder'), projectId: z.string().min(1).max(200) }),
    z.strictObject({
      kind: z.literal('home'),
      place: PlaceRefSchema,
      name: z.string().min(1).max(AGENT_FIELD_MAX).optional(),
    }),
  ]),
  state: z.enum(APP_CHAT_STATES),
  lastActivityAt: z.number().int().nonnegative(),
});
export type AppChat = z.infer<typeof AppChatSchema>;

export const AppChatsRequestSchema = z.strictObject({
  chats: z.array(AppChatSchema).max(APP_CHATS_MAX),
});

export function appChat(info: ThreadInfo, brain: AppChat['brain']): AppChat | null {
  const state = threadTabState(info);
  if (state === 'stopped' || state === 'closed') return null;
  return {
    threadId: info.threadId,
    title: graphemePrefix(info.title, TITLE_MAX),
    agentId: graphemePrefix(info.agent.id, AGENT_FIELD_MAX),
    agentName: graphemePrefix(info.agent.name, AGENT_FIELD_MAX),
    brain:
      brain.kind === 'home' && brain.name !== undefined
        ? { ...brain, name: graphemePrefix(brain.name, AGENT_FIELD_MAX) }
        : brain,
    state,
    lastActivityAt: info.lastActivityAt,
  };
}
