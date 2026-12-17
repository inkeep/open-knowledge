import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { writeAccountBoundCopy } from '@/editor/account-bound-copy-io';
import { clientPersistenceDbName, UNKNOWN_BRANCH_SENTINEL } from '@/editor/client-persistence';
import {
  beginPendingDraftDiscard,
  beginPendingDraftMove,
  notePendingDraftCopied,
  PendingDraftCopyKeptError,
  withPendingDrafts,
} from '@/editor/pending-draft-moves';
import { cloudBrainScope } from '@/editor/stored-names.test-helper';
import { messageContent } from '@/lib/named-message';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import {
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from './brain-capabilities';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { createPageRequest } from './create-page-request';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import { __resetDocumentListInflightForTests, fetchDocumentListShared } from './documents-fetch';
import { presentPendingBrain } from './pending-brain-presentation';
import { pagesMadeDuringSetup, recordAcceptedBrain } from './pending-brain-record';
import { deletePendingDraftPath, renamePendingDraftPath } from './pending-draft-file-ops';

const accountId = 'creator';
const brainId = '11111111-2222-4333-8444-666666666666';
const scope = { accountId, storageScope: cloudBrainScope(accountId, brainId, location.origin) };
const branch = UNKNOWN_BRANCH_SENTINEL;

function copyName(documentPath: string): string {
  return (
    clientPersistenceDbName({ ...scope, branch, serverInstanceId: '', documentPath }) ??
    expect.unreachable('a Cloud brain names its copies')
  );
}

async function keepDraft(documentPath: string, text: string): Promise<Uint8Array> {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  await writeAccountBoundCopy({ ...scope, branch, documentPath }, state);
  return state;
}

const succeeds = async () => {};

async function listedNames() {
  const { entries } = await fetchDocumentListShared({ fresh: true });
  return entries.map((entry) => (entry.kind === 'document' ? entry.documentPath : entry.kind));
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: parseCloudServer(location.origin) ?? expect.unreachable('the server parses'),
      onSignedIn: () => {},
    }),
  );
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  switchBrainScope({ brainPath: '/team/drafts' });
  __resetDocumentListInflightForTests();
  setBrowserBrainId(brainId);
  bindPendingBrainPrincipal({
    id: accountId,
    displayName: 'Creator',
    displayEmail: 'creator@example.test',
    display_name: 'Creator',
    display_email: 'creator@example.test',
    source: 'authenticated',
    createdAt: '2026-11-15T00:00:00.000Z',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  recordAcceptedBrain(accountId, {
    brainId,
    workspaceId: 'workspace',
    workspaceAlias: 'team',
    alias: 'drafts',
    name: 'Drafts',
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  });
  presentPendingBrain(brainId);
});

afterEach(async () => {
  document.head.querySelector(`meta[name="${LAUNCHER_SHELL_META_NAME}"]`)?.remove();
  presentPendingBrain(null);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  window.localStorage.clear();
  await Promise.all(
    ['untitled.md', 'ideas.md', 'notes.md'].map(
      (documentPath) =>
        new Promise<void>((resolve) => {
          const request = indexedDB.deleteDatabase(copyName(documentPath));
          request.onsuccess = () => resolve();
          request.onerror = () => resolve();
        }),
    ),
  );
});

test('a draft renamed while its Brain is set up is listed only under its new name', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(
    await renamePendingDraftPath(
      brainId,
      {
        kind: 'file',
        fromPath: 'untitled.md',
        toPath: 'ideas.md',
      },
      succeeds,
    ),
  ).toEqual({ kind: 'renamed', renamed: [{ fromPath: 'untitled.md', toPath: 'ideas.md' }] });
  expect(await listedNames()).toEqual(['ideas.md']);
});

test('a refused destination leaves the draft at its original path', async () => {
  await createPageRequest({ path: 'untitled.md' });
  const move = vi.fn(succeeds);
  const result = await renamePendingDraftPath(
    brainId,
    { kind: 'file', fromPath: 'untitled.md', toPath: 'CON.md' },
    move,
  );
  expect(result.kind).toBe('refused');
  expect(move).not.toHaveBeenCalled();
  expect(await listedNames()).toEqual(['untitled.md']);
});

test('renaming a draft to a name that differs from another draft only by letter case is refused as the server would', async () => {
  await createPageRequest({ path: 'untitled.md' });
  await createPageRequest({ path: 'ideas.md' });

  const result = await renamePendingDraftPath(
    brainId,
    { kind: 'file', fromPath: 'untitled.md', toPath: 'Ideas.md' },
    succeeds,
  );
  if (result.kind !== 'refused') throw new Error('expected the conflicting name to be refused');
  expect(renderedMessageText(messageContent(result.message))).toBe(
    'Ideas.md clashes with ideas.md, whose name differs only by letter case or accents.',
  );
  expect(await listedNames()).toEqual(['ideas.md', 'untitled.md']);
});

