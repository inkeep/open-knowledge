import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { toast } from '@/lib/toast';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { browserCancelledImportJournal, leftCancelledImports } from './cancelled-import-journal.ts';
import { CancelledImportNotices } from './cancelled-import-notices.tsx';
import { testUploadClient } from './cloud-lifecycle.test-helper.ts';
import type { CloudMarkdownImporter } from './cloud-markdown-import.ts';
import { createCloudUploadQueue } from './cloud-upload-queue.ts';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const CLOUD_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_CLOUD_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const STORED_NAME = `ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/${CLOUD_BRAIN}:cancelled-imports-v1`;
const OTHER_STORED_NAME = `ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/${OTHER_CLOUD_BRAIN}:cancelled-imports-v1`;
const JOURNAL_LOCK = `ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/${CLOUD_BRAIN}:cancelled-imports-lock-v1`;
const BOTH_MAY_REMAIN =
  'Cancelled uploads of docs/notes.md and docs/plans.md may still have made pages in the brain you added them to, under those names or numbered versions of them. A page that already had one of those names is not from these uploads.';
const PLANS_MAY_REMAIN =
  'The upload of docs/plans.md was cancelled, but it may still have made a page in the brain you added it to, under that name or a numbered version of it. A page that already had that name is not from this upload.';
const MAY_REMAIN =
  'The upload of docs/notes.md was cancelled, but it may still have made a page in the brain you added it to, under that name or a numbered version of it. A page that already had that name is not from this upload.';

function showCloudBrainAs(accountId: string, brainId = CLOUD_BRAIN): void {
  switchBrainScope({ brainPath: null });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://app.openknowledge.com')), accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
}

function heldImport() {
  const received = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const markdown: CloudMarkdownImporter = {
    attachmentFolderPath: async () => './',
    importDocument: async (path, _bytes, _signal, request) => {
      request?.onSent?.({ path, trashPage: async () => undefined });
      received.resolve();
      await answer.promise;
      return {
        ok: true,
        status: 200,
        value: documentItem(path),
      };
    },
  };
  return { markdown, received: received.promise, answer: () => answer.resolve() };
}

function cancelSentImport() {
  const server = heldImport();
  const queue = createCloudUploadQueue({
    client: testUploadClient(async () => new Response('unexpected', { status: 500 })),
    markdown: server.markdown,
    cancelledImports: browserCancelledImportJournal,
  });
  const handle = queue.enqueue(new File(['# Notes\n'], 'notes.md'), { parentDocName: 'docs/a.md' });
  onTestFinished(async () => {
    server.answer();
    await handle.settled;
  });
  return { server, handle };
}

const stored = (name = STORED_NAME): unknown => JSON.parse(localStorage.getItem(name) ?? 'null');

async function holdLockGranted(name: string): Promise<() => Promise<void>> {
  const held = Promise.withResolvers<void>();
  const granted = Promise.withResolvers<void>();
  const released = navigator.locks.request(name, () => {
    granted.resolve();
    return held.promise;
  });
  await granted.promise;
  const release = () => {
    held.resolve();
    return released;
  };
  onTestFinished(release);
  return release;
}

function keptHere(id: string, path: string) {
  const entry = browserCancelledImportJournal.sent(id, path);
  onTestFinished(() => entry?.forget());
  return entry;
}

const DEFAULT_TOAST_DURATION_MS = 4_000;

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

async function advanceFakeTime(ms: number, until: () => boolean = () => false): Promise<void> {
  for (let passed = 0; passed < ms && !until(); passed += 250) {
    await vi.advanceTimersByTimeAsync(250);
    await nextFrame();
  }
}

async function noLocksHeld(): Promise<void> {
  await vi.waitFor(async () => {
    const { held = [], pending = [] } = await navigator.locks.query();
    expect([...held, ...pending].map((lock) => lock.name)).toEqual([]);
  });
}

function renderNotices() {
  renderWithI18n(
    <>
      <BaseToaster />
      <CancelledImportNotices />
    </>,
  );
}

beforeEach(async () => {
  await noLocksHeld();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  switchBrainScope({ brainPath: null });
  localStorage.clear();
});

test('an import cancelled after it was sent is kept under its brain and account until its answer settles it', async () => {
  showCloudBrainAs('usr_1');
  const { server, handle } = cancelSentImport();
  await server.received;

  handle.cancel();

  await expect.poll(() => stored()).toMatchObject([{ path: 'docs/notes.md' }]);
  server.answer();
  expect(await handle.settled).toEqual({ kind: 'cancelled' });
  await expect.poll(() => localStorage.getItem(STORED_NAME)).toBeNull();
});

test('an import sent under one brain and cancelled after another is shown is kept under the brain it went to', async () => {
  showCloudBrainAs('usr_1');
  const { server, handle } = cancelSentImport();
  await server.received;
  showCloudBrainAs('usr_1', OTHER_CLOUD_BRAIN);

  handle.cancel();

  await expect.poll(() => stored()).toMatchObject([{ path: 'docs/notes.md' }]);
  expect(localStorage.getItem(OTHER_STORED_NAME)).toBeNull();
  server.answer();
  expect(await handle.settled).toEqual({ kind: 'cancelled' });
  await expect.poll(() => localStorage.getItem(STORED_NAME)).toBeNull();
  expect(localStorage.getItem(OTHER_STORED_NAME)).toBeNull();
});

