import { act, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, describe, expect, test } from 'vitest';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentBubbleButton } from './CommentBubbleButton';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from './provider';

function renderButton() {
  return renderWithI18n(
    <TooltipProvider>
      <CommentBubbleButton editor={{} as Editor} />
    </TooltipProvider>,
  );
}

afterEach(__resetCommentsAvailabilityForTests);

describe('CommentBubbleButton capability gating', () => {
  test('shows the comment action when the server serves comments', () => {
    setCommentsAvailable(true);
    renderButton();
    expect(screen.getByRole('button', { name: 'Comment' })).toBeEnabled();
  });

  test('hides the comment action when the server serves no comments', () => {
    setCommentsAvailable(false);
    renderButton();
    expect(screen.queryByRole('button', { name: 'Comment' })).toBeNull();
  });

  test('hides the comment action when the server stops serving comments', () => {
    setCommentsAvailable(true);
    renderButton();
    expect(screen.getByRole('button', { name: 'Comment' })).toBeEnabled();
    act(() => setCommentsAvailable(false));
    expect(screen.queryByRole('button', { name: 'Comment' })).toBeNull();
  });
});
