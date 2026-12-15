import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Configuration, Document, DocumentBindingCheck, Hocuspocus } from '@hocuspocus/server';
import * as esm from '@hocuspocus/server';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

type HocuspocusModule = typeof esm;

const installed = realpathSync(
  fileURLToPath(new URL('../node_modules/@hocuspocus/server', import.meta.url)),
);
const cjs: HocuspocusModule = createRequire(import.meta.url)('@hocuspocus/server');
const source: HocuspocusModule = await import(
  pathToFileURL(join(installed, 'src', 'index.ts')).href
);

const releases: Array<() => void> = [];
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const release of releases.splice(0)) release();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function frame(key: string, type: number, write?: (encoder: encoding.Encoder) => void) {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, key);
  encoding.writeVarUint(encoder, type);
  write?.(encoder);
  return encoding.toUint8Array(encoder);
}

function answerOf(data: Uint8Array) {
  const decoder = decoding.createDecoder(data);
  const key = decoding.readVarString(decoder);
  const type = decoding.readVarUint(decoder);
  if (type === esm.MessageType.Sync) return { key, answer: 'sync' };
  if (type === esm.MessageType.Awareness) return { key, answer: 'awareness' };
  if (type !== esm.MessageType.Auth) return { key, answer: `message-${type}` };
  const auth = decoding.readVarUint(decoder);
  const value = decoding.readVarString(decoder);
  if (auth === 1) return { key, answer: `denied:${value}` };
  if (auth === 2) return { key, answer: `authenticated:${value}` };
  return { key, answer: `auth-${auth}:${value}` };
}

function refusal() {
  return Object.assign(new Error('refused by the binding check'), {
    reason: 'temporarily-unavailable',
  });
}

function collaboration(module: HocuspocusModule, options: Partial<Configuration> = {}) {
  const hocuspocus = new module.Hocuspocus({ quiet: true, ...options });
  hocuspocus.configuration.extensions.push({
    async afterLoadDocument({ document }) {
      document.awareness.setLocalState({ server: true });
    },
  });
  return hocuspocus;
}

function socket(hocuspocus: Hocuspocus) {
  const received: Array<{ key: string; answer: string }> = [];
  const listeners = new Set<() => void>();
  const websocket = {
    readyState: 1,
    send(data: Uint8Array) {
      received.push(answerOf(data));
      for (const listener of listeners) listener();
    },
    close() {
      websocket.readyState = 3;
    },
  };
  const connection = hocuspocus.handleConnection(websocket, new Request('http://localhost/'));
  cleanups.push(() => connection.handleClose({ code: 1000, reason: 'test finished' }));
  const answers = (key: string) =>
    received.filter((entry) => entry.key === key).map((entry) => entry.answer);
  const first = (key: string, matches: (answer: string) => boolean) =>
    new Promise<string>((resolve) => {
      const check = () => {
        const found = answers(key).find(matches);
        if (found === undefined) return;
        listeners.delete(check);
        resolve(found);
      };
      listeners.add(check);
      check();
    });
  return {
    answers,
    first,
    subscribe(key: string) {
      connection.handleMessage(
        frame(key, esm.MessageType.Auth, (encoder) => {
          encoding.writeVarUint(encoder, 0);
          encoding.writeVarString(encoder, 'token');
        }),
      );
      connection.handleMessage(
        frame(key, esm.MessageType.Sync, (encoder) =>
          syncProtocol.writeSyncStep1(encoder, new Y.Doc()),
        ),
      );
      return first(key, (answer) => answer.startsWith('denied:') || answer === 'sync').then(
        (answer) => (answer === 'sync' ? 'attached' : `refused ${answer.slice('denied:'.length)}`),
      );
    },
    close(key: string) {
      connection.handleMessage(frame(key, esm.MessageType.CLOSE));
    },
  };
}

function load(hocuspocus: Hocuspocus, name: string) {
  return hocuspocus.createDocument(name, new Request('http://localhost/'), 'test', {
    isAuthenticated: true,
    readOnly: false,
  });
}

