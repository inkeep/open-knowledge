import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, onTestFinished, test } from 'vitest';
import { commands, page } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { setEditorPath } from './doc-context';
import { ImageInlineZoom } from './image-inline-zoom';

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><path d="M0 0H8V8H0Z"/></svg>';
const extensions = [StarterKit, ImageInlineZoom.configure({ inline: true })];

function InlineImageEditor({
  attrs,
  documentPath,
}: {
  attrs: { src: string; alt?: string; title?: string };
  documentPath?: string;
}) {
  const editor = useEditor({
    extensions,
    immediatelyRender: true,
    onCreate: ({ editor }) => {
      if (documentPath !== undefined) setEditorPath(editor, documentPath);
      editor.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Before ' },
              { type: 'image', attrs },
              { type: 'text', text: ' after' },
            ],
          },
        ],
      });
    },
  });
  return <EditorContent editor={editor} />;
}

async function renderImage(
  src: string,
  options: { alt?: string; title?: string; documentPath?: string; resolved?: string } = {},
) {
  const pathname = new URL(options.resolved ?? src, document.baseURI).pathname;
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes({
    pathname,
    contentType: 'image/svg+xml',
    body: src === '/assets/broken.svg' ? 'Undecodable image' : SVG,
  });
  renderWithI18n(
    <InlineImageEditor
      attrs={{ src, alt: options.alt, title: options.title }}
      documentPath={options.documentPath}
    />,
  );
}

const slot = page.getByTestId('image-slot');
const decorativeImage = page.getByAltText('', { exact: true });

async function inlineWrapper() {
  await expect.element(slot).toBeInTheDocument();
  return slot.element().closest('[data-image-inline-zoom]');
}

describe('ImageInlineZoomView — inline-image lightbox wrap', () => {
  test('outer NodeViewWrapper renders as `<span>` so inline images fit inside a `<p>` (HTML spec compliance)', async () => {
    await renderImage('/a.svg', { alt: 'A' });
    const wrapper = await inlineWrapper();
    expect(wrapper?.tagName).toBe('SPAN');
    expect(wrapper?.closest('p')?.textContent).toBe('Before  after');
  });

  test('outer wrapper carries `data-clipboard-inline-leaf` so clipboard `findDescriptorRoot` skips it', async () => {
    await renderImage('/a.svg', { alt: 'A' });
    expect((await inlineWrapper())?.getAttribute('data-clipboard-inline-leaf')).toBe('image');
  });

  test('renders the inner `<img>` with src/alt/title passed through from PM attrs', async () => {
    await renderImage('/assets/cat.svg', { alt: 'A cat', title: 'Hover' });
    const cat = page.getByRole('img', { name: 'A cat' });
    await expect.element(cat).toHaveAttribute('title', 'Hover');
    expect(cat.element().getAttribute('src')).toBe('/assets/cat.svg');
    await expect.element(cat).toHaveProperty('naturalWidth', 8);
  });

  test('an inline Markdown image load failure uses the shared image placeholder', async () => {
    await renderImage('/assets/broken.svg', { alt: 'Broken inline image' });

    await expect.element(slot).toHaveAttribute('data-image-error-kind', 'undisplayable');
    await expect
      .element(slot.getByRole('img', { name: "Image couldn't be displayed: Broken inline image" }))
      .toBeInTheDocument();
  });

  test('alt defaults to empty string when PM attrs has no alt — matches descriptor `Image.tsx` decorative-image contract', async () => {
    await renderImage('/a.svg');
    await expect.element(decorativeImage).toHaveAttribute('alt', '');
  });

  test('src passes through unchanged when `toDesktopAssetHref` is a no-op (server-absolute URL — non-desktop runtime)', async () => {
    await renderImage('/assets/pic.svg', { alt: '' });
    await expect.element(decorativeImage).toHaveAttribute('src', '/assets/pic.svg');
  });

  test('resolves a `./`-relative inline src against the document folder, not the SPA root', async () => {
    const resolved = '/journal/assets/cat.svg';
    await renderImage('./assets/cat.svg', { documentPath: 'journal/today', resolved });
    await expect.element(decorativeImage).toHaveAttribute('src', resolved);
  });

  test('resolves a `../`-relative inline src against the document folder', async () => {
    const resolved = '/journal/assets/cat.svg';
    await renderImage('../../assets/cat.svg', { documentPath: 'journal/2026/12/today', resolved });
    await expect.element(decorativeImage).toHaveAttribute('src', resolved);
  });

  test('leaves a server-absolute src untouched even with a documentPath (idempotent)', async () => {
    await renderImage('/journal/assets/cat.svg', { documentPath: 'journal/today' });
    await expect.element(decorativeImage).toHaveAttribute('src', '/journal/assets/cat.svg');
  });

  test('falls back to the raw src when no documentPath is registered (no base to resolve against)', async () => {
    await renderImage('./assets/cat.svg');
    await expect.element(decorativeImage).toHaveAttribute('src', './assets/cat.svg');
  });
});
