import { fileURLToPath } from 'node:url';
import { lingui } from '@lingui/vite-plugin';
import react, { type Options, type ReactCompilerOptions } from '@vitejs/plugin-react';
import type { PluginOption } from 'vite';

const LINGUI_CONFIG_PATH = fileURLToPath(new URL('./lingui.config.ts', import.meta.url));

const reactCompilerConfig: ReactCompilerOptions = {
  panicThreshold: 'all_errors',
  environment: {
    validateNoDerivedComputationsInEffects: true,
    validateNoImpureFunctionsInRender: true,
  },
};

export const RENDERER_REACT_OPTIONS = { compiler: reactCompilerConfig } satisfies Options;

export function rendererTransforms(reactOptions: Options = RENDERER_REACT_OPTIONS): PluginOption[] {
  // WARN: lingui() must stay before react(): the Lingui macro has to expand before React Compiler runs.
  return [lingui({ macroTransform: true, configPath: LINGUI_CONFIG_PATH }), react(reactOptions)];
}