function holdFirstLoad(hocuspocus: Hocuspocus, name: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  releases.push(() => release.resolve());
  let held = false;
  hocuspocus.configuration.extensions.push({
    async onLoadDocument({ documentName }) {
      if (documentName !== name || held) return;
      held = true;
      entered.resolve();
      await release.promise;
    },
  });
  return { entered: entered.promise, release: () => release.resolve() };
}

function holdFirstBeforeUnload(hocuspocus: Hocuspocus, name: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  releases.push(() => release.resolve());
  let held = false;
  let calls = 0;
  hocuspocus.configuration.extensions.push({
    async beforeUnloadDocument({ documentName }) {
      if (documentName !== name) return;
      calls += 1;
      if (held) return;
      held = true;
      entered.resolve();
      await release.promise;
    },
  });
  return { entered: entered.promise, release: () => release.resolve(), calls: () => calls };
}

function holdFirstAfterUnload(hocuspocus: Hocuspocus, name: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  releases.push(() => release.resolve());
  let held = false;
  hocuspocus.configuration.extensions.push({
    async afterUnloadDocument({ documentName }) {
      if (documentName !== name || held) return;
      held = true;
      entered.resolve();
      await release.promise;
    },
  });
  return { entered: entered.promise, release: () => release.resolve() };
}

function unloadsOf(hocuspocus: Hocuspocus, name: string) {
  let count = 0;
  const listeners = new Set<() => void>();
  hocuspocus.configuration.extensions.push({
    async afterUnloadDocument({ documentName }) {
      if (documentName !== name) return;
      count += 1;
      for (const listener of listeners) listener();
    },
  });
  return (expected: number) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (count < expected) return;
        listeners.delete(check);
        resolve();
      };
      listeners.add(check);
      check();
    });
}

function settleMicrotasks() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function unreleasedTarget(rejection: unknown): Document | undefined {
  return (rejection as { document?: Document }).document;
}

