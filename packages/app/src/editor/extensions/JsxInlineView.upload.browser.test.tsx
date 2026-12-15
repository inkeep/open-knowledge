import { MarkdownManager } from '@inkeep/openknowledge-core';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { EditorContent, useEditor } from '@tiptap/react';
import { afterEach, beforeEach, expect, type MockInstance, test, vi } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { assetBytes } from '@/editor/image-upload/cloud-lifecycle.test-helper.ts';
import { pageLinkedAssetPaths } from '@/editor/image-upload/page-linked-asset-paths.ts';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  DESKTOP_CLOUD_BRAIN_ID,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper.ts';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store.ts';
import { toast } from '@/lib/toast';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';
import { renderedNotice } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { setEditorDocName } from './doc-context';
import { sharedExtensions } from './shared';

vi.mock('@/lib/collaboration-session-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/collaboration-session-context')>()),
  useCollaborationSession: () => null,
}));

const IMAGE_DOC = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'See ' },
        {
          type: 'jsxInline',
          attrs: {
            componentName: 'img',
            sourceRaw: '<img src="" alt="a" />',
            props: { src: '', alt: 'a' },
          },
        },
        { type: 'text', text: ' here.' },
      ],
    },
  ],
};

let host: DesktopCloudHost | null = null;
let editor: Editor | null = null;

const VIDEO_DOC = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'See ' },
        {
          type: 'jsxInline',
          attrs: {
            componentName: 'video',
            sourceRaw: '<video src="" poster="" />',
            props: { src: '', poster: '' },
          },
        },
        { type: 'text', text: ' here.' },
      ],
    },
  ],
};

function Page({ content = IMAGE_DOC }: { content?: object }) {
  editor = useEditor({
    extensions: sharedExtensions,
    editable: true,
    content,
    immediatelyRender: true,
  });
  return <EditorContent editor={editor} />;
}

function imageSrc(): unknown {
  let src: unknown;
  editor?.state.doc.descendants((node) => {
    if (node.type.name === 'jsxInline') src = node.attrs.props?.src;
  });
  return src;
}

function pick(container: HTMLElement, name: string): void {
  const input = container.querySelector('[data-prop-upload-input]');
  if (!(input instanceof HTMLInputElement)) throw new Error('the upload picker is absent');
  const transfer = new DataTransfer();
  transfer.items.add(new File([assetBytes('png')], name, { type: 'image/png' }));
  input.files = transfer.files;
  fireEvent.change(input);
}

function cloudDesktop(): DesktopCloudHost {
  const installed = installDesktopCloudHost({ bound: true });
  host = installed;
  installed.endpoint.answerCloud('brains.assets.lookup', (request) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    return assetItem(path, {
      path,
      id: assetIdOf(path),
      contentType: 'image/png',
      size: 1,
      etag: `"${path}"`,
      link: 'data:image/png;base64,',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
  });
  installed.answer((call) => ({ ok: true, path: `docs/${call.file.name}`, deduped: false }));
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'workspace-a',
      brainId:
        parseCloudBrainId(DESKTOP_CLOUD_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Cloud notes',
  });
  listOpenNote();
  return installed;
}

function listOpenNote(): void {
  setPageListCache({
    pages: new Set(['docs/note']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map([['docs/note', storedDocumentPath('docs/note.md')]]),
      true,
    ),
  });
}

function leased(desktop: DesktopCloudHost, name: string): Promise<void> {
  return vi.waitFor(() => expect(desktop.leases).toContain(`take docs/${name} docs/note`));
}

function created(local: string, reserved: string): void {
  host?.emit({
    kind: 'created',
    relPath: local,
    root: 'folder',
    reservedPath: reserved,
    uploadId: local,
    deduped: false,
  });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/#/docs/note.md');
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
});

afterEach(async () => {
  localStorage.clear();
  vi.useRealTimers();
  cleanup();
  await vi.waitFor(() => expect(editor?.isDestroyed ?? true).toBe(true));
  host?.uninstall();
  host = null;
  __resetFileOpsCapabilityStoreForTests();
  switchBrainScope({ brainPath: null });
  __resetPageListCacheForTests();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

test('the path of a linked upload follows its file without undoing the next upload', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const notice = vi.spyOn(toast, 'show');
  renderWithI18n(<Page />);
  await openProperties();

  pick(document.body, 'first.png');
  await leased(desktop, 'first.png');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
  });
  expect(imageSrc()).toBe('/docs/first.png');

  expect(document.querySelector('[data-prop-upload-trigger]')?.getAttribute('aria-disabled')).toBe(
    null,
  );
  pick(document.body, 'second.png');
  await leased(desktop, 'second.png');
  await act(async () => created('docs/first.png', 'docs/first-reserved.png'));
  expect(imageSrc()).toBe('/docs/first-reserved.png');
  act(() => {
    editor?.commands.insertContentAt(1, 'Now ');
  });
  await act(async () => created('docs/second.png', 'docs/second-reserved.png'));

  expect(imageSrc()).toBe('/docs/second-reserved.png');
  expect(notice).not.toHaveBeenCalled();
});

