import { I18nProvider } from '@lingui/react';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { brainCapabilities, setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { i18n } from '@/lib/i18n';
import { publishStudioPaths } from '@/lib/studio-doc-views';
import { renderWithQueryClient } from '@/test-utils/render-with-query-client.test-helper';

vi.mock('./SkillToolbarControls', async () => {
  const actual =
    await vi.importActual<typeof import('./SkillToolbarControls')>('./SkillToolbarControls');
  return {
    ...actual,
    SkillToolbarController: ({ children }: Parameters<typeof actual.SkillToolbarController>[0]) =>
      children([
        {
          key: 'skill',
          priority: 1,
          inline: <span data-testid="skill-toolbar-probe" />,
          menu: null,
        },
      ]),
  };
});

const { DocumentPageActions } = await import('./DocumentPageActions');

const SKILL_DOC = '.claude/skills/release-notes/SKILL.md';

function showInStudio(...documentPaths: string[]) {
  publishStudioPaths(new Set(documentPaths));
}

function renderToolbar() {
  return renderWithQueryClient(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <DocumentPageActions
          activePath={SKILL_DOC}
          isSourceMode={false}
          sourceDisabled={false}
          onModeChange={() => {}}
          showAddPropertyButton={true}
          onAddProperty={() => {}}
        />
      </TooltipProvider>
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  showInStudio();
});

function expectSkillChrome() {
  expect(screen.getByTestId('skill-toolbar-probe')).toBeTruthy();
}

function expectFileChrome() {
  expect(screen.queryByTestId('skill-toolbar-probe')).toBeNull();
}

describe("EditorToolbar on a project skill's SKILL.md", () => {
  test('shows skill controls only in the Studio view', async () => {
    showInStudio(SKILL_DOC);
    renderToolbar();
    await screen.findByTestId('skill-toolbar-probe');
    expectSkillChrome();
    cleanup();

    showInStudio();
    renderToolbar();
    await screen.findByRole('button', { name: 'Markdown editor' });
    expectFileChrome();
  });

  test('swaps its chrome in place when the open tab switches view', async () => {
    showInStudio(SKILL_DOC);
    renderToolbar();
    await screen.findByTestId('skill-toolbar-probe');

    act(() => showInStudio());
    expectFileChrome();

    act(() => showInStudio(SKILL_DOC));
    expectSkillChrome();
  });

  test('shows skill chrome in the Studio view on the Cloud web app', async () => {
    const marker = markPageAsCloudWeb();
    onTestFinished(() => marker.remove());
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    onTestFinished(() => setBrowserBrainEntryAccess(null));
    expect(brainCapabilities().textDocuments).toBe('catalog');
    showInStudio(SKILL_DOC);
    renderToolbar();

    await screen.findByTestId('skill-toolbar-probe');
    expectSkillChrome();
  });
});
