import { cleanup, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AddPropertyNameField } from './AddPropertyNameField';

function Harness({ onCommit, onCancel }: { onCommit: () => void; onCancel: () => void }) {
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <AddPropertyNameField
      rowId="row-1"
      value={value}
      inputRef={inputRef}
      autoFocus
      error={false}
      onChange={setValue}
      onCommit={onCommit}
      onCancel={onCancel}
    />
  );
}

afterEach(() => cleanup());

describe('the new property name field', () => {
  test('Enter commits the typed name', async () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    renderWithI18n(<Harness onCommit={onCommit} onCancel={onCancel} />);
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'New property name' });

    await userEvent.type(input, 'status');
    await userEvent.keyboard('{Enter}');

    expect(input.value).toBe('status');
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  test('Escape abandons the row', async () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    renderWithI18n(<Harness onCommit={onCommit} onCancel={onCancel} />);
    const input = screen.getByRole('textbox', { name: 'New property name' });

    await userEvent.type(input, 'status');
    await userEvent.keyboard('{Escape}');

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });
});
