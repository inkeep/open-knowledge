import * as actualLinguiMacro from '@lingui/react/macro';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

const { CopyablePromptList } = await import('./CopyablePromptList');

const COPY_COMPETITOR_PROMPT = { name: 'Copy Competitor research prompt' };

function competitorStatus() {
  return within(screen.getByTestId('copy-prompt-competitor-research')).getByRole('status');
}

describe('CopyablePromptList', () => {
  beforeEach(() => {
    Reflect.deleteProperty(globalThis, 'okDesktop');
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
  });
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(globalThis.document, 'execCommand');
  });

  test('flips a row to "Copied" when the clipboard write resolves', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(<CopyablePromptList scenario="new-project" />);

    fireEvent.click(screen.getByRole('button', COPY_COMPETITOR_PROMPT));

    await waitFor(() => {
      expect(competitorStatus().textContent).toBe('Copied');
    });
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  test('does not flip to "Copied" when every clipboard path is refused', async () => {
    const writeText = vi.fn(() =>
      Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' })),
    );
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const execCommand = vi.fn(() => false);
    Object.defineProperty(globalThis.document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    render(<CopyablePromptList scenario="new-project" />);
    fireEvent.click(screen.getByRole('button', COPY_COMPETITOR_PROMPT));

    await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'));
    expect(writeText).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(competitorStatus().textContent).not.toBe(''));
    expect(competitorStatus().textContent).not.toContain('Copied');
  });
});
