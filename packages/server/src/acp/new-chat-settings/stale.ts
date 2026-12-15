import {
  configValueName,
  type ResolvedNewChatSettings,
  type StaleNewChatSetting,
  sessionModeName,
} from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';

function modeOffered(info: Pick<ThreadInfo, 'modes' | 'configOptions'>, modeId: string): boolean {
  return sessionModeName(info.modes, info.configOptions, modeId) !== undefined;
}

function currentModeName(info: Pick<ThreadInfo, 'modes' | 'configOptions'>): string | undefined {
  if (info.modes != null) return sessionModeName(info.modes, null, info.modes.currentModeId);
  const option = (info.configOptions ?? []).find((o) => o.category === 'mode');
  return option?.type === 'select' ? configValueName(option, option.currentValue) : undefined;
}

export function staleNewChatSettings(
  saved: ResolvedNewChatSettings,
  info: Pick<ThreadInfo, 'modes' | 'configOptions'>,
  contextWindowApplied: boolean,
): StaleNewChatSetting[] {
  const stale: StaleNewChatSetting[] = [];
  for (const [optionId, value] of Object.entries(saved.configOptions)) {
    const option = (info.configOptions ?? []).find((o) => o.id === optionId);
    if (option === undefined) {
      stale.push({ kind: 'config-option', optionId, saved: value });
      continue;
    }
    if (option.currentValue === value) continue;
    const nowUsing =
      option.type === 'select' ? configValueName(option, option.currentValue) : undefined;
    stale.push({
      kind: 'config-option',
      optionId,
      optionName: option.name,
      saved: value,
      ...(nowUsing === undefined ? {} : { nowUsing }),
    });
  }
  if (saved.mode !== undefined && !modeOffered(info, saved.mode)) {
    const nowUsing = currentModeName(info);
    stale.push({
      kind: 'mode',
      saved: saved.mode,
      ...(nowUsing === undefined ? {} : { nowUsing }),
    });
  }
  if (saved.contextWindow !== undefined && !contextWindowApplied)
    stale.push({ kind: 'context-window' });
  return stale;
}
