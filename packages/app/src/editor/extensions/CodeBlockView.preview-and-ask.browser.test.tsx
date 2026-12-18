import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import type { NodeViewProps } from '@tiptap/core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { subscribeStartComment } from '@/comments/thread-bus';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { paneVisibilityStore } from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { CodeBlockView } from './CodeBlockView';

function makeEditor(): NodeViewProps['editor'] {
  return {
    isEditable: true,
    isDestroyed: false,
    state: {
      doc: { nodeAt: () => ({ nodeSize: 10 }) },
      selection: { from: 0, to: 0 },
    },
    on: () => {},
    off: () => {},
  } as unknown as NodeViewProps['editor'];
}

function makeProps(textContent = '<div id="probe">hello</div>', meta = 'preview'): NodeViewProps {
  return {
    editor: makeEditor(),
    node: {
      attrs: { language: 'html', meta },
      textContent,
    },
    getPos: () => 0,
    selected: false,
    updateAttributes: () => {},
  } as unknown as NodeViewProps;
}

function renderPostedPreviewDocument(content?: string): string {
  const { container } = renderWithI18n(<CodeBlockView {...makeProps(content)} />);
  const iframe = container.querySelector('iframe');
  if (!iframe?.contentWindow) throw new Error('Expected a rendered preview iframe');
  expect(iframe.getAttribute('src')).toMatch(/assets\/preview-frame\.html$/);
  expect(iframe.hasAttribute('srcdoc')).toBe(false);
  const postMessage = vi.fn<(message: unknown, targetOrigin: string) => void>();
  Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: { postMessage } });
  fireEvent.load(iframe);
  const posted = postMessage.mock.calls[0]?.[0] as { okPreviewDocument?: unknown } | undefined;
  expect(typeof posted?.okPreviewDocument).toBe('string');
  return posted?.okPreviewDocument as string;
}

