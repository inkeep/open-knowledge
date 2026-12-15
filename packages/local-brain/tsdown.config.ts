import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'brain-file-admission': 'src/brain-file-admission.ts',
    'brain-summary': 'src/brain-summary.ts',
    'imported-folder-check-worker': 'src/imported-folder-check-worker.ts',
  },
  platform: 'node',
  target: 'node24',
  format: 'esm',
  dts: { tsconfig: 'tsconfig.build.json' },
  clean: true,
});
