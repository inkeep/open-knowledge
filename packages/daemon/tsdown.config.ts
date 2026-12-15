import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    bindings: 'src/bindings/index.ts',
    concurrency: 'src/concurrency.ts',
    containment: 'src/containment.ts',
    'git-coverage': 'src/git-coverage/index.ts',
    'staging-roots': 'src/bindings/staging-roots.ts',
  },
  unbundle: false,
  format: 'esm',
  dts: { tsconfig: 'tsconfig.build.json' },
  clean: true,
});
