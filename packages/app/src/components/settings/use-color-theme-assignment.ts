import { classifySettingSource } from '@inkeep/openknowledge-core/settings';
import { useLingui } from '@lingui/react/macro';
import { useTheme } from 'next-themes';
import {
  type ColorTheme,
  type ColorThemeSelection,
  type ColorThemeSelectionInput,
  resolveModePreference,
  savedThemesForAppearance,
  storedSlotIds,
} from '@/lib/color-themes';
import { recordSavedThemeAssignment } from '@/lib/saved-themes-telemetry';
import type { SlotMode } from '@/lib/theme-paint';
import {
  type ApplyColorThemeInput,
  applyColorThemeToDom,
} from '@/lib/use-apply-config-color-theme';
import { useSavedCheck } from '@/settings/kit/settings-row-write';
import { useSettingsSection } from '@/settings/kit/settings-section';
import { usePersonalConnection } from '@/settings/root/personal-connection';
import type { SettingsChangeFor } from '@/settings/root/setting-names';
import { useSetting, useSettingsChange } from '@/settings/root/use-setting';

type ColorThemeSetting = 'appearance.colorThemeLight' | 'appearance.colorThemeDark';

export interface ColorThemeAssignmentPlan {
  readonly next: ColorThemeSelection;
  readonly change: SettingsChangeFor<ColorThemeSetting> | undefined;
}

export interface ColorThemeAssignmentInput {
  readonly appearance: ColorThemeSelectionInput | undefined;
  readonly selection: ColorThemeSelection;
  readonly slot: SlotMode;
  readonly id: string;
}

export function planColorThemeAssignment(
  input: ColorThemeAssignmentInput,
): ColorThemeAssignmentPlan {
  const next = { ...input.selection, [input.slot]: input.id };
  const name = input.slot === 'light' ? 'appearance.colorThemeLight' : 'appearance.colorThemeDark';
  return {
    next,
    change:
      storedSlotIds(input.appearance)[input.slot] === input.id
        ? undefined
        : { set: { [name]: input.id } },
  };
}

type AssignmentOutcome =
  | { readonly kind: 'idle' }
  | { readonly kind: 'saved' }
  | { readonly kind: 'rejected'; readonly message: string };

export interface ColorThemeAssignment {
  assign(
    slot: SlotMode,
    id: string,
    selection: ColorThemeSelection,
    themes: readonly ColorTheme[],
  ): void;
  reset(): void;
  readonly outcome: AssignmentOutcome;
  readonly appearance: ColorThemeSelectionInput;
  readonly slotMode: SlotMode;
}

export function useColorThemeAssignment(): ColorThemeAssignment {
  const { t } = useLingui();
  const section = useSettingsSection();
  const { setTheme, systemTheme } = useTheme();
  const { readSavedThemesInUse } = usePersonalConnection();
  const light = useSetting('appearance.colorThemeLight');
  const dark = useSetting('appearance.colorThemeDark');
  const mode = useSetting('appearance.theme');
  const modePreference = mode.entry?.value;
  const appearance = { colorThemeLight: light.entry?.value, colorThemeDark: dark.entry?.value };
  const write = useSavedCheck(
    useSettingsChange('appearance.colorThemeLight', {
      setting: t`Color theme`,
      identity: 'theme-gallery',
      location: section.location,
      open: section.open,
      inlineOutcome: { shows: () => true },
    }),
  );
  const slotMode = resolveModePreference(modePreference, systemTheme === 'dark');
  const outcome: AssignmentOutcome =
    write.status === 'saved'
      ? { kind: 'saved' }
      : write.status === 'idle'
        ? { kind: 'idle' }
        : {
            kind: 'rejected',
            message: write.status === 'unconfirmed' ? t`There was a problem` : t`Not saved`,
          };
  function paint(input: ApplyColorThemeInput): void {
    setTheme(applyColorThemeToDom(input) ?? input.modePreference ?? 'system');
  }

  return {
    assign(slot, id, selection, themes) {
      const plan = planColorThemeAssignment({
        appearance,
        selection: storedSlotIds(appearance),
        slot,
        id,
      });
      if (plan.change === undefined) return;
      const sent = write.commit(plan.change, {
        onSaved: () => recordSavedThemeAssignment({ ...selection, [slot]: id }),
        onFailed: (error) => {
          const savedThemesInUse = readSavedThemesInUse();
          if (error.failure.kind === 'superseded' || savedThemesInUse === undefined) return;
          const preference = mode.readHeld()?.value;
          paint({
            selection: storedSlotIds({
              colorThemeLight: light.readHeld()?.value,
              colorThemeDark: dark.readHeld()?.value,
            }),
            modePreference: preference,
            slotMode: resolveModePreference(preference, systemTheme === 'dark'),
            themes: savedThemesForAppearance(savedThemesInUse),
          });
        },
      });
      if (!sent) return;
      const savedThemesInUse = readSavedThemesInUse() ?? [];
      paint({
        selection: plan.next,
        modePreference,
        slotMode,
        themes: [
          ...savedThemesForAppearance(savedThemesInUse),
          ...themes.filter((theme) => theme.id === id),
        ],
      });
    },
    reset() {
      const reset: ColorThemeSetting[] = [];
      if (classifySettingSource(light.source) !== 'default')
        reset.push('appearance.colorThemeLight');
      if (classifySettingSource(dark.source) !== 'default') reset.push('appearance.colorThemeDark');
      if (reset.length > 0) write.commit({ reset });
    },
    outcome,
    appearance,
    slotMode,
  };
}
