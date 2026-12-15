import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Label } from './base-label';

afterEach(cleanup);

test('double-clicking a label keeps focus in its field', async () => {
  const onBlur = vi.fn();
  render(
    <>
      <Label htmlFor="name">Name</Label>
      <input id="name" onBlur={onBlur} />
    </>,
  );
  const field = screen.getByRole('textbox', { name: 'Name' });

  await userEvent.dblClick(screen.getByText('Name'));

  expect(document.activeElement).toBe(field);
  expect(onBlur).not.toHaveBeenCalled();
});

test('double-clicking a field inside a label still selects a word in it', async () => {
  render(
    <Label>
      Name
      <input defaultValue="hello" size={5} />
    </Label>,
  );
  const field = screen.getByRole<HTMLInputElement>('textbox');

  await userEvent.dblClick(field);

  expect(field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0)).toBe('hello');
});
