import { act, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { hashFromAssetPath } from '@/lib/doc-hash';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { WikiLinkPropPanel } from './WikiLinkPropPanel';

const TARGET = 'guides/install';

vi.mock('../../components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => pageListDouble(),
}));

vi.mock('../link-preview/use-internal-doc-preview.ts', () => ({
  useInternalDocPreview: () => null,
}));

vi.mock('../../components/InteractionPropPanel', () => ({
  InteractionPropPanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

afterEach(() => {
  act(() => setBrainOpenState(BRAIN_OPEN));
  vi.restoreAllMocks();
});

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

function tooltip() {
  return document.querySelector('[data-slot="tooltip-content"]');
}

function mountPanel(onClose: () => void = () => {}) {
  const node = { attrs: { target: TARGET, alias: 'Install guide', anchor: 'cli' }, nodeSize: 1 };
  const dispatched: unknown[] = [];
  const editor = {
    state: {
      doc: { nodeAt: () => node },
      tr: { delete: (from: number, to: number) => ({ deleted: [from, to] }) },
    },
    view: {
      dom: document.createElement('div'),
      dispatch: (transaction: unknown) => dispatched.push(transaction),
    },
  } as unknown as Editor;
  renderWithI18n(
    <TooltipProvider>
      <WikiLinkPropPanel
        editor={editor}
        nodeId="wiki-link-under-test"
        getPos={() => 1}
        onClose={onClose}
        onNavigate={() => true}
      />
    </TooltipProvider>,
  );
  return dispatched;
}

describe('WikiLinkPropPanel copy control', () => {
  test('copying the link confirms "Copied" at the control and writes the wiki link', async () => {
    const write = clipboardAccepts();
    mountPanel();
    const button = screen.getByRole('button', { name: 'Copy link' });

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));
    expect(write).toHaveBeenCalledWith('[[guides/install#cli|Install guide]]');
    expect(screen.getByRole('button', { name: 'Copy link' })).toBe(button);
  });

  test('a refused copy says "Couldn\'t copy" at the control', async () => {
    clipboardRefuses();
    mountPanel();
    const button = screen.getByRole('button', { name: 'Copy link' });

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent("Couldn't copy"));
    expect(screen.getByRole('status').textContent).toBe("Couldn't copy");
    await vi.waitFor(() => expect(tooltip()).toHaveTextContent("Couldn't copy"));
  });
});

describe.each([
  [
    'while the project finishes opening',
    { phase: 'checking', done: 1, total: 10 },
    'Finishing opening. You can edit in a few seconds.',
  ],
  [
    'after the project failed to finish opening',
    {
      phase: 'failed',
      failures: [{ file: 'guides/index.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    },
    "This brain couldn't finish opening, so editing is off.",
  ],
] as const satisfies ReadonlyArray<readonly [string, BrainOpenState, string]>)(
  'WikiLinkPropPanel %s',
  (_name, state, reason) => {
    test('holds Create page, Edit and Remove with the reason, then removes the link at the open', async () => {
      act(() => setBrainOpenState(state));
      const onClose = vi.fn();
      const dispatched = mountPanel(onClose);

      expect(screen.getByText(reason)).toBeTruthy();
      for (const name of ['Create page', 'Edit', 'Remove']) {
        const control = screen.getByRole('button', { name });
        expect(control.getAttribute('aria-disabled')).toBe('true');
        expect(control).toHaveAccessibleDescription(reason);
        await userEvent.click(control, { force: true });
      }
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(dispatched).toEqual([]);
      expect(onClose).not.toHaveBeenCalled();

      act(() => setBrainOpenState(BRAIN_OPEN));
      const remove = screen.getByRole('button', { name: 'Remove' });
      await waitFor(() => expect(remove.getAttribute('aria-disabled')).toBeNull());
      expect(screen.queryByText(reason)).toBeNull();
      await userEvent.click(remove);
      expect(dispatched).toEqual([{ deleted: [1, 2] }]);
      expect(onClose).toHaveBeenCalledOnce();
    });
  },
);

describe('WikiLinkPropPanel link name for a wiki link to an attachment', () => {
  function mountAttachmentPanel(onNavigate: (newTab: boolean) => boolean = () => false) {
    const node = { attrs: { target: 'photo.jpg', alias: null, anchor: null }, nodeSize: 1 };
    const editor = {
      state: { doc: { nodeAt: () => node } },
      view: { dom: document.createElement('div'), dispatch: () => {} },
    } as unknown as Editor;
    renderWithI18n(
      <TooltipProvider>
        <WikiLinkPropPanel
          editor={editor}
          nodeId="wiki-link-under-test"
          getPos={() => 1}
          onClose={() => {}}
          onNavigate={onNavigate}
        />
      </TooltipProvider>,
    );
    return document.querySelector<HTMLElement>('[data-slot="wiki-link-prop-panel-text"]');
  }

  afterEach(() => {
    setBrowserSingleFileSession(false);
    Reflect.deleteProperty(window, 'okDesktop');
    window.location.hash = '';
  });

  test('in a browser single-file session, clicking the link name leaves the page where it is', async () => {
    setBrowserSingleFileSession(true);
    window.location.hash = '#/trip-notes';
    const onNavigate = vi.fn(() => false);
    const name = mountAttachmentPanel(onNavigate);
    expect(name?.textContent).toBe('photo.jpg');

    await userEvent.click(name as HTMLElement);

    expect(window.location.hash).toBe('#/trip-notes');
    expect(screen.queryByRole('link', { name: 'photo.jpg' })).toBeNull();
  });

  test('in a desktop single-file window, clicking the link name hands the click to the link and leaves the page where it is', async () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { windowKind: 'lone-file', config: {} },
    });
    window.location.hash = '#/trip-notes';
    const onNavigate = vi.fn(() => true);
    mountAttachmentPanel(onNavigate);

    await userEvent.click(screen.getByRole('link', { name: 'photo.jpg' }));

    expect(onNavigate).toHaveBeenCalledWith(false, false, false);
    expect(window.location.hash).toBe('#/trip-notes');
  });

  test('in a brain window, the link name links to the attachment in the app', () => {
    mountAttachmentPanel();

    expect(screen.getByRole('link', { name: 'photo.jpg' }).getAttribute('href')).toBe(
      hashFromAssetPath('photo.jpg'),
    );
  });
});
