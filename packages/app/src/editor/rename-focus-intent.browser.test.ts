import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { registerEditor, unregisterEditor } from './active-editor';
import {
  beginDomOwnedRenameFocus,
  beginExplicitRenameFocus,
  cancelRenameFocusIntent,
  claimRenameFocus,
  clearRenameFocusIdentity,
  finishRenameFocus,
  getRenameFocusTarget,
  isExplicitRenameOf,
  publishRenameFocusIdentity,
  resolveExplicitRenameFocus,
} from './rename-focus-intent';

const originalUrl = window.location.href;

afterEach(() => {
  window.history.replaceState(null, '', originalUrl);
  clearRenameFocusIdentity();
  document.body.replaceChildren();
});

for (const mode of ['wysiwyg', 'source', 'text'] as const) {
  for (const identityOrder of ['after', 'before'] as const) {
    test(`receives ${mode} editor focus when identity arrives ${identityOrder} the rename request`, () => {
      const tree = document.createElement('file-tree-container');
      tree.tabIndex = 0;
      const destination = document.createElement('div');
      destination.tabIndex = 0;
      document.body.append(tree, destination);
      tree.focus();
      expect(document.activeElement).toBe(tree);

      if (identityOrder === 'before')
        publishRenameFocusIdentity({ documentPath: 'Untitled', mode });
      beginExplicitRenameFocus('Untitled');
      if (identityOrder === 'after') publishRenameFocusIdentity({ documentPath: 'Untitled', mode });
      resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: 'Named' }]);
      publishRenameFocusIdentity({ documentPath: 'Named', mode });
      claimRenameFocus('Named', mode, true, {}, destination, true, () => destination.focus());

      expect(document.activeElement).toBe(destination);
    });
  }
}

test('receives editor focus when only the resolved destination publishes an identity', () => {
  const destination = document.createElement('div');
  destination.tabIndex = 0;
  document.body.append(destination);

  beginExplicitRenameFocus('Untitled');
  resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: 'Named' }]);
  publishRenameFocusIdentity({ documentPath: 'Named', mode: 'wysiwyg' });
  claimRenameFocus('Named', 'wysiwyg', true, {}, destination, true, () => destination.focus());

  expect(document.activeElement).toBe(destination);
});

for (const choice of ['a control', 'another document']) {
  test(`abandons a rename request with unbound editor mode when the user chooses ${choice}`, () => {
    const tree = document.createElement('file-tree-container');
    tree.tabIndex = 0;
    const control = document.createElement('input');
    const destination = document.createElement('div');
    destination.tabIndex = 0;
    document.body.append(tree, control, destination);
    tree.focus();
    expect(document.activeElement).toBe(tree);

    beginExplicitRenameFocus('Untitled');
    resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: 'Named' }]);
    expect(getRenameFocusTarget()).toBe('Named');
    if (choice === 'a control') control.focus();
    else publishRenameFocusIdentity({ documentPath: 'Other', mode: 'wysiwyg' });
    publishRenameFocusIdentity({ documentPath: 'Named', mode: 'wysiwyg' });
    claimRenameFocus('Named', 'wysiwyg', true, {}, destination, true, () => destination.focus());

    expect(document.activeElement).toBe(choice === 'a control' ? control : tree);
  });
}

for (const sourceMode of ['wysiwyg', 'source'] as const) {
  for (const identityOrder of ['after', 'before'] as const) {
    test(`created text files receive focus when ${sourceMode} placeholder identity arrives ${identityOrder} the request`, () => {
      const tree = document.createElement('file-tree-container');
      tree.tabIndex = 0;
      const destination = document.createElement('div');
      destination.tabIndex = 0;
      document.body.append(tree, destination);
      tree.focus();
      expect(document.activeElement).toBe(tree);

      if (identityOrder === 'before') {
        publishRenameFocusIdentity({ documentPath: 'Untitled', mode: sourceMode });
      }
      beginExplicitRenameFocus('Untitled', 'text');
      if (identityOrder === 'after') {
        publishRenameFocusIdentity({ documentPath: 'Untitled', mode: sourceMode });
      }
      resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: 'test.py' }]);
      publishRenameFocusIdentity({ documentPath: 'test.py', mode: 'text' });
      claimRenameFocus('test.py', 'text', true, {}, destination, true, () => destination.focus());

      expect(document.activeElement).toBe(destination);
    });
  }
}