test('an upload that the page refuses to write says that the image does not use the file', async () => {
  const desktop = cloudDesktop();
  const notice = vi.spyOn(toast, 'show');
  renderWithI18n(<Page />);
  await openProperties();
  pick(document.body, 'refused.png');
  await leased(desktop, 'refused.png');
  editor?.registerPlugin(
    new Plugin({ filterTransaction: (transaction) => !transaction.docChanged }),
  );

  await act(async () => created('docs/refused.png', 'docs/re\u202efused.png'));

  expect(imageSrc()).toBe('');
  expect(shownNotices(notice)).toContainEqual(
    expect.objectContaining({ title: unusedNotice('re\\u202efused.png'), tone: 'info' }),
  );
});

async function openProperties(): Promise<void> {
  const gear = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-jsx-inline] [data-jsx-gear]');
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });
  act(() => {
    editor?.commands.setNodeSelection(5);
    gear.click();
  });
  return vi.waitFor(() =>
    expect(document.querySelector('[data-prop-upload-input]')).not.toBeNull(),
  );
}

function unusedNotice(name: string): string {
  return `${name} is not used by this component. To use it, pick it in Properties once it is listed there.`;
}

function shownNotices(show: MockInstance<typeof toast.show>) {
  return show.mock.calls.map(([shown]) => renderedNotice(shown));
}

function setSrc(src: string): void {
  act(() => {
    editor?.commands.command(({ tr, state }) => {
      const image = state.doc.nodeAt(5);
      if (image === null) return false;
      tr.setNodeMarkup(5, null, { ...image.attrs, props: { ...image.attrs.props, src } });
      return true;
    });
  });
}

test('closing Properties keeps the link of an upload that waits for its path', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const notice = vi.spyOn(toast, 'show');
  renderWithI18n(<Page />);
  await openProperties();
  pick(document.body, 'first.png');
  await leased(desktop, 'first.png');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
  });
  expect(imageSrc()).toBe('/docs/first.png');
  expect(desktop.leases).toEqual(['take docs/first.png docs/note']);
  act(() => {
    screen.getByRole('button', { name: 'Done' }).click();
  });
  await vi.waitFor(() => expect(document.querySelector('[data-prop-upload-input]')).toBeNull());
  expect(desktop.leases).toEqual(['take docs/first.png docs/note']);

  await openProperties();
  pick(document.body, 'second.png');
  await vi.waitFor(() => expect(desktop.writes.length).toBe(2));
  await act(async () => created('docs/first.png', 'docs/first-reserved.png'));
  expect(imageSrc()).toBe('/docs/first-reserved.png');
  await act(async () => created('docs/second.png', 'docs/second-reserved.png'));

  expect(imageSrc()).toBe('/docs/second-reserved.png');
  expect(notice).not.toHaveBeenCalled();
});

async function linkProvisionally(desktop: DesktopCloudHost, name: string): Promise<void> {
  pick(document.body, name);
  await leased(desktop, name);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
  });
  expect(imageSrc()).toBe(`/docs/${name}`);
  act(() => {
    screen.getByRole('button', { name: 'Done' }).click();
  });
  await vi.waitFor(() => expect(document.querySelector('[data-prop-upload-input]')).toBeNull());
}

test('a late path update of an earlier upload leaves a newer upload that already landed', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const notice = vi.spyOn(toast, 'show');
  renderWithI18n(<Page />);
  await openProperties();
  await linkProvisionally(desktop, 'first.png');

  await openProperties();
  pick(document.body, 'second.png');
  await vi.waitFor(() => expect(desktop.writes.length).toBe(2));
  await act(async () => created('docs/second.png', 'docs/second-reserved.png'));
  expect(imageSrc()).toBe('/docs/second-reserved.png');
  await act(async () => created('docs/first.png', 'docs/first-reserved.png'));

  expect(imageSrc()).toBe('/docs/second-reserved.png');
  expect(notice).not.toHaveBeenCalled();
});

test('a late path update of an upload leaves an address that another writer set after it', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  renderWithI18n(<Page />);
  await openProperties();
  await linkProvisionally(desktop, 'first.png');
  setSrc('/docs/peer.png');

  await act(async () => created('docs/first.png', 'docs/first-reserved.png'));

  expect(imageSrc()).toBe('/docs/peer.png');
});

