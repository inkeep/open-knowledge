import * as actualLinguiMacro from '@lingui/react/macro';
import { cleanup, render, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

let commentsAvailable = false;
vi.doMock('./provider', () => ({ useCommentsAvailable: () => commentsAvailable }));
vi.doMock('./thread-bus', () => ({ emitStartComment: vi.fn() }));

const { CommentBubbleButton } = await import('./CommentBubbleButton');

function renderButton() {
  return render(
    <TooltipProvider>
      <CommentBubbleButton editor={{} as Editor} />
    </TooltipProvider>,
  );
}

afterEach(() => {
  cleanup();
  commentsAvailable = false;
});

describe('CommentBubbleButton capability gating', () => {
  test('shows the comment action when the server serves comments', () => {
    commentsAvailable = true;
    renderButton();
    expect(screen.getByTestId('comment-bubble-button')).toBeTruthy();
  });

  test('hides the comment action when the server serves no comments', () => {
    renderButton();
    expect(screen.queryByTestId('comment-bubble-button')).toBeNull();
  });
});
