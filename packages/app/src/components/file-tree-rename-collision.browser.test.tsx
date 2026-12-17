import { FileTree } from '@pierre/trees';
import { FileTree as PierreFileTree } from '@pierre/trees/react';
import { act, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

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
  act(() => {
    expect(model.startRenaming('Untitled.md', { removeIfCanceled: true })).toBe(true);
  });

  const input = page.getByRole('textbox', { name: 'Rename Untitled.md' });
  await input.fill('test.py');
  expect(input.element().matches(':focus')).toBe(true);
  await userEvent.keyboard('{Enter}');

  expect(onError).toHaveBeenCalledWith('"test.py" already exists.');
  expect(focusedPathAtError).toBe('Untitled.md');
  expect(onRename).not.toHaveBeenCalled();
  expect(model.getItem('Untitled.md')).not.toBeNull();
});
