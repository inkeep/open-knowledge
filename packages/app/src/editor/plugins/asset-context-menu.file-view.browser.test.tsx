import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen, within } from '@testing-library/react';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { linkedAssetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { setEditorDocName } from '../extensions/doc-context';
import { scopeExtensionsToDocument, sharedExtensions } from '../extensions/shared';

const DOC_NAME = 'shared';
const IMAGE = 'app-icon-192.png';

const SIGNED_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const { assetsLookup, apiConfig } = vi.hoisted(() => ({
  assetsLookup: vi.fn(),
  apiConfig: { singleFile: false },
}));
vi.mock('@/cloud-web/shell-data', () => ({
  accountApiOf: () => ({ brains: { assets: { lookup: assetsLookup } } }),
}));

function editorExtensions() {
  return scopeExtensionsToDocument(sharedExtensions, DOC_NAME);
}

function fileOnlyAccess(principalId: string): FileAccess {
  return {
    kind: 'file',
    workspaceId: 'review-crew',
    brainId: '11111111-2222-4333-8444-555555555555',
    documentId: '22222222-2222-4333-8444-555555555555',
    docName: DOC_NAME,
    docExt: '.md',
    principalId,
    capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
      .capabilities,
  };
}

function ImageEditor({ access }: { access: FileAccess | null }) {
  const editor: Editor | null = useEditor({
    extensions: editorExtensions(),
    editable: false,
    immediatelyRender: true,
    onCreate: ({ editor: created }) => {
      setEditorDocName(created, DOC_NAME);
      created.commands.setContent(
        new MarkdownManager({ extensions: editorExtensions() }).parse(`![photo](${IMAGE})`, {
          sourcePath: DOC_NAME,
        }) as object,
      );
    },
  });
  return (
    <FileAccessContext value={access}>
      <TooltipProvider>
        <SingleFileModeProvider>
          <EditorContent editor={editor} />
        </SingleFileModeProvider>
      </TooltipProvider>
    </FileAccessContext>
  );
}

beforeEach(() => {
  const passThrough = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    String(input) === '/v1/brains/local/bootstrap'
      ? Promise.resolve(Response.json({ singleFile: apiConfig.singleFile }))
      : passThrough(input, init),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  assetsLookup.mockReset();
  apiConfig.singleFile = false;
  vi.restoreAllMocks();
});

async function openImageMenu(): Promise<{ image: HTMLImageElement; menu: HTMLElement }> {
  const image = page.getByRole('img', { name: 'photo' });
  await image.click({ button: 'right' });
  const menu = await screen.findByRole('menu', { name: IMAGE }, { timeout: 5_000 });
  return { image: image.element() as HTMLImageElement, menu };
}

function menuItems(menu: HTMLElement): string[] {
  return within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent ?? '');
}

describe('embedded image menu', () => {
  test.each([
    { reader: 'a guest', principalId: 'guest-gus' },
    { reader: 'a workspace member with no brain role', principalId: 'member-mira' },
  ])(
    'in a page shared with $reader, shows the image and offers no brain-wide link',
    async ({ principalId }) => {
      assetsLookup.mockResolvedValue(linkedAssetItem(IMAGE, SIGNED_PNG));
      renderWithI18n(<ImageEditor access={fileOnlyAccess(principalId)} />);
      const { image, menu } = await openImageMenu();
      expect(image.getAttribute('src')).toBe(SIGNED_PNG);
      await expect.poll(() => image.naturalWidth).toBe(1);
      expect(menuItems(menu)).toEqual(['Copy relative path']);
    },
  );

  test('a brain member is offered Open in new tab and Copy link for the served image', async () => {
    const openWindow = vi.spyOn(window, 'open').mockReturnValue(null);
    renderWithI18n(<ImageEditor access={null} />);
    const { image, menu } = await openImageMenu();
    await expect.poll(() => image.naturalWidth).toBe(192);
    expect(menuItems(menu)).toEqual([
      'Open in new tab',
      'Copy link',
      'Copy relative path',
      'Show in sidebar',
    ]);
    await page
      .elementLocator(within(menu).getByRole('menuitem', { name: 'Open in new tab' }))
      .click();
    await expect
      .poll(() => openWindow.mock.calls)
      .toEqual([
        [
          new URL(`/v1/brains/local/assets/download?path=${IMAGE}`, window.location.href).href,
          '_blank',
          'noopener,noreferrer',
        ],
      ]);
  });

  test('a brain member in a browser single-file session keeps Copy link', async () => {
    apiConfig.singleFile = true;
    renderWithI18n(<ImageEditor access={null} />);
    const { menu } = await openImageMenu();
    await expect.poll(() => menuItems(menu)).toEqual(['Copy link', 'Copy relative path']);
  });
});
