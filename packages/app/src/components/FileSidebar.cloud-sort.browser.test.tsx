import { I18nProvider } from '@lingui/react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { i18n } from '@/lib/i18n';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';

const toasts = vi.hoisted(() => ({ shown: [] as import('@/lib/toast').Notice[] }));

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        toasts.shown.push(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

function PassThrough({ children, asChild: _asChild, ...props }: Record<string, unknown>) {
  return <div {...props}>{children as ReactNode}</div>;
}

vi.mock('@/components/FileTree', () => ({
  FileTree: ({ ref }: { ref?: (handle: unknown) => void }) => {
    useEffect(() => {
      ref?.({
        collapseAll: () => {},
        expandAll: () => {},
        getFolderState: () => ({ folderCount: 0, expandedCount: 0 }),
        isCreationTargetCleared: () => false,
        startCreating: () => {},
        subscribe: () => () => {},
      });
      return () => ref?.(null);
    }, [ref]);
    return <div data-testid="file-tree" />;
  },
}));
vi.mock('@/components/ConflictsSection', () => ({ ConflictsSection: () => null }));
vi.mock('@/components/SkillsSidebarSection', () => ({ SkillsSidebarSection: () => null }));
vi.mock(import('@/hooks/use-skills'), async (load) => ({
  ...(await load()),
  useSkills: () => ({
    status: 'ready',
    data: [],
    generation: 0,
    machineError: null,
    machinePending: false,
    refresh: () => {},
  }),
}));
vi.mock('@/components/ui/base-sidebar', () => ({
  Sidebar: PassThrough,
  SidebarContent: PassThrough,
  SidebarFooter: PassThrough,
  SidebarHeader: PassThrough,
  SidebarMenu: PassThrough,
  SidebarMenuItem: PassThrough,
  SidebarGroup: PassThrough,
  SidebarGroupContent: PassThrough,
  SidebarGroupLabel: PassThrough,
}));
vi.mock('@/components/FileSidebarProvider', () => ({
  FILE_SIDEBAR_ID: 'app-file-sidebar',
  FileSidebarFrame: ({ children }: { children?: import('react').ReactNode }) => children,
  FileSidebarRail: () => null,
  useFileSidebar: () => ({ state: 'expanded', toggleSidebar: () => {} }),
}));
vi.mock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', () => ({
  OpenInAgentEmptySpaceSubmenu: () => null,
}));
vi.mock('@/components/handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => ({ docContext: null, docPath: '', folderRelativePath: '' }),
  buildHandoffInput: () => ({ docContext: null, docPath: '', projectDir: '' }),
  buildBrainScopedHandoffInput: () => ({ docContext: null, docPath: '', projectDir: '' }),
  openInstallUrl: async () => {},
  startAgentThreadForInput: () => {},
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activePath: null, activeTarget: null }),
  isBlobRunnerNewTabId: () => false,
}));
vi.mock('@/lib/use-brain', () => ({ useBrain: () => null }));

const { FileSidebar } = await import('./FileSidebar');

beforeEach(() => {
  toasts.shown = [];
  localStorage.clear();
  setBrowserBrainId(TEST_LOCAL_BRAIN_ID);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  setBrowserBrainId(null);
});

async function mountSidebar(fixture = filesSettingsFixture()) {
  const { Wrapper } = fixture;
  render(
    <I18nProvider i18n={i18n}>
      <Wrapper>
        <TooltipProvider>
          <FileSidebar />
        </TooltipProvider>
      </Wrapper>
    </I18nProvider>,
  );
  await screen.findByTestId('file-tree');
  return fixture;
}

async function openSortMenu() {
  const fixture = await mountSidebar();
  await userEvent.click(await screen.findByRole('button', { name: 'Tree view options' }));
  const menu = await screen.findByTestId('tree-options-menu');
  await userEvent.click(within(menu).getByTestId('tree-options-sort'));
  return {
    fixture,
    lastModified: await screen.findByRole('menuitemradio', { name: 'Last modified' }),
  };
}

