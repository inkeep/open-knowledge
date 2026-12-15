import { screen, waitFor } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { LoadingImage } from './loading-image';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function renderInColumn(width: number, height: number): { column: HTMLElement; slot: HTMLElement } {
  renderWithI18n(
    <div data-testid="column" style={{ width: '755px' }}>
      <LoadingImage src={PIXEL} alt="" width={width} height={height} />
    </div>,
  );
  return { column: screen.getByTestId('column'), slot: screen.getByTestId('image-slot') };
}

describe('an image with both width and height set', () => {
  test('wider than its column shrinks to the column and keeps its proportions', () => {
    const { column, slot } = renderInColumn(1133, 567);

    const box = slot.getBoundingClientRect();
    expect(box.width).toBe(755);
    expect(box.height).toBeCloseTo((755 * 567) / 1133, 0);
    expect(column.scrollWidth).toBe(column.clientWidth);
  });

  test('narrower than its column keeps the width it was given', () => {
    const { slot } = renderInColumn(300, 600);

    const box = slot.getBoundingClientRect();
    expect(box.width).toBe(300);
    expect(box.height).toBe(600);
  });

  test('inside a checklist item, also shrinks to the column', () => {
    renderWithI18n(
      <div className="ProseMirror" data-testid="column" style={{ width: '755px' }}>
        <ul>
          <li data-type="taskItem">
            <label aria-label="Done">
              <input type="checkbox" />
            </label>
            <div>
              <p>
                <LoadingImage src={PIXEL} alt="" width={1133} height={567} />
              </p>
            </div>
          </li>
        </ul>
      </div>,
    );
    const column = screen.getByTestId('column');
    const slot = screen.getByTestId('image-slot');

    expect(slot.getBoundingClientRect().right).toBeLessThanOrEqual(
      column.getBoundingClientRect().right,
    );
    expect(column.scrollWidth).toBe(column.clientWidth);
  });
});

test('shows an error for an image with no source', async () => {
  renderWithI18n(<LoadingImage src={undefined} alt="empty" />);

  await waitFor(() =>
    expect(screen.getByTestId('image-slot')).toHaveAttribute(
      'data-image-error-kind',
      'undisplayable',
    ),
  );
});