test('a text-file focus request is cancelled when the placeholder editor mode changes', () => {
  const tree = document.createElement('file-tree-container');
  tree.tabIndex = 0;
  const destination = document.createElement('div');
  destination.tabIndex = 0;
  document.body.append(tree, destination);
  tree.focus();
  expect(document.activeElement).toBe(tree);

  publishRenameFocusIdentity({ documentPath: 'Untitled', mode: 'wysiwyg' });
  beginExplicitRenameFocus('Untitled', 'text');
  resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: 'test.py' }]);
  expect(getRenameFocusTarget()).toBe('test.py');
  publishRenameFocusIdentity({ documentPath: 'Untitled', mode: 'source' });
  publishRenameFocusIdentity({ documentPath: 'test.py', mode: 'text' });
  claimRenameFocus('test.py', 'text', true, {}, destination, true, () => destination.focus());

  expect(document.activeElement).toBe(tree);
});

test('a keydown that carries no key, as browser autofill sends, raises no error and keeps the rename focus request', () => {
  const tree = document.createElement('file-tree-container');
  tree.tabIndex = 0;
  const destination = document.createElement('div');
  destination.tabIndex = 0;
  document.body.append(tree, destination);
  tree.focus();

  beginExplicitRenameFocus('Untitled');
  publishRenameFocusIdentity({ documentPath: 'Untitled', mode: 'wysiwyg' });
  resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: 'Named' }]);
  const errors: unknown[] = [];
  const recordError = (event: ErrorEvent) => errors.push(event.error);
  window.addEventListener('error', recordError);
  tree.dispatchEvent(new Event('keydown', { bubbles: true, cancelable: true }));
  window.removeEventListener('error', recordError);
  publishRenameFocusIdentity({ documentPath: 'Named', mode: 'wysiwyg' });
  claimRenameFocus('Named', 'wysiwyg', true, {}, destination, true, () => destination.focus());

  expect(errors).toEqual([]);
  expect(document.activeElement).toBe(destination);
});

test("a rename started from the sidebar is known as this person's own, before and after the server answers", () => {
  expect(isExplicitRenameOf('plan')).toBe(false);
  beginExplicitRenameFocus('plan');
  expect(isExplicitRenameOf('plan')).toBe(true);
  expect(isExplicitRenameOf('other')).toBe(false);
  resolveExplicitRenameFocus([{ fromPath: 'plan', toPath: 'roadmap' }]);
  expect(isExplicitRenameOf('plan')).toBe(true);
  clearRenameFocusIdentity();
  expect(isExplicitRenameOf('plan')).toBe(false);
});

test('a rename follows the new path before the page listing catches up and stops on other navigation', async () => {
  window.history.replaceState(null, '', '#/plan.md');
  beginExplicitRenameFocus('plan.md');
  resolveExplicitRenameFocus([{ fromPath: 'plan.md', toPath: 'roadmap.md' }]);

  async function navigate(hash: string) {
    const changed = new Promise<void>((resolve) => {
      window.addEventListener('hashchange', () => resolve(), { once: true });
    });
    window.location.hash = hash;
    await changed;
  }

  await navigate('#/roadmap.md');
  expect(getRenameFocusTarget()).toBe('roadmap.md');
  await navigate('#/roadmap.mdx');
  expect(getRenameFocusTarget()).toBeNull();
});

function editorDom(): HTMLDivElement {
  const element = document.createElement('div');
  element.contentEditable = 'true';
  element.tabIndex = 0;
  document.body.appendChild(element);
  return element;
}

function registeredSource() {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({ element: host, extensions: [StarterKit] });
  registerEditor('old', editor);
  onTestFinished(() => {
    unregisterEditor('old', editor);
    editor.destroy();
  });
  return editor.view.dom;
}

describe('rename focus handoff', () => {
  test('transfers real ProseMirror DOM focus only once after the destination becomes active', () => {
    const source = registeredSource();
    const destination = editorDom();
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
    const source = registeredSource();
    const transient = editorDom();
    const settled = editorDom();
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
    const source = registeredSource();
    const control = document.createElement('input');
    document.body.appendChild(control);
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
    const source = registeredSource();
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
