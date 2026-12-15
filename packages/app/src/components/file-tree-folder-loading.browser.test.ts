import { afterEach, describe, expect, test, vi } from 'vitest';
import { watchFolderPrefetchIntent } from './file-tree-folder-loading';
import { applyUploadStateIndicators } from './file-tree-upload-state';

function showBusy(tree: ShadowRoot, paths: string[]) {
  applyUploadStateIndicators(
    tree,
    new Map(
      paths.map((path) => [
        path,
        { states: [{ kind: 'busy' }], fileName: path, daemon: undefined },
      ]),
    ),
    undefined,
  );
}

function treeHost(rows: readonly { path: string; type: 'folder' | 'file'; expanded?: boolean }[]) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  for (const { path, type, expanded } of rows) {
    const row = document.createElement('div');
    row.dataset.type = 'item';
    row.dataset.itemType = type;
    row.dataset.itemPath = path;
    if (expanded !== undefined) row.setAttribute('aria-expanded', String(expanded));
    const label = document.createElement('span');
    label.dataset.itemSection = 'content';
    label.textContent = path;
    const action = document.createElement('span');
    action.dataset.itemSection = 'action';
    row.append(label, action);
    shadow.appendChild(row);
  }
  const row = (path: string) => {
    const found = shadow.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (!found) throw new Error(`no row ${path}`);
    return found;
  };
  return { host, shadow, row };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('busy Files rows', () => {
  test('marks only folders still loading as busy and clears them once they land', () => {
    const tree = treeHost([
      { path: 'notes/', type: 'folder' },
      { path: 'archive/', type: 'folder' },
      { path: 'readme.md', type: 'file' },
    ]);

    showBusy(tree.shadow, ['notes/']);
    expect(tree.row('notes/').getAttribute('aria-busy')).toBe('true');
    expect(tree.row('notes/').querySelectorAll('[data-ok-status-mark="spinner"]')).toHaveLength(1);
    expect(tree.row('archive/').hasAttribute('aria-busy')).toBe(false);
    expect(tree.row('readme.md').hasAttribute('aria-busy')).toBe(false);

    showBusy(tree.shadow, ['notes/']);
    expect(tree.row('notes/').querySelectorAll('[data-ok-status-mark="spinner"]')).toHaveLength(1);

    showBusy(tree.shadow, []);
    expect(tree.row('notes/').hasAttribute('aria-busy')).toBe(false);
    expect(tree.row('notes/').querySelector('[data-ok-status-mark="spinner"]')).toBeNull();
  });

  test('a row reused for another path drops the indicator it carried', () => {
    const tree = treeHost([{ path: 'notes/', type: 'folder' }]);
    showBusy(tree.shadow, ['notes/']);

    tree.row('notes/').dataset.itemPath = 'archive/';
    showBusy(tree.shadow, ['notes/']);

    expect(tree.row('archive/').hasAttribute('aria-busy')).toBe(false);
    expect(tree.row('archive/').querySelector('[data-ok-status-mark="spinner"]')).toBeNull();
  });

  test('a busy row reused for a file drops the indicator it carried', () => {
    const tree = treeHost([{ path: 'notes/', type: 'folder' }]);
    showBusy(tree.shadow, ['notes/']);

    const row = tree.row('notes/');
    row.dataset.itemType = 'file';
    row.dataset.itemPath = 'notes.md';
    showBusy(tree.shadow, ['notes/']);

    expect(row.hasAttribute('aria-busy')).toBe(false);
    expect(row.querySelector('[data-ok-status-mark="spinner"]')).toBeNull();
  });
});

describe('watchFolderPrefetchIntent', () => {
  function hover(target: Element) {
    target.dispatchEvent(new Event('pointerover', { bubbles: true, composed: true }));
  }

  test('prefetches a collapsed folder the pointer rests on', () => {
    vi.useFakeTimers();
    const tree = treeHost([{ path: 'notes/', type: 'folder', expanded: false }]);
    const prefetch = vi.fn();
    const stop = watchFolderPrefetchIntent(tree.shadow, prefetch);

    const label = tree.row('notes/').querySelector('[data-item-section="content"]');
    if (!label) throw new Error('no label');
    hover(label);
    vi.advanceTimersByTime(200);

    expect(prefetch).toHaveBeenCalledExactlyOnceWith('notes/');
    stop();
  });

  test('skips files, expanded folders and folders the pointer only passes over', () => {
    vi.useFakeTimers();
    const tree = treeHost([
      { path: 'open/', type: 'folder', expanded: true },
      { path: 'passed/', type: 'folder', expanded: false },
      { path: 'readme.md', type: 'file' },
    ]);
    const prefetch = vi.fn();
    const stop = watchFolderPrefetchIntent(tree.shadow, prefetch);

    hover(tree.row('open/'));
    vi.advanceTimersByTime(200);
    hover(tree.row('passed/'));
    hover(tree.row('readme.md'));
    vi.advanceTimersByTime(200);
    hover(tree.row('passed/'));
    tree.host.dispatchEvent(new Event('pointerleave'));
    vi.advanceTimersByTime(200);

    expect(prefetch).not.toHaveBeenCalled();
    stop();
  });

  test('stops listening once disposed', () => {
    vi.useFakeTimers();
    const tree = treeHost([{ path: 'notes/', type: 'folder', expanded: false }]);
    const prefetch = vi.fn();
    watchFolderPrefetchIntent(tree.shadow, prefetch)();

    hover(tree.row('notes/'));
    vi.advanceTimersByTime(200);

    expect(prefetch).not.toHaveBeenCalled();
  });
});
