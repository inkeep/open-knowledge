import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MenuModel } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createActivity } from './activity.ts';
import { createMenuPushes, MENU_PUSH_COALESCE_MS, MENU_PUSH_RETRY_MS } from './menu-pushes.ts';

const START = Date.UTC(2026, 9, 15, 12, 0, 0);

type Agent = MenuModel['agents'][number];

const agent = (id: string, lastSeen: number): Agent => ({
  id,
  name: 'Claude',
  clientName: null,
  lastSeen,
  chatState: null,
  cwd: '/work',
  pid: 4242,
  inApp: false,
  threadId: null,
  projectSelector: null,
  projectId: null,
  project: null,
  projectName: null,
});

const model = (overrides: Partial<MenuModel> = {}): MenuModel => ({
  product: 'OpenKnowledge Cloud',
  mcp: { state: 'ready', localUrl: 'http://127.0.0.1:4100/mcp', port: 4100 },
  agents: [],
  local: [
    { id: 'p-notes', name: 'notes', path: '/work/notes', serving: 'idle', lastTouched: null },
  ],
  cloud: { reach: 'online', projects: [] },
  folders: [],
  ...overrides,
});

let current: MenuModel;
let next: number | null;
let published: number;
let failing: Error | null;
let logged: string[];

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  current = model();
  next = null;
  published = 0;
  failing = null;
  logged = [];
});

afterEach(() => {
  vi.useRealTimers();
});

const pushes = () =>
  createMenuPushes({
    model: () => {
      if (failing !== null) throw failing;
      return current;
    },
    publish: () => {
      published++;
    },
    nextCheck: () => next,
    log: (message) => logged.push(message),
  });

test('the idle gateway removes dead pipes and expired leases without a menu subscriber', () => {
  const directory = mkdtempSync(join(tmpdir(), 'idle-gateway-activity-'));
  const alive = new Set([900, 901]);
  const removed: string[] = [];
  const activity = createActivity({
    path: join(directory, 'activity.json'),
    isAlive: (pid) => alive.has(pid),
    onConnectionRemoved: (id) => removed.push(id),
  });
  activity.connection('a', { heartbeat: { pipePid: 900 } });
  activity.connection('b', { heartbeat: { pipePid: 901 } });
  const menu = createMenuPushes({
    model: () => {
      activity.connections();
      return model();
    },
    publish: () => undefined,
    nextCheck: () => {
      const times = [activity.nextExpiry(), activity.nextOverdue()].filter(
        (at): at is number => at !== null,
      );
      return times.length === 0 ? null : Math.min(...times);
    },
    log: () => undefined,
  });
  try {
    alive.delete(900);
    vi.advanceTimersByTime(120_000);
    expect(removed).toEqual(['a']);
    expect(activity.connections()).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(removed).toEqual(['a', 'b']);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    menu.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('changes that alter the menu publish once after the coalescing window, however many arrive in it', () => {
  const menu = pushes();
  current = model({ agents: [agent('client:a', Date.now())] });
  menu.changed();
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS / 2);
  menu.changed();
  menu.changed();
  expect(published).toBe(0);
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS / 2);
  expect(published).toBe(1);
  vi.advanceTimersByTime(10 * MENU_PUSH_COALESCE_MS);
  expect(published).toBe(1);

  current = model({
    local: [
      { id: 'p-notes', name: 'notes', path: '/work/notes', serving: 'crashed', lastTouched: null },
    ],
  });
  menu.changed();
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  expect(published).toBe(2);
  menu.close();
});

test('a steady stream of changes still publishes once per window instead of never', () => {
  const menu = pushes();
  for (let step = 0; step < 10; step++) {
    current = model({ agents: [agent(`client:${step}`, Date.now())] });
    menu.changed();
    vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS / 4);
  }
  expect(published).toBeGreaterThanOrEqual(2);
  menu.close();
});

test('an agent request in the same minute, or a brain touch that leaves the order unchanged, publishes nothing; a request in a later minute does', () => {
  current = model({ agents: [agent('client:a', START)] });
  const menu = pushes();
  current = model({
    agents: [agent('client:a', START + 20_000)],
    local: [
      {
        id: 'p-notes',
        name: 'notes',
        path: '/work/notes',
        serving: 'idle',
        lastTouched: START + 20_000,
      },
    ],
  });
  menu.changed();
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  expect(published).toBe(0);

  current = model({ agents: [agent('client:a', START + 61_000)] });
  menu.changed();
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  expect(published).toBe(1);
  menu.close();
});

test('a brain touch that reorders two brains publishes, since the menu lists them in that order', () => {
  const notes = {
    id: 'p-notes',
    name: 'notes',
    path: '/work/notes',
    serving: 'idle',
    lastTouched: START,
  } as const;
  const docs = { ...notes, id: 'p-docs', name: 'docs', path: '/work/docs' } as const;
  current = model({ local: [notes, docs] });
  const menu = pushes();
  current = model({ local: [{ ...docs, lastTouched: START + 20_000 }, notes] });
  menu.changed();
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  expect(published).toBe(1);
  menu.close();
});

