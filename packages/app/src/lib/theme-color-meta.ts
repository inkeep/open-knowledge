import { subscribeColorThemeEpoch } from './color-theme-epoch';
import { resolveTokenHex } from './resolve-token-hex';
import { themeColorTransitionsActive } from './theme-color-transitions';

export function installThemeColorMeta(): () => void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (!meta && !manifest) return () => {};
  const sync = () => {
    const hex = resolveTokenHex('--sidebar');
    if (!hex) return;
    if (meta && meta.content !== hex) meta.content = hex;
    if (manifest && !themeColorTransitionsActive()) {
      const href = new URL(manifest.href);
      href.searchParams.set('color', hex);
      if (manifest.href !== href.href) manifest.href = href.href;
    }
  };
  sync();
  return subscribeColorThemeEpoch(sync);
}
