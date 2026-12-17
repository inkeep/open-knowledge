import { isMarkdownDocFile } from '@inkeep/openknowledge-core';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { Suspense, useEffect, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  __consumeRenameSnapshot,
  __resetRenameSnapshotStore,
  captureRenameSnapshots,
  clearRenameSnapshot,
  peekRenameSnapshot,
  type RenameSnapshot,
  storeRenameSnapshot,
} from '@/editor/editor-cache';
import { toast } from '@/lib/toast';
import { expectVisualClassTokens } from '@/test-utils/visual-contract';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { WarmContentFallback } from './WarmContentFallback';

function WarmFallbackHost({ documentPath }: { documentPath: string }) {
  const [warmSnapshot] = useState(() => peekRenameSnapshot(documentPath));
  const warmHtml = isMarkdownDocFile(documentPath) ? (warmSnapshot?.html ?? null) : null;

  useLayoutEffect(() => {
    if (!warmSnapshot || warmSnapshot.scrollTop <= 0) return;
    const scrollEl = document.querySelector<HTMLDivElement>(
      '[data-testid="editor-scroll-container"]',
    );
    if (!scrollEl) return;
    scrollEl.scrollTop = warmSnapshot.scrollTop;
  }, [warmSnapshot]);

  useEffect(() => {
    clearRenameSnapshot(documentPath);
  }, [documentPath]);

  if (!warmHtml) return <div data-testid="cold-skeleton" />;
  return <WarmContentFallback html={warmHtml} isActive />;
}

const baseSnap = (html: string): RenameSnapshot => ({ html, scrollTop: 0, selection: null });

describe('doc-class gating (mirrors ActivityEntry isDualEditor)', () => {
  test('a snapshot stored under a non-markdown documentPath renders the cold skeleton', () => {
    storeRenameSnapshot('board.excalidraw', baseSnap('<p>stale markdown</p>'));
    render(<WarmFallbackHost documentPath="board.excalidraw" />);
    expect(screen.getByTestId('cold-skeleton')).not.toBeNull();
    expect(screen.queryByText('stale markdown')).toBeNull();
  });
});

describe('WarmContentFallback DOM geometry', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetRenameSnapshotStore();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    __resetRenameSnapshotStore();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  test('outer div carries tiptap-editor, h-full, and pointer-events-none', () => {
    const { container } = render(<WarmContentFallback html="<p>hello</p>" isActive />);
    const outer = container.firstElementChild as HTMLElement;
    expect(outer.tagName).toBe('DIV');
    expectVisualClassTokens(outer.className, ['tiptap-editor', 'h-full', 'pointer-events-none']);
    expect(outer.getAttribute('aria-hidden')).toBeNull();
  });

  test('inner div carries tiptap, ProseMirror, and tiptap-editor-portal-content', () => {
    const { container } = render(<WarmContentFallback html="<p>hello</p>" isActive />);
    const inner = container.querySelector('.ProseMirror') as HTMLElement;
    expect(inner.tagName).toBe('DIV');
    expectVisualClassTokens(inner.className, [
      'tiptap',
      'ProseMirror',
      'tiptap-editor-portal-content',
    ]);
  });

  test('inner div renders provided html as child content', () => {
    const { container } = render(<WarmContentFallback html="<p>warm content</p>" isActive />);
    const inner = container.querySelector('.ProseMirror') as HTMLElement;
    expect(inner.innerHTML).toBe('<p>warm content</p>');
  });

  test('the live region exists empty before its loading text is inserted', () => {
    let statusDuringLayout: string | null = null;
    function ParentCommitProbe() {
      useLayoutEffect(() => {
        statusDuringLayout = document.querySelector('[role="status"]')?.textContent ?? null;
      }, []);
      return <WarmContentFallback html="<p>hello</p>" isActive />;
    }
    render(<ParentCommitProbe />);
    expect(statusDuringLayout).toBe('');
    expect(screen.getByRole('status').textContent).toBe('Loading document');
  });

  test('copied content stays hidden while the busy status remains visible to assistive technology', () => {
    const { container } = render(<WarmContentFallback html="<p>hello</p>" isActive />);
    expect(
      container.querySelector('.ProseMirror')?.parentElement?.getAttribute('aria-hidden'),
    ).toBe('true');
    const badge = screen.getByTestId('warm-content-loading-badge');
    expect(badge).not.toBeNull();
    expect(badge.textContent).toBe('Loading document');
    expect(badge.closest('[aria-busy="true"]')).not.toBeNull();
    const status = screen.getByRole('status');
    expect(status.closest('[aria-busy="true"]')).toBeNull();
    expect(status.getAttribute('aria-busy')).toBeNull();
    expect(status.textContent).toBe('Loading document');
  });
});

