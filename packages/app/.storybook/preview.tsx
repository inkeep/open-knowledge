import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './preview.css';
import { I18nProvider } from '@lingui/react';
import type { Decorator, Preview } from '@storybook/react-vite';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { COLOR_THEMES, colorThemeMode } from '@/lib/color-themes';
import { i18n } from '@/lib/i18n';
import { COLOR_THEME_ATTRIBUTE } from '@/lib/use-apply-config-color-theme';

const NAMED_THEMES = COLOR_THEMES.filter((theme) => theme.kind !== 'system');

const THEME_ITEMS = [
  { value: 'light', title: 'Light' },
  { value: 'dark', title: 'Dark' },
  ...NAMED_THEMES.map((theme) => ({ value: theme.id, title: theme.label })),
];

function applyTheme(value: unknown) {
  const root = document.documentElement;
  const named = NAMED_THEMES.find((theme) => theme.id === value);
  root.classList.toggle('dark', (named ? colorThemeMode(named.id) : value) === 'dark');
  if (named) root.setAttribute(COLOR_THEME_ATTRIBUTE, named.id);
  else root.removeAttribute(COLOR_THEME_ATTRIBUTE);
}

const withAppProviders: Decorator = (Story, { globals, viewMode }) => {
  applyTheme(globals.theme);
  return (
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        {viewMode === 'docs' ? (
          <div className="rounded-lg bg-background p-6 text-foreground">
            <Story />
          </div>
        ) : (
          <Story />
        )}
      </TooltipProvider>
    </I18nProvider>
  );
};

const preview: Preview = {
  tags: ['autodocs'],
  decorators: [withAppProviders],
  globalTypes: {
    theme: {
      description: 'App color theme',
      toolbar: { title: 'Theme', icon: 'paintbrush', items: THEME_ITEMS, dynamicTitle: true },
    },
  },
  initialGlobals: { theme: 'light' },
  parameters: {
    layout: 'centered',
    controls: { exclude: /^default[A-Z]/ },
    options: { storySort: { method: 'alphabetical' } },
  },
};

export default preview;