async function linkAndPickAgain(desktop: DesktopCloudHost): Promise<void> {
  await openProperties();
  pick(document.body, 'first.png');
  await leased(desktop, 'first.png');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
  });
  expect(imageSrc()).toBe('/docs/first.png');
  pick(document.body, 'second.png');
  await vi.waitFor(() => expect(desktop.writes.length).toBe(2));
  act(() => {
    screen.getByRole('button', { name: 'Done' }).click();
  });
  await vi.waitFor(() => expect(document.querySelector('[data-prop-upload-input]')).toBeNull());
}

test('a path update of an earlier pick in the same panel leaves an address that another writer set', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const notice = vi.spyOn(toast, 'show');
  renderWithI18n(<Page />);
  await linkAndPickAgain(desktop);
  setSrc('/docs/peer.png');

  await act(async () => created('docs/first.png', 'docs/first-reserved.png'));
  expect(imageSrc()).toBe('/docs/peer.png');
  await act(async () => created('docs/second.png', 'docs/second-reserved.png'));

  expect(imageSrc()).toBe('/docs/peer.png');
  expect(shownNotices(notice)).toContainEqual(
    expect.objectContaining({ title: unusedNotice('second-reserved.png'), tone: 'info' }),
  );
});

test('a refused path update of an earlier pick in the same panel leaves the later pick able to land', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  renderWithI18n(<Page />);
  await linkAndPickAgain(desktop);
  const refuse = new PluginKey('refuse-edits');
  editor?.registerPlugin(
    new Plugin({ key: refuse, filterTransaction: (transaction) => !transaction.docChanged }),
  );
  await act(async () => created('docs/first.png', 'docs/first-reserved.png'));
  expect(imageSrc()).toBe('/docs/first.png');
  editor?.unregisterPlugin(refuse);

  await act(async () => created('docs/second.png', 'docs/second-reserved.png'));

  expect(imageSrc()).toBe('/docs/second-reserved.png');
});

test('a late path update leaves the written spelling that another writer gave the same address', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  renderWithI18n(<Page />);
  await openProperties();
  await linkProvisionally(desktop, 'first.png');
  act(() => {
    editor?.commands.command(({ tr, state }) => {
      const image = state.doc.nodeAt(5);
      if (image === null) return false;
      tr.setNodeMarkup(5, null, {
        ...image.attrs,
        props: { ...image.attrs.props, sourceUrl: './first.png' },
      });
      return true;
    });
  });

  await act(async () => created('docs/first.png', 'docs/first-reserved.png'));

  expect(editor?.state.doc.nodeAt(5)?.attrs.props).toMatchObject({
    src: '/docs/first.png',
    sourceUrl: './first.png',
  });
});

test('a path update of an upload that Properties reported unused leaves the address alone', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const notice = vi.spyOn(toast, 'show');
  renderWithI18n(<Page />);
  await openProperties();
  pick(document.body, 'first.png');
  await leased(desktop, 'first.png');
  setSrc('/docs/peer.png');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
  });
  expect(shownNotices(notice)).toContainEqual(
    expect.objectContaining({ title: unusedNotice('first.png'), tone: 'info' }),
  );

  await act(async () => created('docs/first.png', 'docs/first-reserved.png'));

  expect(imageSrc()).toBe('/docs/peer.png');
});

test('the Desktop file list names a relative poster on a page in a folder named with # by that folder', () => {
  renderWithI18n(
    <Page
      content={{
        ...VIDEO_DOC,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'See ' },
              {
                type: 'jsxInline',
                attrs: {
                  componentName: 'video',
                  sourceRaw: '<video src="" poster="./thumb.png" />',
                  props: { src: '', poster: './thumb.png' },
                },
              },
            ],
          },
        ],
      }}
    />,
  );
  if (editor !== null) setEditorDocName(editor, 'Sprint#2/note');

  expect(editor === null ? [] : pageLinkedAssetPaths(editor)).toContain('Sprint#2/thumb.png');
});

test('a path update of an upload whose file was picked from the list leaves that address to the rename layer', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const notice = vi.spyOn(toast, 'show');
  renderWithI18n(<Page />);
  await openProperties();
  pick(document.body, 'first.png');
  await leased(desktop, 'first.png');
  setSrc('/docs/first.png');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
  });

  await act(async () => created('docs/first.png', 'docs/first-reserved.png'));

  expect(imageSrc()).toBe('/docs/first.png');
  expect(notice).not.toHaveBeenCalled();
});

test('a poster on a parsed Callout, which shows no poster, reserves no file name', () => {
  const parsed = new MarkdownManager({ extensions: sharedExtensions }).parse(
    '<Callout poster="./thumb.png">\n\nText\n\n</Callout>\n',
  );
  renderWithI18n(<Page content={parsed} />);
  if (editor !== null) setEditorDocName(editor, 'notes/page');

  expect(JSON.stringify(editor?.getJSON())).toContain('"poster":"./thumb.png"');
  expect(editor === null ? null : pageLinkedAssetPaths(editor)).toEqual([]);
});
