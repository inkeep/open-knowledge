import './idb-preload';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import type { Extension } from '@hocuspocus/server';
import { afterEach, expect, test } from 'vitest';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { getCollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import { startDeletionScenario } from './stale-delete-recreation.test-helper.ts';
import { seedPoolServerInstanceId, type TestServer } from './test-harness.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const registerCleanup = (cleanup: () => Promise<void> | void) => {
  cleanups.push(cleanup);
};

afterEach(async () => {
  await runTeardownPhases(...cleanups.splice(0).reverse());
});

type Answer = { readonly kind: 'synced' } | { readonly kind: 'refused'; readonly reason: string };

const TEMPORARILY_UNAVAILABLE: Answer = { kind: 'refused', reason: 'temporarily-unavailable' };

function holdFirstAuthentication(server: TestServer, documentPath: string) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  const extension: Extension = {
    async onAuthenticate({ documentName }) {
      if (documentName !== documentPath || held) return;
      held = true;
      reached.resolve();
      await release.promise;
    },
  };
  const extensions = server.hocuspocus.configuration.extensions;
  extensions.push(extension);
  registerCleanup(() => {
    const index = extensions.indexOf(extension);
    if (index !== -1) extensions.splice(index, 1);
  });
  registerCleanup(() => release.resolve());
  return { reached: reached.promise, release: () => release.resolve() };
}

function openTab(server: TestServer, documentPath: string) {
  const url = `ws://127.0.0.1:${server.port}/collab`;
  const session = new CollaborationSession(url, getCollaborationLifecycle());
  const pool = new ProviderPool(3, url, { session });
  registerCleanup(() => {
    pool.dispose();
    session.dispose();
  });
  const answers: Answer[] = [];
  const waiters = new Set<{
    readonly matches: (answer: Answer) => boolean;
    readonly resolve: (answer: Answer) => void;
  }>();
  const record = (answer: Answer) => {
    answers.push(answer);
    for (const waiter of waiters) {
      if (!waiter.matches(answer)) continue;
      waiters.delete(waiter);
      waiter.resolve(answer);
    }
  };
  const until = (matches: (answer: Answer) => boolean): Promise<Answer> => {
    const answered = answers.find(matches);
    if (answered !== undefined) return Promise.resolve(answered);
    return new Promise((resolve) => waiters.add({ matches, resolve }));
  };
  const open = async () => {
    await seedPoolServerInstanceId({ port: server.port }, pool);
    pool.open(documentPath);
    pool.setActive(documentPath);
    const provider = pool.getActive()?.provider;
    if (provider === undefined) throw new Error('the tab opened without a provider');
    const onSynced = ({ state }: { state: boolean }) => {
      if (state) record({ kind: 'synced' });
    };
    const onRefused = ({ reason }: { reason: string }) => record({ kind: 'refused', reason });
    provider.on('synced', onSynced);
    provider.on('authenticationFailed', onRefused);
    registerCleanup(() => {
      provider.off('synced', onSynced);
      provider.off('authenticationFailed', onRefused);
    });
  };
  return { open, answers, until };
}

const settledAnswer = (answer: Answer) =>
  answer.kind === 'synced' || answer.reason !== TEMPORARILY_UNAVAILABLE.reason;

test('a subscription authenticated before its page was deleted is refused at attach and told the page was deleted on its retry', async () => {
  const scenario = await startDeletionScenario(registerCleanup);
  expect(scenario.lineage()?.docId).toEqual(expect.any(String));
  const authentication = holdFirstAuthentication(scenario.server, scenario.documentPath);
  const tab = openTab(scenario.server, scenario.documentPath);
  await tab.open();
  await authentication.reached;
  scenario.deleteExternally();
  await scenario.finishDeletion();
  expect(scenario.lineage()).toBeUndefined();

  authentication.release();

  expect(await tab.until(() => true)).toEqual(TEMPORARILY_UNAVAILABLE);
  expect(await tab.until(settledAnswer)).toEqual({ kind: 'refused', reason: 'doc-deleted' });
  expect(scenario.lineage()).toBeUndefined();
  expect(await scenario.snapshot()).toMatchObject({ disk: null, listed: false });
});

test('a subscription authenticated before its page was renamed is refused at attach and redirected to the new name on its retry', async () => {
  const scenario = await startDeletionScenario(registerCleanup);
  const original = scenario.lineage();
  expect(original?.docId).toEqual(expect.any(String));
  const movedName = scenario.documentPath.replace(/\.md$/, '-moved.md');
  const authentication = holdFirstAuthentication(scenario.server, scenario.documentPath);
  const tab = openTab(scenario.server, scenario.documentPath);
  await tab.open();
  await authentication.reached;
  renameSync(
    join(scenario.server.contentDir, scenario.documentPath),
    join(scenario.server.contentDir, movedName),
  );
  await scenario.finishDeletion();
  expect(scenario.lineage()).toBeUndefined();
  expect(scenario.server.readLineage(movedName)?.docId).toBe(original?.docId);

  authentication.release();

  expect(await tab.until(() => true)).toEqual(TEMPORARILY_UNAVAILABLE);
  expect(await tab.until(settledAnswer)).toEqual({
    kind: 'refused',
    reason: `rename-redirect:${movedName}`,
  });
  expect(scenario.lineage()).toBeUndefined();
  expect(scenario.server.readLineage(movedName)).toEqual(original);
  expect(await scenario.snapshot()).toMatchObject({ disk: null, listed: false });
});
