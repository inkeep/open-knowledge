export const DEFAULT_COMPONENTS_SOURCE_PATH =
  'packages/app/src/editor/components/default-components.tsx';
export const DEFAULT_COMPONENTS_MODULE_PATH =
  'packages/core/src/registry/default-components.generated.ts';
export const APP_TSCONFIG_PATH = 'packages/app/tsconfig.json';

export const ROUND_READS = {
  test: './generate-default-components.uncached.test.ts',
  reads:
    'the default components TSDoc file and the core modules it imports, the generated module it compares, the package, TypeScript and Biome configuration, and the lockfile that pins the TypeScript and Biome versions',
  include: [
    DEFAULT_COMPONENTS_SOURCE_PATH,
    DEFAULT_COMPONENTS_MODULE_PATH,
    APP_TSCONFIG_PATH,
    'tsconfig.json',
    'biome.jsonc',
    'packages/{app,core}/package.json',
    'pnpm-lock.yaml',
  ],
  roots: ['packages/core/src/constants/upload.ts', 'packages/core/src/custom-components.ts'],
};
