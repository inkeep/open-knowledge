import { EditorView } from '@codemirror/view';
import { cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { DEFAULT_DOCK_TREE } from '@/lib/dock-tree';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { filePageAnswer, isFileListRequest } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { skillFileNavigationTarget } from './navigation-targets';

vi.mock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: 'ws://localhost:1/collab',
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));
vi.mock('@/lib/server-info-refresh', () => ({
  refreshServerInfo: async () => {},
  startServerInfoRefresh: () => () => {},
}));
vi.mock('@/components/PropertyContext', () => ({
  PropertyProvider: ({ children }: { children: ReactNode }) => children,
  useProperties: () => ({ requestAddProperty: () => {} }),
}));
vi.mock('@/hooks/use-document-stats', () => ({ useDocumentStats: () => null }));
vi.mock('@/hooks/use-conflicts', () => ({
  useDocConflict: () => null,
  useConflicts: () => ({ conflicts: [], loading: false, error: null, refresh: () => {} }),
}));
vi.mock('@/presence/use-sync-status', () => ({ useSyncStatus: () => 'synced' }));
vi.mock('@/components/BottomComposer', () => ({ BottomComposer: () => null }));
vi.mock('@/components/EditorFooter', () => ({ EditorFooter: () => null }));
vi.mock('@/components/EmptyEditorState', () => ({ EmptyEditorState: () => null }));

const { DocumentProvider, useDocumentContext } = await import('@/editor/DocumentContext');
const { useCreateBlankSkill } = await import('@/hooks/use-create-blank-skill');
const { useOpenSkill } = await import('@/hooks/use-open-skill');
const { EditorArea } = await import('./EditorArea');
const { PageListProvider } = await import('./PageListContext');

const stored = '# Stored\n';
const blank = '---\nname: blank-skill\ndescription: Start writing.\n---\n';
const draft = '# Stored\n\n## Kept draft\n';
let created = false;

function SkillNavigation() {
  const { createBlank } = useCreateBlankSkill();
  const openSkill = useOpenSkill();
  const { openTarget } = useDocumentContext();
  return (
    <div className="flex h-[720px] w-full flex-col">
      <nav aria-label="Skill fixture actions">
        <Button onClick={() => openSkill('global', 'demo')}>Open stored skill</Button>
        <Button onClick={() => openSkill('global', 'blank-skill')}>Open blank skill</Button>
        <Button
          onClick={() =>
            openTarget(
              skillFileNavigationTarget({
                scope: 'global',
                name: 'demo',
                path: 'references/guide.md',
              }),
            )
          }
        >
          Open guide
        </Button>
        <Button
          onClick={() =>
            createBlank('global', { name: 'blank-skill', description: 'Start writing.' })
          }
        >
          Create global skill
        </Button>
      </nav>
      <EditorArea
        editorMode="wysiwyg"
        onModeChange={() => {}}
        activeTab="timeline"
        onActiveTabChange={() => {}}
        dockTree={DEFAULT_DOCK_TREE}
        onDockTreeChange={() => {}}
      />
    </div>
  );
}

function renderWorkspace() {
  renderWithI18n(
    <TooltipProvider>
      <FileSidebarProvider>
        <DocumentProvider>
          <PageListProvider>
            <SkillNavigation />
          </PageListProvider>
        </DocumentProvider>
      </FileSidebarProvider>
    </TooltipProvider>,
  );
}

function sourceBytes() {
  const content = document.querySelector<HTMLElement>('.cm-content');
  expect(content).not.toBeNull();
  if (content === null) throw new Error('The source editor is absent');
  const view = EditorView.findFromDOM(content);
  expect(view).not.toBeNull();
  if (view === null) throw new Error('The source editor has no CodeMirror view');
  return view.state.doc.toString();
}

async function openStored() {
  renderWorkspace();
  await page.getByRole('button', { name: 'Open stored skill', exact: true }).click();
  await screen.findByRole('heading', { name: 'Stored' });
}

async function enterDraft() {
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await waitFor(() => expect(sourceBytes()).toBe(stored));
  const content = page.getByRole('textbox');
  await content.click();
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}');
  await userEvent.keyboard('{Enter}## Kept draft{Enter}');
  await waitFor(() => expect(sourceBytes()).toBe(draft));
}

async function leaveAndReturn() {
  const pane = document.querySelector('[data-editor-pane-id]');
  expect(pane).not.toBeNull();
  const paneId = pane?.getAttribute('data-editor-pane-id');
  await page.getByRole('button', { name: 'Open guide', exact: true }).click();
  await screen.findByRole('heading', { name: 'Guide' });
  await page.getByRole('button', { name: 'SKILL.md', exact: true }).click();
  await waitFor(() => expect(document.body.textContent).toContain('Kept draft'));
  expect(document.querySelector('[data-editor-pane-id]')?.getAttribute('data-editor-pane-id')).toBe(
    paneId,
  );
}

