import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { toast } from '@/lib/toast';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { setEditorSingleFileMode } from '../extensions/editor-mode-context.ts';
import { admitAssetUpload, uploadAndInsert } from './index.ts';

vi.mock('@/lib/documents-events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-events')>()),
  emitDocumentsChanged: vi.fn(),
}));

beforeEach(() => __resetFileOpsCapabilityStoreForTests());

afterEach(() => {
  presentPendingBrain(null);
  __resetFileOpsCapabilityStoreForTests();
  vi.restoreAllMocks();
});

function documentEditor(): { editor: Editor; dispatch: ReturnType<typeof vi.fn> } {
  const dispatch = vi.fn();
  const editor = {
    isEditable: true,
    view: { dispatch },
    state: { tr: { setMeta: () => ({}) } },
  } as unknown as Editor;
  setEditorDocName(editor, 'docs/note');
  return { editor, dispatch };
}

test('a drop or paste on a server without uploads is refused once before any editor mutation or request', async () => {
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false }, true);
  const { editor, dispatch } = documentEditor();
  const notify = vi.spyOn(toast, 'show');
  const fetch = vi.spyOn(globalThis, 'fetch');

  expect(admitAssetUpload(editor)).toBe(false);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith({
    title: "Files can't be uploaded on this server.",
    tone: 'error',
  });

  await uploadAndInsert(new File(['image'], 'photo.png'), editor, 0);
  expect(dispatch).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('a server that accepts uploads admits a drop or paste without a toast', () => {
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
  const { editor } = documentEditor();
  const notify = vi.spyOn(toast, 'show');

  expect(admitAssetUpload(editor)).toBe(true);
  expect(notify).not.toHaveBeenCalled();
});

test('while the Brain is being set up, a drop or paste is refused with the setup copy before any request, though the default capabilities allow uploads', async () => {
  const { editor, dispatch } = documentEditor();
  const notify = vi.spyOn(toast, 'show');
  const fetch = vi.spyOn(globalThis, 'fetch');
  presentPendingBrain('brain-being-set-up');

  expect(admitAssetUpload(editor)).toBe(false);
  expect(notify).toHaveBeenCalledWith({
    title: 'Files can be uploaded when setup finishes.',
    tone: 'error',
  });
  await uploadAndInsert(new File(['image'], 'photo.png'), editor, 0);
  expect(dispatch).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();

  notify.mockClear();
  presentPendingBrain(null);
  expect(admitAssetUpload(editor)).toBe(true);
  expect(notify).not.toHaveBeenCalled();
});

test('single-file mode keeps its own refusal ahead of the upload capability', () => {
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false }, true);
  const { editor } = documentEditor();
  setEditorSingleFileMode(editor, true);
  const notify = vi.spyOn(toast, 'show');

  expect(admitAssetUpload(editor)).toBe(false);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith({
    title: 'Close this preview, then open the folder to upload files',
    tone: 'error',
  });
});

test('a read-only editor refuses uploads before requests or document mutations', async () => {
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
  const { editor, dispatch } = documentEditor();
  Object.defineProperty(editor, 'isEditable', { value: false });
  const fetch = vi.spyOn(globalThis, 'fetch');

  expect(admitAssetUpload(editor)).toBe(false);
  await uploadAndInsert(new File(['image'], 'photo.png'), editor, 0);
  expect(dispatch).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
