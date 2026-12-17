import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { expect, it, vi } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { userMcpTarget } from './editors.ts';
import { readExistingMcpEntry, writeUserMcpConfigs } from './mcp-config-write.ts';
import { expectedOssLauncher, ossBundle, useOssWrapper } from './oss-wrapper.test-helper.ts';
import { bootStartServer } from './start.ts';

it('repairs a moved OSS launcher only on explicit reconnect, leaving startup read-only', async ({
  onTestFinished,
}) => {
  const root = createTempDirFactory(onTestFinished)('ok-oss-reconnect-');
  const home = join(root, 'home');
  const cwd = join(root, 'brain');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(cwd, '.openknowledge'), { recursive: true });
  writeFileSync(join(cwd, '.openknowledge', 'config.yml'), '');
  onTestFinished(() => vi.unstubAllEnvs());
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
  vi.stubEnv('OPENKNOWLEDGE_RECLAIM_DISABLE', undefined);

  const earlier = useOssWrapper(root);
  const target = userMcpTarget('claude');
  const config = target.configPath('', home);
  const connect = () => writeUserMcpConfigs({ home, editors: ['claude'], replaceEntry: true });
  expect(await connect()).toMatchObject([{ action: 'written' }]);
  expect(readExistingMcpEntry(target, '', home)).toEqual(expectedOssLauncher(earlier));
  const saved = readFileSync(config, 'utf8');

  const current = ossBundle(root, 'Applications');
  process.execPath = current.execPath;
  rmSync(earlier);
  const server = await bootStartServer({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    cwd,
    host: '127.0.0.1',
    port: 0,
    skipAutoInit: true,
  });
  onTestFinished(() => server.destroy());
  expect(readFileSync(config, 'utf8')).toBe(saved);

  expect(await connect()).toMatchObject([{ action: 'overwritten' }]);
  expect(readExistingMcpEntry(target, '', home)).toEqual(expectedOssLauncher(current.wrapper));
});