describe.each(['sqlite', 'cloud-in-electron'] as const)(
  'real global skill navigation (%s)',
  (runtime) => {
    beforeEach(() => {
      created = false;
      window.localStorage.clear();
      window.location.hash = '';
      setBrainRuntime(true);
      const endpoint = serveDeviceSkills();
      endpoint.answerLocal('device.skills.update', async (request) => {
        expect(new URL(request.url).pathname).toBe('/v1/local/device/skills/blank-skill');
        expect(await request.json()).toMatchObject({
          frontmatter: { name: 'blank-skill', description: 'Start writing.' },
          body: '',
        });
        created = true;
        return { skill: deviceSkill('blank-skill'), created: true };
      });
      endpoint.answerLocal('device.skills.files.get', (request) => {
        const { pathname, searchParams } = new URL(request.url);
        const path = searchParams.get('path') ?? '';
        const text = pathname.includes('/blank-skill/')
          ? blank
          : path === 'SKILL.md'
            ? stored
            : '# Guide\n';
        return { path, text, etag: '"sha256-fixture"' };
      });
      if (runtime === 'cloud-in-electron') {
        Object.defineProperty(window, 'okDesktop', {
          configurable: true,
          value: {
            config: {
              mcpLauncher: 'cloud',
              projectPath: '',
              capabilities: { localFs: false },
            },
            agents: {
              endpoint: async () => ({
                brainId: null,
                endpoint: { apiBase: 'http://localhost:5173/', token: 'test' },
              }),
            },
          },
        });
      }
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const url = new URL(String(input), location.origin);
        if (url.pathname.endsWith('/skills')) {
          return Response.json({ skills: [], truncated: false });
        }
        if (isFileListRequest(url)) return filePageAnswer([]);
        return new Response('Fixture has no collaboration service', { status: 503 });
      });
    });

    afterEach(() => {
      cleanup();
      switchBrainScope(getBrainScope());
      vi.unstubAllGlobals();
      Reflect.deleteProperty(window, 'okDesktop');
      setBrainRuntime(false);
      window.localStorage.clear();
      window.location.hash = '';
    });

    test('ordinary blank files open in Preview through real navigation', async () => {
      renderWorkspace();
      await page.getByRole('button', { name: 'Open blank skill', exact: true }).click();
      await screen.findByText('Start writing.');
      expect(screen.getByRole('button', { name: 'Edit' })).toBeVisible();
      expect(document.querySelector('.cm-editor')).toBeNull();
    });

    test('shows a blank tab after leaving a pending page address', async () => {
      window.location.hash = '#/pending-page';
      renderWorkspace();
      await expect.element(page.getByRole('status', { name: 'Loading document' })).toBeVisible();

      await page.getByRole('button', { name: 'Open stored skill', exact: true }).click();
      await screen.findByRole('heading', { name: 'Stored' });
      await page.getByTestId('editor-new-tab-button').click();

      expect(window.location.hash).toBe('');
      await expect.element(page.getByTestId('editor-new-tab-placeholder-button')).toBeVisible();
    });

    test('global creation reaches source through real navigation', async () => {
      renderWorkspace();
      await page.getByRole('button', { name: 'Create global skill', exact: true }).click();
      await waitFor(() => expect(document.body.textContent).toContain('Start writing.'));
      expect(created).toBe(true);
      expect(document.querySelector('.cm-editor')).not.toBeNull();
      expect(sourceBytes()).toBe(blank);
    });

    test('real tab return restores the retained source draft', async () => {
      await openStored();
      await enterDraft();
      await leaveAndReturn();
      expect(document.querySelector('.cm-editor')).not.toBeNull();
      expect(sourceBytes()).toBe(draft);
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    test('explicit dirty Preview survives real tab return', async () => {
      await openStored();
      await enterDraft();
      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      await screen.findByRole('heading', { name: 'Kept draft' });
      await leaveAndReturn();
      expect(screen.getByRole('heading', { name: 'Kept draft' })).toBeVisible();
      expect(document.querySelector('.cm-editor')).toBeNull();
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      await waitFor(() => expect(sourceBytes()).toBe(draft));
    });

    test('Preview does not reopen or focus obsolete prose find', async () => {
      await openStored();
      await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
      await page.getByRole('textbox', { name: 'Find in file' }).fill('Stored');
      expect(screen.getByRole('textbox', { name: 'Find in file' })).toHaveFocus();
      await userEvent.keyboard('{Tab}{Tab}{Tab}{Tab}');
      expect(screen.getByRole('button', { name: 'Edit' })).toHaveFocus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(sourceBytes()).toBe(stored));
      expect(screen.queryByRole('textbox', { name: 'Find in file' })).toBeNull();
      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      await screen.findByRole('heading', { name: 'Stored' });
      expect(screen.queryByRole('textbox', { name: 'Find in file' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Edit' })).toHaveFocus();
    });
  },
);
