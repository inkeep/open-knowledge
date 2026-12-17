import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { NodeViewProps } from '@tiptap/core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { subscribeStartComment } from '@/comments/thread-bus';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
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

function makeProps(textContent = '<div id="probe">hello</div>'): NodeViewProps {
  return {
    editor: makeEditor(),
    node: {
      attrs: { language: 'html', meta: 'preview' },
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
