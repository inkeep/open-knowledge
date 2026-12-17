import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveFederated } from '@inkeep/openknowledge-server/brain-forwarding';
import { expect, onTestFinished, test } from 'vitest';
import { switchedServerFolders } from '../../brain/synced-folder-registry.test-helper.ts';
import { cloudTestToken } from './cloud-token.test-helper.ts';
import { createGatewayBrains } from './gateway-brains.ts';
import { createLocalBrains } from './local-brains.ts';
import { createSqliteBrains } from './sqlite-bridge/brains.ts';
import { createCloudBrains } from './sqlite-bridge/cloud.ts';
import { startingPlaceAt } from './starting-place.ts';

test.each(['gateway', 'direct'])(
  '%s MCP uses only the selected server for folder defaults and hints',
  async (mode) => {
    const { home, stateRoot, active, dormant, fetch, registry } = switchedServerFolders();
    const before = readFileSync(registry);
    const discover = () => [];
    const cloud = createCloudBrains({ home, fetch, readToken: async () => cloudTestToken('user') });
    const gateway =
      mode === 'gateway'
        ? createGatewayBrains({
            discover,
            stateRoot,
            cloud,
            selectedServer: 'https://selected.test',
            local: createLocalBrains({ discover, stateRoot }),
            startingPlace: {
              ask: async (cwd) => startingPlaceAt(cwd, stateRoot),
              generation: () => 'one',
            },
          })
        : undefined;
    if (gateway) onTestFinished(() => gateway.close());
    const view = (cwd: string) => {
      if (gateway) return gateway.brainsFor({ cwd });
      const brains = createSqliteBrains({
        startupCwd: cwd,
        brainsRoot: join(stateRoot, 'brains'),
        cloud,
        discover,
      });
      onTestFinished(() => brains.close());
      return brains;
    };
    const [one, two] = await cloud.list();
    expect(two?.projectId).toBe('p2');
    if (one?.projectId !== 'p1') throw new Error('Expected p1 on the selected server');
    const selected = view(active);
    expect(await resolveFederated(selected, undefined)).toMatchObject({
      ok: true,
      project: { projectId: 'p1', folder: active },
    });
    expect(await selected.folderBound?.(one)).toBe(true);
    const other = view(dormant);
    expect.soft(await other.folderBound?.(one)).toBe(false);
    expect(await resolveFederated(other, undefined)).toMatchObject({
      ok: false,
      error: { code: 'brain-required' },
    });
    expect(readFileSync(registry)).toEqual(before);
  },
);
