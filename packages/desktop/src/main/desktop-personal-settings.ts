import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { LanguagePreference } from '@inkeep/openknowledge-core';
import type { OkThemeSource } from '@inkeep/openknowledge-core/desktop-bridge';
import type { WindowsTerminalShell } from '@inkeep/openknowledge-core/settings';
import { getLogger } from './desktop-logger.ts';
import type { TrustedComputers } from './link-destination-dialog.ts';
import { createMainPersonalSettings } from './personal-settings.ts';
import type { SpellingLanguageChange } from './spellcheck-languages.ts';

export function createDesktopPersonalSettings(
  deps: Parameters<typeof createMainPersonalSettings>[0] & {
    readonly applyTheme: (theme: OkThemeSource, trigger: 'startup' | 'settings') => void;
    readonly applyLanguage: (language: LanguagePreference) => void;
    readonly applySpelling: (enabled: boolean, change: SpellingLanguageChange) => void;
    readonly refreshMenu: () => void;
  },
) {
  const settings = createMainPersonalSettings(deps);
  const appearance = () => ({
    theme: settings.read('appearance.theme').value,
    language: settings.read('appearance.language').value,
  });
  const readableIcon = ({ state, value }: { readonly state: string; readonly value: boolean }) =>
    state === 'unanswered' || state === 'unreadable' ? undefined : value;
  let lastReadableIcon: boolean | undefined;
  settings.subscribe('background.showIcon', (reading) => {
    lastReadableIcon = readableIcon(reading) ?? lastReadableIcon;
  });
  return {
    ...settings,
    current: appearance,
    iconSetting: {
      read: () => readableIcon(settings.read('background.showIcon')) ?? lastReadableIcon,
      subscribe: (listener: () => void) => settings.subscribe('background.showIcon', listener),
    },
    trustedComputers: {
      names: () => settings.read('links.trustedComputers').value,
      canRemember: () => settings.read('links.trustedComputers').canChange,
      remember: (name: string) => settings.addTrustedComputer(name),
    } satisfies TrustedComputers,
    terminalWindowsShell(platform: NodeJS.Platform): WindowsTerminalShell | undefined {
      if (platform !== 'win32') return undefined;
      const reading = settings.read('terminal.windowsShell');
      if (reading.state === 'unanswered' || reading.state === 'unreadable') {
        getLogger('personal-settings').warn(
          {
            setting: 'terminal.windowsShell',
            state: reading.state,
            ...(reading.unreadable === undefined
              ? {}
              : {
                  problem: reading.unreadable.message.replace(
                    reading.unreadable.file,
                    basename(reading.unreadable.file),
                  ),
                  line: reading.unreadable.line,
                  column: reading.unreadable.column,
                }),
          },
          'terminal shell setting not read, so the new tab uses the automatic shell',
        );
      }
      return reading.value === 'automatic' ? undefined : reading.value;
    },
    start() {
      const appearanceNames = ['appearance.theme', 'appearance.language'] as const;
      const started = settings.start(
        deps.hasDeviceAuthority
          ? [
              ...appearanceNames,
              'spelling.checkWhileTyping',
              'spelling.languages',
              'diagnostics.record',
              'updates.mode',
              'background.showIcon',
              'terminal.windowsShell',
              'agents.trustedBrains',
              'links.trustedComputers',
            ]
          : appearanceNames,
      );

      if (!started) return;
      let enabled = settings.read('spelling.checkWhileTyping').value;
      let languages = settings.read('spelling.languages').value;
      deps.applySpelling(enabled, { kind: 'set', languages });
      deps.applyTheme(appearance().theme, 'startup');
      deps.applyLanguage(appearance().language);

      const applySpellingChange = () => {
        const nextEnabled = settings.read('spelling.checkWhileTyping').value;
        const next = settings.read('spelling.languages');
        const changed = !isDeepStrictEqual(languages, next.value);
        if (!changed && enabled === nextEnabled) return;
        const reset =
          changed && languages.length > 0 && next.value.length === 0 && next.state === 'answered';
        enabled = nextEnabled;
        languages = next.value;
        deps.applySpelling(
          enabled,
          reset ? { kind: 'reset' } : changed ? { kind: 'set', languages } : { kind: 'keep' },
        );
      };
      settings.subscribe('spelling.checkWhileTyping', (reading, previous) => {
        applySpellingChange();
        if (reading.value !== previous.value || reading.canChange !== previous.canChange)
          deps.refreshMenu();
      });
      settings.subscribe('spelling.languages', applySpellingChange);
      settings.subscribe('appearance.theme', (reading, previous) => {
        if (reading.value !== previous.value) deps.applyTheme(reading.value, 'settings');
      });
      settings.subscribe('appearance.language', (reading, previous) => {
        if (reading.value !== previous.value) deps.applyLanguage(reading.value);
      });
    },
  };
}
