import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMenuModel } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createActivity } from './activity.ts';

let dir: string;
let clock: number;
const now = () => clock;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ok-menu-model-'));
  clock = 1_000_000;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('connections count once each, and drop after ten idle minutes', () => {
  const removed: string[] = [];
  const activity = createActivity({
    path: join(dir, 'activity.json'),
    now,
    onConnectionRemoved: (id) => removed.push(id),
  });
  activity.connection('c1', {});
  clock += 1_000;
  activity.connection('c2', {});
  activity.connection('c1', {});
  expect(activity.connections()).toBe(2);
  clock += 10 * 60_000;
  expect(activity.connections()).toBe(0);
  expect(removed.sort()).toEqual(['c1', 'c2']);
});

test('a heartbeating connection stays past ten idle minutes, and goes when its heartbeats stop or its pipe exits', () => {
  const ended = new Set<number>();
  const removed: string[] = [];
  const activity = createActivity({
    path: join(dir, 'activity.json'),
    now,
    isAlive: (pid) => !ended.has(pid),
    onConnectionRemoved: (id) => removed.push(id),
  });
  const beat = (id: string, pipePid: number) => activity.connection(id, { heartbeat: { pipePid } });
  beat('a', 900);
  beat('b', 901);
  for (let minute = 0; minute < 12; minute++) {
    clock += 60_000;
    beat('a', 900);
    if (minute < 2) beat('b', 901);
  }
  expect(activity.connections()).toBe(1);
  expect(removed).toEqual(['b']);
  ended.add(900);
  expect(activity.connections()).toBe(0);
  expect(removed).toEqual(['b', 'a']);
});

test('the next expiry is the instant the soonest connection drops, and none is due once every one has gone', () => {
  const activity = createActivity({ path: join(dir, 'activity.json'), now, isAlive: () => true });
  expect(activity.nextExpiry()).toBeNull();
  activity.connection('idle', {});
  clock += 2 * 60_000;
  activity.connection('pipe', { heartbeat: { pipePid: 900 } });
  const due = activity.nextExpiry();
  expect(due).toBe(clock + 3 * 60_000);
  clock = (due ?? 0) - 1;
  expect(activity.connections()).toBe(2);
  clock = due ?? 0;
  expect(activity.connections()).toBe(1);
  expect(activity.nextExpiry()).toBe(1_000_000 + 10 * 60_000);
  clock = 1_000_000 + 10 * 60_000;
  expect(activity.connections()).toBe(0);
  expect(activity.nextExpiry()).toBeNull();
});

test('a heartbeating connection is due a check once it misses two heartbeats at its own pace, and drops then if its pipe has exited', () => {
  const ended = new Set<number>();
  const activity = createActivity({
    path: join(dir, 'activity.json'),
    now,
    isAlive: (pid) => !ended.has(pid),
  });
  const beat = () => activity.connection('pipe', { heartbeat: { pipePid: 900 } });
  expect(activity.nextOverdue()).toBeNull();
  activity.connection('idle', {});
  expect(activity.nextOverdue()).toBeNull();

  beat();
  expect(activity.nextOverdue()).toBe(clock + 2 * 60_000);
  clock += 5_000;
  beat();
  expect(activity.nextOverdue()).toBe(clock + 2 * 5_000);
  clock += 100;
  beat();
  expect(activity.nextOverdue()).toBe(clock + 2 * 1_000);

  const due = activity.nextOverdue() ?? 0;
  clock = due - 1;
  expect(activity.nextOverdue()).toBe(due);
  ended.add(900);
  clock = due;
  expect(activity.connections()).toBe(1);
  expect(activity.nextOverdue()).toBeNull();
});

test('a heartbeating connection whose pipe is still running is not due again until its expiry', () => {
  const activity = createActivity({ path: join(dir, 'activity.json'), now, isAlive: () => true });
  activity.connection('pipe', { heartbeat: { pipePid: 900 } });
  clock += 2 * 60_000;
  expect(activity.connections()).toBe(1);
  expect(activity.nextOverdue()).toBeNull();
  expect(activity.nextExpiry()).toBe(1_000_000 + 3 * 60_000);
});

test('brains sort by when they were last touched, and that survives a restart', () => {
  const path = join(dir, 'activity.json');
  const activity = createActivity({ path, now });
  expect(activity.lastTouched('local-test')).toBeNull();
  activity.touch('cloud:inkeep/standups');
  clock += 5_000;
  activity.touch('local-test');
  const restarted = createActivity({ path, now });
  expect(restarted.lastTouched('local-test')).toBe(clock);
  const model = buildMenuModel({
    product: 'OpenKnowledge Cloud',
    activity: { agents: () => [], lastTouched: restarted.lastTouched },
    local: [
      { id: 'local-other', name: 'alpha', path: '/p/alpha', serving: 'idle', selector: null },
      { id: 'local-test', name: 'test', path: '/p/test', serving: 'running', selector: null },
    ],
    cloud: {
      reach: 'online',
      origin: null,
      projects: [
        { id: 'cloud:inkeep/woop', name: 'woop', backendId: 'b-woop', selector: 'inkeep/woop' },
        {
          id: 'cloud:inkeep/standups',
          name: 'standups',
          backendId: 'b-standups',
          selector: 'inkeep/standups',
        },
      ],
    },
    folders: new Map([
      [
        'b-standups',
        {
          folder: '/Users/me/Notes',
          sync: { phase: 'up-to-date', pending: 0, lastSyncedAt: 1, pauseReason: null },
        },
      ],
    ]),
  });
  expect(model.local.map((brain) => brain.name)).toEqual(['test', 'alpha']);
  expect(model.cloud.projects.map((brain) => brain.name)).toEqual(['standups', 'woop']);
  expect(model.cloud.projects[0]).toMatchObject({
    folder: '/Users/me/Notes',
    sync: { phase: 'up-to-date' },
  });
  expect(model.cloud.projects[1]).toMatchObject({ folder: null, sync: null, lastTouched: null });
  expect(model.product).toBe('OpenKnowledge Cloud');
});
