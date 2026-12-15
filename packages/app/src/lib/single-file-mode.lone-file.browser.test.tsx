import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SingleFileModeProvider, useSingleFileMode } from './single-file-mode.tsx';

function Probe() {
  const singleFile = useSingleFileMode();
  return <div data-testid="probe">{singleFile ? 'single-file' : 'project'}</div>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('SingleFileModeProvider in a desktop window', () => {
  test('a lone-file window is in single-file mode from the first render, without asking the server', () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { windowKind: 'lone-file', config: {} },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    render(
      <SingleFileModeProvider>
        <Probe />
      </SingleFileModeProvider>,
    );

    expect(screen.getByTestId('probe').textContent).toBe('single-file');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
