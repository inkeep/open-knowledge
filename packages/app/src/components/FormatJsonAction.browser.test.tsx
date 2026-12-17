import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentPageActions } from './DocumentPageActions';

interface FakePoolEntry {
  documentPath: string;
  provider: {
    document: Y.Doc;
    awareness: Awareness;
    configuration: { name: string };
    on(event: string, listener: () => void): void;
    off(event: string, listener: () => void): void;
  };
  poolEventId: string;
  lastAccessedAt: number;
}

const poolEntries: FakePoolEntry[] = [];

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.mock('./PageListContext', () => ({
  usePageList: () => pageListDouble(),
}));
vi.mock('./DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('./DocumentErrorBoundary', () => ({
  DocumentErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const { EditorActivityPool } = await import('./EditorActivityPool');
await import('./TextDocEditor');
const { FormatJsonAction } = await import('./FormatJsonAction');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { TooltipProvider } = await import('@/components/ui/base-tooltip');
const { BaseToaster } = await import('@/components/ui/base-toast');
const { markReadOnlyDocumentProvider } = await import('@/editor/read-only-document');
const { __resetRenameSnapshotStore } = await import('@/editor/editor-cache');

const MOD = /Mac/.test(navigator.platform) ? 'Meta' : 'Control';
const realFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response('{"conflicts":[]}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )) as typeof fetch;
  __resetRenameSnapshotStore();
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  for (const entry of poolEntries.splice(0)) entry.provider.document.destroy();
  globalThis.fetch = realFetch;
});

function open(
  documentPath: string,
  text: string,
  options: { readOnly?: boolean; folded?: boolean } = {},
): { document: Y.Doc; source: Y.Text } {
  const document = new Y.Doc();
  const source = document.getText('source');
  source.insert(0, text);
  const provider = {
    document,
    awareness: new Awareness(document),
    configuration: { name: documentPath },
    on: () => {},
    off: () => {},
  };
  if (options.readOnly) markReadOnlyDocumentProvider(provider as never);
  poolEntries.push({
    documentPath,
    provider,
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt: 1,
  });
  renderWithI18n(
    <TooltipProvider>
      <ConflictsProvider>
        {options.folded ? (
          <QueryClientProvider client={queryClient}>
            <div style={{ width: 26 }}>
              <DocumentPageActions
                activePath={documentPath}
                activeProvider={provider as never}
                isSourceMode={false}
                sourceDisabled={false}
                onModeChange={() => {}}
                showAddPropertyButton={false}
                onAddProperty={() => {}}
              />
            </div>
          </QueryClientProvider>
        ) : (
          <FormatJsonAction documentPath={documentPath} provider={provider as never} menu={false} />
        )}
        <EditorActivityPool
          activePath={documentPath}
          focusedPath={documentPath}
          isSourceMode={false}
          onRecycle={() => {}}
        />
      </ConflictsProvider>
      <BaseToaster />
    </TooltipProvider>,
  );
  return { document, source };
}

async function textEditorShows(text: string): Promise<void> {
  await expect
    .poll(() => document.querySelector('[data-text-doc-editor] .cm-content')?.textContent)
    .toBe(text.replaceAll('\n', ''));
}

test.for(['button', 'menuitem'] as const)(
  'Format JSON from the %s indents the file, and undo brings it back',
  async (role) => {
    const { source } = open('data/config.json', '{"team":"handbook","tags":["a","b"]}\n', {
      folded: role === 'menuitem',
    });
    await textEditorShows('{"team":"handbook","tags":["a","b"]}\n');

    if (role === 'menuitem') await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole(role, { name: 'Format JSON' }).click();

    await expect
      .poll(() => source.toString())
      .toBe('{\n  "team": "handbook",\n  "tags": [\n    "a",\n    "b"\n  ]\n}\n');
    await expect
      .element(page.getByRole('textbox', { name: /config.json.*text editor/ }))
      .toHaveFocus();
    await userEvent.keyboard(`{${MOD}>}z{/${MOD}}`);
    await expect.poll(() => source.toString()).toBe('{"team":"handbook","tags":["a","b"]}\n');
  },
);

test('an edit a collaborator makes while the file is formatted stays where they made it', async () => {
  const { document: local, source } = open(
    'data/config.json',
    '{"team":"handbook","tags":["a","b"]}\n',
  );
  await textEditorShows('{"team":"handbook","tags":["a","b"]}\n');
  const collaborator = new Y.Doc();
  Y.applyUpdate(collaborator, Y.encodeStateAsUpdate(local));
  const collaboratorSource = collaborator.getText('source');
  collaboratorSource.insert(
    collaboratorSource.toString().indexOf('book"') + 'book'.length,
    ' team',
  );

  await userEvent.click(page.getByRole('button', { name: 'Format JSON' }));
  await expect
    .poll(() => source.toString())
    .toBe('{\n  "team": "handbook",\n  "tags": [\n    "a",\n    "b"\n  ]\n}\n');
  Y.applyUpdate(local, Y.encodeStateAsUpdate(collaborator, Y.encodeStateVector(local)));
  Y.applyUpdate(collaborator, Y.encodeStateAsUpdate(local, Y.encodeStateVector(collaborator)));

  const merged = '{\n  "team": "handbook team",\n  "tags": [\n    "a",\n    "b"\n  ]\n}\n';
  expect(source.toString()).toBe(merged);
  expect(collaboratorSource.toString()).toBe(merged);
  await textEditorShows(merged);
  collaborator.destroy();
});

test('a JSON file indented with tabs keeps tabs when formatted', async () => {
  const { source } = open('data/config.json', '{\n\t"team": {"name":"handbook"}\n}\n');
  await textEditorShows('{\n\t"team": {"name":"handbook"}\n}\n');

  await userEvent.click(page.getByRole('button', { name: 'Format JSON' }));

  await expect
    .poll(() => source.toString())
    .toBe('{\n\t"team": {\n\t\t"name": "handbook"\n\t}\n}\n');
});

test('a file that is not valid JSON stays as it is and says why', async () => {
  const { source } = open('data/config.json', '{"team":"handbook",}\n');
  await textEditorShows('{"team":"handbook",}\n');

  await userEvent.click(page.getByRole('button', { name: 'Format JSON' }));

  await expect
    .element(page.getByText("This file isn't valid JSON, so it can't be formatted."))
    .toBeVisible();
  expect(source.toString()).toBe('{"team":"handbook",}\n');
});

test('a text file that is not JSON offers no Format JSON', async () => {
  open('notes/todo.txt', 'buy milk\n');
  await textEditorShows('buy milk\n');
  expect(page.getByRole('button', { name: 'Format JSON' }).query()).toBeNull();
});

test('a JSON file the reader cannot edit offers no Format JSON', async () => {
  open('data/config.json', '{"team":"handbook"}\n', { readOnly: true });
  await textEditorShows('{"team":"handbook"}\n');
  expect(page.getByRole('button', { name: 'Format JSON' }).query()).toBeNull();
});
