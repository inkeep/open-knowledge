import { useLingui } from '@lingui/react/macro';
import { COLOR_THEMES, savedThemesForAppearance } from '@/lib/color-themes';
import {
  buildModeCards,
  type ModeCardCopy,
  type ModeCards,
  resolveSlotPalette,
  type SavedThemeListing,
  type SlotInput,
} from '@/lib/mode-cards';
import { useOptionalSavedThemesClient } from '@/lib/saved-themes-client';
import { usePersonalConnection } from '@/settings/root/personal-connection';
import { useSettingValue } from '@/settings/root/use-setting';

function useModeCardCopy(): ModeCardCopy {
  const { t } = useLingui();
  return {
    defaultName: t`Default`,
    unresolved: (stem) => {
      const shownName = t`Default`;
      return stem === null
        ? t`Assigned theme unavailable, showing ${shownName}`
        : t`Saved theme ${stem} unavailable, showing ${shownName}`;
    },
    split: (light, dark) => t`${light} / ${dark}`,
    splitSpoken: (light, dark) => t`Light: ${light}. Dark: ${dark}.`,
  };
}

interface SavedThemeListState {
  readonly canSaveThemes: boolean;
  readonly loaded: boolean;
  readonly loadError: boolean;
}

function savedThemeListing(client: SavedThemeListState | null): SavedThemeListing {
  if (client === null || !client.canSaveThemes) return 'unlisted';
  if (client.loaded) return 'listed';
  return client.loadError ? 'unlisted' : 'loading';
}

export function useModeCards(): ModeCards {
  const colorThemeLight = useSettingValue('appearance.colorThemeLight');
  const colorThemeDark = useSettingValue('appearance.colorThemeDark');
  const { savedThemesInUse } = usePersonalConnection();
  const client = useOptionalSavedThemesClient();
  const copy = useModeCardCopy();
  const appearance = { colorThemeLight, colorThemeDark };
  const inUse = savedThemesForAppearance(savedThemesInUse);
  const themes = [
    ...inUse,
    ...(client?.themes ?? COLOR_THEMES).filter(
      (theme) => !inUse.some((saved) => saved.id === theme.id),
    ),
  ];
  const input: SlotInput = {
    appearance,
    themes,
    savedThemes: savedThemeListing(client),
  };
  return buildModeCards(
    { light: resolveSlotPalette('light', input), dark: resolveSlotPalette('dark', input) },
    { copy },
  );
}
