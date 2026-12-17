import { act, cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { noteAccountSessionEnded } from '@/lib/brain-session-ended';
import {
  getFileOpsCapabilities,
  subscribeToFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';

const poolEntries: unknown[] = [];

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => pageListDouble(),
}));
vi.mock('@/components/DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const { EditorActivityPool } = await import('@/components/EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { PropertyProvider } = await import('@/components/PropertyContext');
const { TooltipProvider } = await import('@/components/ui/tooltip');
const { __resetCacheForTests } = await import('./editor-cache');

const PAGE = 'handbook/notes';
const BODY = 'Shared notes for the team';
const realFetch = globalThis.fetch;
const created: Y.Doc[] = [];

function pageDocument(): Y.Doc {
  const document = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(BODY)]);
  document.getXmlFragment('default').insert(0, [paragraph]);
  document.getText('source').insert(0, `${BODY}\n`);
  created.push(document);
  return document;
}

function pool(isSourceMode: boolean) {
  return (
    <TooltipProvider>
      <PropertyProvider>
        <ConflictsProvider>
          <EditorActivityPool
            activePath={PAGE}
            focusedPath={PAGE}
            isSourceMode={isSourceMode}
            onRecycle={() => {}}
          />
        </ConflictsProvider>
      </PropertyProvider>
    </TooltipProvider>
  );
}

async function openAsEditor(document: Y.Doc) {
  globalThis.fetch = (() => Promise.resolve(Response.json({ conflicts: [] }))) as typeof fetch;
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  const provider = {
    document,
    awareness: new Awareness(document),
    configuration: { name: PAGE },
    on: () => {},
    off: () => {},
  };
  poolEntries.push({
    documentPath: PAGE,
    provider,
    poolEventId: `pool-${PAGE}`,
    lastAccessedAt: 1,
  });
  let view: ReturnType<typeof renderWithPersonalSettings> | undefined;
  await act(async () => {
    view = renderWithPersonalSettings(pool(false));
  });
  if (view === undefined) throw new Error('The editor pool did not render');
  return view;
}

async function typeAtEnd(editor: HTMLElement, text: string) {
  await userEvent.click(editor);
  await userEvent.keyboard(`{ControlOrMeta>}{End}{/ControlOrMeta}${text}`);
}

async function editorElement(selector: string): Promise<HTMLElement> {
  return waitFor(
    () => {
      const element = window.document.querySelector<HTMLElement>(selector);
      expect(element?.textContent).toContain(BODY);
      return element as HTMLElement;
    },
    { timeout: 15_000 },
  );
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

afterEach(() => {
  cleanup();
  __resetCacheForTests();
  resetAppUpdateRequiredForTests();
  vi.restoreAllMocks();
  setBrowserBrainId(null);
  for (const document of created) document.destroy();
  created.length = 0;
  poolEntries.length = 0;
  globalThis.fetch = realFetch;
});

test.each([
  [
    'the app falls below the Cloud minimum version',
    () =>
      reportAppUpdateRequired({
        source: 'release-floor',
        appVersion: '0.84.1-cloud.1861',
        minAppVersion: '0.85.0',
      }),
  ],
  ['the account session ends', () => noteAccountSessionEnded()],
])('both page views and file actions stop taking edits once %s', async (_label, stopWrites) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const document = pageDocument();
  const page = () => document.getXmlFragment('default').toString();
  const source = () => document.getText('source').toString();
  const view = await openAsEditor(document);
  const visual = await editorElement('.ProseMirror');
  await typeAtEnd(visual, ' visual-before');
  await waitFor(() => expect(page()).toContain('visual-before'));
  await act(async () => view.rerender(pool(true)));
  const markdown = await editorElement('.cm-content');
  await typeAtEnd(markdown, ' source-before');
  await waitFor(() => expect(source()).toContain('source-before'));

  expect(getFileOpsCapabilities().createPage).toBe(true);
  const fileOpsChanged = vi.fn();
  const unsubscribe = subscribeToFileOpsCapabilities(fileOpsChanged);

  act(() => stopWrites());

  unsubscribe();
  expect(fileOpsChanged).toHaveBeenCalled();
  expect(Object.values(getFileOpsCapabilities()).some(Boolean)).toBe(false);

  await waitFor(() => expect(markdown.getAttribute('contenteditable')).toBe('false'));
  await typeAtEnd(markdown, ' source-after');
  await act(async () => view.rerender(pool(false)));
  await waitFor(() => expect(visual.getAttribute('contenteditable')).toBe('false'));
  await typeAtEnd(visual, ' visual-after');
  await nextFrame();
  expect(source()).not.toContain('source-after');
  expect(page()).not.toContain('visual-after');
  expect(markdown.textContent).not.toContain('source-after');
  expect(visual.textContent).not.toContain('visual-after');
});
