import { afterEach, expect, onTestFinished, test } from 'vitest';
import {
  beginExplicitRenameFocus,
  claimRenameFocus,
  clearRenameFocusIdentity,
  getRenameFocusTarget,
  isExplicitRenameOf,
  publishRenameFocusIdentity,
  resolveExplicitRenameFocus,
} from './rename-focus-intent';

afterEach(() => {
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
  const startUrl = window.location.href;
  onTestFinished(() => window.history.replaceState(null, '', startUrl));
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
