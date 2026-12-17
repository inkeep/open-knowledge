import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { InternalLinkPropPanel } from './InternalLinkPropPanel';

const HREF = 'https://example.com/specs/launch-plan';
const link = vi.hoisted(() => ({ href: '' }));

vi.mock('../../components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => pageListDouble(),
}));

vi.mock('./mark-interaction-bridge', () => ({
  getCurrentMarkInfo: () => ({
    id: 'm1',
    markType: 'link',
    attrs: { href: link.href },
    from: 0,
    to: 11,
  }),
}));

vi.mock('./use-headings', () => ({
  useHeadings: () => [],
}));

vi.mock('../../components/InteractionPropPanel', () => ({
  InteractionPropPanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

afterEach(() => {
  act(() => setBrainOpenState(BRAIN_OPEN));
  link.href = HREF;
  vi.restoreAllMocks();
});
link.href = HREF;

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

function recordingChain(calls: string[]): unknown {
  const chain: unknown = new Proxy(
    {},
    {
      get: (_target, name) => () => {
        calls.push(String(name));
        return chain;
      },
    },
  );
  return chain;
}

function mountPanel(onClose: () => void = () => {}) {
  const calls: string[] = [];
  const editor = {
    state: { doc: { textBetween: () => 'launch plan' } },
    chain: () => recordingChain(calls),
    view: { dom: document.createElement('div') },
    extensionManager: { extensions: [] },
  } as unknown as Editor;
  renderWithI18n(
    <TooltipProvider>
      <InternalLinkPropPanel
        editor={editor}
        nodeId="m1"
        sourceDocumentPath="notes/source"
        onClose={onClose}
        onNavigate={() => false}
      />
    </TooltipProvider>,
  );
  return calls;
}

describe("InternalLinkPropPanel's outside-link row", () => {
  test('a middle click on a mail link hands its address to the desktop bridge', () => {
    link.href = 'mailto:team@example.com';
    mountPanel();
    const opened: string[] = [];
    vi.stubGlobal('okDesktop', {
      shell: {
        openExternal: async (url: string) => {
          opened.push(url);
        },
      },
    });
    try {
      const row = screen.getByRole('link');
      expect(
        fireEvent(row, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })),
      ).toBe(false);
      expect(opened).toEqual(['mailto:team@example.com']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("InternalLinkPropPanel's file: link row", () => {
  const REPORT = 'file:///Users/ana/Documents/report.pdf';

  function showLocalBrain(): void {
    enterBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('22222222-2222-4222-8222-222222222222') ??
          expect.unreachable('a brain ID'),
      },
      server: location.origin,
    });
  }

  test('in the desktop app the row is a link that hands a click to the editor', async () => {
    link.href = REPORT;
    vi.stubGlobal('okDesktop', { shell: { openFileLink: async () => 'opened' } });
    showLocalBrain();
    try {
      const navigations: boolean[] = [];
      renderWithI18n(
        <TooltipProvider>
          <InternalLinkPropPanel
            editor={
              {
                state: { doc: { textBetween: () => 'report' } },
                view: { dom: document.createElement('div') },
                extensionManager: { extensions: [] },
              } as unknown as Editor
            }
            nodeId="m1"
            sourceDocumentPath="notes/source"
            onClose={() => {}}
            onNavigate={(newTab) => {
              navigations.push(newTab);
              return true;
            }}
          />
        </TooltipProvider>,
      );

      await userEvent.click(screen.getByRole('link'));

      expect(navigations).toEqual([false]);
    } finally {
      vi.unstubAllGlobals();
      switchBrainScope({ brainPath: null });
    }
  });

  test('in an editor that does not open file: links, such as a skill view, the row is not a link', () => {
    link.href = REPORT;
    vi.stubGlobal('okDesktop', { shell: { openFileLink: async () => 'opened' } });
    showLocalBrain();
    try {
      renderWithI18n(
        <TooltipProvider>
          <InternalLinkPropPanel
            editor={
              {
                state: { doc: { textBetween: () => 'report' } },
                view: { dom: document.createElement('div') },
                extensionManager: {
                  extensions: [{ name: 'link', options: { opensFileUrlLinks: false } }],
                },
              } as unknown as Editor
            }
            nodeId="m1"
            sourceDocumentPath="notes/source"
            onClose={() => {}}
            onNavigate={() => true}
          />
        </TooltipProvider>,
      );

      expect(screen.getByText(REPORT)).toBeVisible();
      expect(screen.queryByRole('link')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      switchBrainScope({ brainPath: null });
    }
  });

  test('in a desktop brain window a middle click on the row hands it to the editor as well', () => {
    link.href = REPORT;
    vi.stubGlobal('okDesktop', { shell: { openFileLink: async () => 'opened' } });
    showLocalBrain();
    try {
      const navigations: boolean[] = [];
      renderWithI18n(
        <TooltipProvider>
          <InternalLinkPropPanel
            editor={
              {
                state: { doc: { textBetween: () => 'report' } },
                view: { dom: document.createElement('div') },
                extensionManager: { extensions: [] },
              } as unknown as Editor
            }
            nodeId="m1"
            sourceDocumentPath="notes/source"
            onClose={() => {}}
            onNavigate={(newTab) => {
              navigations.push(newTab);
              return true;
            }}
          />
        </TooltipProvider>,
      );

      const row = screen.getByRole('link');
      expect(
        fireEvent(row, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })),
      ).toBe(false);
      expect(navigations).toEqual([true]);
    } finally {
      vi.unstubAllGlobals();
      switchBrainScope({ brainPath: null });
    }
  });

  test('in the browser the row is not a link', () => {
    link.href = REPORT;
    mountPanel();
    expect(screen.getByText(REPORT)).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('InternalLinkPropPanel copy control', () => {
  test('copying the link confirms "Copied" at the control and writes the href', async () => {
    const write = clipboardAccepts();
    mountPanel();
    const button = screen.getByRole('button', { name: 'Copy link' });

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));
    expect(write).toHaveBeenCalledWith(HREF);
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
      failures: [{ file: 'notes/source.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    },
    "This brain couldn't finish opening, so editing is off.",
  ],
] as const satisfies ReadonlyArray<readonly [string, BrainOpenState, string]>)(
  'InternalLinkPropPanel %s',
  (_name, state, reason) => {
    test('holds Create page, Edit and Remove with the reason, then removes the link at the open', async () => {
      link.href = './launch-plan.md';
      act(() => setBrainOpenState(state));
      const onClose = vi.fn();
      const calls = mountPanel(onClose);

      expect(screen.getByText(reason)).toBeTruthy();
      for (const name of ['Create page', 'Edit', 'Remove']) {
        const control = screen.getByRole('button', { name });
        expect(control.getAttribute('aria-disabled')).toBe('true');
        expect(control).toHaveAccessibleDescription(reason);
        await userEvent.click(control, { force: true });
      }
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(calls).toEqual([]);
      expect(onClose).not.toHaveBeenCalled();

      act(() => setBrainOpenState(BRAIN_OPEN));
      const remove = screen.getByRole('button', { name: 'Remove' });
      await waitFor(() => expect(remove.getAttribute('aria-disabled')).toBeNull());
      expect(screen.queryByText(reason)).toBeNull();
      await userEvent.click(remove);
      expect(calls).toContain('unsetLink');
      expect(onClose).toHaveBeenCalledOnce();
    });
  },
);

describe('InternalLinkPropPanel link name in a browser single-file session', () => {
  afterEach(() => {
    setBrowserSingleFileSession(false);
    window.location.hash = '';
  });

  test.each(['packing-list.md', 'photo.jpg', '../budget.md'])(
    'clicking the link name of %s leaves the page where it is',
    async (href) => {
      setBrowserSingleFileSession(true);
      window.location.hash = '#/notes/source';
      link.href = href;
      mountPanel();
      const name = document.querySelector<HTMLElement>(
        '[data-slot="internal-link-prop-panel-text"]',
      );
      expect(name?.textContent).not.toBe('');

      await userEvent.click(name as HTMLElement);

      expect(window.location.hash).toBe('#/notes/source');
      expect(name?.closest('a')).toBeNull();
    },
  );
});
