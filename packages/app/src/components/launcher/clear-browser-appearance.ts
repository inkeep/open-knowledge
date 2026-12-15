import { localItem } from '@/lib/browser-storage/web-storage';
import { COLOR_THEME_PAIR_STORAGE_KEY } from '@/lib/use-apply-config-color-theme';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';

export function clearBrowserAppearance(): void {
  for (const name of ['ok-theme-v1', COLOR_THEME_PAIR_STORAGE_KEY, LANGUAGE_CACHE_STORAGE_KEY]) {
    localItem(name, {
      per: 'app',
      because: 'The browser entry pages share the appearance used for their first paint.',
    }).remove();
  }
}
