import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { resolveChromeTokensFromCss } from '../../../core/scripts/chrome-resolver.ts';

const LIGHT_PLACEHOLDER = '__OK_CHROME_BG_LIGHT__';
const SIDEBAR_LIGHT_PLACEHOLDER = '__OK_SIDEBAR_BG_LIGHT__';
const DARK_PLACEHOLDER = '__OK_CHROME_BG_DARK__';
const CANVAS_DARK_PLACEHOLDER = '__OK_CANVAS_BG_DARK__';

interface ChromeTokensPluginOptions {
  globalsCssPath?: string;
}

export const GLOBALS_CSS_PATH = fileURLToPath(new URL('../globals.css', import.meta.url));

export function fillChromeTokens(text: string, cssPath: string): string {
  const tokens = resolveChromeTokensFromCss(cssPath);
  return text
    .replaceAll(LIGHT_PLACEHOLDER, tokens.light)
    .replaceAll(SIDEBAR_LIGHT_PLACEHOLDER, tokens.lightSidebar)
    .replaceAll(DARK_PLACEHOLDER, tokens.dark)
    .replaceAll(CANVAS_DARK_PLACEHOLDER, tokens.darkCanvas);
}

export function chromeTokensVitePlugin(options: ChromeTokensPluginOptions = {}): Plugin {
  const cssPath = options.globalsCssPath ?? GLOBALS_CSS_PATH;

  return {
    name: 'ok:chrome-tokens',
    enforce: 'pre',
    buildStart() {
      resolveChromeTokensFromCss(cssPath);
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html: string): string {
        return fillChromeTokens(html, cssPath);
      },
    },
  };
}
