import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { switchBrainScope } from '@/lib/brain-scope';
import type { OkSlidesOpenResult } from '@/lib/desktop-bridge-types';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SlidesToolbarController } from './SlidesToolbarControls';

const document = new Y.Doc();
document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'deck');
document.getText('source').insert(0, '---\nslides: true\n---\n# Deck\n');
const provider = { document, on: () => {}, off: () => {} } as unknown as HocuspocusProvider;

afterEach(() => {
  cleanup();
  document.destroy();
  switchBrainScope({ brainPath: null });
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
});

function Layout({ compact }: { compact: boolean }) {
  return (
    <SlidesToolbarController provider={provider}>
      {({ renderControls }) =>
        compact ? (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button>Actions</Button>} />
            <DropdownMenuContent>{renderControls(true)}</DropdownMenuContent>
          </DropdownMenu>
        ) : (
          renderControls(false)
        )
      }
    </SlidesToolbarController>
  );
}

test('changing layout preserves the pending launch guard', async () => {
  const pending = Promise.withResolvers<OkSlidesOpenResult>();
  const openCloud = vi.fn(() => pending.promise);
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:52011',
    name: 'proj',
    folder: '/proj',
  });
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    windowKind: 'main',
    config: {},
    platform: 'darwin',
    slides: { openCloud },
  };
  const view = renderWithI18n(<Layout compact={false} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Open in Slidev' }));
  expect(openCloud).toHaveBeenCalledTimes(1);
  view.rerender(<Layout compact />);
  await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
  const compactAction = await screen.findByRole('menuitem', { name: 'Open in Slidev' });
  expect(compactAction).toHaveAttribute('aria-busy', 'true');
  await userEvent.click(compactAction);
  expect(openCloud).toHaveBeenCalledTimes(1);
  view.rerender(<Layout compact={false} />);
  const inlineAction = await screen.findByRole('button', { name: 'Open in Slidev' });
  expect(inlineAction).toHaveAttribute('aria-busy', 'true');
  await act(async () => pending.resolve({ kind: 'open', ok: true }));
  await waitFor(() => expect(inlineAction).toHaveAttribute('aria-busy', 'false'));
  await userEvent.click(inlineAction);
  expect(openCloud).toHaveBeenCalledTimes(2);
});
