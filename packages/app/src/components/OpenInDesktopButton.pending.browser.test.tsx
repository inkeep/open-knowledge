import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OpenInDesktopButton } from './OpenInDesktopButton';

const BRAIN_ID = '11111111-2222-3333-4444-555555555555';

vi.mock('@/lib/cloud-desktop-handoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-desktop-handoff')>()),
  cloudDesktopHandoffUrl: () =>
    'openknowledge://open?brain=https%3A%2F%2Fapp.openknowledge.com%2Fbrains%2F11111111-2222-3333-4444-555555555555&path=notes.md',
}));

afterEach(() => {
  cleanup();
  presentPendingBrain(null);
  setBrowserBrainId(null);
});

test('is not offered while the brain is being set up, since the writing lives only in this browser, and comes back once it is ready', () => {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  onTestFinished(() => meta.remove());
  setBrowserBrainId(BRAIN_ID);
  renderWithI18n(
    <TooltipProvider>
      <OpenInDesktopButton doc="notes" />
    </TooltipProvider>,
  );
  expect(screen.getByRole('link', { name: 'Open in Desktop' })).toBeTruthy();

  act(() => presentPendingBrain(BRAIN_ID));
  expect(screen.queryByRole('link', { name: 'Open in Desktop' })).toBeNull();

  act(() => presentPendingBrain(null));
  expect(screen.getByRole('link', { name: 'Open in Desktop' })).toBeTruthy();
});
