import { describe, expect, test } from 'vitest';
import { createMutationGate, type MutationGate } from '../mutation-gate.ts';
import { localBrainAuthorizer } from './brain-authorization.ts';
import { createBrainFileActionsPublicApi } from './file-actions.ts';
import { assertServedWritesGated, localCallSemantics } from './local-call-semantics.ts';
import { assertLocalHostComposition, brainCallSemantics } from './local-host-composition.ts';
import { createBrainTrashPublicApi, type TrashOperations } from './trash.ts';
import { withoutLocalCallSemantics } from './without-local-call-semantics.ts';

function notCalled(): never {
  throw new Error('not called');
}

const operations: TrashOperations = {
  listTrash: notCalled,
  restoreTrashEntry: notCalled,
  emptyTrash: notCalled,
};

function gate(): MutationGate {
  return createMutationGate({ runWithinWriteWaitBudget: (fn) => fn() });
}

function trashApi(semantics: Parameters<typeof createBrainTrashPublicApi>[0]['semantics']) {
  return createBrainTrashPublicApi({
    projectId: 'project-1',
    authorize: localBrainAuthorizer('project-1'),
    operations,
    semantics,
  });
}

function semanticsOn(mutations: MutationGate) {
  return localCallSemantics({
    mutations,
    principalScope: undefined,
    previewWrites: new Set(),
    storeBackedOperations: new Set(),
  });
}

describe('assertServedWritesGated', () => {
  test('admits local writes built on the server gate', () => {
    const serverGate = gate();
    expect(() =>
      assertServedWritesGated(serverGate, trashApi(semanticsOn(serverGate))),
    ).not.toThrow();
  });

  test('refuses local writes built without the middleware', () => {
    expect(() => assertServedWritesGated(gate(), trashApi(withoutLocalCallSemantics))).toThrow(
      /served without localCallSemantics on this server's mutation gate/,
    );
  });

  test("refuses local writes built on another gate's middleware", () => {
    expect(() => assertServedWritesGated(gate(), trashApi(semanticsOn(gate())))).toThrow(
      /served without localCallSemantics on this server's mutation gate/,
    );
  });
});

function fileActionsApi(semantics?: ReturnType<typeof brainCallSemantics>) {
  return createBrainFileActionsPublicApi({
    projectId: 'project-1',
    authorize: localBrainAuthorizer('project-1'),
    ...(semantics === undefined ? {} : { semantics }),
  });
}

describe('assertLocalHostComposition', () => {
  test.each(['project', 'account', 'local'])(
    'refuses ungated file actions in the %s dispatcher',
    (dispatcher) => {
      const mutations = gate();
      const empty = { procedures: new Map(), routeLabel: async () => undefined };
      const actions = fileActionsApi();
      expect(() =>
        assertLocalHostComposition({
          mutations,
          project: dispatcher === 'project' ? actions : empty,
          account: dispatcher === 'account' ? [actions] : [],
          local: dispatcher === 'local' ? actions : empty,
        }),
      ).toThrow(/"brains\.documents\.move" is served without localCallSemantics/);
    },
  );
});

describe('brainCallSemantics', () => {
  test('admits brain writes built on the host gate', () => {
    const hostGate = gate();
    expect(() =>
      assertServedWritesGated(hostGate, fileActionsApi(brainCallSemantics(hostGate))),
    ).not.toThrow();
  });

  test("refuses brain writes built on another gate's middleware", () => {
    expect(() =>
      assertServedWritesGated(gate(), fileActionsApi(brainCallSemantics(gate()))),
    ).toThrow(/served without localCallSemantics on this server's mutation gate/);
  });
});
