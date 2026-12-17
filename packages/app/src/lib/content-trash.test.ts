import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { DeletePathSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { Notice } from '@/lib/toast';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import { switchBrainScope } from './brain-scope';
import {
  __resetContentTrashForTests,
  deleteRefusalSentence,
  deleteStep,
  type FileOpStep,
  finishBeforeUndo,
  hasFileOp,
  recordFileOp,
  registerFileOpPerformer,
  setContentTrashRetentionDays,
  setDeleteUndo,
  type TrashedItem,
  type TreeItem,
  toastCutShort,
  trashedItem,
  undoOrRedoFileOp,
} from './content-trash';
import { setFolderSync } from './folder-sync-store';
import { enterListedBrain } from './shown-brain-listing.test-helper';

const { defaultNotices, errorNotices, warningNotices, successNotices } = vi.hoisted(() => ({
  defaultNotices: vi.fn<(notice: Notice) => void>(),
  errorNotices: vi.fn<(notice: Notice) => void>(),
  warningNotices: vi.fn<(notice: Notice) => void>(),
  successNotices: vi.fn<(notice: Notice) => void>(),
}));
vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        const rendered = { ...notice, title: renderedMessageText(notice.title) };
        if (notice.tone === undefined) defaultNotices(rendered);
        if (notice.tone === 'error') errorNotices(rendered);
        if (notice.tone === 'warning') warningNotices(rendered);
        if (notice.tone === 'success') successNotices(rendered);
        return actual.toast.show(notice);
      },
    },
  };
});

type Refusal = {
  status: number;
  code: string;
  reason?: string;
  type?: string;
  resource?: string;
  message?: string;
  minAppVersion?: string;
  appVersion?: string;
};

let trashRefusals: Record<string, Refusal>;
let unanswered: Set<string>;
let heldRestores: Map<string, Promise<void>>;
let scopeEndsOnAnswer: string | null;
let fetchedUrls: string[];
let unreadable: Set<string>;
let requestedRestores: string[];
let filesMissing: Set<string>;
let trashRestores: Record<
  string,
  {
    readonly kind: string;
    readonly path: string;
    readonly restoredPath: string;
  }
>;

function trashed(id: string, label: string): TrashedItem {
  const path = label.replace(/\/$/, '');
  return { id, item: { kind: label.endsWith('/') ? 'folder' : 'file', path }, label };
}

function deleteAnswered(item: TreeItem, label: string, answer: DeletePathSuccess): FileOpStep {
  const entry = trashedItem(item, label, answer);
  const step = deleteStep(entry === null ? [] : [entry]);
  if (step === null) throw new Error('the delete answered no trash entry');
  return step;
}

function refusalResponse(refusal: Refusal, fallbackMessage: string): Response {
  const data = {
    ...(refusal.reason === undefined ? {} : { reason: refusal.reason }),
    ...(refusal.type === undefined ? {} : { type: refusal.type }),
    ...(refusal.resource === undefined ? {} : { resource: refusal.resource }),
    ...(refusal.minAppVersion === undefined
      ? {}
      : { minAppVersion: refusal.minAppVersion, appVersion: refusal.appVersion }),
  };
  return publicApiError(
    refusal.status,
    refusal.code,
    refusal.message ?? fallbackMessage,
    Object.keys(data).length === 0 ? undefined : data,
  );
}

