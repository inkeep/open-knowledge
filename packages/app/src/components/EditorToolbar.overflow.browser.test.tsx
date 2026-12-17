import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { Input } from '@/components/ui/input';
import { TooltipProvider as LegacyTooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { createQueryClient } from '@/lib/data/query-client';
import type { installSkill } from '@/lib/skills-api';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentExport } from './publish/PageExportActions';
import { SkillFileCreateDialog } from './SkillFileCreateDialog';

const controllerLoad = vi.hoisted(() => ({
  ready: Promise.withResolvers<void>(),
  release: Promise.withResolvers<void>(),
}));
vi.mock('./SkillToolbarControls', async () => {
  const actual =
    await vi.importActual<typeof import('./SkillToolbarControls')>('./SkillToolbarControls');
  controllerLoad.ready.resolve();
  await controllerLoad.release.promise;
  return actual;
});

type MoveAnswer = Awaited<ReturnType<typeof installSkill>>;

const calls = vi.hoisted(() => ({
  addProperty: vi.fn(),
  createFile: vi.fn(),
  install: vi.fn(async (_skill: unknown, hosts: string[]) => ({ ok: true, hosts })),
  mode: vi.fn(),
  aliasSubscribers: false,
  moves: [] as PromiseWithResolvers<MoveAnswer>[],
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    installSkill: () => {
      const answer = Promise.withResolvers<MoveAnswer>();
      calls.moves.push(answer);
      return answer.promise;
    },
  };
});
vi.mock('@/cloud-web/file-access', () => ({ useFileAccess: () => null }));
vi.mock('@/editor/document-access', () => ({
  useDocumentAccess: () => ({ canEdit: true, writeHold: null }),
}));
vi.mock('./use-document-editor-kind', () => ({ useDocumentEditorKind: () => 'markdown' }));
vi.mock('@/hooks/use-skills', () => ({
  useSkills: () => ({
    status: 'ready',
    data: [
      {
        scope: 'global',
        name: 'header-preview',
        path: '/skills/header-preview',
        description: '',
        installed: true,
        hosts: calls.aliasSubscribers ? ['claude'] : ['claude', 'codex', 'cursor'],
        hostAliases: calls.aliasSubscribers ? { cursor: '.codex/skills' } : {},
      },
    ],
  }),
  whenSkillsListShows: () => Promise.resolve(),
}));
vi.mock('@/lib/device-skills', async () => {
  const actual = await vi.importActual<typeof import('@/lib/device-skills')>('@/lib/device-skills');
  return { ...actual, machineSkillsHidden: () => false };
});
vi.mock('@/hooks/use-skill-scope-move', () => ({
  useSkillScopeMove: () => ({ requestMove: () => {}, dialog: null }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTarget: () => {} }),
}));
vi.mock('./skill-actions', () => ({
  useSkillActions: () => {
    const [creating, setCreating] = useState(false);
    return {
      installingName: null,
      install: calls.install,
      requestFileCreate: () => {
        calls.createFile();
        setCreating(true);
      },
      dialogs: (
        <SkillFileCreateDialog
          target={
            creating
              ? {
                  skill: {
                    scope: 'global',
                    name: 'header-preview',
                    path: '/skills/header-preview',
                    description: '',
                    installed: true,
                    hosts: ['claude'],
                  },
                }
              : null
          }
          onOpenChange={setCreating}
        />
      ),
    };
  },
}));
vi.mock('@/editor/active-editor', async () => {
  const actual =
    await vi.importActual<typeof import('@/editor/active-editor')>('@/editor/active-editor');
  return {
    ...actual,
    getEditorForDoc: () => ({
      isDestroyed: false,
      editorView: { dom: document.createElement('div') },
    }),
  };
});
vi.mock('@/lib/publish/page-summary-loader', async () => {
  const actual = await vi.importActual<typeof import('@/lib/publish/page-summary-loader')>(
    '@/lib/publish/page-summary-loader',
  );
  return { ...actual, summaryOnDemand: async () => ({ title: 'Plain document' }) };
});
const { DocumentPageActions } = await import('./DocumentPageActions');

beforeEach(({ task }) => {
  if (!task.name.includes('cold skill loading')) controllerLoad.release.resolve();
});

