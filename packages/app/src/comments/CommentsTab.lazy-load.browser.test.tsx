import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', () => {
  const context = {
    activeProvider: { configuration: { name: 'notes' } },
    principal: { id: 'me' },
    principalState: { kind: 'known', principal: { id: 'me' } },
    recycleDocument: vi.fn(),
  };
  return { useDocumentContext: () => context, useOptionalDocumentContext: () => context };
});
vi.mock('@/editor/active-editor', () => ({ useVisibleEditorForDoc: () => null }));
vi.mock('@/lib/single-file-mode', () => ({ useSingleFileMode: () => false }));
vi.mock('./provider', () => ({
  useCommentsAvailable: () => true,
  useCommentsServed: () => 'served',
}));
vi.mock('./document-id', () => ({ useCommentDocumentId: () => 'doc-1' }));
vi.mock('./V1CommentsPanel', () => ({
  V1CommentsPanel: ({ docId, principalId }: { docId: string; principalId: string | null }) => (
    <p data-testid="cloud-comments-panel">{`${docId} ${principalId}`}</p>
  ),
}));

import { CommentsTab } from './CommentsTab';

afterEach(cleanup);

test('the cloud comments panel loads on demand, with a busy Comments panel until it arrives', async () => {
  renderWithI18n(<CommentsTab documentPath="notes" />);

  const loading = screen.getByRole('region', { name: 'Comments' });
  expect(loading.getAttribute('aria-busy')).toBe('true');
  expect(screen.queryByTestId('cloud-comments-panel')).toBeNull();

  expect((await screen.findByTestId('cloud-comments-panel')).textContent).toBe('doc-1 me');
  expect(screen.queryByRole('region', { name: 'Comments' })).toBeNull();
});