beforeEach(() => {
  __resetContentTrashForTests();
  setBrowserBrainId('prj_trash');
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: new URL('http://local/') }));
  trashRefusals = {};
  trashRestores = {};
  unanswered = new Set();
  heldRestores = new Map();
  scopeEndsOnAnswer = null;
  fetchedUrls = [];
  unreadable = new Set();
  requestedRestores = [];
  filesMissing = new Set();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      fetchedUrls.push(String(input instanceof Request ? input.url : input));
      const route = brainApiRoute(input);
      const id = /^trash\/([^/]+)\/restore$/.exec(route ?? '')?.[1];
      if (id !== undefined) requestedRestores.push(decodeURIComponent(id));
      const held = id === undefined ? undefined : heldRestores.get(decodeURIComponent(id));
      if (held !== undefined)
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          void held.then(resolve);
        });
      if (id !== undefined && unanswered.has(decodeURIComponent(id)))
        throw new TypeError('Failed to fetch');
      if (id !== undefined && unreadable.has(decodeURIComponent(id)))
        return Response.json({ restored: true });
      const refusal = id === undefined ? undefined : trashRefusals[decodeURIComponent(id)];
      if (refusal !== undefined) return refusalResponse(refusal, `Refused ${id}`);
      const restored = id === undefined ? undefined : trashRestores[decodeURIComponent(id)];
      if (id !== undefined && decodeURIComponent(id) === scopeEndsOnAnswer)
        switchBrainScope({ brainPath: '/projects/prj_other' });
      if (id !== undefined && restored !== undefined)
        return Response.json({
          entry: {
            id: decodeURIComponent(id),
            kind: restored.kind,
            path: restored.path,
            deletedAt: new Date(1).toISOString(),
            createdAt: new Date(1).toISOString(),
            expiresAt: new Date(2).toISOString(),
            bytes: 0,
            fileCount: 1,
          },
          restoredPath: restored.restoredPath,
          filesMissing: filesMissing.has(decodeURIComponent(id)),
        });
      throw new Error(`unexpected request to ${String(route)}`);
    }),
  );
});

afterEach(() => {
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  defaultNotices.mockReset();
  successNotices.mockReset();
  errorNotices.mockReset();
  warningNotices.mockReset();
});

describe('deleted items come back on undo', () => {
  beforeEach(() => {
    setContentTrashRetentionDays(30);
  });

  test('an entry that is no longer in the trash reports so and leaves both stacks', async () => {
    trashRefusals.gone = { status: 404, code: 'NOT_FOUND' };
    recordFileOp({
      kind: 'delete',
      label: 'old/',
      place: { in: 'trash', entries: [trashed('gone', 'old/')] },
    });
    await undoOrRedoFileOp('undo');
    expect(errorNotices).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'old/ is no longer in the trash.' }),
    );
    expect(successNotices).not.toHaveBeenCalled();
    expect(hasFileOp('undo')).toBe(false);
    expect(hasFileOp('redo')).toBe(false);
  });

  test('a restore whose recorded files were gone warns instead of reporting plain success', async () => {
    trashRestores = {
      a: { kind: 'document', path: 'a', restoredPath: 'a' },
      b1: { kind: 'folder', path: 'trip', restoredPath: 'trip' },
    };
    recordFileOp({
      kind: 'delete',
      label: 'a.md',
      place: { in: 'trash', entries: [trashed('a', 'a.md')] },
    });
    recordFileOp({
      kind: 'delete',
      label: 'trip/',
      place: { in: 'trash', entries: [trashed('b1', 'trip/')] },
    });
    filesMissing.add('b1');
    await undoOrRedoFileOp('undo');
    expect(warningNotices).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Restored trip/, but its files were no longer in the trash.',
      }),
    );
    expect(successNotices).not.toHaveBeenCalled();
    expect(hasFileOp('redo')).toBe(true);
    await undoOrRedoFileOp('undo');
    expect(successNotices).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Restored a.md' }),
    );
    expect(warningNotices).toHaveBeenCalledTimes(1);
  });

  test('redoing a creation whose files were gone from the trash warns', async () => {
    trashRestores = { t1: { kind: 'folder', path: 'new', restoredPath: 'new' } };
    registerFileOpPerformer({
      move: async (moves) => ({ moved: moves, failure: null }),
      trash: async (items) => ({
        trashed: items.map((item) => ({ id: 't1', item, label: 'new/' })),
        failure: null,
      }),
    });
    recordFileOp({
      kind: 'create',
      label: 'new/',
      place: { in: 'tree', items: [{ kind: 'folder', path: 'new' }] },
    });
    await undoOrRedoFileOp('undo');
    filesMissing.add('t1');
    successNotices.mockReset();
    expect(await undoOrRedoFileOp('redo')).toBe(true);
    expect(requestedRestores).toEqual(['t1']);
    expect(warningNotices).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Restored new/, but its files were no longer in the trash.',
      }),
    );
    expect(successNotices).not.toHaveBeenCalled();
  });
});