describe('HTML preview links', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function preview(href: string) {
    const messages: unknown[] = [];
    const onMessage = (e: MessageEvent) => {
      if (e.source === frame.contentWindow) messages.push(e.data);
    };
    const html = `<a style="display:grid;place-items:center;height:130px" href="${href}"><span>Read the guide</span></a>
      <div style="height:1000px"></div><div id="end">End</div>
      <script>
        addEventListener('scroll', () => parent.postMessage('scrolled', '*'));
        document.addEventListener('click', e => parent.postMessage(e.defaultPrevented, '*'));
        parent.postMessage('ready', '*');
      </script>`;
    const view = renderWithI18n(
      <div className="ProseMirror" style={{ width: 550, maxWidth: '100%' }}>
        <CodeBlockView {...makeProps(html, 'preview h=160px')} />
      </div>,
    );
    const frame = view.container.querySelector('iframe');
    if (!frame) throw new Error('Expected preview');
    window.addEventListener('message', onMessage);
    try {
      await expect.poll(() => messages, { timeout: 5_000 }).toContain('ready');
      await userEvent.click(frame, { position: { x: 100, y: 65 } });
      await expect.poll(() => messages, { timeout: 5_000 }).toContain(href !== '#end');
      if (href === '#end')
        await expect.poll(() => messages, { timeout: 5_000 }).toContain('scrolled');
    } finally {
      window.removeEventListener('message', onMessage);
    }
    return { ...view, frame };
  }

  test('the first click offers the real external host and only a fresh press can open it', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { container, frame } = await preview('https://trusted.test@docs.example/guide');
    const bar = (await within(container).findByText('External link')).closest('[role=status]');
    if (!(bar instanceof HTMLElement)) throw new Error('Expected link bar');
    expect(bar.textContent).toContain('docs.example');
    expect(bar.textContent).not.toContain('trusted.test');
    await expect.poll(() => frame.tabIndex, { timeout: 5_000 }).toBe(0);
    expect(document.activeElement).toBe(frame);
    const button = within(bar).getByRole('button', { name: 'Open' });
    bar.scrollIntoView({ block: 'center' });
    fireEvent(document, new Event('visibilitychange'));
    expect(button.getAttribute('aria-disabled')).toBe('true');
    fireEvent.pointerDown(button);
    await expect.poll(() => button.getAttribute('aria-disabled'), { timeout: 5_000 }).toBe('false');
    fireEvent.click(button);
    expect(open).not.toHaveBeenCalled();
    fireEvent.pointerDown(button);
    fireEvent(
      window,
      new MessageEvent('message', {
        source: frame.contentWindow,
        data: { okPreviewLink: 'https://new.example' },
      }),
    );
    const next = await within(container).findByText('new.example');
    const nextBar = next.closest('[role=status]');
    if (!(nextBar instanceof HTMLElement)) throw new Error('Expected link bar');
    const nextButton = within(nextBar).getByRole('button', { name: 'Open' });
    fireEvent.click(nextButton);
    expect(open).not.toHaveBeenCalled();
    await expect
      .poll(() => nextButton.getAttribute('aria-disabled'), { timeout: 5_000 })
      .toBe('false');
    await userEvent.click(nextButton);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      'https://new.example/',
      '_blank',
      'noopener,noreferrer',
    );
    expect(nextBar.isConnected).toBe(false);
    expect(document.activeElement).toBe(frame.parentElement);
  });

  test('copies the canonical URL, ignores other windows and clears stale offers', async () => {
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const { container, frame, rerender } = await preview('https://EXAMPLE.org:443/a b');
    const offer = (source: Window | null) =>
      fireEvent(
        window,
        new MessageEvent('message', {
          source,
          data: { okPreviewLink: 'https://other.example/' },
        }),
      );
    const bar = (await within(container).findByText('External link')).closest('[role=status]');
    if (!(bar instanceof HTMLElement)) throw new Error('Expected link bar');
    offer(window);
    await userEvent.click(within(bar).getByRole('button', { name: 'Copy' }));
    expect(copy).toHaveBeenCalledWith('https://example.org/a%20b');
    await userEvent.click(within(bar).getByRole('button', { name: 'Dismiss' }));
    expect(bar.isConnected).toBe(false);
    expect(document.activeElement).toBe(frame.parentElement);
    offer(frame.contentWindow);
    expect(within(container).getByText('other.example')).toBeTruthy();
    fireEvent.load(frame);
    expect(within(container).queryByText('other.example')).toBeNull();
    offer(frame.contentWindow);
    expect(within(container).getByText('other.example')).toBeTruthy();
    rerender(
      <div className="ProseMirror">
        <CodeBlockView {...makeProps()} />
      </div>,
    );
    expect(within(container).queryByText('other.example')).toBeNull();
  });

  test('keeps a link offered before the document load and requires visible dwell for virtual clicks', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { container } = renderWithI18n(
      <CodeBlockView
        {...makeProps(`<script>
        parent.postMessage({ okPreviewLink: 'https://docs.example/' }, '*');
        addEventListener('load', () => parent.postMessage({okPreviewCspViolation: {blocked: [{directive: 'img-src', uri: 'test-asset'}]}}, '*'));
      </script>`)}
      />,
    );
    await within(container).findByText('test-asset', {}, { timeout: 5_000 });
    const button = await within(container).findByRole('button', { name: 'Open' });
    button.scrollIntoView({ block: 'center' });
    await expect.poll(() => button.getAttribute('aria-disabled'), { timeout: 5_000 }).toBe('false');
    container.style.visibility = 'hidden';
    container.style.transform = 'translateY(200vh)';
    await expect.poll(() => button.getAttribute('aria-disabled'), { timeout: 5_000 }).toBe('true');
    container.style.transform = '';
    container.style.visibility = '';
    fireEvent.click(button);
    expect(open).not.toHaveBeenCalled();
    await expect.poll(() => button.getAttribute('aria-disabled'), { timeout: 5_000 }).toBe('false');
    fireEvent.click(button);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      'https://docs.example/',
      '_blank',
      'noopener,noreferrer',
    );
  });

  test('an editor cover resets dwell and a long manual copy fallback does not hide Open', async () => {
    const initial = paneVisibilityStore.getSnapshot();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Denied', 'NotAllowedError'),
    );
    const { container } = await preview(`https://example.org/${'a'.repeat(4096)}`);
    const open = await within(container).findByRole('button', { name: 'Open' });
    open.scrollIntoView({ block: 'center' });
    const ready = () => open.getAttribute('aria-disabled');
    await expect.poll(ready, { timeout: 5000 }).toBe('false');
    try {
      act(() =>
        paneVisibilityStore.publish({ ...initial, editor: { open: true, onScreen: false } }),
      );
      expect(ready()).toBe('true');
    } finally {
      act(() => paneVisibilityStore.publish(initial));
    }
    expect(ready()).toBe('true');
    const copy = within(container).getByRole('button', { name: 'Copy', exact: true });
    await userEvent.click(copy);
    await within(copy).findByText("Couldn't copy");
    open.scrollIntoView({ block: 'center' });
    await expect.poll(ready, { timeout: 5000 }).toBe('false');
  });

  test('hiding the document cancels keyboard approval and repeats cannot renew it', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { container } = await preview('https://example.org/');
    const button = await within(container).findByRole('button', { name: 'Open' });
    button.scrollIntoView({ block: 'center' });
    await expect.poll(() => button.getAttribute('aria-disabled'), { timeout: 5_000 }).toBe('false');
    fireEvent.keyDown(button, { key: ' ' });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await expect.poll(() => button.getAttribute('aria-disabled'), { timeout: 5_000 }).toBe('false');
    fireEvent.keyDown(button, { key: ' ', repeat: true });
    fireEvent.click(button);
    expect(open).not.toHaveBeenCalled();
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(open).toHaveBeenCalledExactlyOnceWith(
      'https://example.org/',
      '_blank',
      'noopener,noreferrer',
    );
  });

  test.each(['#end', 'http://127.0.0.1/', 'javascript:void(0)', '../relative'])(
    'keeps %s in the preview without offering Open',
    async (href) => {
      const { container, frame } = await preview(href);
      expect(frame.isConnected).toBe(true);
      expect(within(container).queryByText('External link')).toBeNull();
    },
  );
});