afterEach(() => {
  controllerLoad.release.resolve();
  cleanup();
  vi.clearAllMocks();
  calls.aliasSubscribers = false;
  calls.moves.length = 0;
  switchBrainScope({ brainPath: null });
  vi.restoreAllMocks();
});

const shareAction = (
  <Button size="sm" variant="ghost">
    Share
  </Button>
);

function skillToolbar(width: number, primaryActions: ReactNode = shareAction) {
  return (
    <QueryClientProvider client={createQueryClient()}>
      <LegacyTooltipProvider>
        <TooltipProvider>
          <div style={{ position: 'relative', width }}>
            <DocumentPageActions
              activePath="__skill__/global/header-preview"
              isSourceMode={false}
              sourceDisabled={false}
              onModeChange={calls.mode}
              showAddPropertyButton
              onAddProperty={calls.addProperty}
              sharing={{ inline: primaryActions }}
            />
          </div>
        </TooltipProvider>
      </LegacyTooltipProvider>
    </QueryClientProvider>
  );
}

async function renderNarrowToolbar(width = 320) {
  const user = userEvent;
  const rendered = renderWithI18n(skillToolbar(width));
  await screen.findByRole('button', { name: 'More actions' });
  return { user, ...rendered };
}

test('cold skill loading keeps Share open and exposes only loaded skill actions', async () => {
  function Share() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button onClick={() => setOpen(true)}>Share</Button>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent>
            <DialogTitle>Share settings</DialogTitle>
            <Input aria-label="Share note" />
          </DialogContent>
        </Dialog>
      </>
    );
  }
  renderWithI18n(skillToolbar(320, <Share />));
  try {
    await act(async () => {
      await controllerLoad.ready.promise;
    });
    const share = screen.getByRole('button', { name: 'Share' });
    await userEvent.click(share);
    await userEvent.fill(screen.getByRole('textbox', { name: 'Share note' }), 'Keep this draft');
    expect(screen.queryByTestId('editor-toolbar-overflow')).toBeNull();
    await act(async () => {
      controllerLoad.release.resolve();
    });
    await waitFor(() =>
      expect(
        within(screen.getByTestId('editor-toolbar')).getByTestId('skill-editor-new-file'),
      ).toBeInTheDocument(),
    );
    expect(screen.getByRole('dialog', { name: 'Share settings' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Share note' })).toHaveValue('Keep this draft');
    expect(share.isConnected).toBe(true);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    expect(await screen.findByRole('menuitem', { name: 'New file in this skill' })).toBeVisible();
  } finally {
    controllerLoad.release.resolve();
  }
});

test('keeps Share and the mode toggle accessible while secondary skill actions overflow', async () => {
  const { user, container } = await renderNarrowToolbar(130);
  expect(screen.getByRole('button', { name: 'Share' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Markdown editor' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'More actions' }));
  expect(await screen.findByRole('menuitem', { name: 'New file in this skill' })).toBeVisible();
  expect(await screen.findByRole('menuitem', { name: 'Add properties' })).toBeVisible();
  expect(screen.queryByRole('separator')).toBeNull();
  await user.click(await screen.findByRole('menuitem', { name: 'Add properties' }));
  expect(calls.addProperty).toHaveBeenCalledOnce();
  await act(async () => {
    (container.firstElementChild as HTMLElement).style.width = '1440px';
  });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Move to .agents' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Markdown editor' })).toBeVisible();
});

test('keeps the New file dialog mounted after its overflow action closes the menu', async () => {
  const { user, container } = await renderNarrowToolbar();
  const trigger = screen.getByRole('button', { name: 'More actions' });
  await user.click(trigger);
  const menu = await screen.findByRole('menu');
  await user.click(await screen.findByRole('menuitem', { name: 'New file in this skill' }));
  expect(calls.createFile).toHaveBeenCalledOnce();
  expect(await screen.findByRole('dialog', { name: 'New skill file' })).toBeVisible();
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
  await waitFor(() => expect(menu.checkVisibility()).toBe(false));
  await user.fill(screen.getByRole('textbox', { name: 'Path' }), 'references/kept.md');
  await act(async () => {
    (container.firstElementChild as HTMLElement).style.width = '1440px';
  });
  await waitFor(() => expect(trigger.isConnected).toBe(false));
  expect(screen.getByRole('dialog', { name: 'New skill file' })).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'Path' })).toHaveValue('references/kept.md');
});