test('a restore refused for a reason that may pass later names the item and asks to try again', async () => {
  setContentTrashRetentionDays(30);
  trashRefusals.taken = { status: 503, code: 'SERVICE_UNAVAILABLE', reason: 'unavailable' };
  recordFileOp({
    kind: 'delete',
    label: 'notes.md',
    place: { in: 'trash', entries: [trashed('taken', 'notes.md')] },
  });
  await undoOrRedoFileOp('undo');
  expect(errorNotices).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Couldn't restore notes.md. Try again." }),
  );
});

const FAILED_OPEN_REFUSAL: Refusal = {
  status: 503,
  code: 'SERVICE_UNAVAILABLE',
  reason: 'unavailable',
  type: 'urn:openknowledge:error:brain-open-failed',
  message: 'Project failed to open',
};

test('a restore refused because the brain failed to finish opening says so instead of asking to try again', async () => {
  setContentTrashRetentionDays(30);
  trashRefusals.held = FAILED_OPEN_REFUSAL;
  recordFileOp({
    kind: 'delete',
    label: 'notes.md',
    place: { in: 'trash', entries: [trashed('held', 'notes.md')] },
  });
  await undoOrRedoFileOp('undo');
  expect(errorNotices).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Couldn't restore notes.md. This brain couldn't finish opening, so editing is off.",
    }),
  );
});

test('a restore refused while folder sync is paused names the item and gives the pause the app holds', async () => {
  setContentTrashRetentionDays(30);
  setFolderSync({
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
    pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
    action: 'switch',
  });
  onTestFinished(() => setFolderSync(undefined));
  const reason = 'Server English that the app must not show.';
  trashRefusals.held = {
    status: 409,
    code: 'CONFLICT',
    reason: 'git_operation',
    type: 'urn:openknowledge:error:sync-not-active',
    message: reason,
  };
  recordFileOp({
    kind: 'delete',
    label: 'notes.md',
    place: { in: 'trash', entries: [trashed('held', 'notes.md')] },
  });
  await undoOrRedoFileOp('undo');
  expect(errorNotices).toHaveBeenCalledWith(
    expect.objectContaining({
      title:
        "Couldn't restore notes.md. Folder sync is paused. The folder is on feature; this brain syncs from main.",
    }),
  );
});

const SERVER_SENTENCE =
  'The trash could not restore this item, so nothing was restored. OpenKnowledge did not restore this entry from the trash.';

test.each([
  {
    reason: 'git_operation',
    type: 'git-operation-in-progress',
    toast:
      "Couldn't restore notes.md. Git is working in this brain's folder. Try again once Git finishes.",
  },
  {
    reason: 'in_conflict',
    type: 'document-in-conflict',
    toast:
      "Couldn't restore notes.md. A file in this brain has a conflict waiting to be resolved. Try again once it's resolved.",
  },
  {
    reason: 'busy',
    type: 'concurrent-operation',
    toast: "Couldn't restore notes.md. This brain is busy with other work. Try again shortly.",
  },
])(
  'a restore refused with reason $reason says why in the app’s own words',
  async ({ reason, type, toast }) => {
    setContentTrashRetentionDays(30);
    trashRefusals.held = {
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      reason,
      type: `urn:openknowledge:error:${type}`,
      message: SERVER_SENTENCE,
    };
    recordFileOp({
      kind: 'delete',
      label: 'notes.md',
      place: { in: 'trash', entries: [trashed('held', 'notes.md')] },
    });
    await undoOrRedoFileOp('undo');
    expect(errorNotices).toHaveBeenCalledWith(expect.objectContaining({ title: toast }));
  },
);

test('a restore refused with a reason the app does not know asks to try again', async () => {
  setContentTrashRetentionDays(30);
  trashRefusals.held = {
    status: 503,
    code: 'SERVICE_UNAVAILABLE',
    reason: 'registry_unreachable',
    type: 'urn:openknowledge:error:registry-unreachable',
    message: SERVER_SENTENCE,
  };
  recordFileOp({
    kind: 'delete',
    label: 'notes.md',
    place: { in: 'trash', entries: [trashed('held', 'notes.md')] },
  });
  await undoOrRedoFileOp('undo');
  expect(errorNotices).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Couldn't restore notes.md. Try again." }),
  );
});

