import {
  isEmptyNewChatSettings,
  type ResolvedNewChatSettings,
  resolveNewChatSettings,
} from '@inkeep/openknowledge-core/acp/new-chat-settings';
import { heldSettingEntry, readSettingValue } from '@/settings/root/setting-reader';

export function heldNewChatSettings(agentId: string): ResolvedNewChatSettings | null {
  const saved = heldSettingEntry('agents.newChats', null)?.value;
  return saved === undefined ? null : resolveNewChatSettings([saved], agentId);
}

async function readNewChatSettings(agentId: string): Promise<ResolvedNewChatSettings | undefined> {
  try {
    const saved = await readSettingValue('agents.newChats', null, AbortSignal.timeout(2_000));
    return resolveNewChatSettings([saved], agentId);
  } catch (error) {
    console.warn('[agent-threads] new chat starts on agent defaults; saved choices unread', {
      agentId,
      error,
    });
    return undefined;
  }
}

export type NewChatSettingsRead =
  | ResolvedNewChatSettings
  | undefined
  | Promise<ResolvedNewChatSettings | undefined>;

export function newChatSettingsFor(agentId: string): NewChatSettingsRead {
  return heldNewChatSettings(agentId) ?? readNewChatSettings(agentId);
}

export function newChatSettingsToSend(
  settings: ResolvedNewChatSettings | null | undefined,
): ResolvedNewChatSettings | undefined {
  return settings == null || isEmptyNewChatSettings(settings) ? undefined : settings;
}