test('keeps Move to .agents in the shared overflow menu', async () => {
  const { user } = await renderNarrowToolbar();
  await user.click(screen.getByRole('button', { name: 'More actions' }));
  expect(await screen.findByRole('menuitem', { name: 'Move to .agents' })).toBeVisible();
});

test('a refused Move to .agents chosen in the overflow menu shows its cause there with Try again', async () => {
  const { user } = await renderNarrowToolbar();
  await user.click(screen.getByRole('button', { name: 'More actions' }));
  const menu = await screen.findByRole('menu');
  await user.click(await screen.findByRole('menuitem', { name: 'Move to .agents' }));
  expect(calls.moves).toHaveLength(1);
  await waitFor(() => expect(menu.checkVisibility()).toBe(false));
  await user.click(screen.getByRole('button', { name: 'More actions' }));
  const pendingMove = await screen.findByRole('menuitem', { name: 'Moving to .agents' });
  expect(pendingMove).toHaveAttribute('aria-disabled', 'true');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(menu.checkVisibility()).toBe(false));
  await act(async () => {
    calls.moves[0]?.resolve({ ok: false, error: 'changed', reason: 'changed' });
  });
  await waitFor(() => expect(screen.getByRole('button', { name: 'More actions' })).toBeVisible());
  await user.click(screen.getByRole('button', { name: 'More actions' }));
  const reopened = await screen.findByRole('menu');
  const name = within(reopened).getByText('header-preview');
  const message = name.closest('[data-slot="dropdown-menu-label"]');
  expect(getComputedStyle(name).fontWeight).toBe('600');
  expect(message).toBeVisible();
  expect(message).toHaveTextContent(
    "Couldn't move header-preview to ~/.agents/skills. It changed while it was moving. Try again.",
  );
  expect(within(reopened).getByRole('menuitem', { name: 'Try again' })).toBeVisible();
});

test('a plain document shares one overflow for real export and Add properties', async () => {
  const document = new Y.Doc();
  const markdown = '# Export this document\n\nKept source.\n';
  document.getText('source').insert(0, markdown);
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({ websocketProvider, name: 'plain-export', document });
  const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  try {
    renderWithI18n(
      <QueryClientProvider client={createQueryClient()}>
        <LegacyTooltipProvider>
          <TooltipProvider>
            <div style={{ position: 'relative', width: 136 }}>
              <DocumentPageActions
                activePath="plain-export"
                isSourceMode={false}
                sourceDisabled={false}
                onModeChange={() => {}}
                showAddPropertyButton
                onAddProperty={calls.addProperty}
                sharing={{ inline: <Button size="sm">Share</Button> }}
                renderExport={(menu) => (
                  <DocumentExport
                    documentPath="plain-export"
                    provider={provider}
                    printable={false}
                    menu={menu}
                  />
                )}
              />
            </div>
          </TooltipProvider>
        </LegacyTooltipProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('button', { name: 'More actions' })).toBeVisible();
    expect(screen.getAllByRole('button', { name: 'More actions' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Share' })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Add properties' })).toBeVisible();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Copy page' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy as Markdown' }));
    expect(written).toHaveBeenCalledWith(markdown);
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Add properties' }));
    expect(calls.addProperty).toHaveBeenCalledOnce();
  } finally {
    provider.destroy();
    websocketProvider.destroy();
    document.destroy();
  }
});