describe('a delete refusal', () => {
  test.each([
    {
      type: 'git-operation-in-progress',
      sentence: "Git is working in this brain's folder. Try again once Git finishes.",
    },
    {
      type: 'document-in-conflict',
      sentence:
        "A file in this brain has a conflict waiting to be resolved. Try again once it's resolved.",
    },
    {
      type: 'concurrent-operation',
      sentence: 'This brain is busy with other work. Try again shortly.',
    },
    {
      type: 'reserved-document-name',
      sentence: "This path is reserved for the brain's own files or for credentials files.",
    },
  ])('of type $type says why in the app’s own words', ({ type, sentence }) => {
    expect(
      deleteRefusalSentence({
        type: `urn:openknowledge:error:${type}`,
        title: SERVER_SENTENCE,
        status: 503,
      }),
    ).toBe(sentence);
  });

  test('of items still moving names them, with control and bidirectional characters made visible', () => {
    expect(
      deleteRefusalSentence({
        type: 'urn:openknowledge:error:concurrent-operation',
        title: SERVER_SENTENCE,
        status: 503,
        reason: 'busy',
        stillMoving: {
          folder: 'no\u202ates',
          items: [
            { path: 'a\u0007.md', movingTo: 'drafts' },
            { path: 'b.md', movingTo: '' },
          ],
          total: 2,
        },
      }),
    ).toBe(
      'Nothing was deleted: a\\u0007.md and b.md in no\\u202ates are still moving. Try again once they have moved.',
    );
  });

  test('of a type the app does not explain leaves the server sentence to show', () => {
    expect(
      deleteRefusalSentence({
        type: 'urn:openknowledge:error:storage-error',
        title: SERVER_SENTENCE,
        status: 503,
      }),
    ).toBeUndefined();
  });
});

