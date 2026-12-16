import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import type { SupportedLocale } from '@inkeep/openknowledge-core/i18n/locales';
import { LocalMySettingsSchema } from '@inkeep/openknowledge-core/local-api';
import { onTestFinished } from 'vitest';
import { terminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { editorWindowMinSize } from '../../../desktop/src/main/window-min-size.ts';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';

type Platform = OkDesktopBridge['platform'];
export type HeaderLocale = SupportedLocale | 'pseudo';

export const HEADER_INSTANCE_NAME = 'wt-layout-header-buttons';
export const CAPTION_WIDTH = { win32: 138, linux: 113 } as const;

export interface HeaderWindowOptions {
  readonly platform: Platform;
  readonly locale: HeaderLocale;
  readonly beta?: boolean;
  readonly viewport?: BrainWindowOptions['viewport'];
  readonly captionReserve?: 'preset' | 'synced';
  readonly instance?: { readonly label: string; readonly appVersion: string };
}

export async function openHeaderWindow(options: HeaderWindowOptions) {
  const { platform, locale, beta } = options;
  const root = document.documentElement;
  const platformClass = `electron-platform-${platform}`;
  const initialLanguage = root.lang;
  const initialDirection = root.dir;
  const reserve = '--ok-titlebar-reserve-right';
  root.classList.add('electron-mode', platformClass);
  if (platform !== 'darwin' && options.captionReserve !== 'synced') {
    root.style.setProperty(reserve, `${CAPTION_WIDTH[platform]}px`);
  }
  onTestFinished(() => {
    root.lang = initialLanguage;
    root.dir = initialDirection;
    root.classList.remove('electron-mode', platformClass);
    root.style.removeProperty(reserve);
  });
  const viewport = options.viewport ?? editorWindowMinSize(platform);
  const language = locale === 'pseudo' ? 'en' : locale;
  await openBrainWindow({
    viewport,
    documents: ['note.md'],
    reloadSearch: locale === 'pseudo' ? new URLSearchParams({ lang: 'pseudo' }) : undefined,
    threads: [],
    terminal: terminalPaneAnswers(),
    members: {
      platform,
      instanceLabel: options.instance?.label ?? (beta ? HEADER_INSTANCE_NAME : null),
      ...(options.instance === undefined ? {} : { appVersion: options.instance.appVersion }),
      menu: { dispatch: async () => undefined },
    },
    answers: {
      stateQuery: () => ({ schemaIncompatibility: null }),
    },
    prepare: (endpoint) => {
      const stored = endpoint.personalSettings.set({ 'appearance.language': language });
      endpoint.answerLocal('me.settings.get', async () => {
        await stored;
        return LocalMySettingsSchema.parse(await endpoint.personalSettings.read());
      });
    },
  });
  return viewport;
}
