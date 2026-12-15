import { resolve } from 'node:path';
import type { Alias } from 'vite';

export const SHIKI_SHIMS = {
  shiki: 'src/lib/shiki-bundle-shim.ts',
  'shiki/wasm': 'src/lib/shiki-wasm-shim.ts',
  '@pierre/theming/themes': 'src/lib/pierre-theming-themes-shim.ts',
} as const;

function exactly(specifier: string): RegExp {
  return new RegExp(`^${specifier.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`);
}

export function rendererShikiShimAliases(appRoot: string): Alias[] {
  return Object.entries(SHIKI_SHIMS).map(([specifier, file]) => ({
    find: exactly(specifier),
    replacement: resolve(appRoot, file),
  }));
}
