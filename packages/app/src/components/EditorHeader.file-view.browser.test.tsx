import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activePath: 'guides/onboarding' }),
}));

const { EditorHeader } = await import('./EditorHeader');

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

function renderHeader(fileAccess: FileAccess | null) {
  renderWithI18n(
    <FileAccessContext value={fileAccess}>
      <SingleFileModeProvider>
        <EditorHeader>
          <div role="tablist" aria-label="Open pages" />
        </EditorHeader>
      </SingleFileModeProvider>
    </FileAccessContext>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('EditorHeader in the file view', () => {
  test('a shared file shows its page name once, with no folders and no tab strip', () => {
    renderHeader(SHARED_FILE);

    const breadcrumb = screen.getByRole('navigation', { name: 'breadcrumb' });
    expect(within(breadcrumb).getByText('onboarding')).toBeTruthy();
    expect(screen.queryByText('guides')).toBeNull();
    expect(screen.queryByRole('tablist', { name: 'Open pages' })).toBeNull();
  });

  test('a local file opened on its own shows its folder and current page in the header', () => {
    vi.stubGlobal('okDesktop', { windowKind: 'lone-file' });
    renderHeader(null);

    const breadcrumb = screen.getByRole('navigation', { name: 'breadcrumb' });
    expect(within(breadcrumb).getByText('guides')).toBeVisible();
    expect(
      within(breadcrumb).getByText('onboarding').closest('[aria-current="page"]'),
    ).toBeVisible();
    expect(screen.queryByRole('tablist', { name: 'Open pages' })).toBeNull();
  });

  test('the brain app keeps its tab strip', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => {})),
    );
    renderHeader(null);

    expect(screen.getByRole('tablist', { name: 'Open pages' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'breadcrumb' })).toBeNull();
  });
});
