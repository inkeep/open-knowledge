import { defineConfig } from 'tsdown';
import { brainBundleGuard } from './scripts/brain-bundle-guard.ts';
import configs from './tsdown.config.ts';

const standalone = configs[0];
if (!standalone) throw new Error('The standalone CLI bundler configuration is missing');

export default defineConfig({
  ...standalone,
  entry: { openknowledge: 'src/brain-cli.ts' },
  outDir: 'project',
  clean: true,
  inputOptions(options, format, context) {
    if (typeof standalone.inputOptions === 'function')
      standalone.inputOptions(options, format, context);
    options.resolve = {
      ...options.resolve,
      conditionNames: ['@inkeep/source', 'node', 'import', 'default'],
    };
    return options;
  },
  plugins: [standalone.plugins, brainBundleGuard()],
});
