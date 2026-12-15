import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { confirmGatewayOwner } from '@inkeep/openknowledge-core/server';
import { assessLockHolder, verdictHoldsLock } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  CLI_ENTRY,
  createHostHome,
  type HostHome,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { launchBackgroundHost } from './launch.ts';

const SEEN_WITHIN = { timeout: 30_000, interval: 200 };

let hostHome: HostHome;

beforeEach(() => {
  hostHome = createHostHome();
});

afterEach(async () => {
  await stopHostAndServers(hostHome.paths);
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

function listed(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function linuxCensus(homes: readonly string[]): string[] {
  const autostart = ['/etc/xdg/autostart', ...homes.map((home) => join(home, '.config/autostart'))];
  const enabledUnits = [
    '/etc/systemd/user',
    '/usr/lib/systemd/user',
    '/lib/systemd/user',
    ...homes.map((home) => join(home, '.config/systemd/user')),
  ].flatMap((root) =>
    listed(root)
      .filter((entry) => /\.(wants|requires)$/.test(entry))
      .flatMap(listed),
  );
  const userUnits = homes.flatMap((home) => listed(join(home, '.config/systemd/user')));
  return [...new Set([...autostart.flatMap(listed), ...enabledUnits, ...userUnits])].sort();
}

function plantedEntry(home: string): string {
  const folder = join(home, '.config/autostart');
  mkdirSync(folder, { recursive: true });
  const entry = join(folder, 'planted-by-this-test.desktop');
  writeFileSync(entry, '[Desktop Entry]\nType=Application\nName=planted\nExec=true\n');
  return entry;
}

test.skipIf(process.platform !== 'linux')(
  'a call that starts the process registers nothing with the system',
  async () => {
    const homes = [homedir(), hostHome.home];
    const planted = plantedEntry(hostHome.home);
    const before = linuxCensus(homes);
    expect(
      before,
      'the census did not list the entry planted where the started process would register',
    ).toContain(planted);

    const launched = launchBackgroundHost({
      cliEntry: CLI_ENTRY,
      trigger: 'cli',
      env: { ...hostHome.env, XDG_CONFIG_HOME: join(hostHome.home, '.config') },
      accountHome: hostHome.home,
      log: () => undefined,
    });
    expect(launched.refused).toBeUndefined();
    await expect
      .poll(async () => {
        const owner = await confirmGatewayOwner(hostHome.paths, {
          client: 'cli',
          version: 'test',
          lock: { assess: assessLockHolder, holds: verdictHoldsLock },
        });
        owner?.control.close();
        return owner?.discovery.host ?? null;
      }, SEEN_WITHIN)
      .toBe('cli');

    expect(linuxCensus(homes)).toEqual(before);
  },
  90_000,
);
