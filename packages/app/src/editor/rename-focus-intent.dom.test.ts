import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getEditorForDoc } from './active-editor';
import {
  beginDomOwnedRenameFocus,
  beginExplicitRenameFocus,
  cancelRenameFocusIntent,
  claimRenameFocus,
  clearRenameFocusIdentity,
  finishRenameFocus,
  getRenameFocusTarget,
  publishRenameFocusIdentity,
  resolveExplicitRenameFocus,
} from './rename-focus-intent';
import { getEditorView } from './utils/get-editor-view';

vi.mock('./active-editor', () => ({ getEditorForDoc: vi.fn() }));
vi.mock('./utils/get-editor-view', () => ({ getEditorView: vi.fn() }));

function editorDom(): HTMLDivElement {
  const element = document.createElement('div');
  element.contentEditable = 'true';
  element.tabIndex = 0;
  document.body.appendChild(element);
  return element;
}

beforeEach(() => {
  vi.mocked(getEditorForDoc).mockReturnValue(null);
  vi.mocked(getEditorView).mockReturnValue(undefined);
});

afterEach(() => {
  clearRenameFocusIdentity();
  cancelRenameFocusIntent();
  document.body.replaceChildren();
  vi.resetAllMocks();
});

describe('rename focus handoff', () => {
  test('transfers real ProseMirror DOM focus only once after the destination becomes active', () => {
    const source = editorDom();
    const destination = editorDom();
    const editor = { isDestroyed: false };
    vi.mocked(getEditorForDoc).mockImplementation((name) =>
      name === 'old' ? (editor as never) : null,
    );
    vi.mocked(getEditorView).mockReturnValue({ dom: source } as never);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    source.focus();
    beginDomOwnedRenameFocus('old', 'new');
    source.remove();
    expect(document.activeElement).toBe(document.body);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    const mount = {};
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => source.focus()),
    ).toBe(false);
    expect(document.activeElement).toBe(destination);
  });

  test('keeps focus through a transient draft-to-saved TipTap remount and then consumes once', () => {
    const source = editorDom();
    const transient = editorDom();
    const settled = editorDom();
    const editor = { isDestroyed: false };
    vi.mocked(getEditorForDoc).mockReturnValue(editor as never);
    vi.mocked(getEditorView).mockReturnValue({ dom: source } as never);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    source.focus();
    beginDomOwnedRenameFocus('old', 'new');
    source.remove();
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    const firstMount = {};
    expect(
      claimRenameFocus('new', 'wysiwyg', true, firstMount, transient, false, () =>
        transient.focus(),
      ),
    ).toBe(true);
    expect(document.activeElement).toBe(transient);
    expect(claimRenameFocus('new', 'wysiwyg', true, firstMount, transient, false, () => {})).toBe(
      false,
    );
    transient.remove();
    expect(document.activeElement).toBe(document.body);
    const settledMount = {};
    expect(
      claimRenameFocus('new', 'wysiwyg', true, settledMount, settled, true, () => settled.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(settled);
    expect(claimRenameFocus('new', 'wysiwyg', true, settledMount, settled, true, () => {})).toBe(
      false,
    );
  });

  test('keeps the destination identity until a stable first mount settles', async () => {
    const destination = editorDom();
    const mount = {};
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(getRenameFocusTarget()).toBe('new');
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, false, () =>
        destination.focus(),
      ),
    ).toBe(true);
    expect(getRenameFocusTarget()).toBe('new');
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus()),
    ).toBe(false);
    expect(getRenameFocusTarget()).toBe('new');
    finishRenameFocus(mount, destination);
    await Promise.resolve();
    expect(getRenameFocusTarget()).toBeNull();
    expect(document.activeElement).toBe(destination);
  });

  test('refocuses a settled view when its layout effects replay before passive settlement', async () => {
    const destination = editorDom();
    const mount = {};
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
    destination.blur();
    expect(document.activeElement).toBe(document.body);
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
    finishRenameFocus(mount, destination);
    await Promise.resolve();
    expect(getRenameFocusTarget()).toBeNull();
  });

  test('keeps a claimed intent while its Activity is hidden', async () => {
    const host = document.createElement('div');
    const destination = editorDom();
    host.append(destination);
    document.body.append(host);
    const mount = {};
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus());
    host.style.display = 'none';
    finishRenameFocus(mount, destination);
    await Promise.resolve();
    expect(getRenameFocusTarget()).toBe('new');
    host.style.display = '';
    finishRenameFocus(mount, destination);
    await Promise.resolve();
    expect(getRenameFocusTarget()).toBeNull();
  });

  test('does not arm an auth handoff when an unrelated control owns focus', () => {
    const source = editorDom();
    const control = document.createElement('input');
    document.body.appendChild(control);
    const editor = { isDestroyed: false };
    vi.mocked(getEditorForDoc).mockReturnValue(editor as never);
    vi.mocked(getEditorView).mockReturnValue({ dom: source } as never);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    control.focus();
    beginDomOwnedRenameFocus('old', 'new');
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(claimRenameFocus('new', 'wysiwyg', true, {}, source, true, () => source.focus())).toBe(
      false,
    );
    expect(document.activeElement).toBe(control);
  });

  test('an explicit request survives body focus, then cancels on a later control focus or pointer action', () => {
    const control = document.createElement('input');
    document.body.appendChild(control);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    control.focus();
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    control.blur();
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(document.activeElement).toBe(document.body);
    control.focus();
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    control.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
  });

  test('tree restoration during an in-flight local rename does not cancel explicit focus', () => {
    const control = document.createElement('input');
    const tree = document.createElement('file-tree-container');
    tree.tabIndex = 0;
    const destination = editorDom();
    document.body.append(control, tree);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    control.focus();
    beginExplicitRenameFocus('old');
    tree.focus();
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(
      claimRenameFocus('new', 'wysiwyg', true, {}, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
  });

  test('cursor keys on the handoff body keep the destination focus request', () => {
    const destination = editorDom();
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      expect(getRenameFocusTarget()).toBe('new');
    }
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(
      claimRenameFocus('new', 'wysiwyg', true, {}, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
  });

  test('a failed older reconcile cannot cancel a newer focus request', () => {
    const source = editorDom();
    const editor = { isDestroyed: false };
    vi.mocked(getEditorForDoc).mockReturnValue(editor as never);
    vi.mocked(getEditorView).mockReturnValue({ dom: source } as never);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    source.focus();
    const firstGeneration = beginDomOwnedRenameFocus('old', 'first');
    const nextGeneration = beginDomOwnedRenameFocus('old', 'second');
    expect(firstGeneration).not.toBeNull();
    expect(nextGeneration).not.toBe(firstGeneration);
    cancelRenameFocusIntent(firstGeneration);
    expect(getRenameFocusTarget()).toBe('second');
    cancelRenameFocusIntent(null);
    expect(getRenameFocusTarget()).toBe('second');
    cancelRenameFocusIntent(nextGeneration);
    expect(getRenameFocusTarget()).toBeNull();
  });

  test('a warm destination scroll click keeps focus intent, but a control click cancels it', () => {
    const host = document.createElement('div');
    host.dataset.okActivityHost = 'new';
    const scroll = document.createElement('div');
    scroll.dataset.testid = 'editor-scroll-container';
    const control = document.createElement('button');
    host.append(scroll, control);
    document.body.append(host);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    scroll.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(getRenameFocusTarget()).toBe('new');
    control.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(getRenameFocusTarget()).toBeNull();
  });

  test('real keyboard navigation or route change cancels an in-flight request', () => {
    const control = document.createElement('input');
    document.body.appendChild(control);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    control.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(claimRenameFocus('new', 'source', true, {}, control, true, () => {})).toBe(false);

    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    window.history.replaceState({}, '', '#/other');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(claimRenameFocus('new', 'source', true, {}, control, true, () => {})).toBe(false);
    window.history.replaceState({}, '', '#/');
  });

  test('navigation, mode switch, supersession, and unmatched response dispose stale requests', () => {
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'other', mode: 'source' });
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'unrelated', toPath: 'new' }]);
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
  });
});
