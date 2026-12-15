import { resolve } from 'node:path';

export const RENDERER_HTML_ENTRIES = {
  index: 'index.html',
  uninstall: 'uninstall.html',
} as const satisfies Record<string, `${string}.html`>;

export type RendererEntryName = keyof typeof RENDERER_HTML_ENTRIES;

/**
 * Absolute `rollupOptions.input` map for a renderer build rooted at `appRoot`.
 *
 * The `Record<RendererEntryName, …>` return type is load-bearing: adding a key
 * to `RENDERER_HTML_ENTRIES` fails typecheck here until it is wired in, which
 * is what keeps the map and the input in lockstep.
 */
export function rendererHtmlInput(appRoot: string): Record<RendererEntryName, string> {
  return {
    index: resolve(appRoot, RENDERER_HTML_ENTRIES.index),
    uninstall: resolve(appRoot, RENDERER_HTML_ENTRIES.uninstall),
  };
}