describe('the file sidebar sort for a brain on this computer', () => {
  test('each sort choice applies on this device, with no toast', async () => {
    const { fixture, lastModified } = await openSortMenu();
    expect(lastModified.getAttribute('aria-disabled')).toBeNull();

    await userEvent.click(lastModified);
    await vi.waitFor(async () =>
      expect((await fixture.reader.read()).settings['files.sortOrder']?.value).toBe('modified'),
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Tree view options' }));
    await userEvent.click(await screen.findByTestId('tree-options-sort'));
    expect(
      (await screen.findByRole('menuitemradio', { name: 'Last modified' })).getAttribute(
        'aria-checked',
      ),
    ).toBe('true');
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Unicode' }));

    await userEvent.click(await screen.findByRole('button', { name: 'Tree view options' }));
    await userEvent.click(await screen.findByTestId('tree-options-sort'));
    await userEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Reverse order' }));

    await vi.waitFor(async () =>
      expect((await fixture.reader.read()).settings).toMatchObject({
        'files.sortOrder': { value: 'modified' },
        'files.nameOrder': { value: 'unicode' },
        'files.sortReverse': { value: true },
      }),
    );
    expect(toasts.shown).toEqual([]);
  });
});

describe('the hidden files switch for a brain on this computer', () => {
  test('the tree options and the empty-space menu each flip it on this device, with no toast', async () => {
    const fixture = await mountSidebar();

    await userEvent.click(await screen.findByRole('button', { name: 'Tree view options' }));
    const treeOption = within(await screen.findByTestId('tree-options-menu')).getByTestId(
      'tree-options-show-hidden-files',
    );
    expect(treeOption.getAttribute('aria-disabled')).toBeNull();
    expect(treeOption.getAttribute('aria-describedby')).toBeNull();
    await userEvent.click(treeOption);
    await vi.waitFor(async () =>
      expect((await fixture.reader.read()).settings['files.showHidden']?.value).toBe(true),
    );

    await userEvent.click(screen.getByText('Files'), { button: 'right' });
    const emptySpaceOption = await screen.findByTestId('empty-space-menu-show-hidden-files');
    expect(emptySpaceOption.getAttribute('aria-checked')).toBe('true');
    await userEvent.click(emptySpaceOption);
    await vi.waitFor(async () =>
      expect((await fixture.reader.read()).settings['files.showHidden']?.value).toBe(false),
    );

    expect(toasts.shown).toEqual([]);
  });
});

test('a blocked hidden-files choice gives the focused item its repair reason and Escape returns to the trigger', async () => {
  const fixture = filesSettingsFixture();
  fixture.endpoint.answerLocal('device.brains.settings.get', () =>
    Response.json({
      settings: {
        'files.showHidden': {
          value: false,
          source: 'unusable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: { file: '/test/settings.yml', line: 3, column: 5, message: 'files' },
        },
      },
    }),
  );
  await mountSidebar(fixture);
  const trigger = await screen.findByRole('button', { name: 'Tree view options' });
  trigger.focus();
  await userEvent.keyboard('{ArrowDown}');
  const item = await screen.findByTestId('tree-options-show-hidden-files');
  await userEvent.keyboard('{Home}');
  await vi.waitFor(() => {
    expect(item).toHaveFocus();
    expect(item).toHaveAccessibleDescription(
      'To change this setting, fix line 3, column 5 of /test/settings.yml.',
    );
  });
  expect(item).toHaveAttribute('aria-disabled', 'true');
  expect(
    await screen.findByText('To change this setting, fix line 3, column 5 of /test/settings.yml.', {
      selector: '[data-slot="tooltip-content"]',
    }),
  ).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await vi.waitFor(() => {
    expect(screen.queryByTestId('tree-options-menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });
});

test.each([
  { source: 'unusable', note: "The saved value can't be used, so the default is in effect." },
  {
    source: 'misplaced',
    note: "files.showHidden is written as one key, so it isn't read. Write it nested instead: files: { showHidden: <value> }",
  },
])(
  'a $source hidden-files value shows its note on the default and a pick replaces it',
  async ({ source, note }) => {
    const fixture = filesSettingsFixture();
    fixture.endpoint.answerLocal('device.brains.settings.get', () =>
      Response.json({
        settings: {
          'files.showHidden': {
            value: false,
            source,
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      }),
    );
    await mountSidebar(fixture);
    const trigger = await screen.findByRole('button', { name: 'Tree view options' });
    await userEvent.click(trigger);
    const item = await screen.findByTestId('tree-options-show-hidden-files');
    await vi.waitFor(() => expect(item.textContent).toContain(note));
    expect(item).toHaveAccessibleName('Hidden files');
    expect(item).toHaveAccessibleDescription(note);
    expect(item).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(item);
    await vi.waitFor(() => expect(screen.queryByTestId('tree-options-menu')).toBeNull());
    await userEvent.click(trigger);
    const chosen = await screen.findByTestId('tree-options-show-hidden-files');
    await vi.waitFor(() => expect(chosen).toHaveAttribute('aria-checked', 'true'));
    expect(chosen.textContent).not.toContain(note);
  },
);

test('an unusable sort order keeps the checked choice named by its label and describes it with the note', async () => {
  const fixture = filesSettingsFixture();
  fixture.endpoint.answerLocal('device.brains.settings.get', () =>
    Response.json({
      settings: {
        'files.sortOrder': {
          value: 'default',
          source: 'unusable',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    }),
  );
  await mountSidebar(fixture);
  await userEvent.click(await screen.findByRole('button', { name: 'Tree view options' }));
  await userEvent.click(
    within(await screen.findByTestId('tree-options-menu')).getByTestId('tree-options-sort'),
  );
  const checked = await screen.findByTestId('tree-options-sort-default');
  await vi.waitFor(() =>
    expect(checked).toHaveAccessibleDescription(
      "The saved value can't be used, so the default is in effect.",
    ),
  );
  expect(checked).toHaveAccessibleName('Folders first');
  expect(checked).toHaveAttribute('aria-checked', 'true');
});

test('the sidebar offers disabled choices with their loading reason until this brain answers', async () => {
  const fixture = filesSettingsFixture();
  fixture.endpoint.holdNoneYet();
  await mountSidebar(fixture);
  const trigger = await screen.findByRole('button', { name: 'Tree view options' });
  await userEvent.click(trigger);
  const choice = await screen.findByTestId('tree-options-show-hidden-files');
  expect(choice).toHaveAttribute('aria-disabled', 'true');
  expect(choice).toHaveAccessibleDescription('Settings are still loading. Try again in a moment.');
  expect(await screen.findByTestId('tree-options-sort')).toHaveAttribute('aria-disabled', 'true');
  fixture.endpoint.serve();
  await vi.waitFor(() => expect(choice).not.toHaveAttribute('aria-disabled', 'true'));
});
