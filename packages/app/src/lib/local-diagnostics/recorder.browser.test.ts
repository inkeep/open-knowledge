import {
  parseCloudBrainId,
  type ScopedStorageScope,
  storageName,
  storageNameBase,
} from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { clientPersistenceDbName } from '@/editor/client-persistence';
import { noteUploadAttempt, noteUploadFailed } from '@/editor/image-upload/upload-breadcrumbs';
import { browserDeviceSettings } from '@/settings/root/browser-device-settings';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';
import { enterBrain, getBrainScopeGeneration, switchBrainScope } from '../brain-scope';
import { endAccountSession } from '../data/resource';
import { mark } from '../perf/mark';
import { cloudAccountRef } from '../storage-scope';
import {
  LOCAL_DIAGNOSTIC_EXPORT_FORMAT,
  type LocalDiagnosticEntry,
  MESSAGE_CHARS,
  scannedTextLength,
} from './diagnostic-entry';
import {
  clearLocalDiagnosticRecordings,
  deleteLocalDiagnosticRecordingsForSwitchOff,
  documentNames,
  endLocalDiagnosticRecordingForPage,
  flushLocalDiagnostics,
  LOCAL_DIAGNOSTIC_BOUNDS,
  LOCAL_DIAGNOSTIC_RECORDING_BASE,
  LocalDiagnosticDeletionStalled,
  localDiagnosticRecording,
  noteDocumentLineage,
  noteDocumentName,
  pruneLocalDiagnosticRecordings,
  recordLocalDiagnostic,
  recordRemoteUpdate,
} from './recorder';
import {
  SIGNED_IN_ACCOUNT as ACCOUNT,
  leaveSignedInCloudPage,
  showSignedInCloudPage,
} from './signed-in-cloud-page.test-helper';

interface ExportedRecording {
  readonly format: string;
  readonly version: number;
  readonly bounds: typeof LOCAL_DIAGNOSTIC_BOUNDS;
  readonly entries: readonly LocalDiagnosticEntry[];
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const BRAINS = {
  'project-a': '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  'project-b': '6fa459ea-ee8a-4ca4-894e-db77e160355e',
} as const;
type BrainName = keyof typeof BRAINS;

function brainScope(brain: BrainName): ScopedStorageScope {
  return {
    per: 'brain',
    brain: { host: 'cloud', account: ACCOUNT, brainId: issued(parseCloudBrainId(BRAINS[brain])) },
  };
}

function recordingIn(scope: ScopedStorageScope): string {
  return issued(storageName(LOCAL_DIAGNOSTIC_RECORDING_BASE, scope));
}

const ACCOUNT_RECORDING = recordingIn({
  per: 'account',
  account: cloudAccountRef(ACCOUNT.accountId),
});

function showBrain(brain: BrainName | null): void {
  switchBrainScope({ brainPath: null });
  if (brain === null) return;
  enterBrain({
    brain: {
      host: 'cloud',
      account: ACCOUNT,
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(BRAINS[brain])),
    },
    name: brain,
  });
}

let uninstall: () => void = () => {};

beforeEach(async () => {
  fakeStart = Date.now() + A_DAY_MS;
  showSignedInCloudPage();
  showBrain(null);
  await chooseRecording(true);
  uninstall = installBrowserRecorder();
});

afterEach(async () => {
  uninstall();
  vi.useRealTimers();
  showBrain(null);
  await chooseRecording(true);
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
});

async function exported(): Promise<ExportedRecording> {
  const blob = await localDiagnosticRecording.export();
  expect(blob.type).toBe('application/json');
  return JSON.parse(await blob.text()) as ExportedRecording;
}

const PROBE = 'probe: ';
const A_DAY_MS = 24 * 60 * 60 * 1000;
let fakeStart = 0;

async function recordingNames(): Promise<string[]> {
  return (await indexedDB.databases()).flatMap(({ name }) =>
    name !== undefined && storageNameBase(name) === LOCAL_DIAGNOSTIC_RECORDING_BASE ? [name] : [],
  );
}

