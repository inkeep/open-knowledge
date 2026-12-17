import type { CloudAssetStatusEntry } from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import { listedOrDaemonUploadView } from '@/editor/components/asset-upload-view';
import { UNLISTED_DOCUMENT_INDEX } from '@/editor/document-index';
import { documentsToTreePaths } from './file-tree-adapter';
import {
  daemonUploadStatus,
  stillUploadingTreePaths,
  withPendingUploadRows,
} from './file-tree-pending-uploads';
import { getFileExtension } from './file-tree-rename-validation';
import { resolveFileTreeSelectionAction } from './file-tree-selection';
import { fileStatusesByTreePath } from './file-tree-status';
import type { FileEntry } from './file-tree-utils';
import { sidebarDragPayloadForTreePath } from './sidebar-drag-payload';

const SIDEBAR = { showHiddenFiles: false };

const TEAMMATE_DIAGRAM: FileEntry = {
  kind: 'asset',
  path: 'assets/diagram.png',
  assetExt: 'png',
  mediaKind: 'image',
  size: 4,
  modified: '2026-10-01T00:00:00.000Z',
};

const HELD_STAGED_DIAGRAM: CloudAssetStatusEntry = {
  kind: 'status',
  relPath: 'assets/diagram.png',
  root: 'staging',
  status: { kind: 'held', reason: 'name-refused' },
};

function stagedRowFor(relPath: string): { treePath: string; documents: readonly FileEntry[] } {
  const rows = withPendingUploadRows(
    [TEAMMATE_DIAGRAM],
    new Map([[relPath, HELD_STAGED_DIAGRAM]]),
    new Set(),
    SIDEBAR,
  );
  const treePath = [...rows.pendingPaths][0];
  if (treePath === undefined) throw new Error('no pending row');
  return { treePath, documents: rows.documents };
}

function keptCopyStatus(relPath: string, cloudCopyKept: boolean): CloudAssetStatusEntry {
  return {
    kind: 'status',
    relPath,
    root: 'folder',
    status: cloudCopyKept
      ? { kind: 'held', reason: 'cloud-rejected', cloudCopyKept: true }
      : { kind: 'held', reason: 'cloud-rejected' },
  };
}

describe('a synced file whose change the cloud rejected', () => {
  test.for([
    [true, false],
    [false, true],
  ] as const)(
    'keeps its one listed row marked, and that row reads as still uploading only without a kept cloud copy (kept %s)',
    ([cloudCopyKept, stillUploading]) => {
      const entry = keptCopyStatus(TEAMMATE_DIAGRAM.path, cloudCopyKept);
      const statuses = new Map([[entry.relPath, entry]]);
      const rows = withPendingUploadRows([TEAMMATE_DIAGRAM], statuses, new Set(), SIDEBAR);

      expect(rows.documents).toEqual([TEAMMATE_DIAGRAM]);
      expect(daemonUploadStatus(rows, statuses, TEAMMATE_DIAGRAM.path)).toBe(entry);
      expect(stillUploadingTreePaths(rows, statuses, new Set()).has(TEAMMATE_DIAGRAM.path)).toBe(
        stillUploading,
      );
    },
  );

  test('stored with a decomposed name on disk, marks the listed composed row and adds no second row', () => {
    const composed = 'assets/caf\u00e9.png';
    const decomposed = 'assets/cafe\u0301.png';
    const listed: FileEntry = { ...TEAMMATE_DIAGRAM, path: composed };
    const entry = keptCopyStatus(decomposed, true);
    const statuses = new Map([[entry.relPath, entry]]);

    const rows = withPendingUploadRows([listed], statuses, new Set(), SIDEBAR);

    expect(rows.documents).toEqual([listed]);
    expect(daemonUploadStatus(rows, statuses, composed)).toBe(entry);
  });
});

describe('the row of a file whose upload just settled here', () => {
  test('gives way to the listed file once the listing has it, leaving one entry for that path', () => {
    const rows = withPendingUploadRows([TEAMMATE_DIAGRAM], new Map(), new Set(), SIDEBAR, {
      settled: new Set(['assets/diagram.png']),
    });

    expect(rows.documents).toEqual([TEAMMATE_DIAGRAM]);
  });
});

