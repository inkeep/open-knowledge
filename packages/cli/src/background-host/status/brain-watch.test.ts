import {
  type FSWatcher,
  watch as fsWatch,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { watchLocalBrains } from './brain-watch.ts';

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, watch: vi.fn(original.watch) };
});

const { watch: realWatch } = await vi.importActual<typeof import('node:fs')>('node:fs');

let stateRoot: string;
let closers: (() => void)[];

beforeEach(() => {
  stateRoot = realpathSync(mkdtempSync(join(tmpdir(), 'ok-brain-watch-')));
  closers = [];
});

afterEach(() => {
  for (const close of closers.splice(0)) close();
  rmSync(stateRoot, { recursive: true, force: true });
  vi.mocked(fsWatch).mockReset();
});

function watch(brainsRoot: string) {
  const changes = { count: 0 };
  const logged: string[] = [];
  const watcher = watchLocalBrains({
    stateRoot,
    brainsRoot,
    changed: () => {
      changes.count++;
    },
    log: (message) => logged.push(message),
  });
  closers.push(() => watcher.close());
  return { changes, logged, watcher };
}

test('a brain added to the earlier projects folder is reported', async () => {
  const brainsRoot = join(stateRoot, 'projects');
  mkdirSync(brainsRoot);
  const { changes } = watch(brainsRoot);
  let added = 0;
  await vi.waitFor(() => {
    mkdirSync(join(brainsRoot, `notes-${added++}`));
    expect(changes.count).toBeGreaterThan(0);
  });
});

test('a projects folder created after the watch starts is reported, and so are the brains added to it', async () => {
  const brainsRoot = join(stateRoot, 'projects');
  const { changes } = watch(brainsRoot);
  await vi.waitFor(() => {
    rmSync(brainsRoot, { recursive: true, force: true });
    mkdirSync(brainsRoot);
    expect(changes.count).toBeGreaterThan(0);
  });
  const created = changes.count;
  let added = 0;
  await vi.waitFor(() => {
    mkdirSync(join(brainsRoot, `notes-${added++}`));
    expect(changes.count).toBeGreaterThan(created);
  });
});

test('a state folder that cannot be watched is logged instead of failing the host', () => {
  const logged: string[] = [];
  const gone = watchLocalBrains({
    stateRoot: join(stateRoot, 'gone'),
    brainsRoot: join(stateRoot, 'gone', 'projects'),
    changed: () => undefined,
    log: (message) => logged.push(message),
  });
  closers.push(() => gone.close());
  expect(logged).toEqual([expect.stringContaining('local projects are not watched')]);
});

test('a projects folder that is missing stays quiet, and one that cannot be read is logged with its cause', () => {
  expect(watch(join(stateRoot, 'projects')).logged).toEqual([]);
  writeFileSync(join(stateRoot, 'file'), '');
  expect(watch(join(stateRoot, 'file', 'projects')).logged).toEqual([
    expect.stringMatching(/local projects folder is not watched: .*ENOTDIR/),
  ]);
});

test('a projects folder the system refuses to watch, or whose watcher fails later, is logged with its cause', () => {
  const brainsRoot = join(stateRoot, 'projects');
  mkdirSync(brainsRoot);
  vi.mocked(fsWatch).mockImplementation(((path: string, listener: never) => {
    if (path === brainsRoot)
      throw Object.assign(new Error('ENOSPC: System limit for number of file watchers reached'), {
        code: 'ENOSPC',
      });
    return realWatch(path, listener);
  }) as typeof fsWatch);
  expect(watch(brainsRoot).logged).toEqual([
    expect.stringMatching(/local projects folder is not watched: ENOSPC/),
  ]);

  vi.mocked(fsWatch).mockReset();
  const { logged } = watch(brainsRoot);
  const brainsWatcher = vi.mocked(fsWatch).mock.calls.findIndex(([path]) => path === brainsRoot);
  const watcher = vi.mocked(fsWatch).mock.results[brainsWatcher]?.value as FSWatcher;
  watcher.emit(
    'error',
    Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }),
  );
  expect(logged).toEqual([
    expect.stringMatching(/local projects folder is no longer watched: EPERM/),
  ]);
});

test('a projects folder whose watcher failed is watched again on the next change to the state folder', () => {
  const brainsRoot = join(stateRoot, 'projects');
  mkdirSync(brainsRoot);
  const { changes } = watch(brainsRoot);
  const calls = () => vi.mocked(fsWatch).mock.calls;
  const brainsWatchers = () =>
    vi
      .mocked(fsWatch)
      .mock.results.filter((_result, index) => calls()[index]?.[0] === brainsRoot)
      .map((result) => result.value as FSWatcher);
  const [failed] = brainsWatchers();
  const closed = vi.spyOn(failed as FSWatcher, 'close');
  failed?.emit(
    'error',
    Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }),
  );
  expect(closed).toHaveBeenCalledOnce();

  const rootListener = calls().find(([path]) => path === stateRoot)?.[1] as unknown as (
    event: string,
    name: string,
  ) => void;
  rootListener('rename', 'projects');
  expect(brainsWatchers()).toHaveLength(2);
  expect(changes.count).toBe(1);
});