function openDatabase(name: string, version?: number): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function storedMessages(name: string): Promise<string[]> {
  const database = await openDatabase(name);
  try {
    const stored = await new Promise<{ entry: LocalDiagnosticEntry }[]>((resolve, reject) => {
      const request = database.transaction('entries').objectStore('entries').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return stored.flatMap(({ entry }) =>
      entry.kind === 'log' && entry.message.startsWith(PROBE)
        ? [entry.message.slice(PROBE.length)]
        : [],
    );
  } finally {
    database.close();
  }
}

function realClockNow(): number {
  return Math.round(performance.timeOrigin + performance.now());
}

function logEntry(message: string): LocalDiagnosticEntry {
  return { at: Date.now(), kind: 'log', level: 'info', message: `${PROBE}${message}` };
}

const SLOW_INPUT_MS = 40;

function holdMainThread(ms: number): void {
  const start = performance.now();
  let now = start;
  while (now - start < ms) now = performance.now();
}

function inputs(recording: ExportedRecording): LocalDiagnosticEntry[] {
  return recording.entries.filter((entry) => entry.kind === 'input');
}

function messages(recording: ExportedRecording): string[] {
  return recording.entries.flatMap((entry) =>
    entry.kind === 'log' && entry.message.startsWith(PROBE)
      ? [entry.message.slice(PROBE.length)]
      : [],
  );
}

describe('the local diagnostic recording', () => {
  test('export returns what was recorded, in order, in the documented format', async () => {
    console.info('[recorder-test] first');
    recordLocalDiagnostic({
      at: Date.now(),
      kind: 'edit',
      editor: 'source',
      doc: documentNames.id('notes/plan'),
      origin: 'user',
      op: 'insert',
      pos: 4,
      length: 0,
      inserted: 1,
      steps: 1,
    });
    console.warn('[recorder-test] second');

    const recording = await exported();

    expect(recording.format).toBe(LOCAL_DIAGNOSTIC_EXPORT_FORMAT);
    expect(recording.version).toBe(1);
    expect(recording.bounds).toEqual(LOCAL_DIAGNOSTIC_BOUNDS);
    const ours = recording.entries.filter(
      (entry) =>
        entry.kind === 'edit' ||
        (entry.kind === 'log' && entry.message.startsWith('[recorder-test]')),
    );
    expect(ours).toEqual([
      expect.objectContaining({ kind: 'log', level: 'info', message: '[recorder-test] first' }),
      expect.objectContaining({
        kind: 'edit',
        editor: 'source',
        op: 'insert',
        pos: 4,
        inserted: 1,
      }),
      expect.objectContaining({ kind: 'log', level: 'warn', message: '[recorder-test] second' }),
    ]);
  });

  test('summary counts what export holds, and preview returns the newest entries', async () => {
    for (const index of [1, 2, 3]) recordLocalDiagnostic(logEntry(`entry ${index}`));
    await localDiagnosticRecording.summary();
    uninstall();

    const summary = await localDiagnosticRecording.summary();
    const recording = await exported();

    expect(messages(recording)).toEqual(['entry 1', 'entry 2', 'entry 3']);
    expect(recording.entries.length).toBeGreaterThanOrEqual(3);
    expect(summary.entries).toBe(recording.entries.length);
    expect(summary.bytes).toBe(
      recording.entries.reduce(
        (bytes, entry) => bytes + new TextEncoder().encode(JSON.stringify(entry)).byteLength,
        0,
      ),
    );
    expect(summary.oldestAt).toBe(recording.entries[0]?.at);
    expect(await localDiagnosticRecording.preview(2)).toEqual(recording.entries.slice(-2));
    expect(await localDiagnosticRecording.preview(0)).toEqual([]);
  });

  test('an entry older than the age bound leaves the recording and the device', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fakeStart);
    recordLocalDiagnostic(logEntry('before the bound'));
    expect(messages(await exported())).toContain('before the bound');

    vi.setSystemTime(fakeStart + LOCAL_DIAGNOSTIC_BOUNDS.maxAgeMs + 1000);
    recordLocalDiagnostic(logEntry('after the bound'));

    const recording = await exported();
    expect(messages(recording)).toEqual(['after the bound']);
    expect(await localDiagnosticRecording.summary()).toEqual(
      expect.objectContaining({ oldestAt: recording.entries[0]?.at }),
    );
    expect(await storedMessages(ACCOUNT_RECORDING)).toEqual(['after the bound']);
  });

  test('the oldest entries leave once the recording passes its size bound', async () => {
    const filler = 'x'.repeat(1900);
    const written = Math.ceil(LOCAL_DIAGNOSTIC_BOUNDS.maxBytes / 2000) + 600;
    for (let index = 0; index < written; index += 1)
      recordLocalDiagnostic(logEntry(`#${index} ${filler}`));

    const summary = await localDiagnosticRecording.summary();
    const kept = messages(await exported());

    expect(summary.bytes).toBeLessThanOrEqual(LOCAL_DIAGNOSTIC_BOUNDS.maxBytes);
    expect(summary.bytes).toBeGreaterThan(LOCAL_DIAGNOSTIC_BOUNDS.maxBytes - 4000);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(written);
    expect(kept.at(-1)?.startsWith(`#${written - 1} `)).toBe(true);
    expect(kept.some((message) => message.startsWith('#0 '))).toBe(false);
  });

  test('each brain keeps its own recording, and clear empties only the open one', async () => {
    showBrain('project-a');
    recordLocalDiagnostic(logEntry('in project a'));
    expect(messages(await exported())).toEqual(['in project a']);

    showBrain('project-b');
    recordLocalDiagnostic(logEntry('in project b'));
    expect(messages(await exported())).toEqual(['in project b']);

    await localDiagnosticRecording.clear();
    expect(messages(await exported())).toEqual([]);

    showBrain('project-a');
    expect(messages(await exported())).toEqual(['in project a']);
  });

  test('a brain that is no longer written loses its expired recording from the device', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fakeStart);
    showBrain('project-a');
    recordLocalDiagnostic(logEntry('in project a'));
    recordLocalDiagnostic({ ...logEntry('stamped by the real clock'), at: realClockNow() });
    await localDiagnosticRecording.summary();
    const brainA = recordingIn(brainScope('project-a'));
    expect(await storedMessages(brainA)).toEqual(['in project a']);

    vi.setSystemTime(fakeStart + LOCAL_DIAGNOSTIC_BOUNDS.maxAgeMs + 1000);
    showBrain('project-b');
    recordLocalDiagnostic(logEntry('in project b'));
    await pruneLocalDiagnosticRecordings();

    expect(await recordingNames()).not.toContain(brainA);
    expect(messages(await exported())).toEqual(['in project b']);
  });

  test('ending the account session clears every recording and records nothing more on this page', async () => {
    showBrain('project-a');
    recordLocalDiagnostic(logEntry('in project a'));
    await localDiagnosticRecording.summary();
    showBrain(null);
    recordLocalDiagnostic(logEntry('outside a brain'));
    await localDiagnosticRecording.summary();

    await endAccountSession();
    recordLocalDiagnostic(logEntry('after the session ended'));
    console.warn('[recorder-test] after the session ended');
    await localDiagnosticRecording.summary();

    expect(await recordingNames()).toEqual([]);
    expect(await localDiagnosticRecording.summary()).toEqual({
      entries: 0,
      bytes: 0,
      oldestAt: null,
    });
  });

  test('turning the switch off stops recording and clears what was recorded', async () => {
    recordLocalDiagnostic(logEntry('while on'));
    expect(messages(await exported())).toEqual(['while on']);

    await chooseRecording(false);
    recordLocalDiagnostic(logEntry('while off'));
    console.warn('[recorder-test] while off');

    expect(
      (await browserDeviceSettings.place.client.read()).settings['diagnostics.record']?.value,
    ).toBe(false);
    expect(await localDiagnosticRecording.summary()).toEqual({
      entries: 0,
      bytes: 0,
      oldestAt: null,
    });

    await chooseRecording(true);
    recordLocalDiagnostic(logEntry('on again'));
    expect(messages(await exported())).toEqual(['on again']);
  });

  test('a console call keeps its message and operational fields but not the names it was given', async () => {
    console.warn('[recorder-test] could not open', 'Quarterly Secret Plan.md', {
      documentPath: 'Quarterly Secret Plan',
      attempt: 2,
      reason: 'timeout',
      title: 'Quarterly Secret Plan',
    });
    console.error(new Error('the sync stalled'));

    const recording = await exported();
    const text = JSON.stringify(recording);
    const [warning, error] = recording.entries.filter((entry) => entry.kind === 'log');

    expect(text).not.toContain('Quarterly Secret Plan');
    expect(warning).toEqual(
      expect.objectContaining({
        level: 'warn',
        message: '[recorder-test] could not open [string:24] [object]',
        fields: {
          doc: expect.stringMatching(/^name-[0-9a-f]{16}$/),
          attempt: 2,
          reason: 'timeout',
          title: '[string:21]',
        },
      }),
    );
    expect(error).toEqual(
      expect.objectContaining({
        level: 'error',
        message: 'Error: the sync stalled',
        stack: expect.stringContaining('the sync stalled'),
      }),
    );
  });

  test('a name the app interpolates into a message, an error or a structured log is withheld', async () => {
    const documentPath = 'clients/Quarterly Secret Plan';
    noteDocumentName(documentPath);
    const id = documentNames.id(documentPath);
    console.log(`[syncPromise] ${documentPath} resolved in 12ms`);
    console.error(
      '[provider-pool] could not switch',
      new Error(`Cannot setActive — "${documentPath}" is not open`),
    );
    console.warn(
      JSON.stringify({
        event: 'ok-live-edit-refused',
        documentPath,
        reason: 'read-only',
        note: `refused for ${documentPath}`,
      }),
    );

    const recording = await exported();
    const logs = recording.entries.filter((entry) => entry.kind === 'log');

    expect(JSON.stringify(recording)).not.toContain('Quarterly Secret Plan');
    expect(logs).toEqual([
      expect.objectContaining({ level: 'log', message: `[syncPromise] ${id} resolved in 12ms` }),
      expect.objectContaining({
        level: 'error',
        message: `[provider-pool] could not switch Error: Cannot setActive — "${id}" is not open`,
      }),
      expect.objectContaining({
        level: 'warn',
        message: 'ok-live-edit-refused',
        fields: {
          event: 'ok-live-edit-refused',
          doc: id,
          reason: 'read-only',
          note: '[string:41]',
        },
      }),
    ]);
  });

  test('an upload keeps its id, entry and route readable, but not its file or folder name', async () => {
    const attempt = noteUploadAttempt(
      new File(['png'], 'Quarterly Secret Plan.png', { type: 'image/png' }),
      'file-tree',
      { targetFolder: 'clients/acme' },
    );
    noteUploadFailed(attempt, { route: 'cloud', reason: 'refused', status: 413 });

    const recording = await exported();
    const uploads = recording.entries.filter(
      (entry) => entry.kind === 'log' && entry.message.startsWith('ok-upload-'),
    );

    expect(JSON.stringify(recording)).not.toContain('Quarterly Secret Plan');
    expect(JSON.stringify(recording)).not.toContain('acme');
    expect(uploads).toEqual([
      expect.objectContaining({
        message: 'ok-upload-attempt',
        fields: expect.objectContaining({
          uploadId: attempt.id,
          entry: 'file-tree',
          assetName: '[string:25]',
          targetFolder: '[string:12]',
        }),
      }),
      expect.objectContaining({
        message: 'ok-upload-failed',
        fields: expect.objectContaining({
          uploadId: attempt.id,
          route: 'cloud',
          reason: 'refused',
          status: 413,
        }),
      }),
    ]);
  });

  test('a name is withheld only as a whole token, and operational values are kept', async () => {
    const id = documentNames.id('todo/open');
    console.log('[sync] reopened todo/open, opening 2 items, open', { phase: 'open' });

    const [entry] = (await exported()).entries.filter(
      (candidate) => candidate.kind === 'log' && candidate.message.startsWith('[sync]'),
    );

    expect(entry).toEqual(
      expect.objectContaining({
        message: `[sync] reopened ${id}, opening 2 items, ${id} [object]`,
        fields: { phase: 'open' },
      }),
    );
  });

  test('two documents that share a last path segment keep their own pseudonyms', () => {
    const nested = documentNames.id('folder/README');
    const top = documentNames.id('README');

    expect(top).not.toBe(nested);
    expect(documentNames.id('folder/README')).toBe(nested);
    expect(documentNames.redact('[syncPromise] README resolved')).toBe(
      `[syncPromise] ${top} resolved`,
    );
    expect(documentNames.redact('[syncPromise] folder/README resolved')).toBe(
      `[syncPromise] ${nested} resolved`,
    );
  });

  test('a name still in use stays withheld after many other names were seen', () => {
    const live = 'live/Quarterly Secret Plan';
    const original = documentNames.id(live);
    for (let index = 0; index < 4990; index += 1) documentNames.id(`seen/page-${index}`);
    documentNames.id(live);
    for (let index = 4990; index < 5990; index += 1) documentNames.id(`seen/page-${index}`);

    expect(documentNames.redact(`[syncPromise] ${live} resolved`)).toBe(
      `[syncPromise] ${original} resolved`,
    );
  });

  test('a document name logged inside an encoded store name or as a record key is withheld', async () => {
    const names = ['roadmap', 'clients/Quarterly Secret Plan'];
    for (const documentPath of names) {
      noteDocumentName(documentPath);
      const dbName = clientPersistenceDbName({
        accountId: 'account-7',
        namespace: 'brain-7',
        branch: 'main',
        serverInstanceId: 'server-7',
        documentPath,
      });
      console.warn(`[ProviderPool] IDB delete blocked for ${dbName}`);
      console.warn(
        `[ProviderPool] IDB delete on rename failed for ${dbName}:`,
        new Error('blocked'),
      );
    }
    console.warn('[recorder-test] sizes', {
      roadmap: 3,
      'clients/Quarterly Secret Plan': 4,
      'An Unseen Page Title': 5,
    });

    const recording = await exported();
    const text = JSON.stringify(recording);

    expect(text).not.toMatch(/roadmap|Quarterly|Secret/);
    const blocked = recording.entries.filter(
      (entry) => entry.kind === 'log' && entry.message.startsWith('[ProviderPool]'),
    );
    expect(blocked).toHaveLength(4);
    const [sizes] = recording.entries.filter(
      (entry) => entry.kind === 'log' && entry.message.startsWith('[recorder-test] sizes'),
    );
    expect(sizes).toEqual(
      expect.objectContaining({
        fields: {
          [documentNames.id('roadmap')]: 3,
          [documentNames.id('clients/Quarterly Secret Plan')]: 4,
          '[key-2]': 5,
        },
      }),
    );
  });

  test('a page name containing percent escapes is withheld in the form the text takes', async () => {
    const names = ['plans/Roadmap%2026', 'budget/Spend%Ad review'];
    for (const documentPath of names) noteDocumentName(documentPath);
    for (const documentPath of names)
      console.warn(`[recorder-test] could not open ${documentPath}`);

    const recording = await exported();
    const warnings = recording.entries.flatMap((entry) =>
      entry.kind === 'log' && entry.message.startsWith('[recorder-test] could not open')
        ? [entry.message]
        : [],
    );

    expect(JSON.stringify(recording)).not.toMatch(/Roadmap|Spend/);
    expect(warnings).toEqual(
      names.map(
        (documentPath) => `[recorder-test] could not open ${documentNames.id(documentPath)}`,
      ),
    );
  });

  test('a name cut by the length bound is not kept in part', async () => {
    const longName = `archive/${'a-very-long-folder-name/'.repeat(8)}minutes`;
    noteDocumentName(longName);
    noteDocumentName('clients/Quarterly Secret Plan');
    const scanned = scannedTextLength(MESSAGE_CHARS);
    const filler = `${longName} `.repeat(Math.ceil(scanned / (longName.length + 1)));
    const cutAt = scanned - 'clients/Quarterly'.length;
    console.log(`${filler.slice(0, cutAt)}clients/Quarterly Secret Plan ${'tail '.repeat(4000)}`);

    const text = JSON.stringify(await exported());

    expect(text).toContain('…[truncated]');
    expect(text).not.toMatch(/Quarterly|very-long-folder/);
  });

  test('a request is recorded by the kind of address it went to, never its path or query', async () => {
    await fetch('/acme/Quarterly-brain/api/pages/Quarterly%20Secret%20Plan?name=Quarterly');

    await expect
      .poll(async () =>
        (await exported()).entries.filter(
          (entry) => entry.kind === 'fetch' && entry.route === '/project/api/pages',
        ),
      )
      .toEqual([expect.objectContaining({ status: expect.any(Number) })]);
    expect(JSON.stringify(await exported())).not.toContain('Quarterly');
  });

  test('an entry still waiting to be written is deleted with the recording', async () => {
    recordLocalDiagnostic(logEntry('waiting before clear'));
    await clearLocalDiagnosticRecordings();
    await flushLocalDiagnostics();
    expect(messages(await exported())).toEqual([]);

    recordLocalDiagnostic(logEntry('waiting before this brain is cleared'));
    await localDiagnosticRecording.clear();
    await flushLocalDiagnostics();
    expect(messages(await exported())).toEqual([]);

    recordLocalDiagnostic(logEntry('waiting before the switch turns off'));
    await chooseRecording(false);
    await flushLocalDiagnostics();
    await expect.poll(() => recordingNames()).toEqual([]);
    await chooseRecording(true);

    recordLocalDiagnostic(logEntry('waiting before the session ends'));
    await endLocalDiagnosticRecordingForPage();
    await flushLocalDiagnostics();
    expect(await recordingNames()).toEqual([]);
  });

  test('input that began before a clear is not recorded after it, and input after it is', async () => {
    const button = document.createElement('button');
    button.textContent = 'Slow to respond';
    document.body.append(button);
    const cleared = Promise.withResolvers<number>();
    let clicks = 0;
    button.addEventListener('click', () => {
      holdMainThread(SLOW_INPUT_MS);
      clicks += 1;
      if (clicks > 1) return;
      cleared.resolve(realClockNow());
      void clearLocalDiagnosticRecordings();
    });
    try {
      await userEvent.click(button);
      await userEvent.click(button);
      const clearedAt = await cleared.promise;

      await expect
        .poll(async () => inputs(await exported()))
        .toContainEqual(expect.objectContaining({ event: 'click' }));
      expect(inputs(await exported()).filter((entry) => entry.at < clearedAt)).toEqual([]);
    } finally {
      button.remove();
    }
  });

  test('turning the switch off again while the last deletion runs deletes what was recorded in between', async () => {
    recordLocalDiagnostic(logEntry('before the first switch-off'));
    await flushLocalDiagnostics();
    const holder = await openDatabase(ACCOUNT_RECORDING);
    const deleting = Promise.withResolvers<void>();
    holder.addEventListener('versionchange', () => deleting.resolve(), { once: true });
    let secondDeletion: Promise<void>;
    try {
      await chooseRecording(false);
      await deleting.promise;
      await chooseRecording(true);
      recordLocalDiagnostic(logEntry('recorded between two switch-offs'));
      const applied = await chooseRecording(false);
      const entry = applied.settings['diagnostics.record'];
      if (!entry) throw new Error('The browser did not apply Off.');
      secondDeletion = deleteLocalDiagnosticRecordingsForSwitchOff(entry);
    } finally {
      holder.close();
    }
    await secondDeletion;
    await flushLocalDiagnostics();

    expect(messages(await exported())).toEqual([]);
  });

  test('an entry waiting to be written stays with the brain it was recorded in', async () => {
    showBrain('project-a');
    recordLocalDiagnostic(logEntry('recorded in project a'));
    showBrain('project-b');
    await flushLocalDiagnostics();

    const brainA = recordingIn(brainScope('project-a'));
    const brainB = recordingIn(brainScope('project-b'));
    const names = await recordingNames();
    expect(names).toContain(brainA);
    expect(names).not.toContain(brainB);
    expect(await storedMessages(brainA)).toEqual(['recorded in project a']);
  });

  test('one recording that cannot be pruned does not stop the others, and is named', async () => {
    const broken = recordingIn({
      per: 'account',
      account: { server: ACCOUNT.server, accountId: 'usr_unreadable' },
    });
    (await openDatabase(broken, 2)).close();
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(fakeStart);
      showBrain('project-a');
      recordLocalDiagnostic(logEntry('in project a'));
      recordLocalDiagnostic({ ...logEntry('stamped by the real clock'), at: realClockNow() });
      await flushLocalDiagnostics();
      const brainA = recordingIn(brainScope('project-a'));
      vi.setSystemTime(fakeStart + LOCAL_DIAGNOSTIC_BOUNDS.maxAgeMs + 1000);

      const failures = await pruneLocalDiagnosticRecordings();

      expect(failures.map((failure) => failure.name)).toEqual([broken]);
      expect(await recordingNames()).not.toContain(brainA);

      uninstall();
      const warn = vi.spyOn(console, 'warn');
      uninstall = installBrowserRecorder();
      try {
        await expect
          .poll(() => warn.mock.calls.map(([message]) => String(message)))
          .toContainEqual(expect.stringContaining(broken));
        recordLocalDiagnostic(logEntry('after the prune warning'));
        const recording = await exported();
        expect(messages(recording)).toContain('after the prune warning');
        expect(JSON.stringify(recording)).not.toContain(broken);
      } finally {
        uninstall();
        warn.mockRestore();
        uninstall = installBrowserRecorder();
      }
    } finally {
      await deleteDatabase(broken);
    }
  });

  test('ending the account session gives up waiting when the deletion stalls', async () => {
    recordLocalDiagnostic(logEntry('held open'));
    await flushLocalDiagnostics();
    const holder = await openDatabase(ACCOUNT_RECORDING);
    try {
      await expect(endLocalDiagnosticRecordingForPage(50)).rejects.toBeInstanceOf(
        LocalDiagnosticDeletionStalled,
      );
    } finally {
      holder.close();
    }
    await expect.poll(() => recordingNames()).toEqual([]);
  });

  test('a store that falls behind keeps the newest entries it can hold and says how many it let go', async () => {
    recordLocalDiagnostic(logEntry('before the store stalls'));
    await flushLocalDiagnostics();
    const holder = await openDatabase(ACCOUNT_RECORDING);
    const stalled = clearLocalDiagnosticRecordings();
    const filler = 'x'.repeat(1900);
    const written = 10_000;
    try {
      for (let index = 0; index < written; index += 1)
        recordLocalDiagnostic(logEntry(`#${index} ${filler}`));
    } finally {
      holder.close();
    }
    await stalled;
    await flushLocalDiagnostics();
    recordLocalDiagnostic(logEntry('after the store caught up'));

    const recording = await exported();
    const kept = messages(recording).slice(0, -1);
    const notice = recording.entries.find(
      (entry) => entry.kind === 'log' && entry.message.includes('entries were not recorded'),
    );
    const dropped = Number(
      notice?.kind === 'log' ? /\] (\d+) entries/.exec(notice.message)?.[1] : Number.NaN,
    );

    expect(messages(recording).at(-1)).toBe('after the store caught up');
    expect(kept.at(-1)?.startsWith(`#${written - 1} `)).toBe(true);
    expect(kept.some((message) => message.startsWith('#0 '))).toBe(false);
    expect(dropped).toBeGreaterThan(0);
    expect(kept.length + dropped).toBeGreaterThanOrEqual(written - 1);
    expect(kept.length + dropped).toBeLessThanOrEqual(written);
    expect((await localDiagnosticRecording.summary()).bytes).toBeLessThanOrEqual(
      LOCAL_DIAGNOSTIC_BOUNDS.maxBytes,
    );
  });

  test('a structured message too long to scan whole is recorded as clipped text', async () => {
    uninstall();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    uninstall = installBrowserRecorder();

    const huge = JSON.stringify({ event: 'ok-bulk', reason: 'timeout', note: 'n'.repeat(200_000) });
    console.warn(huge);
    expect(warn.mock.calls.some((args) => args.length === 1 && args[0] === huge)).toBe(true);

    const [entry] = (await exported()).entries.filter(
      (candidate) => candidate.kind === 'log' && candidate.message.startsWith('{"event":"ok-bulk"'),
    );

    expect(entry).toEqual(
      expect.objectContaining({ message: expect.stringMatching(/…\[truncated\]$/) }),
    );
    expect(entry).not.toHaveProperty('fields');
  });

  test('a bundled perf mark reaches the recording once, as a mark', async () => {
    mark('ok/caret-reveal/recorder-probe', { attempt: 1 });

    const entries = (await exported()).entries.filter((entry) =>
      JSON.stringify(entry).includes('recorder-probe'),
    );

    expect(entries).toEqual([
      expect.objectContaining({ kind: 'mark', name: 'ok/caret-reveal/recorder-probe' }),
    ]);
  });

  test('uncaught errors and unhandled rejections are recorded with their messages', async () => {
    window.dispatchEvent(
      new ErrorEvent('error', { message: 'boom', error: new TypeError('boom happened') }),
    );
    window.dispatchEvent(
      new PromiseRejectionEvent('unhandledrejection', {
        promise: Promise.resolve(),
        reason: new RangeError('out of range'),
      }),
    );

    const errors = (await exported()).entries.filter(
      (entry) => entry.kind === 'error' || entry.kind === 'rejection',
    );

    expect(errors).toEqual([
      expect.objectContaining({ kind: 'error', message: 'TypeError: boom happened' }),
      expect.objectContaining({ kind: 'rejection', message: 'RangeError: out of range' }),
    ]);
  });
});

