import { globSync } from 'node:fs';
import { defineConfig } from 'tsdown';
import { isTestOnlySourceFile } from '../../test-support/test-only-source-file.mjs';

export default defineConfig({
  entry: Object.fromEntries(
    globSync('src/**/*.ts')
      .filter((file) => !isTestOnlySourceFile(file))
      .map((file) => [file.replaceAll('\\', '/').slice(4, -3), file]),
  ),
  format: 'esm',
  platform: 'node',
  target: 'node24',
  dts: { tsconfig: 'tsconfig.build.json' },
  clean: true,
});
