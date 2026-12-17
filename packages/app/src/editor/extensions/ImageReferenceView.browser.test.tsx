import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ImageReferenceLeaf } from './ImageReferenceView';

describe('ImageReferenceLeaf', () => {
  test('a reference-style Markdown image failure uses the shared image placeholder', async () => {
    renderWithI18n(
      <ImageReferenceLeaf src="data:image/png;base64,bm90IGEgcG5n" alt="Missing reference image" />,
    );

    const slot = page.getByTestId('image-slot');
    await expect
      .element(
        slot.getByRole('img', { name: "Image couldn't be displayed: Missing reference image" }),
      )
      .toBeVisible();
    await expect.element(slot).toHaveAttribute('data-image-error-kind', 'undisplayable');
  });

  test('a reference-style image without a matching definition renders a not-found placeholder', async () => {
    renderWithI18n(<ImageReferenceLeaf alt="Undefined reference image" />);

    const slot = page.getByTestId('image-slot');
    await expect
      .element(slot.getByRole('img', { name: 'Image not found: Undefined reference image' }))
      .toBeVisible();
    await expect.element(slot).toHaveAttribute('data-image-error-kind', 'not-found');
  });
});
