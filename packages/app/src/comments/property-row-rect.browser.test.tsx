import { render, screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { findPropertyRow, propertyRowRect } from './property-row-rect';

function Rows({ keys, hiddenKey }: { keys: readonly string[]; hiddenKey?: string }) {
  return (
    <>
      {keys.map((key, index) => (
        <div
          key={key}
          data-testid="property-row"
          data-key={key}
          hidden={key === hiddenKey}
          style={{ position: 'fixed', top: (index + 1) * 50, width: 300, height: 24 }}
        />
      ))}
    </>
  );
}

describe('locating a property row', () => {
  test('finds the row for its key', () => {
    render(<Rows keys={['title', 'tags']} />);
    expect(findPropertyRow('tags')).toBe(screen.getAllByTestId('property-row')[1]);
    expect(propertyRowRect('tags')).toMatchObject({ top: 100, height: 24, width: 300 });
  });

  test('a key with no row has no position', () => {
    render(<Rows keys={['tags']} />);
    expect(propertyRowRect('tags')).not.toBeNull();
    expect(propertyRowRect('date')).toBeNull();
  });

  test('a zero-size row counts as absent', () => {
    render(<Rows keys={['tags']} hiddenKey="tags" />);
    const row = screen.getByTestId('property-row');
    expect(findPropertyRow('tags')).toBe(row);
    expect(row.getBoundingClientRect()).toMatchObject({ height: 0, width: 0 });
    expect(propertyRowRect('tags')).toBeNull();
  });

  test('does not match a row belonging to a different key', () => {
    render(<Rows keys={['tags']} />);
    expect(findPropertyRow('tags')).toBe(screen.getByTestId('property-row'));
    expect(findPropertyRow('tag')).toBeNull();
  });

  test('an empty key never matches', () => {
    render(<Rows keys={['tags', '']} />);
    expect(screen.getAllByTestId('property-row')[1]?.getAttribute('data-key')).toBe('');
    expect(findPropertyRow('')).toBeNull();
  });
});