describe('the row of a file just dropped on the sidebar', () => {
  test('shows as uploading in its folder before anything else knows the file', () => {
    const rows = withPendingUploadRows([], new Map(), new Set(), SIDEBAR, {
      dropped: new Set(['assets/shot.png']),
    });

    expect(documentsToTreePaths(rows.documents)).toContain('assets/shot.png');
    expect(stillUploadingTreePaths(rows, new Map(), new Set())).toEqual(
      new Set(['assets/shot.png']),
    );
    expect(
      fileStatusesByTreePath(rows, { daemonStatuses: new Map(), waitingPaths: new Set() }).get(
        'assets/shot.png',
      )?.states,
    ).toEqual([{ kind: 'uploading' }]);
  });

  test('keeps the badge the daemon reports once it knows the file, under one row', () => {
    const waiting: CloudAssetStatusEntry = {
      kind: 'status',
      relPath: 'assets/shot.png',
      root: 'folder',
      status: { kind: 'waiting-for-connection' },
    };
    const statuses = new Map([[waiting.relPath, waiting]]);
    const rows = withPendingUploadRows([], statuses, new Set(), SIDEBAR, {
      dropped: new Set(['assets/shot.png']),
    });

    expect(rows.documents.filter((entry) => entry.path === 'assets/shot.png')).toHaveLength(1);
    expect(
      fileStatusesByTreePath(rows, { daemonStatuses: statuses, waitingPaths: new Set() }).get(
        'assets/shot.png',
      )?.states,
    ).toEqual([{ kind: 'waiting-for-connection' }]);
  });

  test('gives way to the listed file once the listing has it', () => {
    const rows = withPendingUploadRows([TEAMMATE_DIAGRAM], new Map(), new Set(), SIDEBAR, {
      dropped: new Set(['assets/diagram.png']),
    });

    expect(rows.documents).toEqual([TEAMMATE_DIAGRAM]);
  });
});

describe('the row of a staged file whose name a teammate’s file holds', () => {
  test('sits in the same folder beside the teammate’s row and stands for the staged file', () => {
    const { treePath, documents } = stagedRowFor('assets/diagram.png');

    expect(treePath).not.toBe('assets/diagram.png');
    expect(treePath.startsWith('assets/')).toBe(true);
    expect(treePath.replace(/\p{Cf}/gu, '')).toBe('assets/diagram.png');
    expect(getFileExtension(treePath)).toBe('.png');
    expect(documentsToTreePaths(documents)).toEqual(['assets/diagram.png', treePath]);
  });

  test('opens and drags as the staged file’s own name, never as the row key', () => {
    const { treePath, documents } = stagedRowFor('assets/diagram.png');

    expect(resolveFileTreeSelectionAction(treePath, documents)).toMatchObject({
      kind: 'asset',
      path: 'assets/diagram.png',
    });
    expect(sidebarDragPayloadForTreePath(treePath, documents, UNLISTED_DOCUMENT_INDEX)).toEqual({
      v: 2,
      kind: 'asset',
      assetPath: 'assets/diagram.png',
      mediaKind: 'image',
    });
  });
});

const RENAMED_OFFLINE: CloudAssetStatusEntry = {
  kind: 'status',
  relPath: 'assets/renamed.png',
  root: 'folder',
  status: { kind: 'pending-rename' },
};

const DELETED_OFFLINE: CloudAssetStatusEntry = {
  kind: 'status',
  relPath: 'assets/diagram.png',
  root: 'folder',
  status: { kind: 'pending-delete' },
};

function offlineRows(entry: CloudAssetStatusEntry) {
  const statuses = new Map([[entry.relPath, entry]]);
  return {
    statuses,
    rows: withPendingUploadRows([TEAMMATE_DIAGRAM], statuses, new Set(), SIDEBAR),
  };
}

describe('the new name of a file renamed in Finder while Cloud is unreachable', () => {
  test('keeps the unlisted-file menu and cannot be deleted, moved or dragged while Cloud does not list it', () => {
    const { rows, statuses } = offlineRows(RENAMED_OFFLINE);

    expect(documentsToTreePaths(rows.documents)).toEqual([
      'assets/diagram.png',
      'assets/renamed.png',
    ]);
    expect(rows.pendingPaths.has('assets/renamed.png')).toBe(true);
    expect(stillUploadingTreePaths(rows, statuses, new Set()).has('assets/renamed.png')).toBe(true);
    expect(daemonUploadStatus(rows, statuses, 'assets/renamed.png')).toBe(RENAMED_OFFLINE);
  });

  test('shows the rename badge in the sidebar and the waiting rename in the editor', () => {
    const { rows, statuses } = offlineRows(RENAMED_OFFLINE);

    expect(
      fileStatusesByTreePath(rows, { daemonStatuses: statuses, waitingPaths: new Set() }).get(
        'assets/renamed.png',
      )?.states,
    ).toEqual([{ kind: 'pending-rename' }]);
    expect(listedOrDaemonUploadView(undefined, RENAMED_OFFLINE)).toEqual({
      kind: 'pending-rename',
    });
  });
});

describe('a listed file deleted in Finder while Cloud is unreachable', () => {
  test('stays a settled Cloud file that its own menu can act on, badged as a pending delete', () => {
    const { rows, statuses } = offlineRows(DELETED_OFFLINE);

    expect(rows.pendingPaths.size).toBe(0);
    expect(rows.daemonPaths.get('assets/diagram.png')).toBe('assets/diagram.png');
    expect(stillUploadingTreePaths(rows, statuses, new Set()).has('assets/diagram.png')).toBe(
      false,
    );
    expect(daemonUploadStatus(rows, statuses, 'assets/diagram.png')).toBeUndefined();
    expect(
      fileStatusesByTreePath(rows, { daemonStatuses: statuses, waitingPaths: new Set() }).get(
        'assets/diagram.png',
      )?.states,
    ).toEqual([{ kind: 'pending-delete' }]);
    expect(listedOrDaemonUploadView(undefined, DELETED_OFFLINE)).toEqual({ kind: 'ready' });
  });
});