test('the next page to show the brain names every import closed pages left cancelled in one notice, which stays until it is dismissed', async () => {
  localStorage.setItem(
    STORED_NAME,
    JSON.stringify([
      { id: 'job-1', path: 'docs/notes.md' },
      { id: 'job-2', path: 'docs/plans.md' },
    ]),
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  renderNotices();

  showCloudBrainAs('usr_2');
  showCloudBrainAs('usr_1', OTHER_CLOUD_BRAIN);
  showCloudBrainAs('usr_1');

  await advanceFakeTime(2_000, () => screen.queryByText(BOTH_MAY_REMAIN) !== null);
  expect(screen.queryByText(BOTH_MAY_REMAIN)).not.toBeNull();
  expect(screen.queryByText(MAY_REMAIN)).toBeNull();
  showCloudBrainAs('usr_1');
  await advanceFakeTime(DEFAULT_TOAST_DURATION_MS * 2);
  expect(screen.queryAllByText(BOTH_MAY_REMAIN)).toHaveLength(1);
  expect(stored()).toHaveLength(2);
  vi.useRealTimers();

  await userEvent.click(screen.getByRole('button', { name: 'Close toast' }));

  await expect.poll(() => localStorage.getItem(STORED_NAME)).toBeNull();
  await expect.poll(() => screen.queryByText(BOTH_MAY_REMAIN)).toBeNull();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
});

test('an import another page still runs is neither named nor removed, and is named once that page is gone', async () => {
  localStorage.setItem(
    STORED_NAME,
    JSON.stringify([
      { id: 'job-1', path: 'docs/notes.md' },
      { id: 'job-2', path: 'docs/plans.md' },
    ]),
  );
  const pageGone = await holdLockGranted(`${JOURNAL_LOCK}:job-1`);
  renderNotices();

  showCloudBrainAs('usr_1');

  await expect.poll(() => screen.queryByText(PLANS_MAY_REMAIN)).not.toBeNull();
  expect(screen.queryByText(MAY_REMAIN)).toBeNull();
  expect(stored()).toEqual([
    { id: 'job-1', path: 'docs/notes.md' },
    { id: 'job-2', path: 'docs/plans.md' },
  ]);

  await pageGone();
  showCloudBrainAs('usr_1');

  await expect.poll(() => screen.queryByText(BOTH_MAY_REMAIN)).not.toBeNull();
});

test('a record another page writes while this page keeps its own is not lost', async () => {
  showCloudBrainAs('usr_1');
  const otherPageWrites = await holdLockGranted(JOURNAL_LOCK);
  const otherPageRead = stored();

  const ours = keptHere('job-1', 'docs/notes.md');
  ours?.keep();
  await vi.waitFor(async () => {
    const { pending = [] } = await navigator.locks.query();
    const waitsForJournal = pending.some((lock) => lock.name === JOURNAL_LOCK);
    if (localStorage.getItem(STORED_NAME) === null && !waitsForJournal)
      throw new Error('this page has not reached its write yet');
  });
  localStorage.setItem(
    STORED_NAME,
    JSON.stringify([
      ...(Array.isArray(otherPageRead) ? otherPageRead : []),
      {
        id: 'job-2',
        path: 'docs/plans.md',
      },
    ]),
  );
  await otherPageWrites();

  await expect
    .poll(() => stored())
    .toEqual([
      { id: 'job-2', path: 'docs/plans.md' },
      { id: 'job-1', path: 'docs/notes.md' },
    ]);

  ours?.forget();
  await expect.poll(() => stored()).toEqual([{ id: 'job-2', path: 'docs/plans.md' }]);
});

test('an import this page still runs is not named when its brain is shown again', async () => {
  showCloudBrainAs('usr_1');
  const { server, handle } = cancelSentImport();
  await server.received;
  handle.cancel();
  await expect.poll(() => stored()).toMatchObject([{ path: 'docs/notes.md' }]);
  localStorage.setItem(
    STORED_NAME,
    JSON.stringify([...(stored() as unknown[]), { id: 'job-2', path: 'docs/plans.md' }]),
  );
  renderNotices();

  showCloudBrainAs('usr_1', OTHER_CLOUD_BRAIN);
  showCloudBrainAs('usr_1');

  await expect.poll(() => screen.queryByText(PLANS_MAY_REMAIN)).not.toBeNull();
  expect(screen.queryByText(MAY_REMAIN)).toBeNull();
  server.answer();
  expect(await handle.settled).toEqual({ kind: 'cancelled' });
});

test('a notice for a record a closed page left reaches the toaster even when the brain is shown before the toaster mounts', async () => {
  localStorage.setItem(STORED_NAME, JSON.stringify([{ id: 'job-1', path: 'docs/notes.md' }]));
  showCloudBrainAs('usr_1');
  await new Promise((resolve) => setTimeout(resolve, 20));

  renderNotices();

  await expect.poll(() => screen.queryByText(MAY_REMAIN)).not.toBeNull();
});

test('an import another page starts keeping while this page reads the journal is not named', async () => {
  showCloudBrainAs('usr_1');
  const otherPage = keptHere('job-1', 'docs/notes.md');
  const realQuery = navigator.locks.query.bind(navigator.locks);
  let otherPageStarted = false;
  const query = vi.spyOn(navigator.locks, 'query').mockImplementation(async () => {
    const snapshot = await realQuery();
    if (!otherPageStarted) {
      otherPageStarted = true;
      otherPage?.keep();
      await vi.waitFor(async () => {
        const { pending = [] } = await realQuery();
        const waitsForJournal = pending.some((lock) => lock.name === JOURNAL_LOCK);
        if (localStorage.getItem(STORED_NAME) === null && !waitsForJournal)
          throw new Error('the other page has not reached its write yet');
      });
    }
    return snapshot;
  });
  onTestFinished(() => query.mockRestore());

  expect(await leftCancelledImports()).toBeUndefined();
  await expect.poll(() => stored()).toEqual([{ id: 'job-1', path: 'docs/notes.md' }]);
});
