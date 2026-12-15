import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('@/components/acp/AgentMarkdown', () => ({
  get AgentMarkdown(): never {
    throw new TypeError('Failed to fetch dynamically imported module: AgentMarkdown');
  },
}));

import { CommentMarkdown } from './CommentMarkdown';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('a comment keeps its code readable when the code block renderer cannot load', async () => {
  const reported = vi.spyOn(console, 'error').mockImplementation(() => {});

  render(
    <CommentMarkdown
      content={{
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Try this:' }] },
          {
            type: 'codeBlock',
            attrs: { language: 'ts' },
            content: [{ type: 'text', text: 'const MAX_ATTEMPTS = 5;' }],
          },
        ],
      }}
      renderMention={(_mark, label) => label}
    />,
  );

  await waitFor(() => expect(reported).toHaveBeenCalled());
  expect(screen.getByText('Try this:')).toBeTruthy();
  expect(screen.getByText('const MAX_ATTEMPTS = 5;').closest('pre')).not.toBeNull();
});
