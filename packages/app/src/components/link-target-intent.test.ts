import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { describe, expect, test } from 'vitest';
import { resolveLinkTargetIntent } from './link-target-intent';

describe('resolveLinkTargetIntent', () => {
  test('navigates directly to an exact document target', () => {
    expect(
      resolveLinkTargetIntent('reports', {
        pages: createTargetNamespace('document', ['reports.md']),
      }),
    ).toEqual({
      kind: 'navigate',
      displayState: 'resolved',
      resolvedTarget: {
        kind: 'doc',
        target: 'reports.md',
        documentPath: 'reports.md',
      },
      hashPath: 'reports.md',
      hash: null,
    });
  });

  test('keeps folder-like links navigable when a canonical index note exists', () => {
    expect(
      resolveLinkTargetIntent('reports', {
        pages: createTargetNamespace('document', ['reports/index.md']),
      }),
    ).toEqual({
      kind: 'navigate',
      displayState: 'resolved',
      resolvedTarget: {
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        documentPath: 'reports/index.md',
        noteKind: 'canonical-index',
      },
      hashPath: 'reports',
      hash: null,
    });
  });

  test('keeps legacy folder notes navigable through the folder hash target', () => {
    expect(
      resolveLinkTargetIntent('reports', {
        pages: createTargetNamespace('document', ['reports/reports.mdx']),
      }),
    ).toEqual({
      kind: 'navigate',
      displayState: 'resolved',
      resolvedTarget: {
        kind: 'folder-index',
        target: 'reports',
        folderPath: 'reports',
        documentPath: 'reports/reports.mdx',
        noteKind: 'legacy-folder-note',
      },
      hashPath: 'reports',
      hash: null,
    });
  });

  test('opens existing folders as folders instead of falling into create-page flow', () => {
    expect(
      resolveLinkTargetIntent('reports', {
        pages: new Set<string>(),
        folderPaths: new Set(['reports']),
      }),
    ).toEqual({
      kind: 'navigate',
      displayState: 'folder',
      resolvedTarget: {
        kind: 'folder',
        target: 'reports',
        folderPath: 'reports',
      },
      hashPath: 'reports',
      hash: null,
    });
  });

  test('a folder link spelled with a decomposed accent navigates to the folder exact address', () => {
    const intent = resolveLinkTargetIntent('Café'.normalize('NFD'), {
      pages: createTargetNamespace('document'),
      folderPaths: createTargetNamespace('folder', ['Café']),
    });
    expect(intent).toMatchObject({
      kind: 'navigate',
      displayState: 'folder',
      resolvedTarget: { kind: 'folder', folderPath: 'Café' },
      hashPath: 'Café',
    });
  });

  test('keeps true missing targets on the generic create-page path', () => {
    expect(resolveLinkTargetIntent('reports/new-note', { pages: new Set<string>() })).toEqual({
      kind: 'create',
      displayState: 'missing',
      resolvedTarget: {
        kind: 'missing',
        target: 'reports/new-note',
      },
      initialDir: 'reports',
      suggestedName: 'new-note.md',
    });
  });

  test('supports wiki-link slug fallback without misclassifying true missing targets', () => {
    expect(
      resolveLinkTargetIntent('My Notes', {
        pages: new Set(['my-notes.md']),
        fallbackTargets: ['my-notes.md'],
        createDialogSeed: {
          initialDir: '',
          suggestedName: 'My Notes.md',
        },
      }),
    ).toEqual({
      kind: 'navigate',
      displayState: 'resolved',
      resolvedTarget: {
        kind: 'doc',
        target: 'my-notes.md',
        documentPath: 'my-notes.md',
      },
      hashPath: 'my-notes.md',
      hash: null,
    });
  });

  test('navigates a skill-bundle reference to its editable doc, not create-page', () => {
    expect(
      resolveLinkTargetIntent('__skill__/global/test/references/notes', {
        pages: new Set<string>(),
      }),
    ).toEqual({
      kind: 'navigate',
      displayState: 'resolved',
      resolvedTarget: {
        kind: 'doc',
        documentPath: '__skill__/global/test/references/notes',
        target: '__skill__/global/test/references/notes',
      },
      hashPath: '__skill__/global/test/references/notes',
      hash: null,
    });
  });
});