describe('what the recording keeps and how it names documents', () => {
  test('clicks, keys and scrolling leave after ten minutes, while the rest stays for thirty', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fakeStart);
    recordLocalDiagnostic({ at: Date.now(), kind: 'click', tag: 'button' });
    recordLocalDiagnostic({ at: Date.now(), kind: 'shortcut', shortcut: 'command-palette' });
    recordLocalDiagnostic(logEntry('kept for half an hour'));
    await flushLocalDiagnostics();

    vi.setSystemTime(fakeStart + LOCAL_DIAGNOSTIC_BOUNDS.highVolumeMaxAgeMs + 1000);
    recordLocalDiagnostic(logEntry('later'));

    const recording = await exported();
    expect(recording.entries.map((entry) => entry.kind)).not.toContain('click');
    expect(recording.entries.map((entry) => entry.kind)).not.toContain('shortcut');
    expect(messages(recording)).toEqual(['kept for half an hour', 'later']);
    const summary = await localDiagnosticRecording.summary();
    expect(summary.entries).toBe(recording.entries.length);
    expect(summary.oldestAt).toBe(recording.entries[0]?.at);
  });

  test('a document is named by a hash of its name until it syncs, then by its stable id', () => {
    const name = 'plans/Zebra Launch';
    const hashed = documentNames.id(name);
    expect(hashed).toMatch(/^name-[0-9a-f]{16}$/);
    expect(documentNames.id(name)).toBe(hashed);
    expect(documentNames.id('plans/Zebra Launch 2')).not.toBe(hashed);

    noteDocumentLineage(name, 'b7d0f7d2-5d3c-4a51-9f39-0d6f0f6c5e21', getBrainScopeGeneration());

    expect(documentNames.id(name)).toBe('b7d0f7d2-5d3c-4a51-9f39-0d6f0f6c5e21');
    expect(documentNames.redact(`[sync] ${name} resolved`)).toBe(
      '[sync] b7d0f7d2-5d3c-4a51-9f39-0d6f0f6c5e21 resolved',
    );
  });

  test("a brain switch takes the stable ids back to name labels, so one brain's id never names another's page", () => {
    const name = 'plans/README';
    showBrain('project-a');
    noteDocumentLineage(name, '0f2f8a0e-7a51-4e0b-8d3f-5a0e7c2d9b11', getBrainScopeGeneration());
    expect(documentNames.id(name)).toBe('0f2f8a0e-7a51-4e0b-8d3f-5a0e7c2d9b11');

    showBrain('project-b');

    expect(documentNames.id(name)).toMatch(/^name-[0-9a-f]{16}$/);
    expect(documentNames.redact(`[sync] ${name} resolved`)).toBe(
      `[sync] ${documentNames.id(name)} resolved`,
    );
  });

  test("a previous brain's late sync events reach neither the ids nor the counts of the next one", async () => {
    const name = 'plans/README';
    showBrain('project-a');
    const previous = getBrainScopeGeneration();
    recordRemoteUpdate(name, 40, previous);

    showBrain('project-b');
    noteDocumentLineage(name, '0f2f8a0e-7a51-4e0b-8d3f-5a0e7c2d9b11', previous);
    recordRemoteUpdate(name, 900, previous);
    recordRemoteUpdate(name, 5, getBrainScopeGeneration());

    expect(documentNames.id(name)).toMatch(/^name-[0-9a-f]{16}$/);
    const remote = (await exported()).entries.filter((entry) => entry.kind === 'remote-updates');
    expect(remote).toEqual([expect.objectContaining({ updates: 1, bytes: 5 })]);
  });

  test('remote updates are summed per document for each second', async () => {
    const scope = getBrainScopeGeneration();
    recordRemoteUpdate('plans/remote-a', 120, scope);
    recordRemoteUpdate('plans/remote-a', 30, scope);
    recordRemoteUpdate('plans/remote-b', 7, scope);

    const remote = (await exported()).entries.filter((entry) => entry.kind === 'remote-updates');
    expect(remote).toEqual([
      expect.objectContaining({ doc: documentNames.id('plans/remote-a'), updates: 2, bytes: 150 }),
      expect.objectContaining({ doc: documentNames.id('plans/remote-b'), updates: 1, bytes: 7 }),
    ]);
  });
});

