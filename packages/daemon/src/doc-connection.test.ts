import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessageType } from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { connectionCollisionClient } from './create-collision.ts';
import {
  bindGuardedDoc,
  DocLineageMismatchError,
  DocNotFoundError,
  DocRedirectedError,
  ResidentLimitError,
} from './doc-connection.ts';
import { classifyFailure, isAuthFailure } from './failure-classes.ts';
import { daemonPublicApi, isMissingDocument } from './public-api.ts';
import { recordingCloudTransport } from './recording-cloud-transport.test-helper.ts';
import { SourceOnlyViolationError } from './source-only-guard.ts';
import {
  DaemonAuthenticationError,
  type DaemonTransport,
  FolderSyncIdentityRefusedError,
} from './transport.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function seedDoc(body: string): Promise<string> {
  const documentPath = `daemon-${crypto.randomUUID()}.md`;
  writeFileSync(join(server.contentDir, documentPath), body, 'utf-8');
  await awaitFileWatcherIndexed(server, documentPath);
  return documentPath;
}

function frameType(data: unknown): number | null {
  const bytes =
    data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
  if (bytes === null) return null;
  let offset = 0;
  const uint = (): number | null => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) return null;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
  };
  const nameLength = uint();
  if (nameLength === null) return null;
  offset += nameLength;
  return uint();
}

async function withServerExtension<T>(extension: object, run: () => Promise<T>): Promise<T> {
  const extensions = server.hocuspocus.configuration.extensions;
  extensions.unshift(extension);
  try {
    return await run();
  } finally {
    extensions.splice(extensions.indexOf(extension), 1);
  }
}

