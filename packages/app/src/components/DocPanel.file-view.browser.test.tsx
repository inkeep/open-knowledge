import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { DocPanel } from '@/components/DocPanel';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activePath: 'guides/onboarding' }),
}));

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  documentPath: 'guides/onboarding',
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function heldUntilAborted(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const signal = input instanceof Request ? input.signal : init?.signal;
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function renderPanel(fileAccess: FileAccess | null) {
  renderWithI18n(
    <FileAccessContext value={fileAccess}>
      <PageListProvider enabled={fileAccess === null}>
        <SingleFileModeProvider>
          <TooltipProvider>
            <div className="h-[32rem]">
              <DocPanel
                documentPath="guides/onboarding"
                isSourceMode={false}
                activeTab="outline"
                onActiveTabChange={() => {}}
              />
            </div>
          </TooltipProvider>
        </SingleFileModeProvider>
      </PageListProvider>
    </FileAccessContext>,
  );
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(heldUntilAborted));
});

afterEach(() => {
  cleanup();
  switchBrainScope(getBrainScope());
  vi.unstubAllGlobals();
});

describe('DocPanel in the file view', () => {
  test('a shared file gets the normal panel showing the outline, with no tab strip', async () => {
    renderPanel(SHARED_FILE);

    expect(await screen.findByRole('heading', { name: 'Outline' })).toBeTruthy();
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.queryByText('guides')).toBeNull();
  });

  test('the brain app keeps the tab strip', async () => {
    renderPanel(null);

    expect(await screen.findByRole('tab', { name: 'Outline' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Timeline' })).toBeTruthy();
  });
});
