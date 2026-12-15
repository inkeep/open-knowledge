import type {
  NewChatConfigValue,
  NewChatSettingsDocument,
  ResolvedNewChatSettings,
} from './document.ts';

export function resolveNewChatSettings(
  levels: readonly NewChatSettingsDocument[],
  agentId: string,
): ResolvedNewChatSettings {
  const configOptions: Record<string, NewChatConfigValue | null | undefined> = {};
  let mode: string | null | undefined;
  let contextWindow: ResolvedNewChatSettings['contextWindow'] | null | undefined;
  for (const level of levels) {
    const entry = level[agentId];
    if (entry === undefined) continue;
    Object.assign(configOptions, entry.configOptions);
    if (entry.mode !== undefined) mode = entry.mode;
    if (entry.contextWindow !== undefined) contextWindow = entry.contextWindow;
  }
  return {
    configOptions: Object.fromEntries(
      Object.entries(configOptions).filter(
        (entry): entry is [string, NewChatConfigValue] => entry[1] != null,
      ),
    ),
    ...(mode == null ? {} : { mode }),
    ...(contextWindow == null ? {} : { contextWindow }),
  };
}

export function isEmptyNewChatSettings(settings: ResolvedNewChatSettings): boolean {
  return (
    Object.keys(settings.configOptions).length === 0 &&
    settings.mode === undefined &&
    settings.contextWindow === undefined
  );
}
