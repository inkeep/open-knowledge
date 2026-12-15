import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { startPolledPathWatcher } from '@inkeep/openknowledge-server/polled-path-watcher';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  registerExternalSkill,
  unregisterExternalSkill,
} from '../../server/src/external-skill-registry.ts';
import {
  createLocalExternalSkillDocuments,
  type LocalExternalSkillDocuments,
  type LocalExternalSkillDocumentsOptions,
} from './local-external-skills.ts';

const SAVED = '---\nname: demo\ndescription: Demo.\n---\n# Demo\n\nFirst.\n\nSecond.\n';
const HERE = SAVED.replace('First.', 'First, here.');
const OUTSIDE = SAVED.replace('First.', 'First, outside.');
const REFRESHED = SAVED.replace('Second.', 'Second, outside.');

type WatcherOptions = Parameters<typeof startPolledPathWatcher>[0];
type Hooks = Required<LocalExternalSkillDocuments['extension']>;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function skill(name: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), `ok-external-skill-${name}-`)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'SKILL.md'), SAVED);
  registerExternalSkill(name, dir);
  cleanups.push(() => unregisterExternalSkill(name));
  return join(dir, 'SKILL.md');
}

function rig(hold = false) {
  let watching: WatcherOptions | undefined;
  let release = (): void => {};
  const started = hold ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
  const stop = vi.fn(async () => {});
  const startWatcher = vi.fn(async (options: WatcherOptions) => {
    watching = options;
    await started;
    return stop;
  });
  const notices = {
    bothKept: vi.fn(),
    noticeBackup: vi.fn(),
  };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const documents = createLocalExternalSkillDocuments({
    projectDir: '/nonexistent/project',
    log: log as unknown as LocalExternalSkillDocumentsOptions['log'],
    notices,
    startWatcher: startWatcher as unknown as typeof startPolledPathWatcher,
  });
  cleanups.push(() => documents.close());
  const watcher = (): WatcherOptions => {
    if (watching === undefined) throw new Error('nothing is watched');
    return watching;
  };
  const load = async (documentName: string): Promise<Y.Doc> => {
    const document = new Y.Doc();
    await documents.extension.onLoadDocument?.({
      document,
      documentName,
    } as unknown as Parameters<Hooks['onLoadDocument']>[0]);
    return document;
  };
  const unload = async (documentName: string, document: Y.Doc): Promise<void> => {
    document.destroy();
    await documents.extension.afterUnloadDocument?.({
      documentName,
    } as unknown as Parameters<Hooks['afterUnloadDocument']>[0]);
  };
  const store = (documentName: string, document: Y.Doc) =>
    documents.extension.onStoreDocument?.({
      document,
      documentName,
      lastTransactionOrigin: { editor: true },
    } as unknown as Parameters<Hooks['onStoreDocument']>[0]);
  const changed = async (file: string): Promise<void> => {
    await watcher().listPaths();
    watcher().onEvent('change', file);
  };
  const checked = (documentName: string, outcome: string) =>
    vi.waitFor(() =>
      expect(log.debug).toHaveBeenCalledWith({ documentName, outcome }, expect.any(String)),
    );
  return {
    documents,
    startWatcher,
    stop,
    notices,
    release,
    watcher,
    load,
    unload,
    store,
    changed,
    checked,
  };
}

function edit(document: Y.Doc, from: string, to: string): void {
  const text = document.getText('source');
  const at = text.toString().indexOf(from);
  document.transact(() => {
    text.delete(at, from.length);
    text.insert(at, to);
  }, 'editor');
}

const live = (document: Y.Doc): string => document.getText('source').toString();

test("an open skill's file is watched from load until unload", async () => {
  const file = await skill('demo');
  const r = rig();

  const document = await r.load('__extskill__/demo');
  expect(r.startWatcher).toHaveBeenCalledTimes(1);
  expect(await r.watcher().listPaths()).toEqual([file]);

  await r.unload('__extskill__/demo', document);
  expect(await r.watcher().listPaths()).toEqual([]);
  expect(r.stop).toHaveBeenCalledTimes(1);
});

