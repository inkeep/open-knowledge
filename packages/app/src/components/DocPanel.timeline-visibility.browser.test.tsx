import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DocPanel } from '@/components/DocPanel';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes' }),
}));

function heldUntilAborted(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const signal = input instanceof Request ? input.signal : init?.signal;
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function panel(isCollapsed: boolean) {
  return (
    <TooltipProvider>
      <div className="h-[32rem]">
        <DocPanel
          documentPath="notes"
          isSourceMode={false}
          activeTab="timeline"
          onActiveTabChange={() => {}}
          isCollapsed={isCollapsed}
        />
      </div>
    </TooltipProvider>
  );
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(heldUntilAborted));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('DocPanel page Timeline', () => {
  test('shows its loading rows only while the panel is expanded', async () => {
    const view = renderWithI18n(panel(true));
    await screen.findByRole('heading', { name: 'Timeline' });
    expect(screen.queryByRole('status')).toBeNull();

    view.rerender(panel(false));

    expect(await screen.findByRole('status')).toBeTruthy();

    view.rerender(panel(true));

    expect(screen.queryByRole('status')).toBeNull();
  });
});
