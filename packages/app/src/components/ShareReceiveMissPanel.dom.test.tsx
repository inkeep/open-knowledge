import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { hashFromFolderPath } from '@/lib/doc-hash';
import { ShareReceiveMissPanel } from './ShareReceiveMissPanel';

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

test.each([
  ['doc', 'Document notes/plan could not be found.'],
  ['folder', 'Folder notes/plan could not be found.'],
] as const)('a missing %s offers local navigation', (kind, description) => {
  render(<ShareReceiveMissPanel nav={{ kind, path: 'notes/plan' }} />);
  const browse = screen.getByRole('button', { name: 'Browse folder', description });
  expect(document.activeElement).toBe(browse);
  fireEvent.click(browse);
  expect(window.location.hash).toBe(hashFromFolderPath('notes'));
});
