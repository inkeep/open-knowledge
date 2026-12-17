import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { fileEntryToTreePath } from './file-tree-adapter';
import {
  holdPendingTreeCreate,
  usePendingTreeCreates,
  withPendingTreeCreates,
} from './file-tree-pending-creates';
import type { FileEntry } from './file-tree-utils';

afterEach(() => {
  act(() => switchBrainScope({ brainPath: null }));
});

const listed: FileEntry[] = [
  { kind: 'document', documentPath: 'notes/plan.md', docExt: '.md', size: 1, modified: '' },
];

test('a pending row shows beside the listing until the listing has the same path', () => {
  const shown = withPendingTreeCreates(listed, [
    { kind: 'file', treePath: 'notes/plan.md' },
    { kind: 'file', treePath: 'notes/test.py' },
    { kind: 'folder', treePath: 'notes/Plans/' },
  ]);

  expect(shown.documents.map(fileEntryToTreePath)).toEqual([
    'notes/plan.md',
    'notes/test.py',
    'notes/Plans/',
  ]);
  expect([...shown.pendingPaths]).toEqual(['notes/test.py', 'notes/Plans/']);
});

test('switching brain clears the pending rows of the brain left', () => {
  const view = renderHook(() => usePendingTreeCreates());
  act(() => {
    holdPendingTreeCreate('file', 'notes/Untitled.md');
  });
  expect(view.result.current).toEqual([{ kind: 'file', treePath: 'notes/Untitled.md' }]);

  act(() => switchBrainScope({ brainPath: '/projects/other' }));

  expect(view.result.current).toEqual([]);
});

test('a held row follows its new name and goes when released', () => {
  const view = renderHook(() => usePendingTreeCreates());
  const kept = holdPendingTreeCreate('file', 'notes/Untitled.md');
  const named = holdPendingTreeCreate('file', 'notes/Untitled 2.md');
  act(() => named.moveTo('notes/Ideas.md'));
  expect(view.result.current.map((create) => create.treePath)).toEqual([
    'notes/Untitled.md',
    'notes/Ideas.md',
  ]);

  act(() => named.release());

  expect(view.result.current.map((create) => create.treePath)).toEqual(['notes/Untitled.md']);
  act(() => kept.release());
});