test('an outside change to an open skill nobody edited reaches it with no notice', async () => {
  const file = await skill('demo');
  const r = rig();
  const document = await r.load('__extskill__/demo');

  await writeFile(file, REFRESHED);
  await r.changed(file);

  await vi.waitFor(() => expect(live(document)).toBe(REFRESHED));
  expect(r.notices.bothKept).not.toHaveBeenCalled();
});

test('an outside change in the block edited here keeps both versions live and on disk, and is noticed', async () => {
  const file = await skill('demo');
  const r = rig();
  const document = await r.load('__extskill__/demo');
  edit(document, 'First.', 'First, here.');

  await writeFile(file, OUTSIDE);
  await r.changed(file);

  await vi.waitFor(() => expect(r.notices.bothKept).toHaveBeenCalledTimes(1));
  expect(r.notices.bothKept).toHaveBeenCalledWith('__extskill__/demo', [
    expect.objectContaining({ landed: 'both' }),
  ]);
  expect(live(document)).toContain('First, here.');
  expect(live(document)).toContain('First, outside.');
  expect(await readFile(file, 'utf-8')).toBe(live(document));
});

test("the host's own save is not taken in as an outside change", async () => {
  const file = await skill('demo');
  const r = rig();
  const document = await r.load('__extskill__/demo');
  edit(document, 'First.', 'First, here.');
  await r.store('__extskill__/demo', document);
  expect(await readFile(file, 'utf-8')).toBe(HERE);
  const updates = vi.fn();
  document.on('update', updates);

  await r.changed(file);
  await r.checked('__extskill__/demo', 'no-op');

  expect(updates).not.toHaveBeenCalled();
  expect(r.notices.bothKept).not.toHaveBeenCalled();
  expect(await readFile(file, 'utf-8')).toBe(HERE);
});

test('an outside change made before the first check of the file still reaches the open skill', async () => {
  const file = await skill('demo');
  const r = rig(true);
  const document = await r.load('__extskill__/demo');

  await writeFile(file, REFRESHED);
  r.release();

  await vi.waitFor(() => expect(live(document)).toBe(REFRESHED));
});

test('a reload of the same skill keeps its watch when the copy it replaced unloads', async () => {
  const file = await skill('demo');
  const r = rig();
  const first = await r.load('__extskill__/demo');
  const second = await r.load('__extskill__/demo');

  await r.unload('__extskill__/demo', first);
  expect(await r.watcher().listPaths()).toEqual([file]);
  expect(r.stop).not.toHaveBeenCalled();

  await writeFile(file, REFRESHED);
  await r.changed(file);
  await vi.waitFor(() => expect(live(second)).toBe(REFRESHED));
});

test('closing stops watching every open skill', async () => {
  const one = await skill('one');
  const two = await skill('two');
  const r = rig();
  const first = await r.load('__extskill__/one');
  const second = await r.load('__extskill__/two');
  expect(await r.watcher().listPaths()).toEqual([one, two]);
  await writeFile(one, REFRESHED);
  await r.changed(one);
  await vi.waitFor(() => expect(live(first)).toBe(REFRESHED));

  await r.documents.close();
  expect(r.stop).toHaveBeenCalledTimes(1);

  await writeFile(one, OUTSIDE);
  r.watcher().onEvent('change', one);
  await r.documents.close();
  expect(first.isDestroyed).toBe(false);
  expect(live(first)).toBe(REFRESHED);
  await r.load('__extskill__/two');
  expect(r.startWatcher).toHaveBeenCalledTimes(1);
  await r.unload('__extskill__/one', first);
  await r.unload('__extskill__/two', second);
});

test('a skill that is no longer registered is not watched', async () => {
  await skill('demo');
  const r = rig();
  await r.load('__extskill__/demo');

  unregisterExternalSkill('demo');

  expect(await r.watcher().listPaths()).toEqual([]);
});