describe('a delete undone through the Cloud trash', () => {
  beforeEach(() => {
    setContentTrashRetentionDays(undefined);
    setDeleteUndo(true);
  });

  test('a rename, move or create is not recorded, so an undo cannot change shared content', () => {
    recordFileOp({ kind: 'rename', label: 'a.md', moves: [{ from: 'a.md', to: 'b.md' }] });
    recordFileOp({ kind: 'move', label: 'a.md', moves: [{ from: 'a.md', to: 'x/a.md' }] });
    recordFileOp({
      kind: 'create',
      label: 'c.md',
      place: { in: 'tree', items: [{ kind: 'file', path: 'c.md' }] },
    });

    expect(hasFileOp('undo')).toBe(false);
  });

  test.each([
    [
      'every name is taken',
      { status: 409, code: 'DOCUMENT_ALREADY_EXISTS' },
      "Couldn't restore notes.md because every name it could come back under is taken.",
    ],
    [
      'it would land on a credentials path',
      { status: 400, code: 'RESERVED_DOCUMENT_NAME' },
      "Couldn't restore notes.md because the folder it was in was moved or renamed, which would make it a credentials file that the brain does not store.",
    ],
    [
      'its entry is gone',
      { status: 404, code: 'NOT_FOUND' },
      'notes.md can no longer be restored.',
    ],
  ])(
    'a restore refused because %s says why and leaves no undo to repeat it',
    async (_case, refusal, message) => {
      trashRefusals = { e1: refusal };
      recordFileOp({
        kind: 'delete',
        label: 'notes.md',
        place: { in: 'trash', entries: [trashed('e1', 'notes.md')] },
      });

      await undoOrRedoFileOp('undo');

      expect(errorNotices).toHaveBeenCalledWith(expect.objectContaining({ title: message }));
      expect(hasFileOp('undo')).toBe(false);
    },
  );

  test('a restore whose answer this version cannot read says it was restored and keeps no undo', async () => {
    unreadable = new Set(['e1']);
    recordFileOp({
      kind: 'delete',
      label: 'notes.md',
      place: { in: 'trash', entries: [trashed('e1', 'notes.md')] },
    });

    await undoOrRedoFileOp('undo');

    expect(warningNotices).toHaveBeenCalledWith(
      expect.objectContaining({
        title:
          "notes.md was restored. This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
      }),
    );
    expect(errorNotices).not.toHaveBeenCalled();
    expect(hasFileOp('undo')).toBe(false);
    expect(hasFileOp('redo')).toBe(false);
  });

  test('a delete stops being undoable once its trash entry expires, and no restore is sent', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 10_000 });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    trashRestores = { e1: { kind: 'document', path: 'notes.md', restoredPath: 'notes.md' } };
    recordFileOp(
      deleteAnswered({ kind: 'file', path: 'notes' }, 'notes.md', {
        deletedDocNames: [],
        trashEntryId: 'e1',
        trashEntryExpiresAt: new Date(20_000).toISOString(),
      }),
    );

    vi.setSystemTime(19_999);
    expect(hasFileOp('undo')).toBe(true);
    vi.setSystemTime(20_000);
    expect(hasFileOp('undo')).toBe(false);
    expect(await undoOrRedoFileOp('undo')).toBe(false);
    expect(requestedRestores).toEqual([]);
    expect(errorNotices).not.toHaveBeenCalled();
  });

  test('an expired delete leaves an earlier delete that is still in the trash undoable', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 10_000 });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    trashRestores = { e1: { kind: 'document', path: 'a.md', restoredPath: 'a.md' } };
    recordFileOp(
      deleteAnswered({ kind: 'file', path: 'a' }, 'a.md', {
        deletedDocNames: [],
        trashEntryId: 'e1',
        trashEntryExpiresAt: new Date(30_000).toISOString(),
      }),
    );
    recordFileOp(
      deleteAnswered({ kind: 'file', path: 'b' }, 'b.md', {
        deletedDocNames: [],
        trashEntryId: 'e2',
        trashEntryExpiresAt: new Date(20_000).toISOString(),
      }),
    );

    vi.setSystemTime(25_000);
    expect(await undoOrRedoFileOp('undo')).toBe(true);
    expect(requestedRestores).toEqual(['e1']);
  });

  test('a two-item delete whose entries end at different times keeps the one still in the trash undoable', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 10_000 });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    trashRestores = { e2: { kind: 'document', path: 'b', restoredPath: 'b' } };
    const answered = (id: string, endsAt: number): DeletePathSuccess => ({
      deletedDocNames: [],
      trashEntryId: id,
      trashEntryExpiresAt: new Date(endsAt).toISOString(),
    });
    const entries = [
      trashedItem({ kind: 'file', path: 'a' }, 'a.md', answered('e1', 20_000)),
      trashedItem({ kind: 'file', path: 'b' }, 'b.md', answered('e2', 30_000)),
    ].flatMap((entry) => (entry === null ? [] : [entry]));
    const step = deleteStep(entries);
    if (step === null) throw new Error('the delete answered no trash entry');
    recordFileOp(step);

    vi.setSystemTime(25_000);
    expect(await undoOrRedoFileOp('undo')).toBe(true);
    expect(requestedRestores).toEqual(['e2']);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Restored b.md' }),
    );
    expect(errorNotices).not.toHaveBeenCalled();
  });

  test('undoing a two-item delete stops when the window changes brain, and sends the brain shown next no restore', async () => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    trashRestores = {
      e1: { kind: 'document', path: 'a', restoredPath: 'a' },
      e2: { kind: 'document', path: 'b', restoredPath: 'b' },
    };
    const firstRestore = Promise.withResolvers<void>();
    heldRestores.set('e2', firstRestore.promise);
    const step = deleteStep([trashed('e1', 'a.md'), trashed('e2', 'b.md')]);
    if (step === null) throw new Error('the delete answered no trash entry');
    recordFileOp(step);

    const undo = undoOrRedoFileOp('undo');
    await vi.waitFor(() => expect(requestedRestores).toEqual(['e2']));
    switchBrainScope({ brainPath: '/projects/prj_other' });
    setBrowserBrainId('prj_other');
    const fetchedBeforeChange = fetchedUrls.length;
    firstRestore.resolve();
    await undo;

    expect(fetchedUrls.slice(fetchedBeforeChange)).toEqual([]);
    expect(errorNotices).not.toHaveBeenCalled();
    expect(warningNotices).not.toHaveBeenCalled();
    expect(successNotices).not.toHaveBeenCalled();
  });

  test('undoing a two-item delete cut short by a brain change says how many came back, and in which brain', async () => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:4242',
      name: 'Atlas',
      folder: '/Users/me/Atlas',
    });
    trashRestores = {
      e1: { kind: 'document', path: 'a', restoredPath: 'a' },
      e2: { kind: 'document', path: 'b', restoredPath: 'b' },
    };
    const secondRestore = Promise.withResolvers<void>();
    heldRestores.set('e1', secondRestore.promise);
    const step = deleteStep([trashed('e1', 'a.md'), trashed('e2', 'b.md')]);
    if (step === null) throw new Error('the delete answered no trash entry');
    recordFileOp(step);

    const undo = undoOrRedoFileOp('undo');
    await vi.waitFor(() => expect(requestedRestores).toEqual(['e2', 'e1']));
    switchBrainScope({ brainPath: '/projects/prj_other' });
    secondRestore.resolve();
    await undo;

    expect(defaultNotices).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Restored 1 of 2 items in Atlas',
        description: 'One more could not be confirmed.',
      }),
    );
    expect(successNotices).not.toHaveBeenCalled();
    expect(errorNotices).not.toHaveBeenCalled();
  });

  test('undoing a two-item delete whose first restore is answered as the brain changes counts that one as restored', async () => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:4242',
      name: 'Atlas',
      folder: '/Users/me/Atlas',
    });
    trashRestores = {
      e1: { kind: 'document', path: 'a', restoredPath: 'a' },
      e2: { kind: 'document', path: 'b', restoredPath: 'b' },
    };
    scopeEndsOnAnswer = 'e2';
    const step = deleteStep([trashed('e1', 'a.md'), trashed('e2', 'b.md')]);
    if (step === null) throw new Error('the delete answered no trash entry');
    recordFileOp(step);

    await undoOrRedoFileOp('undo');

    expect(requestedRestores).toEqual(['e2']);
    expect(defaultNotices.mock.calls).toEqual([
      [{ title: 'Restored 1 of 2 items in Atlas', description: 'The other one was not restored.' }],
    ]);
  });

  test('undoing a two-item delete whose other entry was deleted for good names each item by its own name', async () => {
    registerFileOpPerformer({
      move: async () => ({ moved: [], failure: null }),
      trash: async () => ({ trashed: [], failure: 'Refused' }),
    });
    trashRefusals = { e1: { status: 404, code: 'NOT_FOUND' } };
    trashRestores = { e2: { kind: 'document', path: 'b', restoredPath: 'b' } };
    const step = deleteStep([trashed('e1', 'a.md'), trashed('e2', 'b.md')]);
    if (step === null) throw new Error('the delete answered no trash entry');
    recordFileOp(step);

    await undoOrRedoFileOp('undo');
    expect(errorNotices.mock.calls.map(([{ title }]) => title)).toEqual([
      'a.md can no longer be restored.',
    ]);
    expect(successNotices.mock.calls.map(([{ title }]) => title)).toEqual(['Restored b.md']);

    await undoOrRedoFileOp('redo');
    expect(errorNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Couldn't redo the change to b.md: Refused" }),
    );
  });

  test('a delete that answered a trash entry can be undone, and the undo restores it', async () => {
    trashRestores = { e1: { kind: 'document', path: 'notes.md', restoredPath: 'notes.md' } };
    recordFileOp({
      kind: 'delete',
      label: 'notes.md',
      place: { in: 'trash', entries: [trashed('e1', 'notes.md')] },
    });

    expect(hasFileOp('undo')).toBe(true);
    expect(await undoOrRedoFileOp('undo')).toBe(true);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Restored notes.md' }),
    );
  });

  test('an undo whose restored entry is of a kind this version does not know reports it restored', async () => {
    trashRestores = { e1: { kind: 'symlink', path: 'notes.md', restoredPath: 'notes.md' } };
    recordFileOp({
      kind: 'delete',
      label: 'notes.md',
      place: { in: 'trash', entries: [trashed('e1', 'notes.md')] },
    });

    expect(await undoOrRedoFileOp('undo')).toBe(true);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Restored notes.md' }),
    );
    expect(warningNotices).not.toHaveBeenCalled();
    expect(errorNotices).not.toHaveBeenCalled();
  });

  test('an undo restores a page, and a redo deletes it again as a file', async () => {
    const redone: unknown[] = [];
    registerFileOpPerformer({
      move: async () => ({ moved: [], failure: null }),
      trash: async (items) => {
        redone.push(...items);
        return { trashed: [trashed('e2', 'board.md')], failure: null };
      },
    });
    trashRestores = { e1: { kind: 'document', path: 'board.md', restoredPath: 'board.md' } };
    recordFileOp({
      kind: 'delete',
      label: 'board.md',
      place: { in: 'trash', entries: [trashed('e1', 'board.md')] },
    });

    expect(await undoOrRedoFileOp('undo')).toBe(true);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Restored board.md' }),
    );
    expect(warningNotices).not.toHaveBeenCalled();
    await undoOrRedoFileOp('redo');
    expect(redone).toEqual([{ kind: 'file', path: 'board.md' }]);
  });

  test('an undo names the numbered name it came back under, and a redo deletes it there', async () => {
    const redone: unknown[] = [];
    registerFileOpPerformer({
      move: async () => ({ moved: [], failure: null }),
      trash: async (items) => {
        redone.push(...items);
        return { trashed: [trashed('e2', 'plan-1.md')], failure: null };
      },
    });
    trashRestores = {
      e1: { kind: 'document', path: 'notes/plan.md', restoredPath: 'notes/plan-1.md' },
    };
    recordFileOp({
      kind: 'delete',
      label: 'plan.md',
      place: { in: 'trash', entries: [trashed('e1', 'plan.md')] },
    });

    await undoOrRedoFileOp('undo');
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'Restored plan.md as plan-1.md, because its name was taken',
      }),
    );
    await undoOrRedoFileOp('redo');
    expect(redone).toEqual([{ kind: 'file', path: 'notes/plan-1.md' }]);
  });

  test('an undo that lands in a renamed folder says where without blaming its name', async () => {
    trashRestores = {
      e1: { kind: 'asset', path: 'img/logo.png', restoredPath: 'pictures/logo.png' },
    };
    recordFileOp({
      kind: 'delete',
      label: 'logo.png',
      place: { in: 'trash', entries: [trashed('e1', 'logo.png')] },
    });

    await undoOrRedoFileOp('undo');
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'Restored logo.png to \u2066pictures/\u2069, the folder it was deleted from',
      }),
    );
  });

  test('an undo that lands in a renamed folder under a numbered name says the whole path', async () => {
    trashRestores = {
      e1: { kind: 'asset', path: 'img/logo.png', restoredPath: 'pictures/logo-1.png' },
    };
    recordFileOp({
      kind: 'delete',
      label: 'logo.png',
      place: { in: 'trash', entries: [trashed('e1', 'logo.png')] },
    });

    await undoOrRedoFileOp('undo');
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'Restored logo.png as \u2066pictures/logo-1.png\u2069, because its name was taken',
      }),
    );
  });

  test.each([
    [
      'img/b-1.png',
      'Restored 2 items. Some came back under a new name, because their names were taken.',
    ],
    [
      'pictures/b.png',
      'Restored 2 items. Some came back in a folder that was moved or renamed since.',
    ],
    ['img/b.png', 'Restored 2 items'],
  ])('undoing a two-item delete, one of them back at %s, says %s', async (path, message) => {
    trashRestores = {
      a: { kind: 'asset', path: 'img/a.png', restoredPath: 'img/a.png' },
      b: { kind: 'asset', path: 'img/b.png', restoredPath: path },
    };
    recordFileOp({
      kind: 'delete',
      label: '2 items',
      place: { in: 'trash', entries: [trashed('a', 'a.png'), trashed('b', 'b.png')] },
    });

    await undoOrRedoFileOp('undo');
    expect(successNotices).toHaveBeenLastCalledWith(expect.objectContaining({ title: message }));
  });

  test.each([
    [
      'its name taken',
      'img/inv\u202Efdp-1.exe',
      'Restored inv\\u202efdp.exe as inv\\u202efdp-1.exe, because its name was taken',
    ],
    [
      'its folder renamed',
      'pic\u202Etures/inv\u202Efdp.exe',
      'Restored inv\\u202efdp.exe to \u2066pic\\u202etures/\u2069, the folder it was deleted from',
    ],
    [
      'its folder renamed and its name taken',
      'pic\u202Etures/inv\u202Efdp-1.exe',
      'Restored inv\\u202efdp.exe as \u2066pic\\u202etures/inv\\u202efdp-1.exe\u2069, because its name was taken',
    ],
  ])(
    'an undo with %s shows its names escaped, as the delete showed them',
    async (_case, restoredPath, message) => {
      trashRestores = { e1: { kind: 'asset', path: 'img/inv\u202Efdp.exe', restoredPath } };
      recordFileOp({
        kind: 'delete',
        label: 'inv\\u202efdp.exe',
        place: { in: 'trash', entries: [trashed('e1', 'inv\\u202efdp.exe')] },
      });

      await undoOrRedoFileOp('undo');
      expect(successNotices).toHaveBeenLastCalledWith(expect.objectContaining({ title: message }));
    },
  );

  test('an undo waits for a delete still in flight only while the brain can undo deletes', () => {
    const inFlight = Promise.withResolvers<void>();
    void finishBeforeUndo(inFlight.promise);
    expect(hasFileOp('undo')).toBe(true);
    setDeleteUndo(false);
    expect(hasFileOp('undo')).toBe(false);
    inFlight.resolve();
  });

  test('a brain that keeps no trash and cannot undo deletes records no trash step', () => {
    setDeleteUndo(false);
    recordFileOp({
      kind: 'delete',
      label: 'notes.md',
      place: { in: 'trash', entries: [trashed('e1', 'notes.md')] },
    });

    expect(hasFileOp('undo')).toBe(false);
  });

  test('a restore whose answer never arrived stays undoable, and the next undo resends the same entry', async () => {
    unanswered = new Set(['e1']);
    recordFileOp({
      kind: 'delete',
      label: 'notes.md',
      place: { in: 'trash', entries: [trashed('e1', 'notes.md')] },
    });

    await undoOrRedoFileOp('undo');
    expect(errorNotices).toHaveBeenCalled();
    expect(hasFileOp('undo')).toBe(true);

    unanswered.clear();
    trashRestores = { e1: { kind: 'document', path: 'notes.md', restoredPath: 'notes.md' } };
    await undoOrRedoFileOp('undo');
    expect(requestedRestores).toEqual(['e1', 'e1']);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Restored notes.md' }),
    );
    expect(hasFileOp('undo')).toBe(false);
  });

  test('a refusal that may pass on a retry keeps only that entry undoable', async () => {
    trashRefusals = { e1: { status: 503, code: 'SERVICE_UNAVAILABLE', reason: 'unavailable' } };
    trashRestores = { e2: { kind: 'document', path: 'b.md', restoredPath: 'b.md' } };
    recordFileOp({
      kind: 'delete',
      label: '2 items',
      place: { in: 'trash', entries: [trashed('e1', 'a.md'), trashed('e2', 'b.md')] },
    });

    await undoOrRedoFileOp('undo');
    expect(hasFileOp('undo')).toBe(true);

    trashRefusals = {};
    trashRestores = { e1: { kind: 'document', path: 'a.md', restoredPath: 'a.md' } };
    await undoOrRedoFileOp('undo');
    expect(requestedRestores).toEqual(['e2', 'e1', 'e1']);
    expect(hasFileOp('undo')).toBe(false);
  });
});

describe('the notice for a several-item change a brain change cut short', () => {
  test('says nothing when every item finished before the cut', () => {
    toastCutShort('restored', 2, 2, 'Atlas');

    expect(defaultNotices).not.toHaveBeenCalled();
  });

  test('names the items never sent as not done, and says nothing of an item in flight when there was none', () => {
    toastCutShort('moved', 1, 3, 'Atlas');

    expect(defaultNotices.mock.calls).toEqual([
      [{ title: 'Moved 1 of 3 items in Atlas', description: 'The other 2 were not moved.' }],
    ]);
  });

  test('with none confirmed and one in flight, counts from zero and says one could not be confirmed', () => {
    toastCutShort('deleted', 0, 3, 'Atlas', true);

    expect(defaultNotices.mock.calls).toEqual([
      [
        {
          title: 'Deleted 0 of 3 items in Atlas',
          description: 'The other 2 were not deleted. One more could not be confirmed.',
        },
      ],
    ]);
  });

  test('with none confirmed and none in flight, says nothing in the brain was changed', () => {
    toastCutShort('trashed', 0, 2, 'Atlas');

    expect(defaultNotices.mock.calls).toEqual([
      [{ title: 'Nothing in Atlas was moved to the Trash.' }],
    ]);
  });
});
