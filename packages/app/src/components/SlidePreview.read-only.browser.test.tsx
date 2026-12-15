import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { markReadOnlyDocumentProvider } from '@/editor/read-only-document';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { createSlidevSettingFixture } from '@/settings/root/slidev-setting.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SlidePreview } from './SlidePreview';

const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const disposers: (() => void)[] = [];

beforeEach(() => {
  vi.stubGlobal('okDesktop', {
    slides: {
      preview: vi.fn(async (body: { operation: string }) =>
        body.operation === 'release'
          ? { ok: true, kind: 'released' }
          : { ok: false, retryable: false, diagnostic: { code: 'runtime' } },
      ),
    },
  });
});

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

async function openDeckPreview(state: 'file view' | 'Project Viewer' | 'Project Editor') {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'deck');
  const provider = {
    document,
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
  if (state === 'file view') markReadOnlyDocumentProvider(provider);
  else {
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor(state === 'Project Viewer' ? 'viewer' : 'editor'));
  }
  const { Wrapper } = await createSlidevSettingFixture(true);
  disposers.push(() => document.destroy());
  renderWithI18n(
    <Wrapper>
      <SlidePreview provider={provider} visible />
    </Wrapper>,
  );
}

describe.each(['file view', 'Project Viewer'] as const)(
  'a deck preview that fails in the %s',
  (state) => {
    test('does not say source editing still works', async () => {
      await openDeckPreview(state);
      expect(await screen.findByText('Preview unavailable.')).toBeTruthy();
      expect(screen.queryByText(/Source editing still works/)).toBeNull();
    });
  },
);

test('a deck preview that fails for a Brain Editor says source editing still works', async () => {
  await openDeckPreview('Project Editor');
  expect(await screen.findByText('Preview unavailable. Source editing still works.')).toBeTruthy();
});