describe.each([
  ['ESM', esm],
  ['CommonJS', cjs],
  ['source', source],
] as const)('%s binding check', (_format, module) => {
  test('without a binding check a subscription attaches as before', async () => {
    const hocuspocus = collaboration(module);
    const client = socket(hocuspocus);

    expect(await client.subscribe('note')).toBe('attached');
    expect(client.answers('note').slice(0, 2)).toEqual(['authenticated:read-write', 'awareness']);
    expect(hocuspocus.documents.get('note')?.getConnectionsCount()).toBe(1);
  });

  test('a subscription refused at its final check gets only its authentication answers and never attaches', async () => {
    const checks: DocumentBindingCheck[] = [];
    const hocuspocus = collaboration(module, {
      bindDocument: (check) => {
        checks.push(check);
        throw refusal();
      },
    });
    const client = socket(hocuspocus);

    expect(await client.subscribe('note')).toBe('refused temporarily-unavailable');
    expect(client.answers('note')).toEqual([
      'authenticated:read-write',
      'denied:temporarily-unavailable',
    ]);
    expect(checks.map(({ documentName, transport }) => [documentName, transport])).toEqual([
      ['note', 'socket'],
    ]);
    expect(checks[0]?.document.name).toBe('note');
    expect(checks[0]?.document.getConnectionsCount()).toBe(0);
  });

  test('a subscription to a resident document is checked before any load is attempted', async () => {
    const checks: DocumentBindingCheck[] = [];
    const hocuspocus = collaboration(module, {
      bindDocument: (check) => {
        checks.push(check);
        if (check.transport === 'socket') throw refusal();
      },
    });
    const resident = await load(hocuspocus, 'note');
    const createDocument = vi.spyOn(hocuspocus, 'createDocument');
    const client = socket(hocuspocus);

    expect(await client.subscribe('note')).toBe('refused temporarily-unavailable');
    expect(createDocument).not.toHaveBeenCalled();
    expect(checks).toHaveLength(1);
    expect(checks[0]?.document).toBe(resident);
    expect(resident.getConnectionsCount()).toBe(0);
  });

  test('a direct connection refused by its check is never opened', async () => {
    const refused = refusal();
    const checks: DocumentBindingCheck[] = [];
    const hocuspocus = collaboration(module, {
      bindDocument: (check) => {
        checks.push(check);
        throw refused;
      },
    });

    await expect(hocuspocus.openDirectConnection('note')).rejects.toBe(refused);
    expect(checks.map(({ documentName, transport }) => [documentName, transport])).toEqual([
      ['note', 'direct'],
    ]);
    expect(checks[0]?.document.getConnectionsCount()).toBe(0);
  });

  test('without a binding check a direct open attaches as before', async () => {
    const hocuspocus = collaboration(module);

    const direct = await hocuspocus.openDirectConnection('note');
    cleanups.push(() => direct.disconnect());

    expect(direct.document).toBe(hocuspocus.documents.get('note'));
    expect(direct.document?.getConnectionsCount()).toBe(1);
  });

  test('a direct open refused by its check unloads the document it loaded before the refusal returns', async () => {
    const refused = refusal();
    const checks: DocumentBindingCheck[] = [];
    const hocuspocus = collaboration(module, {
      bindDocument: (check) => {
        checks.push(check);
        throw refused;
      },
    });

    await expect(hocuspocus.openDirectConnection('note')).rejects.toBe(refused);

    expect(checks).toHaveLength(1);
    expect(checks[0]?.document.isDestroyed).toBe(true);
    expect(hocuspocus.documents.has('note')).toBe(false);
    expect(hocuspocus.loadingDocuments.has('note')).toBe(false);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
  });

  test('two direct opens refused on one load unload it once and neither waits for the other', async () => {
    const refused = refusal();
    const hocuspocus = collaboration(module, {
      bindDocument: () => {
        throw refused;
      },
    });
    const unloaded = unloadsOf(hocuspocus, 'note');
    const unloading = holdFirstBeforeUnload(hocuspocus, 'note');
    const first = hocuspocus.openDirectConnection('note').then(
      () => 'opened',
      (error: unknown) => error,
    );
    const second = hocuspocus.openDirectConnection('note').then(
      () => 'opened',
      (error: unknown) => error,
    );

    expect(
      await Promise.race([
        unloading.entered.then(() => 'cleaning'),
        Promise.all([first, second]).then(() => 'returned'),
      ]),
    ).toBe('cleaning');
    expect(await second).toBe(refused);
    unloading.release();
    expect(await first).toBe(refused);
    await unloaded(1);

    expect(unloading.calls()).toBe(1);
    expect(hocuspocus.documents.has('note')).toBe(false);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
  });

  test('a direct open refused on a document another connection holds leaves the document and its holder alone', async () => {
    let refusing = false;
    const hocuspocus = collaboration(module, {
      bindDocument: () => {
        if (refusing) throw refusal();
      },
    });
    const holder = await hocuspocus.openDirectConnection('note');
    cleanups.push(() => holder.disconnect());
    const document = hocuspocus.documents.get('note');
    refusing = true;

    await expect(hocuspocus.openDirectConnection('note')).rejects.toMatchObject({
      reason: 'temporarily-unavailable',
    });

    expect(hocuspocus.documents.get('note')).toBe(document);
    expect(document?.isDestroyed).toBe(false);
    expect(document?.getConnectionsCount()).toBe(1);
    expect(holder.document).toBe(document);
    await holder.disconnect();
    expect(hocuspocus.documents.has('note')).toBe(false);
    expect(document?.isDestroyed).toBe(true);
  });

  test('a direct open refused while its document is already unloading returns without waiting for that unload', async () => {
    let refusing = false;
    const hocuspocus = collaboration(module, {
      bindDocument: () => {
        if (refusing) throw refusal();
      },
    });
    const document = await load(hocuspocus, 'note');
    const unloading = holdFirstBeforeUnload(hocuspocus, 'note');
    const owned = hocuspocus.unloadDocument(document);
    await unloading.entered;
    refusing = true;

    const outcome = await Promise.race([
      hocuspocus.openDirectConnection('note').then(
        () => 'opened',
        (error: { reason?: string }) => `refused ${error.reason}`,
      ),
      settleMicrotasks().then(() => 'waiting'),
    ]);

    expect(outcome).toBe('refused temporarily-unavailable');
    expect(hocuspocus.documents.get('note')).toBe(document);
    unloading.release();
    await owned;
    expect(unloading.calls()).toBe(1);
    expect(document.isDestroyed).toBe(true);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
  });

  test('a refused direct open whose one cleanup attempt is vetoed keeps its refusal and leaves that exact document loaded', async () => {
    const refused = refusal();
    const checks: DocumentBindingCheck[] = [];
    const hocuspocus = collaboration(module, {
      bindDocument: (check) => {
        checks.push(check);
        throw refused;
      },
    });
    let vetoes = 0;
    hocuspocus.configuration.extensions.push({
      async beforeUnloadDocument({ documentName }) {
        if (documentName !== 'note') return;
        vetoes += 1;
        throw new Error('kept in memory');
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(hocuspocus.openDirectConnection('note')).rejects.toBe(refused);

    expect(vetoes).toBe(1);
    expect(checks).toHaveLength(1);
    expect(hocuspocus.documents.get('note')).toBe(checks[0]?.document);
    expect(checks[0]?.document.isDestroyed).toBe(false);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
  });

  test('a refused direct open whose document is still storing leaves it to that store, which unloads it once stored', async () => {
    const refused = refusal();
    const checks: DocumentBindingCheck[] = [];
    const hocuspocus = collaboration(module, {
      debounce: 0,
      bindDocument: (check) => {
        checks.push(check);
        throw refused;
      },
    });
    const storing = Promise.withResolvers<void>();
    const stored = Promise.withResolvers<void>();
    releases.push(() => stored.resolve());
    hocuspocus.configuration.extensions.push({
      async afterLoadDocument({ document, documentName }) {
        if (documentName === 'note') document.getText('source').insert(0, 'unsaved');
      },
      async onStoreDocument({ documentName }) {
        if (documentName !== 'note') return;
        storing.resolve();
        await stored.promise;
      },
    });
    const unloaded = unloadsOf(hocuspocus, 'note');

    const outcome = hocuspocus.openDirectConnection('note').then(
      () => 'opened',
      (error: unknown) => error,
    );
    await storing.promise;

    expect(await outcome).toBe(refused);
    expect(hocuspocus.documents.get('note')).toBe(checks[0]?.document);
    expect(checks[0]?.document.isDestroyed).toBe(false);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
    stored.resolve();
    await unloaded(1);
    expect(hocuspocus.documents.has('note')).toBe(false);
    expect(checks[0]?.document.isDestroyed).toBe(true);
  });

  test('a refused direct open whose cleanup fails afterwards rejects with its refusal, that failure and the exact document together', async () => {
    const refused = refusal();
    const checks: DocumentBindingCheck[] = [];
    const hocuspocus = collaboration(module, {
      bindDocument: (check) => {
        checks.push(check);
        throw refused;
      },
    });
    const failure = new Error('after unload failed');
    hocuspocus.configuration.extensions.push({
      async afterUnloadDocument({ documentName }) {
        if (documentName === 'note') throw failure;
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const rejection = await hocuspocus.openDirectConnection('note').then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(rejection).toBeInstanceOf(AggregateError);
    expect((rejection as AggregateError).errors).toEqual([refused, failure]);
    expect(unreleasedTarget(rejection)).toBe(checks[0]?.document);
    expect(rejection).toBeInstanceOf(module.UnreleasedDocumentError);
    expect(unreleasedTarget(rejection)?.isDestroyed).toBe(true);
    expect(hocuspocus.documents.has('note')).toBe(false);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
  });

  test('a refused direct document displaced while its cleanup decides is reported with its refusal and that exact document, and the replacement is untouched', async () => {
    const refused = refusal();
    const checks: DocumentBindingCheck[] = [];
    const replacement = new module.Document('note');
    cleanups.push(() => replacement.destroy());
    const hocuspocus = collaboration(module, {
      bindDocument: (check) => {
        checks.push(check);
        throw refused;
      },
    });
    hocuspocus.configuration.extensions.push({
      async beforeUnloadDocument({ documentName }) {
        if (documentName === 'note') hocuspocus.documents.set('note', replacement);
      },
    });

    const rejection = await hocuspocus.openDirectConnection('note').then(
      () => undefined,
      (error: unknown) => error,
    );
    cleanups.push(() => unreleasedTarget(rejection)?.destroy());

    expect(unreleasedTarget(rejection)).toBe(checks[0]?.document);
    expect(rejection).toBeInstanceOf(module.UnreleasedDocumentError);
    expect((rejection as AggregateError).errors).toHaveLength(2);
    expect((rejection as AggregateError).errors[0]).toBe(refused);
    expect(unreleasedTarget(rejection)?.isDestroyed).toBe(false);
    expect(hocuspocus.documents.get('note')).toBe(replacement);
    expect(replacement.isDestroyed).toBe(false);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
  });

  test('a refused direct document found out of the map yet still loaded is reported with its refusal and that exact document, and the document under its name is untouched', async () => {
    const refused = refusal();
    const checks: DocumentBindingCheck[] = [];
    const other = new module.Document('note');
    cleanups.push(() => other.destroy());
    const hocuspocus = collaboration(module, {
      bindDocument: (check) => {
        hocuspocus.documents.set(check.documentName, other);
        checks.push(check);
        throw refused;
      },
    });

    const rejection = await hocuspocus.openDirectConnection('note').then(
      () => undefined,
      (error: unknown) => error,
    );
    cleanups.push(() => unreleasedTarget(rejection)?.destroy());

    expect(rejection).toBeInstanceOf(AggregateError);
    expect((rejection as AggregateError).errors[0]).toBe(refused);
    expect(unreleasedTarget(rejection)).toBe(checks[0]?.document);
    expect(rejection).toBeInstanceOf(module.UnreleasedDocumentError);
    expect(Object.keys(rejection as object)).not.toContain('document');
    expect(unreleasedTarget(rejection)?.isDestroyed).toBe(false);
    expect(hocuspocus.documents.get('note')).toBe(other);
    expect(other.isDestroyed).toBe(false);
  });

  test('a refused direct document destroyed while a connection still holds it is reported unreleased with that exact document', async () => {
    const refused = refusal();
    const checks: DocumentBindingCheck[] = [];
    const hocuspocus = collaboration(module, {
      bindDocument: (check) => {
        checks.push(check);
        check.document.addDirectConnection();
        hocuspocus.documents.delete(check.documentName);
        check.document.destroy();
        throw refused;
      },
    });

    const rejection = await hocuspocus.openDirectConnection('note').then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(unreleasedTarget(rejection)).toBe(checks[0]?.document);
    expect(rejection).toBeInstanceOf(module.UnreleasedDocumentError);
    expect((rejection as AggregateError).errors[0]).toBe(refused);
    expect(unreleasedTarget(rejection)?.isDestroyed).toBe(true);
    expect(unreleasedTarget(rejection)?.getConnectionsCount()).toBe(1);
    expect(hocuspocus.documents.has('note')).toBe(false);
  });

  test('cleaning up a refused direct document never touches the document that took its name', async () => {
    let refusing = true;
    const refused = refusal();
    const hocuspocus = collaboration(module, {
      bindDocument: () => {
        if (refusing) throw refused;
      },
    });
    const finishing = holdFirstAfterUnload(hocuspocus, 'note');
    const outcome = hocuspocus.openDirectConnection('note').then(
      () => 'opened',
      (error: unknown) => error,
    );

    const first = await Promise.race([
      finishing.entered.then(() => 'cleaning'),
      outcome.then(() => 'returned'),
    ]);
    expect(first).toBe('cleaning');
    expect(hocuspocus.documents.has('note')).toBe(false);
    refusing = false;
    const replacement = await load(hocuspocus, 'note');
    finishing.release();

    expect(await outcome).toBe(refused);
    expect(hocuspocus.documents.get('note')).toBe(replacement);
    expect(replacement.isDestroyed).toBe(false);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
  });

  test('each transport attaches in the same synchronous step as its check', async () => {
    const seen: Array<[string, number]> = [];
    const hocuspocus = collaboration(module, {
      bindDocument: ({ document, transport }) => {
        queueMicrotask(() => seen.push([transport, document.getConnectionsCount()]));
      },
    });

    expect(await socket(hocuspocus).subscribe('note')).toBe('attached');
    const direct = await hocuspocus.openDirectConnection('note');
    cleanups.push(() => direct.disconnect());

    expect(seen).toEqual([
      ['socket', 1],
      ['direct', 2],
    ]);
  });

  test.each(['closed', 'refused'] as const)(
    'a %s subscription that never attached cannot let its delayed cleanup unload a replacement that took the name',
    async (ending) => {
      let refusing = ending === 'refused';
      const hocuspocus = collaboration(module, {
        bindDocument: () => {
          if (refusing) throw refusal();
        },
      });
      const loading = holdFirstLoad(hocuspocus, 'note');
      const client = socket(hocuspocus);
      const answered = client.subscribe('note');
      await loading.entered;
      if (ending === 'closed') client.close('note');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      loading.release();
      const abandoned = await hocuspocus.loadingDocuments.get('note');
      if (ending === 'refused') expect(await answered).toBe('refused temporarily-unavailable');
      expect(abandoned).toBeDefined();
      if (!abandoned) return;
      expect(hocuspocus.documents.get('note')).toBe(abandoned);
      await hocuspocus.unloadDocument(abandoned);
      expect(hocuspocus.documents.has('note')).toBe(false);
      refusing = false;
      const replacement = await load(hocuspocus, 'note');
      const cleanupLookups = vi.spyOn(hocuspocus.documents, 'get');
      expect(vi.getTimerCount()).toBe(1);

      await vi.runOnlyPendingTimersAsync();
      expect(vi.getTimerCount()).toBe(0);
      expect(cleanupLookups).toHaveBeenCalledWith('note');
      cleanupLookups.mockRestore();
      vi.useRealTimers();
      await settleMicrotasks();

      expect(hocuspocus.documents.get('note')).toBe(replacement);
      expect(replacement.isDestroyed).toBe(false);
      expect(await socket(hocuspocus).subscribe('note')).toBe('attached');
      expect(replacement.getConnectionsCount()).toBe(1);
    },
  );

  test('a joined load refused at its final check leaves no waiter, job or load behind and the next attempt attaches', async () => {
    let refusing = true;
    const refusedDocuments = new Set<Document>();
    const hocuspocus = collaboration(module, {
      maxPendingSubscriptionJobs: 2,
      maxPendingDocumentLoads: 1,
      bindDocument: ({ document }) => {
        if (!refusing) return;
        refusedDocuments.add(document);
        throw refusal();
      },
    });
    const unloaded = unloadsOf(hocuspocus, 'note');
    const loading = holdFirstLoad(hocuspocus, 'note');
    const first = socket(hocuspocus).subscribe('note');
    await loading.entered;
    const joining = socket(hocuspocus);
    const second = joining.subscribe('note');
    await joining.first('note', (answer) => answer === 'authenticated:read-write');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    loading.release();

    expect(await first).toBe('refused temporarily-unavailable');
    expect(await second).toBe('refused temporarily-unavailable');
    expect(refusedDocuments.size).toBe(1);
    const [abandoned] = refusedDocuments;
    refusing = false;
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    await unloaded(1);

    expect(abandoned?.isDestroyed).toBe(true);
    expect(hocuspocus.documents.has('note')).toBe(false);
    expect(await socket(hocuspocus).subscribe('note')).toBe('attached');
    const attached = hocuspocus.documents.get('note');
    expect(attached).toBeDefined();
    expect(attached).not.toBe(abandoned);
    expect(attached?.getConnectionsCount()).toBe(1);
  });

  test('a cleanup whose unload fails afterwards leaves no cleaning or unloading entry and the next attempt attaches', async () => {
    const hocuspocus = collaboration(module, { bindDocument: () => {} });
    const failure = new Error('after unload failed');
    let failing = true;
    hocuspocus.configuration.extensions.push({
      async afterUnloadDocument({ documentName }) {
        if (documentName !== 'note' || !failing) return;
        failing = false;
        throw failure;
      },
    });
    const reported = Promise.withResolvers<unknown[]>();
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (args[0] === 'Hocuspocus: subscription document cleanup failed') reported.resolve(args);
    });
    const loading = holdFirstLoad(hocuspocus, 'note');
    const client = socket(hocuspocus);
    void client.subscribe('note');
    await loading.entered;
    client.close('note');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    loading.release();
    const abandoned = await hocuspocus.loadingDocuments.get('note');

    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();

    expect(await reported.promise).toEqual([
      'Hocuspocus: subscription document cleanup failed',
      { documentName: 'note', error: failure },
    ]);
    expect(abandoned?.isDestroyed).toBe(true);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
    expect(await socket(hocuspocus).subscribe('note')).toBe('attached');
    expect(hocuspocus.documents.get('note')).not.toBe(abandoned);
  });

  test.each([
    ['with', true],
    ['without', false],
  ] as const)(
    'a before-unload veto %s a binding check keeps the document loaded and a later unload still succeeds',
    async (_label, bound) => {
      const hocuspocus = collaboration(module, bound ? { bindDocument: () => {} } : {});
      let vetoing = true;
      hocuspocus.configuration.extensions.push({
        async beforeUnloadDocument({ documentName }) {
          if (documentName === 'note' && vetoing) throw new Error('kept in memory');
        },
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const document = await load(hocuspocus, 'note');

      await hocuspocus.unloadDocument(document);

      expect(hocuspocus.documents.get('note')).toBe(document);
      expect(document.isDestroyed).toBe(false);
      expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
      vetoing = false;
      await hocuspocus.unloadDocument(document);
      expect(hocuspocus.documents.has('note')).toBe(false);
      expect(document.isDestroyed).toBe(true);
    },
  );

  test('an unload of a document that lost its name leaves the replacement loaded', async () => {
    const hocuspocus = collaboration(module, { bindDocument: () => {} });
    const previous = await load(hocuspocus, 'note');
    await hocuspocus.unloadDocument(previous);
    const replacement = await load(hocuspocus, 'note');

    await hocuspocus.unloadDocument(previous);

    expect(hocuspocus.documents.get('note')).toBe(replacement);
    expect(replacement.isDestroyed).toBe(false);
  });

  test('a replacement unloaded while the previous document finishes unloading is still unloaded', async () => {
    const hocuspocus = collaboration(module, { bindDocument: () => {} });
    const finishing = holdFirstAfterUnload(hocuspocus, 'note');
    const previous = await load(hocuspocus, 'note');
    const previousUnload = hocuspocus.unloadDocument(previous);
    await finishing.entered;
    expect(hocuspocus.documents.has('note')).toBe(false);
    const replacement = await load(hocuspocus, 'note');
    const replacementUnload = hocuspocus.unloadDocument(replacement);

    finishing.release();
    await Promise.all([previousUnload, replacementUnload]);

    expect(hocuspocus.documents.has('note')).toBe(false);
    expect(replacement.isDestroyed).toBe(true);
    expect(hocuspocus.unloadingDocuments.has('note')).toBe(false);
  });
});
