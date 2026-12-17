import { describe, expect, test } from 'vitest';
import { resolveTargetNavigationIntent } from './target-navigation-intent';

describe('resolveTargetNavigationIntent', () => {
  test('routes canonical folder index targets through the folder hash', () => {
    expect(
      resolveTargetNavigationIntent('reports', {
        pages: new Set(['reports/index']),
        folderPaths: new Set(['reports']),
      }),
    ).toEqual({
      resolvedTarget: {
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        documentPath: 'reports/index',
        noteKind: 'canonical-index',
      },
      hashPath: 'reports',
      hash: null,
      displayState: 'folder',
    });
  });

  test('keeps exact documents on their own hash target', () => {
    expect(
      resolveTargetNavigationIntent('reports/index', {
        pages: new Set(['reports/index']),
        folderPaths: new Set(['reports']),
      }),
    ).toEqual({
      resolvedTarget: {
        kind: 'doc',
        target: 'reports/index',
        documentPath: 'reports/index',
      },
      hashPath: 'reports/index',
      hash: null,
      displayState: 'doc',
    });
  });

  test('treats legacy folder notes as folder navigation targets', () => {
    expect(
      resolveTargetNavigationIntent('reports', {
        pages: new Set(['reports/reports']),
      }),
    ).toEqual({
      resolvedTarget: {
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        documentPath: 'reports/reports',
        noteKind: 'legacy-folder-note',
      },
      hashPath: 'reports',
      hash: null,
      displayState: 'folder',
    });
  });

  test('returns folder display state for folder-only targets', () => {
    expect(
      resolveTargetNavigationIntent('reports', {
        pages: new Set(),
        folderPaths: new Set(['reports']),
      }),
    ).toEqual({
      resolvedTarget: {
        kind: 'folder',
        target: 'reports',
        folderPath: 'reports',
      },
      hashPath: 'reports',
      hash: null,
      displayState: 'folder',
    });
  });

  test('keeps missing targets on the existing missing-page hash path', () => {
    expect(
      resolveTargetNavigationIntent('reports', {
        pages: new Set(['docs/index']),
      }),
    ).toEqual({
      resolvedTarget: {
        kind: 'missing',
        target: 'reports',
      },
      hashPath: 'reports',
      hash: null,
      displayState: 'missing',
    });
  });

  test('routes a bare-name target through the basename index when present (URL-hash parity with chip click)', () => {
    expect(
      resolveTargetNavigationIntent('analysis', {
        pages: new Set(['team-data/project-x/analysis']),
        pagesByBasename: new Map([['analysis', 'team-data/project-x/analysis']]),
      }),
    ).toEqual({
      resolvedTarget: {
        kind: 'doc',
        target: 'team-data/project-x/analysis',
        documentPath: 'team-data/project-x/analysis',
      },
      hashPath: 'team-data/project-x/analysis',
      hash: null,
      displayState: 'doc',
    });
  });

  test('a GLOBAL skill bundle reference node routes to its editable doc', () => {
    expect(
      resolveTargetNavigationIntent('__skill__/global/demo/references/notes', {
        pages: new Set(),
      }),
    ).toEqual({
      resolvedTarget: {
        kind: 'doc',
        documentPath: '__skill__/global/demo/references/notes',
        target: '__skill__/global/demo/references/notes',
      },
      hashPath: '__skill__/global/demo/references/notes',
      hash: null,
      displayState: 'doc',
    });
  });
});
