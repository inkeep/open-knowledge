import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { RestartServerButton } from './RestartServerButton';

function setDesktop(brainKind: 'local' | 'cloud' | null): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: brainKind === null ? undefined : { config: { projectKind: brainKind } },
  });
}

afterEach(() => {
  cleanup();
  setDesktop(null);
});

describe('RestartServerButton by host', () => {
  test('a desktop local window offers the restart button', () => {
    setDesktop('local');
    render(<RestartServerButton />);
    expect(screen.getByRole('button').textContent).toBe('Restart server');
  });

  test('a browser tab renders nothing', () => {
    const { container } = render(<RestartServerButton />);
    expect(container.innerHTML).toBe('');
  });
});
