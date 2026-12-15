import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppWindowEntry } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createAppWindows, openBrainIds } from './app-windows.ts';

const ORIGIN = 'https://cloud.example';
const LISTED = '0b7e7a3c-1d52-4c2a-9a55-2f1c8f0c1a01';
const BOUND = '0b7e7a3c-1d52-4c2a-9a55-2f1c8f0c1a02';
const UNKNOWN = '0b7e7a3c-1d52-4c2a-9a55-2f1c8f0c1a03';

let root: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-app-windows-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function folder(name: string): string {
  const path = join(root, name);
  mkdirSync(path);
  return path;
}

const cloud = (brainId: string): AppWindowEntry => ({ kind: 'cloud', origin: ORIGIN, brainId });

const local = (path: string): AppWindowEntry => ({ kind: 'local', path });

const UNRESOLVED = { realPath: async () => undefined, changed: () => undefined };

test('a reported window resolves to the id of the menu row the host lists for that brain', () => {
  const notes = folder('notes');
  const candidates = {
    local: [{ id: 'local-notes', path: notes }],
    cloud: [{ id: 'cloud:kb', backendId: LISTED }],
    boundBackendIds: [BOUND],
  };
  expect(openBrainIds([cloud(BOUND), local(notes), cloud(LISTED)], candidates)).toEqual([
    BOUND,
    'local-notes',
    'cloud:kb',
  ]);
});

test('a window the host lists no row for is left out, and so is a second window of the same brain', () => {
  const notes = folder('notes');
  const candidates = {
    local: [{ id: 'local-notes', path: notes }],
    cloud: [],
    boundBackendIds: [],
  };
  expect(
    openBrainIds(
      [local(notes), local(join(root, 'elsewhere')), cloud(UNKNOWN), local(notes)],
      candidates,
    ),
  ).toEqual(['local-notes']);
});

test('a local brain reached through a symlink matches its row', async () => {
  const notes = folder('notes');
  const link = join(root, 'linked-notes');
  symlinkSync(notes, link);
  const { promise: keyed, resolve: changed } = Promise.withResolvers<void>();
  const windows = createAppWindows({
    realPath: async (path) => realpathSync.native(path),
    changed,
  });
  const candidates = {
    local: [{ id: 'local-notes', path: notes }],
    cloud: [],
    boundBackendIds: [],
  };
  windows.report(1, [local(link)]);
  expect(openBrainIds(windows.windows(), candidates)).toEqual([]);
  await keyed;
  expect(openBrainIds(windows.windows(), candidates)).toEqual(['local-notes']);
});

test('a real path answered after its window was reported again is not applied to the newer report', async () => {
  const notes = folder('notes');
  const link = join(root, 'linked-notes');
  symlinkSync(notes, link);
  const answers: ((path: string) => void)[] = [];
  const windows = createAppWindows({
    realPath: (path) =>
      new Promise((resolve) => {
        answers.push(() => resolve(realpathSync.native(path)));
      }),
    changed: () => undefined,
  });
  windows.report(1, [local(link)]);
  windows.report(1, [local(link), local(notes)]);
  const [first, second] = answers;
  first?.(link);
  await Promise.resolve();
  expect(windows.windows()).toEqual([local(link), local(notes)]);
  second?.(link);
  await expect.poll(() => windows.windows()).toEqual([local(notes)]);
});

test('a path whose real path was answered is listed under it at once when the same connection reports it again', async () => {
  const notes = folder('notes');
  const link = join(root, 'linked-notes');
  symlinkSync(notes, link);
  const held: (() => void)[] = [];
  let asked = 0;
  const { promise: keyed, resolve: changed } = Promise.withResolvers<void>();
  const windows = createAppWindows({
    realPath: (path) => {
      asked += 1;
      if (asked === 1) return Promise.resolve(realpathSync.native(path));
      return new Promise((resolve) => {
        held.push(() => resolve(realpathSync.native(path)));
      });
    },
    changed,
  });
  windows.report(1, [local(link)]);
  await keyed;
  expect(windows.windows()).toEqual([local(notes)]);
  windows.report(1, [local(link), local(join(root, 'other'))]);
  expect(windows.windows()).toEqual([local(notes), local(join(root, 'other'))]);
});

test('a path that left the report and comes back is asked again, and so is one reported on a connection that was dropped', async () => {
  const notes = folder('notes');
  const link = join(root, 'linked-notes');
  symlinkSync(notes, link);
  const answers: (() => void)[] = [];
  let changes = Promise.withResolvers<void>();
  const windows = createAppWindows({
    realPath: (path) =>
      new Promise((resolve) => {
        answers.push(() => resolve(realpathSync.native(path)));
      }),
    changed: () => changes.resolve(),
  });
  windows.report(1, [local(link)]);
  answers.shift()?.();
  await changes.promise;
  expect(windows.windows()).toEqual([local(notes)]);
  windows.report(1, []);
  windows.report(1, [local(link)]);
  expect(windows.windows()).toEqual([local(link)]);
  changes = Promise.withResolvers<void>();
  answers.shift()?.();
  await changes.promise;
  expect(windows.windows()).toEqual([local(notes)]);
  windows.drop(1);
  windows.report(1, [local(link)]);
  expect(windows.windows()).toEqual([local(link)]);
  changes = Promise.withResolvers<void>();
  answers.shift()?.();
  await changes.promise;
  expect(windows.windows()).toEqual([local(notes)]);
});

test('windows from the connection that reported last come first, and closing a connection drops only its windows', () => {
  const windows = createAppWindows(UNRESOLVED);
  const a = local(folder('a'));
  const b = local(folder('b'));
  const c = local(folder('c'));
  windows.report(1, [a, b]);
  windows.report(2, [c]);
  expect(windows.windows()).toEqual([c, a, b]);
  windows.report(1, [b, a]);
  expect(windows.windows()).toEqual([b, a, c]);
  expect(windows.drop(1)).toBe(true);
  expect(windows.windows()).toEqual([c]);
  expect(windows.drop(1)).toBe(false);
  windows.report(2, []);
  expect(windows.windows()).toEqual([]);
});

test("a report answers with the Cloud brains its connection's previous report did not list, so one that leaves and comes back, or opens on a new connection, is listed again", () => {
  const windows = createAppWindows(UNRESOLVED);
  const notes = local(folder('notes'));
  expect(windows.report(1, [cloud(LISTED), notes])).toEqual([cloud(LISTED)]);
  expect(windows.report(1, [notes, cloud(LISTED)])).toEqual([]);
  expect(windows.report(1, [cloud(LISTED), cloud(BOUND)])).toEqual([cloud(BOUND)]);
  expect(windows.report(1, [cloud(BOUND)])).toEqual([]);
  expect(windows.report(1, [cloud(BOUND), cloud(LISTED)])).toEqual([cloud(LISTED)]);
  expect(windows.report(2, [cloud(LISTED), cloud(BOUND)])).toEqual([cloud(LISTED), cloud(BOUND)]);
});