test('PDF export returns focus to the surviving trigger across resizes from either menu', async ({
  onTestFinished,
}) => {
  await Promise.all([import('@/lib/print-page'), import('@/lib/publish/page-summary-loader')]);
  const compactWidth = '136px';
  const document = new Y.Doc();
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({ websocketProvider, name: 'print-export', document });
  try {
    const { container } = renderWithI18n(
      <QueryClientProvider client={createQueryClient()}>
        <LegacyTooltipProvider>
          <TooltipProvider>
            <div style={{ position: 'relative', width: compactWidth }}>
              <DocumentPageActions
                activePath="print-export"
                isSourceMode={false}
                sourceDisabled={false}
                onModeChange={() => {}}
                showAddPropertyButton
                onAddProperty={() => {}}
                sharing={{ inline: <Button size="sm">Share</Button> }}
                renderExport={(menu) => (
                  <DocumentExport
                    documentPath="print-export"
                    provider={provider}
                    printable
                    menu={menu}
                  />
                )}
              />
            </div>
          </TooltipProvider>
        </LegacyTooltipProvider>
      </QueryClientProvider>,
    );
    const frames: Window[] = [];
    const observer = new MutationObserver(() => {
      const frame = window.document.querySelector<HTMLIFrameElement>('iframe[data-ok-print-frame]');
      const view = frame?.contentWindow;
      if (view) view.print = () => frames.push(view);
    });
    observer.observe(window.document.body, { childList: true });
    onTestFinished(() => {
      observer.disconnect();
      window.document.querySelector('iframe[data-ok-print-frame]')?.remove();
    });
    const host = container.firstElementChild;
    if (!(host instanceof HTMLElement)) throw new Error('Missing action host');
    for (const [from, width, to] of [
      ['More actions', compactWidth, 'More actions'],
      ['More actions', '1440px', 'Copy page'],
      ['Copy page', compactWidth, 'More actions'],
    ] as const) {
      await userEvent.click(await screen.findByRole('button', { name: from }));
      if (from === 'More actions')
        await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy page' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Export as PDF' }));
      await waitFor(() => expect(frames).toHaveLength(1));
      host.style.width = width;
      const surviving = await screen.findByRole('button', { name: to });
      const view = frames.shift();
      if (!view) throw new Error('The page was not printed');
      view.dispatchEvent(new Event('afterprint'));
      await waitFor(() => expect(surviving).toHaveFocus());
    }
  } finally {
    provider.destroy();
    websocketProvider.destroy();
    document.destroy();
  }
});

test('the compact overflow menu still shows which folders hold the skill', async () => {
  const { user } = await renderNarrowToolbar();
  await user.click(screen.getByRole('button', { name: 'More actions' }));
  const menu = await screen.findByRole('menu');
  expect(within(menu).getByTestId('skill-folder-icons')).toBeVisible();
});

test('a refused Move from the inline toolbar keeps it inline with focus on Try again', async () => {
  renderWithI18n(skillToolbar(950));
  const move = await screen.findByRole('button', { name: 'Move to .agents' });
  expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
  await userEvent.click(move);
  await act(async () => {
    calls.moves[0]?.resolve({ ok: false, error: 'changed', reason: 'changed' });
  });
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(retry).toHaveAccessibleDescription(
    /^Couldn't move header-preview to ~\/\.agents\/skills\. It changed while it was moving\. Try again\. changed$/,
  );
  await waitFor(() => expect(retry).toHaveFocus());
  expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

async function focusAfterOverflowMove(answer: MoveAnswer) {
  const { user } = await renderNarrowToolbar();
  const trigger = screen.getByRole('button', { name: 'More actions' });
  await user.click(trigger);
  const menu = await screen.findByRole('menu');
  await user.click(await screen.findByRole('menuitem', { name: 'Move to .agents' }));
  await waitFor(() => expect(menu.checkVisibility()).toBe(false));
  await act(async () => {
    calls.moves[0]?.resolve(answer);
  });
  const toolbar = screen.getByTestId('editor-toolbar');
  const outsideToolbar: (Element | null)[] = [];
  for (let frame = 0; frame < 30; frame++) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const active = document.activeElement;
    if (!toolbar.contains(active)) outsideToolbar.push(active);
  }
  expect(outsideToolbar).toEqual([]);
}

test('a refused Move chosen in the overflow menu keeps focus in the toolbar', async () => {
  await focusAfterOverflowMove({ ok: false, error: 'taken', reason: 'name-taken' });
});

test('a successful Move chosen in the overflow menu keeps focus in the toolbar', async () => {
  await focusAfterOverflowMove({
    ok: true,
    hosts: ['agents', 'claude', 'codex', 'cursor'],
    scripts: false,
    warnings: [],
    warningCodes: [],
  });
});
