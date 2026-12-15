export const AGENT_DEFAULT_VALUE = 'default';

interface SettingsOption {
  readonly id: string;
  readonly type: string;
  readonly category?: string | null;
}

export function composerSettingsParts<O extends SettingsOption>(options: readonly O[]) {
  const selects = options.filter(
    (option): option is Extract<O, { type: 'select' }> => option.type === 'select',
  );
  const primary = selects.find((option) => option.category === 'model') ?? selects[0];
  const effort = selects.find((option) => option.category === 'thought_level');
  const fast = options.find(
    (option): option is Extract<O, { type: 'boolean' }> =>
      option.type === 'boolean' && option.category === 'model_config' && /fast/i.test(option.id),
  );
  return { primary, effort: effort === primary ? undefined : effort, fast };
}