test('a draft can change only the letter case of its own name', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(
    await renamePendingDraftPath(
      brainId,
      {
        kind: 'file',
        fromPath: 'untitled.md',
        toPath: 'Untitled.md',
      },
      succeeds,
    ),
  ).toEqual({
    kind: 'renamed',
    renamed: [{ fromPath: 'untitled.md', toPath: 'Untitled.md' }],
  });
  expect(await listedNames()).toEqual(['Untitled.md']);
});

test.each([
  ['a folder path', 'notes/ideas.md', 'Move to a folder. Available when setup finishes.'],
  ['another file type', 'ideas.mdx', 'Change file type. Available when setup finishes.'],
])(
  'renaming a draft to %s says that change waits for setup and keeps the draft',
  async (_case, toPath, message) => {
    await createPageRequest({ path: 'untitled.md' });

    expect(
      await renamePendingDraftPath(
        brainId,
        { kind: 'file', fromPath: 'untitled.md', toPath },
        succeeds,
      ),
    ).toEqual({ kind: 'refused', message });
    expect(await listedNames()).toEqual(['untitled.md']);
  },
);

test('a reserved name is refused for a renamed draft with the reason the server gives', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(
    await renamePendingDraftPath(
      brainId,
      {
        kind: 'file',
        fromPath: 'untitled.md',
        toPath: '__skill__/global/ideas.md',
      },
      succeeds,
    ),
  ).toEqual({ kind: 'refused', message: 'That name is reserved. Choose another.' });
});

test('only a page written on this device can be renamed while its Brain is set up', async () => {
  expect(
    await renamePendingDraftPath(
      brainId,
      {
        kind: 'file',
        fromPath: 'elsewhere.md',
        toPath: 'ideas.md',
      },
      succeeds,
    ),
  ).toEqual({ kind: 'refused', message: 'Failed to rename path' });
  expect(
    await renamePendingDraftPath(
      brainId,
      { kind: 'folder', fromPath: 'notes', toPath: 'ideas' },
      succeeds,
    ),
  ).toEqual({ kind: 'refused', message: 'Available when setup finishes.' });
});

test('a renamed draft goes to the server once setup has finished', async () => {
  await createPageRequest({ path: 'untitled.md' });
  presentPendingBrain(null);

  expect(
    await renamePendingDraftPath(
      brainId,
      {
        kind: 'file',
        fromPath: 'untitled.md',
        toPath: 'ideas.md',
      },
      succeeds,
    ),
  ).toEqual({ kind: 'setup-finished' });
});

test('a deleted draft leaves the page list, and folders wait for setup', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(
    await deletePendingDraftPath(brainId, { kind: 'file', path: 'untitled.md' }, succeeds),
  ).toEqual({ kind: 'deleted', deletedPaths: ['untitled.md'] });
  expect(await listedNames()).toEqual([]);
  expect(
    await deletePendingDraftPath(brainId, { kind: 'folder', path: 'notes' }, succeeds),
  ).toEqual({ kind: 'refused', message: 'Available when setup finishes.' });
});

const showAnotherBrain = async () => switchBrainScope({ brainPath: '/team/other' });

test('a rename that completes after another brain is shown still renames the page kept for setup', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(
    await renamePendingDraftPath(
      brainId,
      { kind: 'file', fromPath: 'untitled.md', toPath: 'ideas.md' },
      showAnotherBrain,
    ),
  ).toEqual({ kind: 'renamed', renamed: [{ fromPath: 'untitled.md', toPath: 'ideas.md' }] });
  expect(pagesMadeDuringSetup(accountId, brainId)).toEqual(['ideas.md']);
});

test('a delete that completes after another brain is shown still drops the page kept for setup', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(
    await deletePendingDraftPath(brainId, { kind: 'file', path: 'untitled.md' }, showAnotherBrain),
  ).toEqual({ kind: 'deleted', deletedPaths: ['untitled.md'] });
  expect(pagesMadeDuringSetup(accountId, brainId)).toEqual([]);
});

test('a deleted draft goes to the server once setup has finished', async () => {
  await createPageRequest({ path: 'untitled.md' });
  presentPendingBrain(null);
  const discarded: string[] = [];

  expect(
    await deletePendingDraftPath(
      brainId,
      { kind: 'file', path: 'untitled.md' },
      async (documentPath) => {
        discarded.push(documentPath);
      },
    ),
  ).toEqual({ kind: 'setup-finished' });
  expect(discarded).toEqual([]);
});

test('a page no longer kept as a draft on this device is not deleted on it', async () => {
  await createPageRequest({ path: 'untitled.md' });
  const discarded: string[] = [];

  expect(
    await deletePendingDraftPath(
      brainId,
      { kind: 'file', path: 'elsewhere.md' },
      async (documentPath) => {
        discarded.push(documentPath);
      },
    ),
  ).toEqual({ kind: 'refused', message: 'Failed to delete path' });
  expect(discarded).toEqual([]);
  expect(await listedNames()).toEqual(['untitled.md']);
});

