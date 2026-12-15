import type { FilePage } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPaneVisibilityStoreForTests } from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { HeaderPaneButtons } from './HeaderPaneButtons';
import { paneButton, paneUnit } from './pane-window.test-helper';

vi.mock('@/lib/use-collab-url', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-collab-url')>()),
  useCollabUrl: () => ({
    collabUrl: null,
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));
vi.mock('@/lib/use-brain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-brain')>()),
  useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
}));
vi.mock('@/hooks/use-conflicts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/use-conflicts')>()),
  useDocConflict: () => null,
}));
vi.mock('./SessionsHost', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./SessionsHost')>()),
  SessionsHost: () => null,
}));

const { DocumentProvider } = await import('@/editor/DocumentContext');
const { EditorPane } = await import('./EditorPane');
const { PageListProvider } = await import('./PageListContext');
await import('./SessionsHost');

afterEach(() => {
  cleanup();
  __resetPaneVisibilityStoreForTests();
  window.location.hash = '';
});

test('widening while a linked page is still loading moves focus from the Editor button into the editor pane', async () => {
  await page.viewport(600, 800);
  window.location.hash = '#/pending-page';
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      windowKind: 'main',
      config: { ptyAvailable: true, mcpLauncher: 'standard' },
      onMenuAction: () => () => {},
      editor: { notifyViewMenuStateChanged() {} },
      terminal: {
        getDockState: async () => ({ terminalVisible: false, agentPanelVisible: false }),
        setDockState() {},
        cliInstalledMap: async () => ({}),
      },
    },
  });
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      '/v1/brains/local/files'
      ? Promise.resolve(
          Response.json({
            items: [],
            nextCursor: null,
            folderRevision: null,
          } satisfies FilePage),
        )
      : beneath(input, init),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'okDesktop');
  });
  renderWithI18n(
    <TooltipProvider>
      <FileSidebarProvider>
        <DocumentProvider>
          <PageListProvider>
            <HeaderPaneButtons />
            <div className="flex h-[720px] w-full">
              <EditorPane />
            </div>
          </PageListProvider>
        </DocumentProvider>
      </FileSidebarProvider>
    </TooltipProvider>,
  );
  await expect.element(page.getByRole('status', { name: 'Loading document' })).toBeVisible();
  paneButton('Editor').element().focus();
  await expect.element(paneButton('Editor')).toHaveFocus();

  await page.viewport(1280, 800);
  await expect.element(paneButton('Editor')).not.toBeInTheDocument();
  await expect.element(page.getByRole('status', { name: 'Loading document' })).toBeVisible();
  expect(paneUnit('editor').contains(document.activeElement)).toBe(true);
});
