import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { computeRenderedDiff } from '@/test-utils/rendered-diff.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { RenderedDiffView } from './RenderedDiffView';

vi.mock(import('@/lib/brain-listing'), () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));

afterEach(() => {
  cleanup();
});

test('a malformed MDX block in a rendered diff shows its source read-only', async () => {
  const broken = '<Foo>Broken block</Bar>';
  const diff = computeRenderedDiff('Intro.\n', `Intro.\n\n${broken}\n`);
  if (!diff.ok) throw new Error(`engine returned not-ok: ${diff.reason}`);
  renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      <RenderedDiffView diff={diff} docName="notes" />
    </QueryClientProvider>,
  );
  const content = await waitFor(
    () => {
      const element = document.querySelector<HTMLElement>('.raw-mdx-fallback-cm .cm-content');
      expect(element?.textContent).toBe(broken);
      return element as HTMLElement;
    },
    { timeout: 15_000 },
  );
  expect(content.getAttribute('contenteditable')).toBe('false');
  expect(screen.queryByRole('button', { name: 'Delete block' })).toBeNull();
  expect(document.querySelector('.raw-mdx-fallback-wrapper')?.hasAttribute('draggable')).toBe(
    false,
  );
});
