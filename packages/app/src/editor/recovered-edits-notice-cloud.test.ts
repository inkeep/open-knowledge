import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { brainCapabilities } from '../lib/brain-capabilities';
import { toast as noticeToast } from '../lib/toast';
import { __resetPageListCacheForTests, setPageListCache } from './page-list-cache';
import {
  type RecoveredEditToastProps,
  shownRecoveredEditToast,
} from './recovered-edit-toast.test-helper';
import type { RecoveredEdit, RecoveredEditReason } from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import { cloudBrainScope } from './stored-names.test-helper';

const CLOUD_BRAIN_PATH = '/projects/5b0c7f9e-2d41-4c8a-9e3f-6a1b2c3d4e5f/';

vi.mock('../lib/brain-capabilities', async (original) => {
  const actual = await original<typeof import('../lib/brain-capabilities')>();
  return {
    ...actual,
    brainCapabilities: (windowLike?: Parameters<typeof actual.brainCapabilities>[0]) =>
      actual.brainCapabilities(windowLike ?? { location: { pathname: CLOUD_BRAIN_PATH } }),
  };
});
vi.mock('../lib/toast', { spy: true });
vi.mock('./recovered-edits-save', () => ({
  saveRecoveredEditAsDocument: vi.fn(),
  ownsRecoveryBrain: vi.fn(() => true),
  recoveryDocumentCreation: vi.fn(() => ({ editorOpenByteLimit: null })),
  subscribeRecoveryDocumentCreation: vi.fn(() => () => {}),
  RecoveryDestinationChangedError: class extends Error {},
}));
vi.mock('../lib/documents-events', () => ({ emitDocumentsChanged: vi.fn() }));
vi.mock('../lib/doc-hash', () => ({
  hashFromDocPath: (path: string) => `#/${path}`,
  navigateToHash: vi.fn(),
}));

const scope = {
  namespace: '5b0c7f9e-2d41-4c8a-9e3f-6a1b2c3d4e5f',
  accountId: 'member-a',
  storageScope: cloudBrainScope('member-a', '5b0c7f9e-2d41-4c8a-9e3f-6a1b2c3d4e5f'),
};

afterEach(() => {
  __resetPageListCacheForTests();
  noticeToast.clearAll();
  vi.clearAllMocks();
});

type ToastProps = RecoveredEditToastProps;

interface Download {
  fileName: string;
  type: string;
  text: string;
}

const shownToast = shownRecoveredEditToast;

async function downloadThrough(props: ToastProps): Promise<Download> {
  const anchors: { download: string }[] = [];
  const blobs: Blob[] = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const anchor = { href: '', download: '', click: () => anchors.push(anchor), remove() {} };
      return anchor;
    },
    body: { appendChild() {} },
  });
  const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    if (blob instanceof Blob) blobs.push(blob);
    return 'blob:recovery-copy';
  });
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    props.onDownload();
  } finally {
    vi.unstubAllGlobals();
    create.mockRestore();
    revoke.mockRestore();
  }
  expect(anchors).toHaveLength(1);
  expect(blobs).toHaveLength(1);
  const [anchor] = anchors;
  const [blob] = blobs;
  if (!anchor || !blob) throw new Error('the recovery copy was not downloaded');
  return { fileName: anchor.download, type: blob.type, text: await blob.text() };
}

function listTextDocuments(documentPaths: readonly string[]) {
  setPageListCache({
    pages: new Set(documentPaths),
    pageExtensions: new Map(documentPaths.map((documentPath) => [documentPath, ''])),
    filePaths: new Set(),
    assetPaths: new Set(),
    folderPaths: new Set(['notes']),
    pagesBySlug: new Map(),
  });
}

const cases: readonly {
  label: string;
  documentPath: string;
  reason: RecoveredEditReason;
  listedTextDocuments: readonly string[];
  markdown: string;
  download: string;
  offeredAs: 'file' | 'page';
}[] = [
  {
    label: 'config.json deleted and unlisted',
    documentPath: 'notes/config.json',
    reason: 'document-deleted',
    listedTextDocuments: [],
    markdown: '{"a":2}\n',
    download: 'config-unsaved.json',
    offeredAs: 'file',
  },
  {
    label: 'Makefile converted by an older build',
    documentPath: 'notes/Makefile',
    reason: 'document-converted',
    listedTextDocuments: [],
    markdown: 'all:\n\techo hi\n',
    download: 'Makefile-unsaved',
    offeredAs: 'file',
  },
  {
    label: 'Makefile changed, listed as text',
    documentPath: 'notes/Makefile',
    reason: 'document-changed',
    listedTextDocuments: ['notes/Makefile'],
    markdown: 'all:\n\techo changed\n',
    download: 'Makefile-unsaved',
    offeredAs: 'file',
  },
  {
    label: 'a page deleted and unlisted',
    documentPath: 'notes/draft.md',
    reason: 'document-deleted',
    listedTextDocuments: [],
    markdown: '# Draft\n',
    download: 'draft-unsaved.md',
    offeredAs: 'page',
  },
];