test('the menu is checked at the next due instant with no change reported, and re-armed for the one after', () => {
  current = model({ agents: [agent('client:a', START), agent('client:b', START)] });
  next = START + 3 * 60_000;
  const menu = pushes();
  current = model({ agents: [agent('client:b', START)] });
  vi.advanceTimersByTime(3 * 60_000 - 1);
  expect(published).toBe(0);
  next = START + 10 * 60_000;
  vi.advanceTimersByTime(1);
  expect(published).toBe(1);

  current = model();
  next = null;
  vi.advanceTimersByTime(7 * 60_000);
  expect(published).toBe(2);
  vi.advanceTimersByTime(60 * 60_000);
  expect(published).toBe(2);
  menu.close();
});

test('a change re-arms the due check for an instant that moved earlier', () => {
  const menu = pushes();
  expect(vi.getTimerCount()).toBe(0);
  current = model({ agents: [agent('client:a', START)] });
  next = START + 5_000;
  menu.changed();
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  expect(published).toBe(1);
  current = model();
  next = null;
  vi.advanceTimersByTime(4_000);
  expect(published).toBe(2);
  menu.close();
});

test('closing stops every pending check', () => {
  next = START + 60_000;
  const menu = pushes();
  current = model({ agents: [agent('client:a', START)] });
  menu.changed();
  menu.close();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(10 * 60_000);
  menu.changed();
  vi.advanceTimersByTime(10 * 60_000);
  expect(published).toBe(0);
});

test('a due check whose menu cannot be built is logged and skipped, and the check after it still runs and publishes', () => {
  next = START + 60_000;
  const menu = pushes();
  failing = new Error('supervisor status unreadable');
  current = model({ agents: [agent('client:a', START)] });
  next = START + 2 * 60_000;
  expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
  expect(published).toBe(0);
  expect(logged).toEqual([expect.stringContaining('supervisor status unreadable')]);

  failing = null;
  next = null;
  vi.advanceTimersByTime(60_000);
  expect(published).toBe(1);
  menu.close();
});

test('a menu that keeps failing while its next check is already due retries after the retry interval, not back to back', () => {
  let builds = 0;
  const menu = createMenuPushes({
    model: () => {
      builds++;
      throw new Error('supervisor status unreadable');
    },
    publish: () => {
      published++;
    },
    nextCheck: () => START,
    log: (message) => logged.push(message),
  });
  const first = builds;
  vi.advanceTimersByTime(MENU_PUSH_RETRY_MS - 1);
  expect(builds).toBe(first);
  vi.advanceTimersByTime(1);
  expect(builds).toBe(first + 1);
  vi.advanceTimersByTime(3 * MENU_PUSH_RETRY_MS);
  expect(builds).toBe(first + 4);
  expect(logged).toEqual([expect.stringContaining('supervisor status unreadable')]);
  menu.close();
});

test('a failure with a different cause in the same run of failures is logged, and a repeat of it is not', () => {
  const menu = pushes();
  for (const [id, cause] of [
    ['client:a', 'supervisor status unreadable'],
    ['client:b', 'supervisor status unreadable'],
    ['client:c', 'discovery failed'],
    ['client:d', 'discovery failed'],
  ] as const) {
    failing = new Error(cause);
    current = model({ agents: [agent(id, START)] });
    menu.changed();
    vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  }
  expect(logged).toEqual([
    expect.stringContaining('supervisor status unreadable'),
    expect.stringContaining('discovery failed'),
  ]);
  menu.close();
});

test('a menu that keeps failing to build is logged once, the build that recovers logs one line, and a new failure is logged again', () => {
  const menu = pushes();
  failing = new Error('supervisor status unreadable');
  for (const id of ['client:a', 'client:b', 'client:c']) {
    current = model({ agents: [agent(id, START)] });
    menu.changed();
    vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  }
  expect(logged).toEqual([expect.stringContaining('supervisor status unreadable')]);

  failing = null;
  menu.changed();
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  expect(published).toBe(1);
  expect(logged).toEqual([
    expect.stringContaining('supervisor status unreadable'),
    'menu view builds again',
  ]);

  failing = new Error('discovery failed');
  current = model();
  menu.changed();
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  expect(logged).toHaveLength(3);
  expect(logged[2]).toContain('discovery failed');
  menu.close();
});

test('a menu that cannot be built when pushes start is logged, and the first menu that builds publishes', () => {
  failing = new Error('discovery failed');
  let menu: ReturnType<typeof pushes> | undefined;
  expect(() => {
    menu = pushes();
  }).not.toThrow();
  expect(logged).toEqual([expect.stringContaining('discovery failed')]);

  failing = null;
  menu?.changed();
  vi.advanceTimersByTime(MENU_PUSH_COALESCE_MS);
  expect(published).toBe(1);
  menu?.close();
});
