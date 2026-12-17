import type { Extension } from '@hocuspocus/server';
import { afterEach, expect, test } from 'vitest';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import { startDeletionScenario } from './stale-delete-recreation.test-helper.ts';
import { createPageRequest } from './test-harness.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const registerCleanup = (cleanup: () => Promise<void> | void) => {
  cleanups.push(cleanup);
};

afterEach(async () => {
  await runTeardownPhases(...cleanups.splice(0).reverse());
});

test('a recreation admitted during the final unload hook survives the older removal', async () => {
  const scenario = await startDeletionScenario(registerCleanup);
  const original = await scenario.open();
  const originalLineage = scenario.lineage();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  const extension: Extension = {
    async beforeUnloadDocument({ documentName }) {
      if (documentName !== scenario.documentPath || held) return;
      held = true;
      reached.resolve();
      await release.promise;
    },
  };
  const extensions = scenario.server.hocuspocus.configuration.extensions;
  extensions.push(extension);
  registerCleanup(() => {
    const index = extensions.indexOf(extension);
    if (index !== -1) extensions.splice(index, 1);
  });
  registerCleanup(() => release.resolve());
  scenario.deleteExternally();
  await reached.promise;

  const committed = scenario.lineageCommitted(originalLineage);
  const creating = createPageRequest(scenario.server.baseUrl, {
    path: scenario.documentPath,
  });
  const replacement = await Promise.race([
    committed,
    creating.then((answered) => {
      throw new Error(`create-page answered ${answered.status} before the replacement committed`);
    }),
  ]);
  expect(replacement).toEqual({ docId: expect.any(String), epoch: expect.any(String) });
  expect(replacement?.docId).not.toBe(originalLineage?.docId);
  expect(replacement?.epoch).not.toBe(originalLineage?.epoch);
  expect(await scenario.server.readStoredHead(scenario.documentPath)).toBe('');
  expect(await scenario.readDocument()).toMatchObject({
    content: '',
    document: { id: replacement?.docId },
  });

  const attempted = scenario.nextConnectAttempt();
  const opening = scenario.open({ createOnStoreBacked: false });
  await attempted;
  release.resolve();
  const response = await creating;
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({
    document: { id: replacement?.docId, path: scenario.documentPath },
  });
  const fresh = await opening;
  await scenario.finishDeletion();

  expect(scenario.lineage()).toEqual(replacement);
  expect(scenario.loadedLineages(fresh)).toEqual({ resident: replacement, client: replacement });
  expect(await scenario.snapshot(fresh)).toMatchObject({
    disk: '',
    residentPresent: true,
    residentContent: '',
    lifecycleStatus: null,
    clientContent: '',
    clientLifecycleStatus: null,
    clientClosed: false,
    listed: true,
    forwardLinks: [],
  });
  expect(await scenario.readDocument()).toMatchObject({
    content: '',
    document: { id: replacement?.docId },
  });
  expect(original.doc.getMap('lifecycle').get('status')).toBe('deleted-upstream');
  expect(scenario.clientClosed(original)).toBe(true);

  await scenario.close(fresh);
  const reopened = await scenario.open({ createOnStoreBacked: false });
  expect(scenario.loadedLineages(reopened).client).toEqual(
    scenario.loadedLineages(reopened).resident,
  );
  expect(scenario.lineage()).toEqual(replacement);
  expect(await scenario.snapshot(reopened)).toMatchObject({
    disk: '',
    residentPresent: true,
    clientContent: '',
    clientLifecycleStatus: null,
    clientClosed: false,
  });
});
