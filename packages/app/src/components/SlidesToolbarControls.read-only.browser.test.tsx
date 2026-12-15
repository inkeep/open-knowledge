import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { SlidePreviewCopy } from '@inkeep/openknowledge-core/slides-preview';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SlidesToolbarControls } from './SlidesToolbarControls';

const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const documents: Y.Doc[] = [];

afterEach(() => {
  cleanup();
  setBrainRuntime(false);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  for (const document of documents.splice(0)) document.destroy();
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
});

async function presentedCopy(role: 'viewer' | 'editor'): Promise<SlidePreviewCopy> {
  setBrainRuntime(true);
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  const openCloud = vi.fn(async (_documentId: string, _copy: SlidePreviewCopy) => ({
    kind: 'open' as const,
    ok: true as const,
  }));
  const brainId = parseCloudBrainId(BRAIN_ID);
  const server = parseCloudServer('https://cloud.example');
  if (brainId === undefined || server === undefined) throw new Error('a fixture value was refused');
  enterBrain({
    brain: { host: 'cloud', account: { server, accountId: 'ada' }, workspaceId: 'w-1', brainId },
    name: 'Cloud brain',
  });
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    windowKind: 'main',
    config: {},
    platform: 'darwin',
    slides: {
      openCloud,
    },
  };
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'deck');
  documents.push(document);
  document.getText('source').insert(0, '---\nslides: true\n---\n# Deck\n');
  const provider = { document, on: () => {}, off: () => {} } as unknown as HocuspocusProvider;
  renderWithI18n(
    <TooltipProvider>
      <SlidesToolbarControls provider={provider} />
    </TooltipProvider>,
  );
  await userEvent.click(await screen.findByTestId('slides-toolbar-action'));
  await waitFor(() => expect(openCloud).toHaveBeenCalledTimes(1));
  return openCloud.mock.calls[0][1];
}

describe('the copy a desktop deck presentation shows when its preview fails', () => {
  test('tells a Brain Viewer only that the preview is unavailable', async () => {
    expect((await presentedCopy('viewer')).unavailable).toBe('Preview unavailable.');
  });

  test('tells a Brain Editor that source editing still works', async () => {
    expect((await presentedCopy('editor')).unavailable).toBe(
      'Preview unavailable. Source editing still works.',
    );
  });
});
