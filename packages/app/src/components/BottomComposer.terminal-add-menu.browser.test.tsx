import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { TooltipProvider } from '@/components/ui/tooltip';
import { reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));
vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
}));
vi.mock('@/hooks/use-selection-context', () => ({
  useSelectionContext: () => null,
  usePublishFrontmatterSelection: () => {},
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => ({ pageMeta: new Map() }),
  useOptionalPageList: () => null,
}));
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
}));

function renderComposerWithTerminal() {
  renderWithI18n(
    <SettingsPageOpenerContext value={async () => {}}>
      <TooltipProvider>
        <TerminalLaunchProvider value={{ launchInTerminal: () => {}, installedClis: {} }}>
          <BottomComposer docName="notes" surface="wysiwyg" />
        </TerminalLaunchProvider>
      </TooltipProvider>
    </SettingsPageOpenerContext>,
  );
}

beforeEach(() => {
  localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('BottomComposer (dispatch + picker + sticky default)', () => {
  test('a terminal target keeps page mentions available without exposing file attachment', async () => {
    renderComposerWithTerminal();

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-terminal'));

    expect(screen.getByTestId('ask-ai-add-to-prompt')).toBeTruthy();
    await userEvent.click(screen.getByTestId('ask-ai-add-to-prompt'));
    expect(await screen.findByRole('menuitem', { name: 'Mention a page' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Attach files' })).toBeNull();
  });
});
