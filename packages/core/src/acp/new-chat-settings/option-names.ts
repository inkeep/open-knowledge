import type { SessionConfigOption, SessionModeState } from '@agentclientprotocol/sdk';

export function configValueName(option: SessionConfigOption, value: string): string | undefined {
  if (option.type !== 'select') return undefined;
  for (const entry of option.options) {
    if ('value' in entry) {
      if (entry.value === value) return entry.name;
    } else {
      const found = entry.options.find((choice) => choice.value === value);
      if (found !== undefined) return found.name;
    }
  }
  return undefined;
}

export function sessionModeName(
  modes: Pick<SessionModeState, 'availableModes'> | null | undefined,
  configOptions: readonly SessionConfigOption[] | null | undefined,
  modeId: string,
): string | undefined {
  const fromModes = modes?.availableModes.find((mode) => mode.id === modeId)?.name;
  if (fromModes !== undefined) return fromModes;
  for (const option of configOptions ?? []) {
    if (option.category !== 'mode') continue;
    const name = configValueName(option, modeId);
    if (name !== undefined) return name;
  }
  return undefined;
}