describe('bindGuardedDoc', () => {
  test.each([true, false])(
    'admission refusal releases an owned replica only when ownership is %s',
    async (ownsDoc) => {
      const documentPath = await seedDoc('Cloud baseline\n');
      const replica = new Y.Doc();
      replica.getText('source').insert(0, 'Synthetic retained local bytes\n');
      try {
        await expect(
          bindGuardedDoc({
            serverUrl: server.baseUrl,
            documentPath,
            path: documentPath,
            doc: replica,
            ownsDoc,
            assertAdmitted: () => {
              throw new Error('Path is now excluded');
            },
          }),
        ).rejects.toThrow('Path is now excluded');
        expect(replica.isDestroyed).toBe(ownsDoc);
        if (!ownsDoc)
          expect(replica.getText('source').toString()).toBe('Synthetic retained local bytes\n');
      } finally {
        replica.destroy();
      }
    },
  );

  test('local binds send only the folder-sync connection type', async () => {
    const documentPath = await seedDoc('Local page\n');
    const tokens: string[] = [];
    await withServerExtension(
      {
        async onAuthenticate({ documentName, token }: { documentName: string; token: string }) {
          if (documentName === documentPath) tokens.push(token);
        },
      },
      async () => {
        const connection = await bindGuardedDoc({
          serverUrl: server.baseUrl,
          documentPath,
          path: documentPath,
        });
        try {
          expect(tokens.map((token) => JSON.parse(token))).toEqual([
            { clientConnectionType: 'folder_sync' },
          ]);
          expect(connection.readSource()).toContain('Local page');
        } finally {
          connection.destroy();
        }
      },
    );
  });

  test('an oversized cloud page is a user-owned size refusal, not retryable capacity', async () => {
    const documentPath = await seedDoc(`${'x'.repeat(600 * 1024)}\n`);
    await withServerExtension(
      {
        async onCreateDocument({
          documentName,
          context,
        }: {
          documentName: string;
          context: Record<string, unknown>;
        }) {
          if (documentName === documentPath) {
            expect(context.understandsPageOpenLimit).toBe(true);
            throw { reason: 'document-open-too-large' };
          }
        },
        async onAuthenticate({
          token,
          context,
        }: {
          token: string;
          context: Record<string, unknown>;
        }) {
          context.understandsPageOpenLimit = JSON.parse(token).understandsPageOpenLimit;
        },
      },
      async () => {
        const { transport } = recordingCloudTransport(server.baseUrl);
        const failure: unknown = await bindGuardedDoc({
          serverUrl: server.baseUrl,
          documentPath,
          path: documentPath,
          transport,
          syncTimeoutMs: 30_000,
        }).catch((error: unknown) => error);
        expect(classifyFailure(failure, 'recover-bind')).toMatchObject({
          reason: 'cloud-open-too-large',
          owner: 'user',
        });
        expect(failure).not.toBeInstanceOf(ResidentLimitError);
        expect(isAuthFailure(failure)).toBe(false);
      },
    );
  });

  test('refuses to bind a documentPath that does not exist server-side and creates no doc', async () => {
    const missing = `daemon-${crypto.randomUUID()}.md`;

    await expect(
      bindGuardedDoc({ serverUrl: server.baseUrl, documentPath: missing, path: missing }),
    ).rejects.toThrow(DocNotFoundError);
    expect(getServerState(server, missing)).toBeNull();
  });

  test('reads only the server naming the document as missing, not a missing brain or route', async () => {
    const documentPath = await seedDoc('present\n');
    const missing = `daemon-${crypto.randomUUID()}.md`;
    const rewritten = (from: string, to: string): DaemonTransport => ({
      fetch: (url, init) => fetch(url.replace(from, to), init),
    });
    const { client, projectId: brainId } = daemonPublicApi(server.baseUrl);
    const missingDocument = await client.brains.documents
      .lookup({ brainId, path: missing })
      .catch((err: unknown) => err);
    expect(classifyPublicApiError(missingDocument)).toMatchObject({
      code: 'NOT_FOUND',
      defined: true,
      data: { resource: 'document' },
    });
    expect(isMissingDocument(missingDocument)).toBe(true);

    const otherBrain = rewritten(
      '/v1/brains/local/',
      '/v1/brains/99999999-9999-4999-8999-999999999999/',
    );
    const otherRoute = rewritten('/documents/lookup', '/documents/lookup/absent');
    for (const [transport, expected] of [
      [otherBrain, "Existence check for '%s' failed: 404 Project not found"],
      [otherRoute, "Existence check for '%s' failed: 404 Route not found"],
    ] as const) {
      for (const name of [documentPath, missing]) {
        const bind = bindGuardedDoc({
          serverUrl: server.baseUrl,
          documentPath: name,
          path: name,
          transport,
        });
        await expect(bind).rejects.toThrow(expected.replace('%s', name));
        await expect(bind).rejects.not.toBeInstanceOf(DocNotFoundError);
      }
    }
    const routeMiss = await daemonPublicApi(server.baseUrl, otherRoute)
      .client.brains.documents.lookup({ brainId, path: missing })
      .catch((err: unknown) => err);
    expect(classifyPublicApiError(routeMiss)).toMatchObject({ code: 'NOT_FOUND', defined: true });
    expect(routeMiss).toHaveProperty('data', { type: 'urn:openknowledge:error:not-found' });
    expect(isMissingDocument(routeMiss)).toBe(false);
  });

  test.each([
    { label: 'an MDX page', file: (stem: string) => `${stem}.mdx` },
    { label: 'a page whose name ends in .md', file: (stem: string) => `${stem}.md.md` },
  ])('$label is checked once, at exactly its own path', async ({ file }) => {
    const path = file(`daemon-${crypto.randomUUID()}`);
    writeFileSync(join(server.contentDir, path), 'exact path body\n', 'utf-8');
    await awaitFileWatcherIndexed(server, path);
    const lookups: (string | null)[] = [];
    const transport: DaemonTransport = {
      fetch: (url, init) => {
        const target = new URL(url);
        if (target.pathname.endsWith('/documents/lookup'))
          lookups.push(target.searchParams.get('path'));
        return fetch(url, init);
      },
    };
    const snapshot = await connectionCollisionClient(
      server.baseUrl,
      undefined,
      transport,
    ).fetchServerDoc(path, path);
    expect(lookups).toEqual([path]);
    expect(snapshot?.content).toBe('exact path body\n');
  });

  test('the existence check reads nothing from the metadata answer, so fields it would refuse still bind', async () => {
    const documentPath = await seedDoc('present\n');
    const transport: DaemonTransport = {
      fetch: (url, init) =>
        url.includes('/documents/lookup')
          ? Promise.resolve(Response.json({ documentPath: 7, docExt: '', kind: 'notebook' }))
          : fetch(url, init),
    };
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
      transport,
    });
    try {
      expect(conn.isSynced).toBe(true);
    } finally {
      conn.destroy();
    }
  });

  test('a source write through the connection reaches the server', async () => {
    const documentPath = await seedDoc('seed body\n');
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    try {
      expect(conn.isSynced).toBe(true);
      conn.transactSource((source) => source.insert(source.length, '\nfrom-daemon'));

      await pollUntil(
        () =>
          getServerState(server, documentPath)?.ytext.toString().includes('from-daemon') ?? false,
      );
    } finally {
      conn.destroy();
    }
  });

  test('a local source write is unsynced until the server acknowledges it', async () => {
    const documentPath = await seedDoc('ack seed\n');
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    try {
      await pollUntil(() => !conn.hasUnsyncedChanges);

      const counts: number[] = [];
      const unsubscribe = conn.onUnsyncedChanges((count) => counts.push(count));
      try {
        conn.transactSource((source) => source.insert(source.length, '\nawaiting-ack'));
        expect(conn.hasUnsyncedChanges).toBe(true);

        await conn.waitForIdle(5_000);
        expect(conn.hasUnsyncedChanges).toBe(false);
        expect(counts.at(-1)).toBe(0);
        expect(counts.some((count) => count > 0)).toBe(true);
      } finally {
        unsubscribe();
      }

      const after = counts.length;
      conn.transactSource((source) => source.insert(source.length, '\nafter-unsubscribe'));
      await wait(200);
      expect(counts.length).toBe(after);
    } finally {
      conn.destroy();
    }
  });

  test('mutating a non-source shared type throws and leaves the server unchanged', async () => {
    const documentPath = await seedDoc('# Heading\n\nParagraph body\n');
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    try {
      await pollUntil(() => conn.guardedDoc.getXmlFragment('default').length > 0);
      const before = getServerState(server, documentPath);
      const fragmentBefore = before?.md ?? '';

      expect(() =>
        conn.guardedDoc.getXmlFragment('default').insert(0, [new Y.XmlText('injected')]),
      ).toThrow(SourceOnlyViolationError);
      expect(() => conn.guardedDoc.getMap('metadata').set('title', 'x')).toThrow(
        SourceOnlyViolationError,
      );

      expect(conn.guardedDoc.getXmlFragment('default').toString()).not.toContain('injected');
      await wait(200);
      expect(getServerState(server, documentPath)?.md).toBe(fragmentBefore);
    } finally {
      conn.destroy();
    }
  });

  test('receives the full Y.Doc, including the server-derived XmlFragment', async () => {
    const documentPath = await seedDoc('The quick brown fox\n');
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    try {
      await pollUntil(() => conn.guardedDoc.getXmlFragment('default').length > 0);
      expect(conn.readSource()).toContain('quick brown fox');

      const restored = new Y.Doc();
      Y.applyUpdate(restored, conn.snapshot());
      expect(restored.getText('source').toString()).toBe(conn.readSource());
      expect(restored.getXmlFragment('default').length).toBe(
        conn.guardedDoc.getXmlFragment('default').length,
      );
    } finally {
      conn.destroy();
    }
  });

  test('a transport auth failure rejects a pending bind instead of waiting out the sync timeout', async () => {
    const documentPath = await seedDoc('auth seed\n');
    const fired: Array<(error: DaemonAuthenticationError) => void> = [];
    let unsubscribed = 0;
    class UnreachableSocket extends WebSocket {
      constructor(_url: string) {
        super('ws://127.0.0.1:1/');
        this.on('error', () => undefined);
      }
    }
    const transport: DaemonTransport = {
      fetch: (input, init) => globalThis.fetch(input, init),
      WebSocketPolyfill: UnreachableSocket,
      onAuthFailure: (listener) => {
        fired.push(listener);
        return () => {
          unsubscribed++;
        };
      },
    };

    const pending = bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
      transport,
      syncTimeoutMs: 30_000,
    });
    await pollUntil(() => fired.length === 1);
    fired[0]?.(new DaemonAuthenticationError('credential expired'));

    await expect(pending).rejects.toThrow(DaemonAuthenticationError);
    await expect(pending).rejects.toThrow('credential expired');
    expect(unsubscribed).toBe(1);
  });

  test('a temporarily unavailable subscription fails as retryable, not as an authentication failure', async () => {
    const documentPath = await seedDoc('busy seed\n');
    const shed = {
      async onAuthenticate({ documentName }: { documentName: string }) {
        if (documentName === documentPath) throw { reason: 'temporarily-unavailable' };
      },
    };
    server.hocuspocus.configuration.extensions.unshift(shed);
    try {
      const failure: unknown = await bindGuardedDoc({
        serverUrl: server.baseUrl,
        documentPath,
        path: documentPath,
        syncTimeoutMs: 30_000,
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(isAuthFailure(failure)).toBe(false);
      expect(classifyFailure(failure, 'recover-bind').reason).toBe('unreachable');
    } finally {
      const extensions = server.hocuspocus.configuration.extensions;
      extensions.splice(extensions.indexOf(shed), 1);
    }
  });

  test('a resident-limit subscription refusal fails as a retryable resident-limit error, not as an authentication failure', async () => {
    const documentPath = await seedDoc('full seed\n');
    const full = {
      async onAuthenticate({ documentName }: { documentName: string }) {
        if (documentName === documentPath) throw { reason: 'resident-limit' };
      },
    };
    server.hocuspocus.configuration.extensions.unshift(full);
    try {
      const failure: unknown = await bindGuardedDoc({
        serverUrl: server.baseUrl,
        documentPath,
        path: documentPath,
        syncTimeoutMs: 30_000,
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ResidentLimitError);
      expect(isAuthFailure(failure)).toBe(false);
      expect(classifyFailure(failure, 'recover-bind')).toMatchObject({
        reason: 'unreachable',
        owner: 'system',
      });
    } finally {
      const extensions = server.hocuspocus.configuration.extensions;
      extensions.splice(extensions.indexOf(full), 1);
    }
  });

  test('a document the cloud removed after its existence check binds as missing, not as an authentication failure', async () => {
    const documentPath = await seedDoc('removed seed\n');
    const removed = {
      async onAuthenticate({ documentName }: { documentName: string }) {
        if (documentName === documentPath) throw { reason: 'doc-deleted' };
      },
    };
    const failure: unknown = await withServerExtension(removed, () =>
      bindGuardedDoc({
        serverUrl: server.baseUrl,
        documentPath,
        path: documentPath,
        syncTimeoutMs: 30_000,
      }).catch((error: unknown) => error),
    );
    expect(isAuthFailure(failure)).toBe(false);
    expect(failure).toBeInstanceOf(DocNotFoundError);
  });

  test('a cloud-bound document whose socket drops waits out the reconnect spread', async () => {
    const documentPath = await seedDoc('reconnect seed\n');
    const { transport, opened } = recordingCloudTransport(server.baseUrl);
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
      transport,
    });
    try {
      vi.spyOn(Math, 'random').mockReturnValue(0.1);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const before = opened.length;
      const droppedAt = Date.now();
      const socket = opened.at(-1)?.socket;
      if (socket === undefined) throw new Error('No connected socket');
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
      socket.terminate();
      await closed;

      await vi.advanceTimersByTimeAsync(1_799);
      expect(opened).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(opened).toHaveLength(before + 1);
      expect((opened[before]?.at ?? 0) - droppedAt).toBe(1_800);
    } finally {
      conn.destroy();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  test('releasing a cloud-bound document while its reconnect is still connecting closes quietly', async () => {
    const documentPath = await seedDoc('release during reconnect\n');
    let release: (() => void) | undefined;
    let releasedWhile: Promise<number> | undefined;
    const { transport, opened } = recordingCloudTransport(server.baseUrl, (socket) => {
      const releaseNow = release;
      if (releaseNow === undefined) return;
      releasedWhile = new Promise((resolve) => {
        queueMicrotask(() => {
          const state = socket.readyState;
          socket.once('close', () => resolve(state));
          releaseNow();
        });
      });
    });
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
      transport,
    });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      release = () => conn.destroy();
      opened.at(-1)?.socket.terminate();

      await pollUntil(() => releasedWhile !== undefined, 10_000, 20);
      expect(await releasedWhile).toBe(WebSocket.CONNECTING);
      await wait(50);
    } finally {
      vi.restoreAllMocks();
      conn.destroy();
    }
  });

  test('binds an existing empty doc without treating its emptiness as authoritative', async () => {
    const documentPath = await seedDoc('');
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    try {
      expect(conn.isSynced).toBe(true);
      expect(conn.readSource()).toBe('');

      await wait(200);
      expect(getServerState(server, documentPath)?.ytext.toString()).toBe('');
    } finally {
      conn.destroy();
    }
  });
});

