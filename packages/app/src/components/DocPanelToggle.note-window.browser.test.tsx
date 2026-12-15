import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocPanelToggle } from './DocPanelToggle';

function renderToggleIn(windowKind: OkDesktopWindowKind): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind, config: {} },
  });
  render(
    <TooltipProvider>
      <DocPanelToggle isPanelCollapsed={false} onTogglePanel={() => {}} />
    </TooltipProvider>,
  );
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('DocPanelToggle by desktop window kind', () => {
  test('hides the document-panel toggle in a note window', () => {
    renderToggleIn('main');
    expect(document.querySelector('[data-doc-panel-toggle]')).not.toBeNull();
    cleanup();

    renderToggleIn('note');
    expect(document.querySelector('[data-doc-panel-toggle]')).toBeNull();
  });
});
