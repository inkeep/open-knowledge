import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { createTestServer, HARNESS_BOOT_TIMEOUT_MS, type TestServer } from './test-harness.ts';

let server: TestServer | undefined;

afterEach(async () => {
  if (server) {
    await server.cleanup();
    server = undefined;
  }
});

describe('template tombstone quarantine (FR3)', () => {
  test(
    'a stale __template__ name is refused before it syncs, so its write creates no file',
    async () => {
      server = await createTestServer();
      const rig = server;
      const folder = `notes-${randomUUID().slice(0, 8)}`;
      const name = `daily-${randomUUID().slice(0, 8)}`;
      const syntheticName = `__template__/${folder}/${name}`;

      const doc = new Y.Doc();
      doc.getText('source').insert(0, 'stale synthetic write\n');
      const provider = new HocuspocusProvider({
        token: JSON.stringify({ clientConnectionType: 'browser' }),
        url: `ws://127.0.0.1:${rig.port}/collab`,
        name: syntheticName,
        document: doc,
      });
      try {
        const outcome = await new Promise<string>((resolveOutcome, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`${syntheticName} was neither refused nor admitted`)),
            15_000,
          );
          provider.on('authenticationFailed', () => {
            clearTimeout(timer);
            resolveOutcome('refused');
          });
          provider.on('synced', () => {
            clearTimeout(timer);
            resolveOutcome('admitted');
          });
        });
        expect(outcome).toBe('refused');
      } finally {
        provider.destroy();
        doc.destroy();
      }

      expect(existsSync(join(rig.contentDir, '__template__'))).toBe(false);
      expect(
        existsSync(join(rig.contentDir, folder, '.openknowledge', 'templates', `${name}.md`)),
      ).toBe(false);
    },
    HARNESS_BOOT_TIMEOUT_MS + 30_000,
  );
});