describe('the recorder and the network', () => {
  test('recording, reading, exporting and clearing make no network request', async () => {
    const sent: string[] = [];
    const { fetch, XMLHttpRequest: Xhr, WebSocket: Socket } = window;
    const sendBeacon = navigator.sendBeacon.bind(navigator);
    window.fetch = (input, init) => {
      sent.push(`fetch ${String(input)}`);
      return fetch(input, init);
    };
    navigator.sendBeacon = (url, data) => {
      sent.push(`beacon ${String(url)}`);
      return sendBeacon(url, data);
    };
    window.XMLHttpRequest = class extends Xhr {
      override open(...args: Parameters<XMLHttpRequest['open']>) {
        sent.push(`xhr ${String(args[1])}`);
        super.open(...args);
      }
    } as typeof XMLHttpRequest;
    window.WebSocket = class extends Socket {
      constructor(url: string | URL, protocols?: string | string[]) {
        sent.push(`websocket ${String(url)}`);
        super(url, protocols);
      }
    } as typeof WebSocket;
    try {
      performance.clearResourceTimings();
      const requestsBefore = performance.getEntriesByType('resource').length;

      console.warn('[recorder-test] network probe');
      recordLocalDiagnostic(logEntry('network probe'));
      await localDiagnosticRecording.summary();
      await localDiagnosticRecording.preview(10);
      await (await localDiagnosticRecording.export()).text();
      await localDiagnosticRecording.clear();

      expect(sent).toEqual([]);
      expect(performance.getEntriesByType('resource').length).toBe(requestsBefore);

      await window.fetch(new URL('/', window.location.origin));
      expect(sent).toEqual([`fetch ${new URL('/', window.location.origin)}`]);
      await expect
        .poll(() => performance.getEntriesByType('resource').length)
        .toBeGreaterThan(requestsBefore);
    } finally {
      window.fetch = fetch;
      navigator.sendBeacon = sendBeacon;
      window.XMLHttpRequest = Xhr;
      window.WebSocket = Socket;
    }
  });
});
