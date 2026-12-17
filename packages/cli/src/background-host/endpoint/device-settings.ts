import {
  createSettingsService,
  type SettingEntry,
  type SettingsAnswer,
  type SettingsList,
  type SettingsStore,
  settingsChangeSchema,
} from '@inkeep/openknowledge-core/settings';

type DeviceList = readonly (SettingEntry & { readonly per: readonly ['device'] })[];

type DeviceBrainList = readonly (SettingEntry & { readonly per: readonly ['device', 'brain'] })[];

interface SettingsResourceOptions<L extends SettingsList> {
  readonly settings: L;
  readonly store: SettingsStore;
  readonly changed: () => void;
  readonly changing?: (
    request: unknown,
  ) => ((answer: SettingsAnswer<L> | undefined) => void) | undefined;
  readonly inTurn?: <T>(
    request: unknown,
    write: () => Promise<T>,
    answered: () => SettingsAnswer<L> | undefined,
  ) => Promise<T>;
}

function createSettingsResource<L extends SettingsList>(options: SettingsResourceOptions<L>) {
  const service = createSettingsService(options);
  return {
    read: () => service.read({ canChange: true }),
    validateChange: (input: unknown) => settingsChangeSchema(options.settings).safeParse(input),
    change: async (input: unknown) => {
      const finish = options.changing?.(input);
      let answer: SettingsAnswer<L> | undefined;
      const write = async () => {
        const outcome = await service.change(input);
        if (outcome.kind === 'stored' || outcome.kind === 'unchanged') answer = outcome.answer;
        if (outcome.kind === 'stored') options.changed();
        return outcome;
      };
      try {
        return await (options.inTurn ? options.inTurn(input, write, () => answer) : write());
      } finally {
        finish?.(answer);
      }
    },
  };
}

export function createDeviceSettings<L extends DeviceList>(options: SettingsResourceOptions<L>) {
  return createSettingsResource(options);
}

export function createDeviceBrainSectionSettings<L extends DeviceBrainList>(
  options: SettingsResourceOptions<L>,
) {
  return createSettingsResource(options);
}

export type LocalEndpointDeviceSettings = ReturnType<typeof createDeviceSettings<DeviceList>>;