describe('a cloud document whose lineage changes under a bound connection', () => {
  test('a cloud-bound document claims the lineage it synced when it reconnects', async () => {
    const documentPath = await seedDoc('lineage seed\n');
    const holder = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    const tokens: string[] = [];
    const recorder = {
      async onAuthenticate({ documentName, token }: { documentName: string; token: string }) {
        if (documentName === documentPath) tokens.push(token);
      },
    };
    try {
      await withServerExtension(recorder, async () => {
        const { transport, opened } = recordingCloudTransport(server.baseUrl);
        const conn = await bindGuardedDoc({
          serverUrl: server.baseUrl,
          documentPath,
          path: documentPath,
          transport,
        });
        try {
          expect(tokens.map((token) => JSON.parse(token))).toEqual([
            { understandsPageOpenLimit: true, clientConnectionType: 'folder_sync' },
          ]);
          const epoch = conn.guardedDoc.getMap('lifecycle').get(LINEAGE_EPOCH_KEY);
          expect(typeof epoch).toBe('string');

          vi.spyOn(Math, 'random').mockReturnValue(0);
          opened.at(-1)?.socket.terminate();
          await pollUntil(() => tokens.length === 2, 10_000, 20);
          expect(tokens[1]).toBe(
            JSON.stringify({
              expectedDocLineageEpoch: epoch,
              understandsPageOpenLimit: true,
              clientConnectionType: 'folder_sync',
            }),
          );
          await pollUntil(() => conn.isSynced, 10_000, 20);
          expect(conn.lineageRefused).toBe(false);
        } finally {
          vi.restoreAllMocks();
          conn.destroy();
        }
      });
    } finally {
      holder.destroy();
    }
  });

  test('a lineage refusal while binding is a replaced document, not a sign-in failure', async () => {
    const documentPath = await seedDoc('replaced seed\n');
    const refuse = {
      async onAuthenticate({ documentName }: { documentName: string }) {
        if (documentName === documentPath) throw { reason: 'doc-lineage-mismatch' };
      },
    };
    const failure: unknown = await withServerExtension(refuse, () =>
      bindGuardedDoc({
        serverUrl: server.baseUrl,
        documentPath,
        path: documentPath,
        syncTimeoutMs: 30_000,
      }).catch((error: unknown) => error),
    );
    expect(isAuthFailure(failure)).toBe(false);
    expect(failure).toBeInstanceOf(DocLineageMismatchError);
  });

  test('a client-outdated refusal while binding asks for an update once and is not a sign-in failure', async () => {
    const documentPath = await seedDoc('outdated bind seed\n');
    const { transport } = recordingCloudTransport(server.baseUrl);
    let heard = 0;
    transport.onClientOutdated?.(() => {
      heard += 1;
    });

    const failure: unknown = await withServerExtension(
      {
        async onAuthenticate({ documentName }: { documentName: string }) {
          if (documentName === documentPath) throw { reason: 'client-outdated' };
        },
      },
      () =>
        bindGuardedDoc({
          serverUrl: server.baseUrl,
          documentPath,
          path: documentPath,
          transport,
          syncTimeoutMs: 30_000,
        }).catch((error: unknown) => error),
    );

    expect(failure).toBeInstanceOf(FolderSyncIdentityRefusedError);
    expect(isAuthFailure(failure)).toBe(false);
    expect(heard).toBe(1);
  });

  test('a client-outdated refusal after the first sync asks for an update once and the document is not authenticated again when its socket reconnects', async () => {
    const outdatedDoc = await seedDoc('outdated mid-session seed\n');
    const controlDoc = await seedDoc('busy mid-session seed\n');
    const outdated = recordingCloudTransport(server.baseUrl);
    const control = recordingCloudTransport(server.baseUrl);
    const outdatedConn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath: outdatedDoc,
      path: outdatedDoc,
      transport: outdated.transport,
    });
    const controlConn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath: controlDoc,
      path: controlDoc,
      transport: control.transport,
    });
    let heard = 0;
    outdated.transport.onClientOutdated?.(() => {
      heard += 1;
    });
    const authentications = { outdated: 0, control: 0 };
    vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      await withServerExtension(
        {
          async onAuthenticate({ documentName }: { documentName: string }) {
            if (documentName === outdatedDoc) {
              authentications.outdated += 1;
              throw { reason: 'client-outdated' };
            }
            if (documentName === controlDoc) {
              authentications.control += 1;
              throw { reason: 'temporarily-unavailable' };
            }
          },
        },
        async () => {
          outdated.opened.at(-1)?.socket.terminate();
          control.opened.at(-1)?.socket.terminate();
          await pollUntil(() => heard === 1 && authentications.control === 1, 10_000, 20);

          outdated.opened.at(-1)?.socket.terminate();
          control.opened.at(-1)?.socket.terminate();
          await pollUntil(() => authentications.control === 2, 10_000, 20);

          expect(authentications.outdated).toBe(1);
        },
      );
      expect(heard).toBe(1);
    } finally {
      vi.restoreAllMocks();
      outdatedConn.destroy();
      controlConn.destroy();
    }
  }, 30_000);

  test('a lineage refusal after the first sync reaches the connection, and other refusals do not', async () => {
    const documentPath = await seedDoc('mid-session seed\n');
    const { transport, opened } = recordingCloudTransport(server.baseUrl);
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
      transport,
    });
    const heard: string[] = [];
    conn.onLineageRefused(() => heard.push('early'));
    let reason = 'temporarily-unavailable';
    let refused = 0;
    const refuse = {
      async onAuthenticate({ documentName }: { documentName: string }) {
        if (documentName !== documentPath) return;
        refused++;
        throw { reason };
      },
    };
    vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      await withServerExtension(refuse, async () => {
        opened.at(-1)?.socket.terminate();
        await pollUntil(() => refused === 1, 10_000, 20);
        await wait(200);
        expect(conn.lineageRefused).toBe(false);
        expect(heard).toEqual([]);

        reason = 'doc-lineage-mismatch';
        opened.at(-1)?.socket.terminate();
        await pollUntil(() => heard.length > 0, 10_000, 20);
      });
      expect(conn.lineageRefused).toBe(true);
      expect(heard).toEqual(['early']);
      conn.onLineageRefused(() => heard.push('late'));
      await pollUntil(() => heard.length === 2, 2_000, 10);
      expect(heard).toEqual(['early', 'late']);
    } finally {
      vi.restoreAllMocks();
      conn.destroy();
    }
  });

  test.each(['document-open-too-large', 'resident-limit'])(
    'a reconnect-time %s refusal does not become a sticky live refusal',
    async (reason) => {
      const documentPath = await seedDoc('reconnect seed\n');
      const { transport, opened } = recordingCloudTransport(server.baseUrl);
      const conn = await bindGuardedDoc({
        serverUrl: server.baseUrl,
        documentPath,
        path: documentPath,
        transport,
      });
      let denied = 0;
      const heard: unknown[] = [];
      conn.onLiveEditRefused((error) => heard.push(error));
      try {
        await withServerExtension(
          {
            async onAuthenticate({ documentName }: { documentName: string }) {
              if (documentName === documentPath) {
                denied++;
                throw { reason };
              }
            },
          },
          async () => {
            const socket = opened.at(-1)?.socket;
            if (socket === undefined) throw new Error('missing recorded socket');
            socket.terminate();
            await pollUntil(() => socket.readyState === WebSocket.CLOSED, 3_000);
            conn.transactSource((source) => source.insert(source.length, 'offline change\n'));
            await pollUntil(() => denied > 0, 10_000);
            expect(conn.hasUnsyncedChanges).toBe(true);
            expect(conn.liveEditRefusal).toBeNull();
            expect(heard).toEqual([]);
          },
        );
      } finally {
        conn.destroy();
      }
    },
    20_000,
  );

  test.each([
    ['doc-deleted', DocNotFoundError, {}],
    ['rename-redirect:elsewhere/moved.md', DocRedirectedError, { target: 'elsewhere/moved.md' }],
  ])(
    'a bound document the server closes and then refuses with %s stops waiting to settle',
    async (reason, kind, fields) => {
      const documentPath = await seedDoc('moved away seed\n');
      let refusing = false;
      const refuse = {
        async onAuthenticate({ documentName }: { documentName: string }) {
          if (refusing && documentName === documentPath) throw { reason };
        },
      };
      await withServerExtension(refuse, async () => {
        const conn = await bindGuardedDoc({
          serverUrl: server.baseUrl,
          documentPath,
          path: documentPath,
        });
        try {
          refusing = true;
          server.hocuspocus.closeConnections(documentPath);
          await pollUntil(() => !conn.isSynced, 10_000, 10);
          const failure = await conn.waitForIdle(10_000).then(
            () => null,
            (error: unknown) => error,
          );
          expect(isAuthFailure(failure)).toBe(false);
          expect(failure).toBeInstanceOf(kind);
          expect(failure).toMatchObject(fields);
        } finally {
          conn.destroy();
        }
      });
    },
  );

  test('a document redirected while binding is refused as served elsewhere, not as missing', async () => {
    const documentPath = await seedDoc('redirected seed\n');
    const redirect = {
      async onAuthenticate({ documentName }: { documentName: string }) {
        if (documentName === documentPath) throw { reason: 'rename-redirect:docs/real.md' };
      },
    };
    const failure: unknown = await withServerExtension(redirect, () =>
      bindGuardedDoc({
        serverUrl: server.baseUrl,
        documentPath,
        path: documentPath,
        syncTimeoutMs: 30_000,
      }).catch((error: unknown) => error),
    );
    expect(failure).not.toBeInstanceOf(DocNotFoundError);
    expect(failure).toBeInstanceOf(DocRedirectedError);
    expect(failure).toMatchObject({ documentPath, target: 'docs/real.md' });
  });

  test('a document the server closes while its socket stays open rejoins, backing off until the closes stop', async () => {
    const documentPath = await seedDoc('rejoin seed\n');
    const authentications: number[] = [];
    const { transport, opened } = recordingCloudTransport(server.baseUrl, (socket) => {
      const send = socket.send.bind(socket) as (...args: unknown[]) => void;
      socket.send = ((data: unknown, ...rest: unknown[]) => {
        if (frameType(data) === MessageType.Auth) authentications.push(Date.now());
        send(data, ...rest);
      }) as typeof socket.send;
    });
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
      transport,
    });
    const socket = opened.at(-1)?.socket;
    if (socket === undefined) throw new Error('No connected socket');
    const closeDocument = async (): Promise<void> => {
      const closed = new Promise<void>((resolve) => {
        const onMessage = (data: unknown): void => {
          if (frameType(data) !== MessageType.CLOSE) return;
          socket.off('message', onMessage);
          resolve();
        };
        socket.on('message', onMessage);
      });
      server.hocuspocus.closeConnections(documentPath);
      await closed;
    };
    const resynced = (): Promise<void> =>
      new Promise((resolve) => {
        const stop = conn.onSynced(() => {
          stop();
          resolve();
        });
      });
    const rejoinsAfter = async (delayMs: number): Promise<void> => {
      const before = authentications.length;
      const synced = resynced();
      await closeDocument();
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(authentications).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(authentications).toHaveLength(before + 1);
      await synced;
    };
    try {
      vi.spyOn(Math, 'random').mockReturnValue(1);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      await rejoinsAfter(250);
      await rejoinsAfter(500);
      await vi.advanceTimersByTimeAsync(60_001);
      await rejoinsAfter(250);
      expect(conn.isSynced).toBe(true);
    } finally {
      conn.destroy();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  test('the confirmed source advances only once the server has acknowledged the text', async () => {
    const documentPath = await seedDoc('confirmed seed\n');
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    const other = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    try {
      await conn.waitForIdle(5_000);
      expect(conn.confirmedSource).toBe('confirmed seed\n');

      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      const hold = {
        async beforeHandleMessage({ documentName }: { documentName: string }) {
          if (documentName === documentPath) await gate;
        },
      };
      await withServerExtension(hold, async () => {
        conn.transactSource((source) => source.insert(source.length, 'unacknowledged\n'));
        await wait(200);
        expect(conn.hasUnsyncedChanges).toBe(true);
        expect(conn.confirmedSource).toBe('confirmed seed\n');
        release();
        await conn.waitForIdle(5_000);
      });
      expect(conn.confirmedSource).toBe(conn.readSource());
      expect(conn.confirmedSource).toContain('unacknowledged');

      await pollUntil(() => other.readSource().includes('unacknowledged'));
      other.transactSource((source) => source.insert(0, 'from another editor\n'));
      await pollUntil(() => conn.confirmedSource?.startsWith('from another editor') ?? false);
      expect(conn.confirmedSource).toBe(conn.readSource());
    } finally {
      other.destroy();
      conn.destroy();
    }
  });
});
