import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { ImageReferenceLeaf } from './ImageReferenceView';

describe('ImageReferenceLeaf', () => {
  afterEach(cleanup);

  test('a reference-style Markdown image failure uses the shared image placeholder', () => {
    render(<ImageReferenceLeaf src="/assets/missing.png" alt="Missing reference image" />);
    fireEvent.error(document.querySelector('img') as HTMLImageElement);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error-kind')).toBe('undisplayable');
    expect(slot.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
      "Image couldn't be displayed: Missing reference image",
    );
  });

  test('a reference-style image without a matching definition renders a not-found placeholder', () => {
    render(<ImageReferenceLeaf alt="Undefined reference image" />);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error-kind')).toBe('not-found');
    expect(slot.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
      'Image not found: Undefined reference image',
    );
  });
});