test.each(cases)(
  'a cloud recovery copy with no recorded kind is downloaded and offered as one kind: $label',
  async ({ documentPath, reason, listedTextDocuments, markdown, download, offeredAs }) => {
    expect(brainCapabilities().textDocuments).toBe('catalog');
    listTextDocuments(listedTextDocuments);
    const copy: RecoveredEdit = {
      id: crypto.randomUUID(),
      documentPath,
      branch: 'main',
      markdown,
      savedAt: 1,
      reason,
    };
    showRecoveredEdit(scope, copy);
    const props = shownToast(copy.id);
    expect(props.saveLabel).toBe(offeredAs === 'page' ? 'Save as new document' : undefined);

    const downloaded = await downloadThrough(props);
    expect(downloaded.fileName).toBe(download);
    expect(downloaded.text).toBe(markdown);
    expect(/markdown/.test(downloaded.type)).toBe(offeredAs === 'page');
    expect(typeof props.onSave).toBe(offeredAs === 'page' ? 'function' : 'undefined');
  },
);

describe('a recovery copy of the text document README', () => {
  const readme = 'notes/README';
  const copyOf = (
    reason: RecoveredEditReason,
    editorKind: NonNullable<RecoveredEdit['editorKind']> | 'not recorded',
  ): RecoveredEdit => ({
    id: crypto.randomUUID(),
    documentPath: readme,
    branch: 'main',
    markdown: 'Install with make.\nunsent line\n',
    savedAt: 1,
    reason,
    ...(editorKind === 'not recorded' ? {} : { editorKind }),
  });
  const listPageBesideStoredFile = (page = `${readme}.md`) =>
    setPageListCache({
      pages: createTargetNamespace('document', [page]),
      pageExtensions: new Map([[page, page.slice(readme.length)]]),
      assetPaths: new Set([readme]),
      filePaths: new Set(),
      storedFileReasons: new Map([[readme, 'page_collision' as const]]),
      folderPaths: new Set(['notes']),
      pagesBySlug: new Map(),
    });

  test('kept when its tab closed after the page README.md took the name says README is read-only and where the text went', async () => {
    listPageBesideStoredFile();
    const copy = copyOf('merge-unavailable', 'text');

    showRecoveredEdit(scope, copy);

    const props = shownToast(copy.id);
    expect(props.message).toBe(
      `${readme} is now a read-only file because the page ${readme}.md took its name. The file keeps the edits that were sent, and your unsent edits were saved on this device.`,
    );
    expect((await downloadThrough(props)).fileName).toBe('README-unsaved');
  });

  test.each([{ page: `${readme}.md` }, { page: `${readme}.mdx` }, { page: `${readme}.MD` }])(
    'kept when its room ended after the page $page took the name names that page',
    ({ page }) => {
      listPageBesideStoredFile(page);
      const copy = copyOf('document-deleted', 'text');

      showRecoveredEdit(scope, copy);

      expect(shownToast(copy.id).message).toBe(
        `${readme} is now a read-only file because the page ${page} took its name. The file keeps the edits that were sent, and your unsent edits were saved on this device.`,
      );
    },
  );

  test('kept when its room ended and README became a stored file for another reason keeps the deleted-elsewhere message', () => {
    setPageListCache({
      pages: createTargetNamespace('document', [`${readme}.md`]),
      pageExtensions: new Map([[`${readme}.md`, '.md']]),
      assetPaths: new Set([readme]),
      filePaths: new Set(),
      storedFileReasons: new Map([[readme, 'not_text' as const]]),
      folderPaths: new Set(['notes']),
      pagesBySlug: new Map(),
    });
    const copy = copyOf('document-deleted', 'text');

    showRecoveredEdit(scope, copy);

    expect(shownToast(copy.id).message).toBe(
      `Unsent edits to ${readme} were saved on this device because the document was deleted elsewhere.`,
    );
  });

  test('kept while README is still listed as a text document keeps the changed-elsewhere message', () => {
    listTextDocuments([readme]);
    const copy = copyOf('document-changed', 'text');

    showRecoveredEdit(scope, copy);

    expect(shownToast(copy.id).message).toBe(
      `Unsent edits to ${readme} were saved on this device because the document was changed elsewhere.`,
    );
  });

  test.each([
    {
      label: 'the page README.md kept its own copy',
      copy: copyOf('merge-unavailable', 'markdown'),
      message: `Unsent edits to ${readme} were saved on this device because they could not be merged.`,
    },
    {
      label: 'a copy saved before editor kinds were recorded',
      copy: copyOf('merge-unavailable', 'not recorded'),
      message: `Unsent edits to ${readme} were saved on this device because they could not be merged.`,
    },
    {
      label: 'an edit to README was refused',
      copy: copyOf('edit-refused', 'text'),
      message: `A recovery copy of ${readme} is saved on this device after an edit was refused.`,
    },
  ])(
    'beside the stored file README taken by a page keeps its own message when $label',
    ({ copy, message }) => {
      listPageBesideStoredFile();

      showRecoveredEdit(scope, copy);

      expect(shownToast(copy.id).message).toBe(message);
    },
  );
});