test('a draft whose move fails keeps its old name in the list, and the failure is reported', async () => {
  await createPageRequest({ path: 'untitled.md' });

  const result = await renamePendingDraftPath(
    brainId,
    { kind: 'file', fromPath: 'untitled.md', toPath: 'ideas.md' },
    () => Promise.reject(new Error('the device refused the write')),
  );
  if (result.kind !== 'refused') throw new Error('expected the draft change to be refused');
  expect(renderedMessageText(messageContent(result.message))).toBe(
    'Couldn’t rename untitled.md. It’s still saved on this device under its old name.',
  );
  expect(await listedNames()).toEqual(['untitled.md']);
});

test('a draft whose discard fails stays listed, and the failure is reported', async () => {
  await createPageRequest({ path: 'untitled.md' });

  const result = await deletePendingDraftPath(brainId, { kind: 'file', path: 'untitled.md' }, () =>
    Promise.reject(new Error('the device refused the delete')),
  );
  if (result.kind !== 'refused') throw new Error('expected the draft change to be refused');
  expect(renderedMessageText(messageContent(result.message))).toBe(
    'Couldn’t delete untitled.md. It’s still saved on this device.',
  );
  expect(await listedNames()).toEqual(['untitled.md']);
});

test('while a cut-off rename waits to be settled, a move cut off before its new copy was complete lists only the old name', async () => {
  await keepDraft('untitled.md', 'Written before the rename');
  beginPendingDraftMove(scope, {
    branch,
    fromDocumentPath: 'untitled.md',
    toDocumentPath: 'ideas.md',
  });
  await keepDraft('ideas.md', 'Written before the rename');

  expect(await listedNames()).toEqual(['untitled.md']);
});

test('while a cut-off rename waits to be settled, a move cut off after its new copy was complete lists only the new name', async () => {
  const written = await keepDraft('untitled.md', 'Written before the rename');
  const move = { branch, fromDocumentPath: 'untitled.md', toDocumentPath: 'ideas.md' };
  beginPendingDraftMove(scope, move);
  await writeAccountBoundCopy({ ...scope, branch, documentPath: 'ideas.md' }, written);
  notePendingDraftCopied(scope, move);

  expect(await listedNames()).toEqual(['ideas.md']);
});

test('neither name of a move that has not finished can be taken by a new page', async () => {
  await keepDraft('untitled.md', 'Written before the rename');
  const move = { branch, fromDocumentPath: 'untitled.md', toDocumentPath: 'ideas.md' };
  beginPendingDraftMove(scope, move);
  await keepDraft('ideas.md', 'Written before the rename');
  notePendingDraftCopied(scope, move);

  expect(await listedNames()).toEqual(['ideas.md']);
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: false,
    error: { kind: 'http', status: 409, title: 'Something with that name already exists.' },
  });
});

test('the name of a deleted draft whose copy is still kept cannot be taken by a new page', async () => {
  await keepDraft('untitled.md', 'Written before the delete');
  beginPendingDraftDiscard(scope, { branch, documentPath: 'untitled.md' });

  expect(await listedNames()).toEqual([]);
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: false,
    error: { kind: 'http', status: 409, title: 'Something with that name already exists.' },
  });
});

test('a rename whose old copy is left behind is reported as a rename with a warning, under the new name', async () => {
  await createPageRequest({ path: 'untitled.md' });

  const result = await renamePendingDraftPath(
    brainId,
    { kind: 'file', fromPath: 'untitled.md', toPath: 'ideas.md' },
    () =>
      Promise.reject(
        new PendingDraftCopyKeptError('untitled.md', 'ideas.md', new Error('blocked')),
      ),
  );
  expect({
    ...result,
    warning: result.kind === 'renamed' ? renderedMessageText(result.warning) : undefined,
  }).toEqual({
    kind: 'renamed',
    renamed: [{ fromPath: 'untitled.md', toPath: 'ideas.md' }],
    warning:
      'Renamed. The old copy of untitled.md couldn’t be removed from this device yet, so that name stays taken for now.',
  });
  expect(await listedNames()).toEqual(['ideas.md']);
});

test('a delete waits for another tab holding the drafts, and does nothing once the brain has changed', async () => {
  await createPageRequest({ path: 'untitled.md' });
  const held = Promise.withResolvers<void>();
  const holding = withPendingDrafts(scope, () => held.promise);
  const discarded: string[] = [];

  const deleting = deletePendingDraftPath(
    brainId,
    { kind: 'file', path: 'untitled.md' },
    async (documentPath) => {
      discarded.push(documentPath);
    },
  );
  await expect.poll(async () => (await navigator.locks.query()).pending?.length).toBe(1);
  expect(discarded).toEqual([]);
  switchBrainScope(getBrainScope());
  held.resolve();
  await holding;

  expect(await deleting).toEqual({ kind: 'refused', message: 'Failed to delete path' });
  expect(discarded).toEqual([]);
});
