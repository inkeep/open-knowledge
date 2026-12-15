import {
  configValueName,
  type ResolvedNewChatSettings,
  type StaleNewChatSetting,
  sessionModeName,
} from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';

export type NamedChatSettings = Pick<ThreadInfo, 'configOptions'> & {
  readonly modes?: Pick<NonNullable<ThreadInfo['modes']>, 'availableModes'> | null;
};

export function newChatSummaryParts(
  resolved: ResolvedNewChatSettings,
  info: NamedChatSettings,
  largestWindow: string | null,
): string[] {
  const parts = Object.entries(resolved.configOptions).map(([optionId, value]) => {
    const option = (info.configOptions ?? []).find((o) => o.id === optionId);
    if (typeof value === 'boolean') {
      const name = option?.name ?? optionId;
      return value ? name : t`${name} off`;
    }
    return (option === undefined ? undefined : configValueName(option, value)) ?? value;
  });
  if (resolved.mode !== undefined)
    parts.push(sessionModeName(info.modes, info.configOptions, resolved.mode) ?? resolved.mode);
  if (resolved.contextWindow !== undefined)
    parts.push(
      largestWindow === null ? t`the largest context window` : t`${largestWindow} context`,
    );
  return parts;
}

export function staleSentence(agentName: string, item: StaleNewChatSetting): string {
  switch (item.kind) {
    case 'config-option': {
      const saved = typeof item.saved === 'boolean' ? (item.saved ? t`on` : t`off`) : item.saved;
      if (item.optionName === undefined)
        return t`${agentName} on this computer has no ${item.optionId} setting, so this chat uses its default for it.`;
      if (item.nowUsing === undefined)
        return t`${agentName} on this computer doesn't offer ${saved} for ${item.optionName}, so this chat uses its default.`;
      return t`${agentName} on this computer doesn't offer ${saved} for ${item.optionName}, so this chat started on ${item.nowUsing}.`;
    }
    case 'mode':
      return item.nowUsing === undefined
        ? t`${agentName} on this computer doesn't offer the ${item.saved} mode, so this chat uses its default mode.`
        : t`${agentName} on this computer doesn't offer the ${item.saved} mode, so this chat started in ${item.nowUsing}.`;
    case 'context-window':
      return t`${agentName} on this computer couldn't start with a larger context window, so this chat uses its normal one.`;
    default:
      return item satisfies never;
  }
}
