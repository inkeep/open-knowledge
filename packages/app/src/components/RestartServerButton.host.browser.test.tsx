import { screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { RestartServerButton } from './RestartServerButton';

afterEach(() => vi.unstubAllGlobals());

describe('RestartServerButton by host', () => {
  test('a desktop local window offers the restart button', () => {
    vi.stubGlobal('okDesktop', { config: { projectKind: 'local' } });
    renderWithI18n(<RestartServerButton />);
    expect(screen.getByRole('button', { name: 'Restart server' })).toBeInTheDocument();
  });

  test('a browser tab renders nothing', () => {
    vi.stubGlobal('okDesktop', undefined);
    const { container } = renderWithI18n(<RestartServerButton />);
    expect(container).toBeEmptyDOMElement();
  });
});
