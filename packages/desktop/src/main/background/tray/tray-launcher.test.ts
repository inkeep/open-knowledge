import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  readLaunchRequest,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { afterEach, expect, test } from 'vitest';
import { BACKGROUND_START_TRIES } from '../start-tries.ts';
import type { TrayLaunchTrigger } from './host-connector.ts';
import { createTrayLauncher } from './tray-launcher.ts';

const start = Date.UTC(2026, 9, 15, 12);
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function rig() {
  const home = mkdtempSync(join(tmpdir(), 'ok-tray-launcher-'));
  homes.push(home);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const spawned: TrayLaunchTrigger[] = [];
  const logged: string[] = [];
  let now = start;
  const launcher = createTrayLauncher({
    paths,
    spawnHost: (trigger) => spawned.push(trigger),
    now: () => now,
    log: (_fields, message) => logged.push(message),
  });
  return {
    paths,
    launcher,
    spawned,
    logged,
    advance: (ms: number) => {
      now += ms;
    },
    at: () => new Date(now),
  };
}

const trip = (t: ReturnType<typeof rig>) => {
  for (let launch = 0; launch < BACKGROUND_START_TRIES; launch++) t.launcher.launch('menu');
  expect(t.launcher.launch('menu')).toBe('refused');
};

test('automatic relaunches stop at the limit within five minutes and resume after it', () => {
  const t = rig();
  trip(t);
  expect(t.spawned).toEqual(['menu', 'menu', 'menu']);
  expect(t.logged).toEqual([
    'tray host launch refused: launch limit reached; Restart in the tray menu clears the limit',
  ]);
  t.advance(300_000);
  expect(t.launcher.launch('menu')).toBe('launched');
});

test('a freshly started tray does not replace a pending user Start with its login launch', () => {
  const t = rig();
  writeLaunchRequest(t.paths, { trigger: 'user', by: 'app' }, t.at());
  expect(t.launcher.launch('login')).toBe('launched');
  expect(t.spawned).toEqual(['user']);
  expect(readLaunchRequest(t.paths, start)?.by).toBe('app');
});

test('a reset lets a tripped tray launch again as the user start, which counts toward the next limit', () => {
  const t = rig();
  trip(t);
  expect(t.launcher.launch('user')).toBe('refused');
  t.launcher.reset();
  expect(t.launcher.launch('user')).toBe('launched');
  expect(t.spawned.at(-1)).toBe('user');
  expect(readLaunchRequest(t.paths, start)).toMatchObject({ trigger: 'user', by: 'tray' });
  expect(t.launcher.launch('menu')).toBe('launched');
  expect(t.launcher.launch('menu')).toBe('launched');
  expect(t.launcher.launch('menu')).toBe('refused');
});

test('a user request older than a minute is no longer a pending Start', () => {
  const t = rig();
  writeLaunchRequest(t.paths, { trigger: 'user', by: 'app' }, t.at());
  t.advance(61_000);
  expect(t.launcher.launch('login')).toBe('launched');
  expect(t.spawned).toEqual(['login']);
  expect(readLaunchRequest(t.paths, start + 61_000)).toMatchObject({ trigger: 'login' });
});

test('an automatic launch replaces a pending request that is not a user Start', () => {
  const t = rig();
  writeLaunchRequest(t.paths, { trigger: 'app' }, t.at());
  t.launcher.launch('menu');
  expect(readLaunchRequest(t.paths, start)?.trigger).toBe('menu');
  expect(t.spawned).toEqual(['menu']);
});