describe('WarmContentFallback refused-input notice', () => {
  beforeEach(() => {
    toast.clearAll();
  });

  afterEach(() => {
    toast.clearAll();
    cleanup();
    vi.useRealTimers();
  });

  test.each([
    ['printable key', () => fireEvent.keyDown(document.body, { key: 'x' })],
    ['paste', () => fireEvent.paste(document.body)],
    ['composition', () => fireEvent.compositionStart(document.body)],
    [
      'beforeinput',
      () =>
        fireEvent(
          document.body,
          new InputEvent('beforeinput', {
            bubbles: true,
            data: 'x',
            inputType: 'insertText',
          }),
        ),
    ],
  ])('%s produces the explicit notice', async (_name, attempt) => {
    render(
      <>
        <BaseToaster />
        <WarmContentFallback html="<p>hello</p>" isActive />
      </>,
    );
    attempt();
    expect(
      await screen.findByText(
        "Some typing wasn't entered because the document was still loading. Check your document and try again.",
      ),
    ).toBeTruthy();
  });

  test('warns during the parent layout effect after fallback commit', async () => {
    function ParentCommitProbe() {
      useLayoutEffect(() => {
        fireEvent.keyDown(document.body, { key: 'x' });
      }, []);
      return <WarmContentFallback html="<p>hello</p>" isActive />;
    }
    render(<BaseToaster />);
    render(<ParentCommitProbe />);
    expect(
      await screen.findByText(
        "Some typing wasn't entered because the document was still loading. Check your document and try again.",
      ),
    ).toBeTruthy();
  });

  test('a visibility commit removes the listener before a parent layout event', async () => {
    function ParentCommitProbe({ active }: { active: boolean }) {
      useLayoutEffect(() => {
        if (!active) fireEvent.keyDown(document.body, { key: 'x' });
      }, [active]);
      return <WarmContentFallback html="<p>hello</p>" isActive={active} />;
    }
    const { rerender } = render(
      <>
        <BaseToaster />
        <ParentCommitProbe active />
      </>,
    );
    rerender(
      <>
        <BaseToaster />
        <ParentCommitProbe active={false} />
      </>,
    );
    expect(
      screen.queryByText(
        "Some typing wasn't entered because the document was still loading. Check your document and try again.",
      ),
    ).toBeNull();
  });

  test.each([
    [
      'AltGraph',
      {
        key: '€',
        ctrlKey: true,
        altKey: true,
        getModifierState: (key: string) => key === 'AltGraph',
      },
    ],
    ['Option', { key: 'é', altKey: true }],
  ])('warns for a %s printable character', async (kind, keyboard) => {
    const platform = vi
      .spyOn(navigator, 'platform', 'get')
      .mockReturnValue(kind === 'Option' ? 'MacIntel' : 'Win32');
    try {
      render(
        <>
          <BaseToaster />
          <WarmContentFallback html="<p>hello</p>" isActive />
        </>,
      );
      if (kind === 'AltGraph') {
        const event = new KeyboardEvent('keydown', {
          key: '€',
          ctrlKey: true,
          altKey: true,
          bubbles: true,
        });
        Object.defineProperty(event, 'getModifierState', {
          value: (modifier: string) => modifier === 'AltGraph',
        });
        fireEvent(document.body, event);
      } else {
        fireEvent.keyDown(document.body, keyboard);
      }
      expect(
        await screen.findByText(
          "Some typing wasn't entered because the document was still loading. Check your document and try again.",
        ),
      ).toBeTruthy();
    } finally {
      platform.mockRestore();
    }
  });

  test('an unfocused visible fallback leaves its one-shot available for later focus', async () => {
    const { rerender } = render(
      <>
        <BaseToaster />
        <WarmContentFallback html="<p>hello</p>" isActive={false} />
      </>,
    );
    fireEvent.keyDown(document.body, { key: 'x' });
    expect(screen.queryByText(/Some typing wasn't entered/)).toBeNull();
    rerender(
      <>
        <BaseToaster />
        <WarmContentFallback html="<p>hello</p>" isActive />
      </>,
    );
    fireEvent.keyDown(document.body, { key: 'y' });
    expect(await screen.findByText(/Some typing wasn't entered/)).toBeTruthy();
  });

  test('control activation leaves the warning available for a body editing key', async () => {
    render(
      <>
        <BaseToaster />
        <WarmContentFallback html="<p>hello</p>" isActive />
      </>,
    );
    const button = document.createElement('button');
    const link = document.createElement('a');
    link.href = '/other';
    const ariaButton = document.createElement('div');
    ariaButton.setAttribute('role', 'button');
    document.body.append(button, link, ariaButton);
    try {
      fireEvent.keyDown(button, { key: 'Enter' });
      fireEvent.keyDown(button, { key: ' ' });
      fireEvent.keyDown(link, { key: 'Enter' });
      fireEvent.keyDown(ariaButton, { key: ' ' });
      expect(screen.queryByText(/Some typing wasn't entered/)).toBeNull();
      fireEvent.keyDown(document.body, { key: 'x' });
      expect(await screen.findByText(/Some typing wasn't entered/)).toBeTruthy();
    } finally {
      button.remove();
      link.remove();
      ariaButton.remove();
    }
  });

  test('ignores shortcuts, navigation, inactive fallbacks, and editable controls', () => {
    const { rerender } = render(
      <>
        <BaseToaster />
        <WarmContentFallback html="<p>hello</p>" isActive={false} />
      </>,
    );
    fireEvent.keyDown(document.body, { key: 'x' });

    rerender(
      <>
        <BaseToaster />
        <WarmContentFallback html="<p>hello</p>" isActive />
      </>,
    );
    fireEvent.keyDown(document.body, { key: 's', metaKey: true });
    fireEvent.keyDown(document.body, { key: 's', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'x', altKey: true });
    fireEvent.keyDown(document.body, { key: 'ArrowLeft', altKey: true });
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);
    fireEvent.keyDown(textarea, { key: 'x' });
    textarea.remove();

    expect(
      screen.queryByText(
        "Some typing wasn't entered because the document was still loading. Check your document and try again.",
      ),
    ).toBeNull();
  });
});

describe('rename-snapshot store → warm-fallback selection contract', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetRenameSnapshotStore();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    __resetRenameSnapshotStore();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  test('when snapshot exists, host renders warm content (not cold skeleton)', () => {
    storeRenameSnapshot('notes/foo.md', baseSnap('<p>warmed content</p>'));
    render(
      <Suspense fallback={<div data-testid="suspense-fallback" />}>
        <WarmFallbackHost documentPath="notes/foo.md" />
      </Suspense>,
    );
    expect(document.querySelector('.tiptap-editor')).toBeTruthy();
    expect(screen.queryByTestId('cold-skeleton')).toBeNull();
  });

  test('when no snapshot, host renders cold skeleton', () => {
    render(
      <Suspense fallback={<div data-testid="suspense-fallback" />}>
        <WarmFallbackHost documentPath="notes/bar.md" />
      </Suspense>,
    );
    expect(screen.getByTestId('cold-skeleton')).toBeTruthy();
    expect(document.querySelector('.tiptap-editor')).toBeNull();
  });

  test('consume is one-shot: second render for same documentPath sees no snapshot', () => {
    storeRenameSnapshot('notes/baz.md', baseSnap('<p>once only</p>'));

    const { unmount } = render(<WarmFallbackHost documentPath="notes/baz.md" />);
    expect(document.querySelector('.tiptap-editor')).toBeTruthy();
    unmount();
    cleanup();

    render(
      <Suspense fallback={null}>
        <WarmFallbackHost documentPath="notes/baz.md" />
      </Suspense>,
    );
    expect(screen.getByTestId('cold-skeleton')).toBeTruthy();
    expect(document.querySelector('.tiptap-editor')).toBeNull();
  });

  test('snapshot for different documentPath does not bleed across', () => {
    storeRenameSnapshot('notes/other.md', baseSnap('<p>other</p>'));
    render(<WarmFallbackHost documentPath="notes/mine.md" />);
    expect(screen.getByTestId('cold-skeleton')).toBeTruthy();
    expect(__consumeRenameSnapshot('notes/other.md')?.html).toBe('<p>other</p>');
  });
});

describe('warm-fallback scroll restoration', () => {
  let scrollContainer: HTMLDivElement;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetRenameSnapshotStore();
    scrollContainer = document.createElement('div');
    scrollContainer.setAttribute('data-testid', 'editor-scroll-container');
    scrollContainer.style.height = '500px';
    scrollContainer.style.overflowY = 'auto';
    const inner = document.createElement('div');
    inner.style.height = '5000px';
    scrollContainer.appendChild(inner);
    document.body.appendChild(scrollContainer);

    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    scrollContainer.remove();
    __resetRenameSnapshotStore();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  test('applies scrollTop to the scroll container on mount', () => {
    storeRenameSnapshot('notes/scrolled.md', {
      html: '<p>scrolled content</p>',
      scrollTop: 500,
      selection: null,
    });
    render(<WarmFallbackHost documentPath="notes/scrolled.md" />);
    expect(scrollContainer.scrollTop).toBe(500);
  });

  test('skips scroll application when scrollTop <= 0', () => {
    scrollContainer.scrollTop = 0;
    storeRenameSnapshot('notes/at-top.md', {
      html: '<p>at top</p>',
      scrollTop: 0,
      selection: null,
    });
    render(<WarmFallbackHost documentPath="notes/at-top.md" />);
    expect(scrollContainer.scrollTop).toBe(0);
  });

  test('leaves scroll container untouched when no snapshot exists', () => {
    scrollContainer.scrollTop = 123;
    render(<WarmFallbackHost documentPath="notes/never-stored.md" />);
    expect(scrollContainer.scrollTop).toBe(123);
  });
});

describe('captureRenameSnapshots — scrollTop capture (DOM)', () => {
  let scrollContainer: HTMLDivElement;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetRenameSnapshotStore();
    scrollContainer = document.createElement('div');
    scrollContainer.setAttribute('data-testid', 'editor-scroll-container');
    scrollContainer.style.height = '500px';
    scrollContainer.style.overflowY = 'auto';
    const inner = document.createElement('div');
    inner.style.height = '5000px';
    scrollContainer.appendChild(inner);
    document.body.appendChild(scrollContainer);
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    scrollContainer.remove();
    __resetRenameSnapshotStore();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  test('captures scrollTop from [data-testid="editor-scroll-container"]', () => {
    scrollContainer.scrollTop = 333;
    storeRenameSnapshot('notes/scrolled.md', {
      html: '<p>x</p>',
      scrollTop: scrollContainer.scrollTop,
      selection: null,
    });
    const consumed = __consumeRenameSnapshot('notes/scrolled.md');
    expect(consumed?.scrollTop).toBe(333);
  });

  test('captureRenameSnapshots with empty rename list is a no-op', () => {
    scrollContainer.scrollTop = 100;
    expect(() => captureRenameSnapshots([])).not.toThrow();
    expect(__consumeRenameSnapshot('whatever')).toBeNull();
  });
});
