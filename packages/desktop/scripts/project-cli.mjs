import { DESKTOP_VARIANTS } from '../src/shared/desktop-variant.ts';

export function withCloudProjectCli(config, variantName) {
  return {
    ...config,
    extraResources: [
      ...(config.extraResources ?? []),
      { from: '../cli/project', to: 'cli/project', filter: ['**/*.mjs'] },
    ],
    mac: {
      ...config.mac,
      extraResources: [
        ...(config.mac?.extraResources ?? []),
        {
          from: 'resources/cli/bin/openknowledge.sh',
          to: `cli/bin/${DESKTOP_VARIANTS[variantName].cliCommandName}.sh`,
        },
      ],
    },
  };
}
