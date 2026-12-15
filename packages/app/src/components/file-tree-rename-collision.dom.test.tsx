import { FileTree } from '@pierre/trees';
import { FileTree as PierreFileTree } from '@pierre/trees/react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

afterEach(cleanup);

test('Pierre reports a colliding rename after restoring focus and leaves the source row intact', async () => {
  const onError = vi.fn<(error: string) => void>();
  const onRename = vi.fn();
  const model = new FileTree({
    paths: ['Untitled.md', 'test.py'],
    renaming: { onError, onRename },
  });
  let focusedPathAtError: string | null = null;
  onError.mockImplementation(() => {
    focusedPathAtError = model.getFocusedPath();
  });
  render(<PierreFileTree model={model} />);
  expect(model.getItem('Untitled.md')).not.toBeNull();
  expect(model.startRenaming('Untitled.md', { removeIfCanceled: true })).toBe(true);
  const input = await waitFor(() => {
    const current = model
      .getFileTreeContainer()
      ?.shadowRoot?.querySelector<HTMLInputElement>('[data-item-rename-input]');
    expect(current).not.toBeNull();
    if (!current) throw new Error('Pierre rename input did not mount');
    return current;
  });

  fireEvent.input(input, { target: { value: 'test.py' } });
  fireEvent.keyDown(input, { key: 'Enter' });

  expect(onError).toHaveBeenCalledWith('"test.py" already exists.');
  expect(focusedPathAtError).toBe('Untitled.md');
  expect(onRename).not.toHaveBeenCalled();
  expect(model.getItem('Untitled.md')).not.toBeNull();
});
