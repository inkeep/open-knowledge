import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createQueryClient } from '@/lib/data/query-client';
import { publishStudioDocNames } from '@/lib/studio-doc-views';
import { createSlidevSettingFixture } from '@/settings/root/slidev-setting.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const SKILL_PAGE = '.agents/skills/review/SKILL.md';
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ readOnlyDocument: undefined }),
  useOptionalDocumentContext: () => ({ readOnlyDocument: undefined }),
}));
vi.mock('./SkillToolbarControls', async () => {
  const actual =
    await vi.importActual<typeof import('./SkillToolbarControls')>('./SkillToolbarControls');
  return {
    ...actual,
    SkillToolbarController: ({ children }: Parameters<typeof actual.SkillToolbarController>[0]) =>
      children([{ key: 'skill', priority: 1, inline: <Button>Move skill</Button>, menu: null }]),
  };
});

vi.mock('./SlidesToolbarControls', async () => {
  const actual =
    await vi.importActual<typeof import('./SlidesToolbarControls')>('./SlidesToolbarControls');
  return {
    ...actual,
    SlidesToolbarController: ({ children }: Parameters<typeof actual.SlidesToolbarController>[0]) =>
      children({
        renderControls: () => <button type="button">Open in Slidev</button>,
      }),
  };
});

const { DocumentPageActions } = await import('./DocumentPageActions');

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  publishStudioDocNames(new Set());
});

function showCloudBrainWindow(brainId: string): void {
  const id = parseCloudBrainId(brainId);
  const server = parseCloudServer('https://cloud.example');
  if (id === undefined || server === undefined) throw new Error('a fixture value was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'ada' },
      workspaceId: 'w-1',
      brainId: id,
    },
    name: 'Cloud brain',
  });
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    windowKind: 'main',
    config: {},
    platform: 'darwin',
    slides: {
      pluginStatus: async () => ({
        status: { state: 'ready' },
        size: { downloadMB: 164, installedMB: 531 },
      }),
    },
  };
}

async function renderSkillToolbarAs(role: 'viewer' | 'editor') {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  publishStudioDocNames(new Set([SKILL_PAGE]));
  await act(async () => {
    renderWithI18n(
      <QueryClientProvider client={createQueryClient()}>
        <TooltipProvider>
          <DocumentPageActions
            activeDocName={SKILL_PAGE}
            isSourceMode={false}
            sourceDisabled={false}
            onModeChange={() => {}}
            showAddPropertyButton
            onAddProperty={() => {}}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  if (role === 'editor') await screen.findByRole('button', { name: 'Move skill' });
  return screen.getByTestId('editor-toolbar');
}

describe('EditorToolbar on a skill in the Studio view for each brain role', () => {
  test('a Brain Viewer gets no skill controls and no Add properties', async () => {
    const toolbar = await renderSkillToolbarAs('viewer');

    expect(within(toolbar).getByRole('button', { name: 'Markdown editor' })).toBeVisible();
    expect(within(toolbar).queryByRole('button', { name: 'Move skill' })).toBeNull();
    expect(within(toolbar).queryByRole('button', { name: /Add properties/ })).toBeNull();
  });

  test('a Brain Editor gets the skill controls', async () => {
    const toolbar = await renderSkillToolbarAs('editor');

    expect(await within(toolbar).findByRole('button', { name: 'Move skill' })).toBeTruthy();
  });
});

describe('EditorToolbar on a slide deck for each brain role', () => {
  test.each(['viewer', 'editor'] as const)(
    'a Brain %s can open the deck in Slidev',
    async (role) => {
      const { Wrapper } = await createSlidevSettingFixture(true);
      setBrowserBrainId('11111111-2222-4333-8444-555555555555');
      bindBrowserBrainPrincipal(brainPrincipalFor(role));
      showCloudBrainWindow('11111111-2222-4333-8444-555555555555');
      await act(async () => {
        renderWithI18n(
          <Wrapper>
            <TooltipProvider>
              <DocumentPageActions
                activeDocName="talks/launch.md"
                activeProvider={{} as never}
                isSourceMode={false}
                sourceDisabled={false}
                onModeChange={() => {}}
                showAddPropertyButton={false}
                onAddProperty={() => {}}
              />
            </TooltipProvider>
          </Wrapper>,
        );
      });

      expect(
        await within(screen.getByTestId('editor-toolbar')).findByRole('button', {
          name: 'Open in Slidev',
        }),
      ).toBeTruthy();
    },
  );
});
