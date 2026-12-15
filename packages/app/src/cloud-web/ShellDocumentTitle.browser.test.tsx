import { act, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { assetNavigationTarget, docNavigationTarget } from '@/components/navigation-targets';
import type { useDocumentContext } from '@/editor/DocumentContext';
import { docTabId } from '@/editor/editor-tabs';
import { currentRoute } from '@/lib/app-route';
import { bindBrowserBrainPrincipal } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { clearUnresolvedPageAddress, markPageAddressNotFound } from '@/lib/unresolved-page-address';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import { ACME, ROADMAP } from './shell-notification-toasts.test-helper';

let editor: ReturnType<typeof useDocumentContext>;

vi.mock('@/App', async () => {
  const { DocumentProvider, useDocumentContext } = await import('@/editor/DocumentContext');
  return {
    App: () => null,
    BrainProviders: DocumentProvider,
    AppBody() {
      const context = useDocumentContext();
      useLayoutEffect(() => {
        editor = context;
      });
      return null;
    },
  };
});

vi.mock('@/lib/use-collab-url', () => ({
  useCollabUrl() {
    useLayoutEffect(() => {
      bindBrowserBrainPrincipal(brainPrincipalFor('editor', SETTINGS_API_ACCOUNT.userId));
    }, []);
    return { collabUrl: 'wss://example.test/collab', terminal: false, lastError: null };
  },
}));

afterEach(cleanupCloudWeb);

async function renderEditor(surface: 'browser' | 'desktop') {
  const previousEditor = editor;
  vi.stubGlobal('WebSocket', brainDocumentSocket('Example'));
  const shell = renderCloudWebAt(
    '/acme/roadmap/',
    { workspaces: [ACME], brains: [ROADMAP] },
    undefined,
    undefined,
    surface === 'desktop' ? { windowKind: 'main' } : {},
  );
  await waitFor(() => {
    expect(document.title).toBe('Roadmap · Acme · OpenKnowledge');
    expect(editor).not.toBe(previousEditor);
    expect(editor.providerPool).not.toBeNull();
  });
  return shell;
}

test('the browser title follows the focused item and clears when the editor leaves it', async () => {
  const { router } = await renderEditor('browser');

  act(() => editor.openTarget(docNavigationTarget('notes/launch-burndown.md', 'plain')));
  expect(document.title).toBe('launch-burndown · Roadmap · Acme · OpenKnowledge');

  act(() => editor.openTarget(docNavigationTarget('data/totals.csv', 'plain')));
  expect(document.title).toBe('totals.csv · Roadmap · Acme · OpenKnowledge');

  act(() => editor.openTarget(assetNavigationTarget('slides/Launch plan.pdf', undefined)));
  expect(document.title).toBe('Launch plan.pdf · Roadmap · Acme · OpenKnowledge');

  act(() => editor.openNewTab());
  expect(document.title).toBe('Roadmap · Acme · OpenKnowledge');

  act(() => editor.openTarget({ kind: 'folder', target: 'notes/Q1', folderPath: 'notes/Q1' }));
  expect(document.title).toBe('Q1 · Roadmap · Acme · OpenKnowledge');

  act(() => editor.openTarget({ kind: 'folder', target: '', folderPath: '' }));
  expect(document.title).toBe('Roadmap · Acme · OpenKnowledge');

  const page = docTabId('notes/launch-burndown.md');
  act(() => editor.activateTab(page));
  expect(document.title).toBe('launch-burndown · Roadmap · Acme · OpenKnowledge');
  act(() => editor.remapTabIds((id) => (id === page ? docTabId('notes/Launch update.md') : id)));
  expect(document.title).toBe('Launch update · Roadmap · Acme · OpenKnowledge');

  act(() => markPageAddressNotFound(currentRoute()));
  expect(document.title).toBe('Roadmap · Acme · OpenKnowledge');
  act(clearUnresolvedPageAddress);
  expect(document.title).toBe('Launch update · Roadmap · Acme · OpenKnowledge');

  act(() => router.history.push('/acme'));
  await waitFor(() => expect(document.title).toBe('Acme · OpenKnowledge'));
});

test('the browser title displays direction controls in filenames as visible escapes', async () => {
  await renderEditor('browser');
  act(() => editor.openTarget(assetNavigationTarget('files/invoice\u202efdp.zip', undefined)));
  expect(document.title).toBe('invoice\\u202efdp.zip · Roadmap · Acme · OpenKnowledge');
});

test('the browser title shows the skill name in Studio', async () => {
  await renderEditor('browser');
  act(() => editor.openTarget(docNavigationTarget('.agents/skills/triage/SKILL.md', 'studio')));
  expect(document.title).toBe('triage · Roadmap · Acme · OpenKnowledge');
});

test('the browser title shows the name of a previewed skill', async () => {
  await renderEditor('browser');
  act(() =>
    editor.openTarget({
      kind: 'skill-preview',
      target: 'builtin/bundled/skills/research/research',
      flavor: 'builtin',
      source: 'bundled/skills/research',
      name: 'research',
      subtitle: '',
    }),
  );
  expect(document.title).toBe('research · Roadmap · Acme · OpenKnowledge');
});

test('the desktop window keeps the brain title when a page is focused', async () => {
  installDesktopBridgeStandIn({
    windowKind: 'main',
    otherMembers: {
      signalThemeApplied: () => {},
      editor: { notifyViewMenuStateChanged: () => {} },
    },
  });
  await renderEditor('desktop');
  const page = docNavigationTarget('notes/launch-burndown.md', 'plain');
  act(() => editor.openTarget(page));
  expect(editor.activeTarget).toEqual(page);
  expect(document.title).toBe('Roadmap · Acme · OpenKnowledge');
});
