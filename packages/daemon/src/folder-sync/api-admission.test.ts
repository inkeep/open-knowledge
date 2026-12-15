import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { RelPath } from '../asset-model.ts';
import { BindingSafetyGate } from '../binding-safety/binding-safety-gate.ts';
import { isSafetyRefusal } from '../binding-safety/safety-model.ts';
import { CustodyStore } from '../custody-store.ts';
import { AssetAdmissionRefused, DocumentAdmissionRefused } from '../failure-classes.ts';
import { createFolderScope } from '../folder-scope.ts';
import { createDaemonLogger } from '../logger.ts';
import { createAuthenticatedTransport } from '../transport.ts';
import { createFolderSyncApi } from './api.ts';

test.each(['open', 'excluded', 'paused'] as const)(
  'a conditional operation auth retry rechecks live admission (%s)',
  async (mode) => {
    const folder = mkdtempSync(join(tmpdir(), 'ok-operation-admission-'));
    const custody = CustodyStore.open(join(folder, 'custody.db'));
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor('test'),
      folder,
      identity: {
        serverUrl: 'https://cloud.test/projects/p1',
        workspaceId: 'test',
        principalId: 'p1',
      },
      logger: createDaemonLogger('admission-test', { level: 'silent' }),
    });
    gate.finishChecking();
    const permit = gate.require('asset-publication', { relPath: 'private/a.png' });
    try {
      mkdirSync(join(folder, 'private'));
      writeFileSync(join(folder, 'private/a.png'), 'private bytes');
      const scope = createFolderScope(folder);
      const refusal = new DocumentAdmissionRefused();
      let headersRead = 0;
      let sent = 0;
      const url = 'https://cloud.test/projects/11111111-1111-4111-8111-111111111111';
      const transport = createAuthenticatedTransport(
        url,
        async () => {
          headersRead++;
          if (headersRead === 2 && mode === 'paused')
            gate.raise('branch-mismatch', { cause: 'test' });
          if (headersRead === 2 && mode === 'excluded')
            writeFileSync(join(folder, '.gitignore'), 'private/\n');
          return { authorization: `Bearer ${headersRead}` };
        },
        async () => {
          sent++;
          return new Response(null, { status: sent === 1 ? 401 : 503 });
        },
      );
      const api = createFolderSyncApi(url, transport);
      const execute = () =>
        api.execute(
          {
            bindingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            incarnationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          },
          'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          'op-1',
          `sha256:${'a'.repeat(64)}`,
          undefined,
          () => {
            permit.cross(() => {
              if (scope.assetAdmission('private/a.png' as RelPath).kind !== 'admitted')
                throw refusal;
            });
          },
        );
      await expect(execute()).rejects.toThrow();
      expect(sent).toBe(1);
      let caught: unknown;
      try {
        await execute();
      } catch (error) {
        caught = error;
      }
      if (mode === 'excluded') expect(caught).toBe(refusal);
      else if (mode === 'paused') expect(isSafetyRefusal(caught)).toBe(true);
      else expect(caught).toBeInstanceOf(Error);
      expect(headersRead).toBe(2);
      expect(sent).toBe(mode === 'open' ? 2 : 1);
    } finally {
      gate.dispose();
      custody.close();
      rmSync(folder, { recursive: true, force: true });
    }
  },
);

test.each([
  new DocumentAdmissionRefused(),
  new AssetAdmissionRefused(),
  Object.assign(new Error('policy storage failed'), { code: 'EIO' }),
])('a before-send admission failure preserves its exact object ($name)', async (refusal) => {
  let sent = 0;
  const api = createFolderSyncApi(
    'https://cloud.test/projects/11111111-1111-4111-8111-111111111111',
    {
      fetch: async () => {
        sent++;
        return new Response(null, { status: 503 });
      },
    },
  );
  await expect(
    api.execute(
      {
        bindingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        incarnationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      'op-1',
      `sha256:${'a'.repeat(64)}`,
      undefined,
      () => {
        throw refusal;
      },
    ),
  ).rejects.toBe(refusal);
  expect(sent).toBe(0);
});
