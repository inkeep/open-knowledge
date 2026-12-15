import { parseCloudDesktopLink } from '@inkeep/openknowledge-core/cloud-desktop-link';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { showSoleDocument } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { hashFromDocPath } from '@/lib/doc-hash';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OpenInDesktopButton } from './OpenInDesktopButton';

const BRAIN_ID = '11111111-2222-3333-4444-555555555555';

vi.mock('@/lib/cloud-desktop-handoff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cloud-desktop-handoff')>();
  return {
    ...actual,
    isCloudDesktopBrowser: () => true,
    cloudDesktopHandoffUrl: (
      _origin: string,
      ...rest: Parameters<typeof actual.cloudDesktopHandoffUrl> extends [string, ...infer R]
        ? R
        : never
    ) => actual.cloudDesktopHandoffUrl('https://app.openknowledge.com', ...rest),
  };
});

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
});

function renderFor(docName: string): void {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  const hashBefore = window.location.hash;
  onTestFinished(() => {
    meta.remove();
    window.history.replaceState(null, '', `${window.location.pathname}${hashBefore}`);
  });
  setBrowserBrainId(BRAIN_ID);
  renderWithI18n(
    <TooltipProvider>
      <OpenInDesktopButton doc={docName} />
    </TooltipProvider>,
  );
}

test('links a same-stem owner by its listed file path, not its name plus an extension', () => {
  onTestFinished(showSoleDocument('foo.mdx', storedDocumentPath('foo.mdx')));
  window.history.replaceState(
    null,
    '',
    `${window.location.pathname}${hashFromDocPath(storedDocumentPath('foo.mdx'), 'intro')}`,
  );
  renderFor('foo.mdx');
  expect(
    parseCloudDesktopLink(
      screen.getByRole('link', { name: 'Open in Desktop' }).getAttribute('href') ?? '',
    )?.destination,
  ).toEqual({ path: 'foo.mdx', anchor: 'intro' });
});

test('offers no link for a page the brain does not list at a file path', () => {
  onTestFinished(showSoleDocument('notes', storedDocumentPath('notes.md')));
  renderFor('drafts/unlisted');
  expect(screen.queryByRole('link', { name: 'Open in Desktop' })).toBeNull();
});
