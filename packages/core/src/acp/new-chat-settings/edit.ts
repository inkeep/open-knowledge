import {
  LARGEST_CONTEXT_WINDOW,
  type NewChatConfigValue,
  type NewChatSettingsDocument,
} from './document.ts';

function withAgent(
  document: NewChatSettingsDocument,
  agentId: string,
  change: (entry: NonNullable<NewChatSettingsDocument[string]>) => NewChatSettingsDocument[string],
): NewChatSettingsDocument {
  return { ...document, [agentId]: change(document[agentId] ?? {}) };
}

export function rememberConfigOption(
  document: NewChatSettingsDocument,
  agentId: string,
  optionId: string,
  value: NewChatConfigValue,
): NewChatSettingsDocument {
  return withAgent(document, agentId, (entry) => ({
    ...entry,
    configOptions: { ...entry.configOptions, [optionId]: value },
  }));
}

export function forgetConfigOption(
  document: NewChatSettingsDocument,
  agentId: string,
  optionId: string,
): NewChatSettingsDocument {
  return withAgent(document, agentId, (entry) => {
    const { [optionId]: _forgotten, ...configOptions } = entry.configOptions ?? {};
    return { ...entry, configOptions };
  });
}

export function rememberMode(
  document: NewChatSettingsDocument,
  agentId: string,
  modeId: string,
): NewChatSettingsDocument {
  return withAgent(document, agentId, (entry) => ({ ...entry, mode: modeId }));
}

export function forgetMode(
  document: NewChatSettingsDocument,
  agentId: string,
): NewChatSettingsDocument {
  return withAgent(document, agentId, (entry) => {
    const { mode: _forgotten, ...rest } = entry;
    return rest;
  });
}

export function rememberLargestContextWindow(
  document: NewChatSettingsDocument,
  agentId: string,
  on: boolean,
): NewChatSettingsDocument {
  return withAgent(document, agentId, (entry) => {
    const { contextWindow: _previous, ...rest } = entry;
    return on ? { ...rest, contextWindow: LARGEST_CONTEXT_WINDOW } : rest;
  });
}

export function rememberModel(
  document: NewChatSettingsDocument,
  agentId: string,
  optionId: string,
  model: { readonly id: string; readonly hasLargerWindow: boolean } | null,
): NewChatSettingsDocument {
  const picked =
    model === null
      ? forgetConfigOption(document, agentId, optionId)
      : rememberConfigOption(document, agentId, optionId, model.id);
  return model?.hasLargerWindow === true
    ? picked
    : rememberLargestContextWindow(picked, agentId, false);
}

export function forgetAgent(
  document: NewChatSettingsDocument,
  agentId: string,
): NewChatSettingsDocument {
  const { [agentId]: _forgotten, ...rest } = document;
  return rest;
}
