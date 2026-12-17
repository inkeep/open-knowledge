import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildManagedServerEntry } from './editors.ts';
import { buildUninstallPlan, runRemoval } from './removal-plan.ts';

vi.hoisted(() => {
  vi.resetModules();
});
vi.mock('../../../core/src/constants/isolated-profile.ts', () => ({
  ISOLATED_PROFILE: {
    id: '0011223344556677',
    cloudOrigin: 'https://api.example.test',
    siteOrigin: 'https://site.example.test',
  },
}));

test.each([false, true])(
  'internal cleanup removes only selected records and launchers (purge: %s)',
  async (purgeContent) => {
    const home = mkdtempSync(join(tmpdir(), 'internal-cleanup-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const product = currentDesktopProduct();
    expect(product.userHomeDirName).toBe('.openknowledge-internal-0011223344556677');
    const selected = join(home, 'selected');
    const kept = join(home, 'kept');
    const shared = join(home, '.openknowledge', 'skills');
    mkdirSync(shared, { recursive: true });
    const other = { command: 'openknowledge-cloud', args: ['mcp'] };
    for (const folder of [selected, kept]) {
      mkdirSync(folder);
      const lock = brainLockDir(folder, 'folder', home);
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, 'manifest.json'), 'retained');
      writeFileSync(
        join(folder, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            [product.mcpServerName]: buildManagedServerEntry({ mode: 'published' }),
            'openknowledge-cloud': other,
          },
        }),
      );
    }
    const plan = buildUninstallPlan({
      home,
      platform: 'linux',
      host: 'example.test',
      lockDirs: [],
      markers: [],
      selectedBrainRoots: [selected],
      purgeContent,
    });
    const ops = plan.ops.filter((op) => op.folderPath || op.group === 'Global directory');
    const result = await runRemoval(
      { ops },
      { stopServer: async () => ({ stopped: 0, failed: [] }) },
    );
    expect(result.failed).toEqual([]);
    expect(existsSync(brainLockDir(selected, 'folder', home))).toBe(false);
    expect(readFileSync(join(brainLockDir(kept, 'folder', home), 'manifest.json'), 'utf8')).toBe(
      'retained',
    );
    expect(existsSync(shared)).toBe(true);
    expect(JSON.parse(readFileSync(join(selected, '.mcp.json'), 'utf8')).mcpServers).toEqual({
      'openknowledge-cloud': other,
    });
    expect(
      JSON.parse(readFileSync(join(kept, '.mcp.json'), 'utf8')).mcpServers[product.mcpServerName],
    ).toBeDefined();
  },
);
