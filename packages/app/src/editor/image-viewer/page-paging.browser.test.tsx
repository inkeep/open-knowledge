import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import realShotUrl from '../../../tests/stress/_fixtures/real-shot.png?url';
import { JsxComponent } from '../extensions/jsx-component';

const SHOT = new URL(realShotUrl, window.location.href).href;

const manager = new MarkdownManager({ extensions: sharedExtensions });

function mountEditor(source: string): void {
  const editor = new Editor({
    extensions: sharedExtensions.map((extension) =>
      extension.name === 'jsxComponent' ? JsxComponent : extension,
    ),
    content: manager.parse(source),
  });
  onTestFinished(() => editor.destroy());
  renderWithI18n(<EditorContent editor={editor} />);
}

const LOAD_BUDGET = { timeout: 15_000 };

const DOCUMENT = [
  'Opening paragraph',
  `<img src="${SHOT}?first" alt="The first shot" />`,
  'Between the shots',
  `<img src="${SHOT}?second" alt="The second shot" />`,
  'Closing paragraph',
].join('\n\n');

async function loadedImage(alt: string): Promise<HTMLImageElement> {
  return vi.waitFor(() => {
    const image = document.querySelector<HTMLImageElement>(`.ProseMirror img[alt="${alt}"]`);
    if (!(image?.complete && image.naturalWidth > 0)) throw new Error(`${alt} has not loaded`);
    return image;
  }, LOAD_BUDGET);
}

function viewerPictureSource(): string | null {
  return (
    document
      .querySelector<HTMLImageElement>('[data-image-viewer-stage] img')
      ?.getAttribute('src') ?? null
  );
}

async function focusInViewer(): Promise<void> {
  await expect
    .poll(() => document.activeElement?.closest('[data-image-viewer-dialog]') ?? null, LOAD_BUDGET)
    .not.toBeNull();
}

test("clicking an image in a document opens the viewer on it, and the arrow keys page through the document's images in order", async () => {
  mountEditor(DOCUMENT);
  await loadedImage('The first shot');
  const second = await loadedImage('The second shot');

  await userEvent.click(second);
  const viewer = page.getByRole('dialog');
  await expect.element(viewer).toHaveAccessibleDescription('The second shot');
  await expect.element(page.getByText('Image 2 of 2')).toBeInTheDocument();
  await expect.poll(viewerPictureSource).toMatch(/\?second$/);
  await focusInViewer();

  await userEvent.keyboard('{ArrowLeft}');
  await expect.element(viewer).toHaveAccessibleDescription('The first shot');
  await expect.element(page.getByText('Image 1 of 2')).toBeInTheDocument();
  await expect.poll(viewerPictureSource).toMatch(/\?first$/);
});

test("an image's Expand button opens the viewer from the keyboard, and a viewer reopened after zooming opens at fit", async () => {
  mountEditor(DOCUMENT);
  await loadedImage('The first shot');
  const expand = page.getByRole('button', { name: 'Expand image: The first shot', exact: true });
  await expect.element(expand).toBeInTheDocument();

  expand.element().focus();
  await userEvent.keyboard('{Enter}');
  const viewer = page.getByRole('dialog');
  await expect.element(viewer).toHaveAccessibleDescription('The first shot');
  await focusInViewer();

  const zoomOut = page.getByRole('button', { name: 'Zoom out' });
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect.element(zoomOut).toBeEnabled();
  await userEvent.keyboard('{Escape}');
  await expect.element(viewer).not.toBeInTheDocument();

  await userEvent.click(await loadedImage('The first shot'));
  await expect.element(page.getByRole('dialog')).toHaveAccessibleDescription('The first shot');
  await expect.element(page.getByRole('button', { name: 'Zoom out' })).toBeDisabled();
});
