import { screen, waitFor } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const moveSkillScope = vi.fn<typeof import('@/lib/skills-api')['moveSkillScope']>(
  async ({ toScope }) => ({
    ok: true,
    scope: toScope,
    droppedLocations: [],
  }),
);

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      getCommittedWorkspace: createEmptyEditorWorkspace,
      remapTabIds: () => {},
    }),
  };
});
vi.doMock('@/lib/skills-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/skills-api')>();
  return {
    ...actual,
    moveSkillScope,
  };
});
vi.doMock('@/hooks/use-skills', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-skills')>();
  return {
    ...actual,
    useSkills: () => ({ status: 'idle' }),
  };
});

const { useSkillScopeMove } = await import('./use-skill-scope-move');

function Harness() {
  const move = useSkillScopeMove({ scope: 'project', name: 'foo' });
  return (
    <>
      <button type="button" onClick={() => move.requestMove('global')}>
        pick-global
      </button>
      {move.dialog}
    </>
  );
}

describe('useSkillScopeMove — confirm before move', () => {
  test('picking a level stages a confirm dialog and does not relocate until confirmed', async () => {
    renderWithI18n(<Harness />);

    await userEvent.click(screen.getByText('pick-global'));
    expect(moveSkillScope).not.toHaveBeenCalled();

    await userEvent.click(await screen.findByTestId('skill-scope-move-confirm'));
    await waitFor(() => expect(moveSkillScope).toHaveBeenCalledTimes(1));
    expect(moveSkillScope.mock.calls[0]?.[0]).toEqual({
      name: 'foo',
      fromScope: 'project',
      toScope: 'global',
    });
  });
});
