import { I18nProvider } from '@lingui/react';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/base-context-menu';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { i18n } from '@/lib/i18n';
import { render } from '@/test-utils/render-with-queries.test-helper';
import { pageListDouble } from './page-list-double.test-helper';

vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/handbook', pathSeparator: '/' }),
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
}));
vi.mock('@/components/handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  buildBrainScopedHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: vi.fn() }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['guides/onboarding.md']) }),
}));

const { EditorTabTargetMenuItems } = await import('./EditorTabTargetMenuItems');

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
});

async function openTabMenuAs(role: 'viewer' | 'editor') {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  render(
    <I18nProvider i18n={i18n}>
      <ContextMenu>
        <ContextMenuTrigger>onboarding</ContextMenuTrigger>
        <ContextMenuContent>
          <EditorTabTargetMenuItems
            target={{
              kind: 'doc',
              target: 'guides/onboarding.md',
              documentPath: 'guides/onboarding.md',
            }}
            onRename={() => {}}
          />
        </ContextMenuContent>
      </ContextMenu>
    </I18nProvider>,
  );
  await userEvent.click(screen.getByText('onboarding'), { button: 'right' });
  return screen.findByRole('menu');
}

const FILE_CHANGING_ITEMS = [/^Duplicate/, /^Rename/, /^Delete/];

describe('the tab menu of a page for each brain role', () => {
  test('a Brain Viewer is offered no way to duplicate, rename or delete the page', async () => {
    await openTabMenuAs('viewer');

    expect(await screen.findByRole('menuitem', { name: /^Copy path/ })).toBeTruthy();
    for (const name of FILE_CHANGING_ITEMS)
      expect(screen.queryByRole('menuitem', { name })).toBeNull();
  });

  test('a Brain Editor is offered duplicate, rename and delete', async () => {
    await openTabMenuAs('editor');

    for (const name of FILE_CHANGING_ITEMS)
      expect(await screen.findByRole('menuitem', { name })).toBeTruthy();
  });
});