describe('CodeBlockView preview-CSP wiring', () => {
  afterEach(() => {
    cleanup();
  });

  test('Desktop targets the bound brain server, not the packaged app', ({ onTestFinished }) => {
    vi.stubGlobal('okDesktop', { config: {} });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      switchBrainScope({ brainPath: null });
    });
    const brainId =
      parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ?? expect.unreachable();
    const server = 'http://127.0.0.1:4101';
    enterBrain({ brain: { host: 'device', brainId }, server });
    const posted = renderPostedPreviewDocument('<video src="assets/clip.mp4"></video>');
    expect(posted).toContain(`src="${server}/assets/clip.mp4?openknowledge-brain-id=${brainId}"`);
    expect(posted).toContain(`media-src https: data: blob: ${server};`);
  });

  test('a Cloud shell on loopback does not turn authored paths into capabilities', ({
    onTestFinished,
  }) => {
    const shell = document.createElement('meta');
    shell.name = 'ok-shell';
    shell.content = 'cloud-web';
    document.head.append(shell);
    onTestFinished(() => shell.remove());
    const html = '<video src="assets/clip.mp4"></video>';
    const posted = renderPostedPreviewDocument(html);
    expect(posted).toContain(html);
    expect(posted).toContain('media-src https: data: blob:;');
  });

  test('posts the fixed open-network CSP and the block content to the preview frame page', () => {
    const previewDocument = renderPostedPreviewDocument();
    expect(previewDocument).toContain("script-src 'unsafe-inline' https:");
    expect(previewDocument).toContain('connect-src https:');
    expect(previewDocument).toContain('img-src https:');
    expect(previewDocument).not.toContain("connect-src 'none'");
    expect(previewDocument).not.toContain("'unsafe-eval'");
    expect(previewDocument).toContain('<div id="probe">hello</div>');
  });
});

describe('CodeBlockView CSP-violation notice wiring', () => {
  afterEach(() => {
    cleanup();
  });

  function renderPreview() {
    const utils = renderWithI18n(<CodeBlockView {...makeProps()} />);
    const iframe = utils.container.querySelector('iframe') as HTMLIFrameElement;
    expect(iframe).toBeTruthy();
    return { ...utils, iframe };
  }

  function blockedNotice(container: HTMLElement) {
    return (
      Array.from(container.querySelectorAll('[role="status"]')).find((status) =>
        status.querySelector('button[aria-label="Dismiss notice"]'),
      ) ?? null
    );
  }

  function cspReport(source: unknown) {
    const evt = new Event('message');
    Object.defineProperty(evt, 'source', { value: source, configurable: true });
    Object.defineProperty(evt, 'data', {
      value: {
        okPreviewCspViolation: {
          blocked: [{ directive: 'img-src', uri: 'http://insecure.example/tile.png' }],
          truncated: false,
        },
      },
      configurable: true,
    });
    return evt;
  }

  test('shows no notice before any CSP report arrives', () => {
    const { container } = renderPreview();
    expect(blockedNotice(container)).toBeNull();
  });

  test('a CSP report from this iframe surfaces the blocked-request notice', () => {
    const { iframe, container } = renderPreview();
    act(() => {
      window.dispatchEvent(cspReport(iframe.contentWindow));
    });
    const notice = blockedNotice(container);
    expect(notice).toBeTruthy();
    expect(notice?.textContent).toContain('http://insecure.example/tile.png');
  });

  test('reloading the iframe clears the notice (re-evaluated policy)', () => {
    const { iframe, container } = renderPreview();
    act(() => {
      window.dispatchEvent(cspReport(iframe.contentWindow));
    });
    expect(blockedNotice(container)).toBeTruthy();
    fireEvent.load(iframe);
    expect(blockedNotice(container)).toBeNull();
  });

  test('a report from a different window is ignored', () => {
    const { container } = renderPreview();
    act(() => {
      window.dispatchEvent(cspReport(window));
    });
    expect(blockedNotice(container)).toBeNull();
  });

  test('dismissing the notice removes it', () => {
    const { iframe, container } = renderPreview();
    act(() => {
      window.dispatchEvent(cspReport(iframe.contentWindow));
    });
    const dismiss = container.querySelector(
      'button[aria-label="Dismiss notice"]',
    ) as HTMLButtonElement | null;
    expect(dismiss).toBeTruthy();
    fireEvent.click(dismiss as HTMLButtonElement);
    expect(blockedNotice(container)).toBeNull();
  });
});

