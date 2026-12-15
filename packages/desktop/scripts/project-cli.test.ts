import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { withCloudProjectCli } from './project-cli.mjs';

const base = {
  extraResources: [{ from: 'legacy', to: 'cli/dist' }],
  mac: { extraResources: [{ from: 'resources/cli/bin/ok.sh', to: 'cli/bin/ok.sh' }] },
};

test.each([
  ['cloud', 'openknowledge-cloud'],
  ['stable', 'openknowledge'],
  ['beta', 'openknowledge-beta'],
  ['legacy-beta', 'openknowledge'],
])(
  '%s adds the lean project bundle and a launcher named %s, retaining the MCP resource',
  (variant, command) => {
    const result = withCloudProjectCli(base, variant);
    expect(result.extraResources).toContainEqual({
      from: '../cli/project',
      to: 'cli/project',
      filter: ['**/*.mjs'],
    });
    expect(result.extraResources).toContainEqual(base.extraResources[0]);
    expect(result.mac.extraResources).toContainEqual({
      from: 'resources/cli/bin/openknowledge.sh',
      to: `cli/bin/${command}.sh`,
    });
    expect(result.mac.extraResources).toContainEqual(base.mac.extraResources[0]);
  },
);

test('the npm package ships the project command line beside the main one', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../cli/package.json', import.meta.url), 'utf8'));
  expect(pkg.files).toEqual(expect.arrayContaining(['dist', 'project/*.mjs']));
  expect(pkg.bin).toEqual({ openknowledge: 'dist/cli.mjs' });
});