describe('CodeBlockView Ask AI composer', () => {
  let starts = 0;
  let countingStarts = false;
  let nodeSelections: number[] = [];
  let unsubscribeStart: (() => void) | null = null;

  afterEach(() => {
    unsubscribeStart?.();
    unsubscribeStart = null;
    countingStarts = false;
    starts = 0;
    nodeSelections = [];
    cleanup();
  });

  function subscribeStart() {
    countingStarts = true;
  }

  interface EditorMockOverrides {
    setNodeSelectionThrows?: 'range' | 'other';
    selection?: { from: number; to: number };
  }

  function makeEditorWithCommands(overrides: EditorMockOverrides = {}) {
    const setNodeSelection = (pos: number) => {
      if (overrides.setNodeSelectionThrows === 'range') {
        throw new RangeError('Position 5 out of range');
      }
      if (overrides.setNodeSelectionThrows === 'other') {
        throw new Error('unrelated failure');
      }
      nodeSelections.push(pos);
    };
    const editor = {
      isEditable: true,
      isDestroyed: false,
      commands: { setNodeSelection },
      state: {
        doc: { nodeAt: () => ({ nodeSize: 10 }) },
        selection: overrides.selection ?? { from: 0, to: 0, empty: true },
      },
      on: () => {},
      off: () => {},
    } as unknown as NodeViewProps['editor'];
    if (countingStarts) {
      unsubscribeStart = subscribeStartComment(editor, () => {
        starts += 1;
      });
    }
    return editor;
  }

  function makeAskAiProps(overrides: EditorMockOverrides = {}, pos: number | null = 5) {
    return {
      editor: makeEditorWithCommands(overrides),
      node: {
        attrs: { language: 'json', meta: null },
        textContent: '{ "name": "sample" }',
        nodeSize: 10,
      },
      getPos: pos === null ? undefined : () => pos,
      selected: false,
      updateAttributes: () => {},
    } as unknown as NodeViewProps;
  }

  function clickAskAi(props: NodeViewProps): HTMLButtonElement {
    renderWithI18n(<CodeBlockView {...props} />);
    const askBtn = document.querySelector(
      '[data-testid="ok-codeblock-ask-ai-btn"]',
    ) as HTMLButtonElement | null;
    expect(askBtn).toBeTruthy();
    return askBtn as HTMLButtonElement;
  }

  test('with nothing picked, selects the whole block and opens the composer', async () => {
    subscribeStart();
    fireEvent.click(clickAskAi(makeAskAiProps()));

    await waitFor(() => expect(starts).toBe(1));
    expect(nodeSelections).toEqual([5]);
  });

  test('a pick inside this block stands — the comment is about those lines', async () => {
    subscribeStart();
    fireEvent.click(clickAskAi(makeAskAiProps({ selection: { from: 7, to: 11 } })));

    await waitFor(() => expect(starts).toBe(1));
    expect(nodeSelections).toEqual([]);
  });

  test('a pick in a DIFFERENT block does not stop this one selecting itself', async () => {
    subscribeStart();
    fireEvent.click(clickAskAi(makeAskAiProps({ selection: { from: 40, to: 46 } })));

    await waitFor(() => expect(starts).toBe(1));
    expect(nodeSelections).toEqual([5]);
  });

  test('a stale position (setNodeSelection throws RangeError) neither crashes nor composes', async () => {
    subscribeStart();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const btn = clickAskAi(makeAskAiProps({ setNodeSelectionThrows: 'range' }));
      expect(() => fireEvent.click(btn)).not.toThrow();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      expect(starts).toBe(0);
    } finally {
      console.warn = originalWarn;
    }
  });

  test('a non-RangeError from setNodeSelection is re-thrown (guard does not swallow real bugs)', async () => {
    subscribeStart();
    const btn = clickAskAi(makeAskAiProps({ setNodeSelectionThrows: 'other' }));
    const uncaught: string[] = [];
    const onError = (event: ErrorEvent) => {
      event.preventDefault();
      uncaught.push(event.message);
    };
    window.addEventListener('error', onError);
    try {
      fireEvent.click(btn);
    } finally {
      window.removeEventListener('error', onError);
    }
    expect(uncaught.some((message) => /unrelated failure/.test(message))).toBe(true);
  });

  test('click with getPos absent (unrenderable NodeView) is a no-op', async () => {
    subscribeStart();
    const btn = clickAskAi(makeAskAiProps({}, null));
    expect(() => fireEvent.click(btn)).not.toThrow();
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    expect(starts).toBe(0);
  });
});
