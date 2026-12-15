import type {
  SkillMoveStateCode,
  SkillRetentionLedgerCode,
  SkillSourceStateCode,
} from '@inkeep/openknowledge-core';
import { interpretSkillMoveFailure } from '@inkeep/openknowledge-core';
import { I18nProvider } from '@lingui/react';
import { renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createEmptyEditorWorkspace, focusedPane } from '@/editor/editor-panes';
import { skillFileTabId } from '@/editor/editor-tabs';
import { i18n } from '@/lib/i18n';
import { type Notice, toast, toastId } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';

const remapTabIds = vi.fn();
const openTab = skillFileTabId({
  scope: 'global',
  name: 'improve-codebase-architecture',
  path: 'SKILL.md',
});

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    getCommittedWorkspace: () => {
      const workspace = createEmptyEditorWorkspace();
      return {
        ...workspace,
        panes: [{ ...focusedPane(workspace), openTabs: [openTab], activeTabId: openTab }],
      };
    },
    remapTabIds,
  }),
}));
vi.doMock('@/hooks/use-skills', () => ({
  useSkills: () => ({ status: 'loading' }),
}));
vi.doMock('@/lib/skill-scope', () => ({
  useSkillScopeLabels: () => ({ project: 'Project', global: 'Global' }),
}));
const beginSkillRelocation = vi.fn();
const endSkillRelocation = vi.fn();
vi.doMock('@/lib/documents-events', async () => ({
  ...(await vi.importActual<typeof import('@/lib/documents-events')>('@/lib/documents-events')),
  beginSkillRelocation,
  endSkillRelocation,
  beginOptimisticSkillMove: vi.fn(),
  endOptimisticSkillMove: vi.fn(),
}));
vi.doMock('@/lib/skills-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api')),
  moveSkillScope: vi.fn<typeof import('@/lib/skills-api')['moveSkillScope']>(
    async ({ toScope }) => ({
      ok: true,
      scope: toScope,
      droppedLocations: [],
    }),
  ),
}));
const toastError = vi.fn<(notice: Notice) => void>();
const toastSuccess = vi.fn<(notice: Notice) => void>();
const toastWarning = vi.fn<(notice: Notice) => void>();
beforeEach(() => {
  const original = toast.show;
  const show = vi.spyOn(toast, 'show').mockImplementation((notice) => {
    if (notice.tone === 'error') toastError(notice);
    if (notice.tone === 'warning')
      toastWarning({ ...notice, title: renderedMessageText(notice.title) });
    if (notice.tone === 'success')
      toastSuccess({ ...notice, title: renderedMessageText(notice.title) });
    return original(notice);
  });
  onTestFinished(() => {
    show.mockRestore();
    toast.clearAll();
  });
});

const { useMoveSkillScope } = await import('./use-move-skill-scope');

describe('useMoveSkillScope retarget source', () => {
  test('refuses to retarget when no open tab matches the skill', async () => {
    remapTabIds.mockClear();
    const { result } = renderHook(() => useMoveSkillScope(), { wrapper: Locale });

    await result.current({ scope: 'project', name: 'not-an-open-tab' }, 'global');

    expect(remapTabIds).not.toHaveBeenCalled();
  });
});

describe('a move that finished with warnings', () => {
  test('shows them under the moved message instead of a plain success', async () => {
    toastSuccess.mockClear();
    toastWarning.mockClear();
    const api = await import('@/lib/skills-api');
    vi.mocked(api.moveSkillScope).mockResolvedValueOnce({
      ok: true,
      scope: 'global',
      droppedLocations: [],
      warnings: [
        'cursor already holds a different "trip-log" skill; it was left alone.',
        'The skill moved to global, but installing it for claude failed (disk full).',
      ],
    });
    const { result } = renderHook(() => useMoveSkillScope(), { wrapper: Locale });

    expect(await result.current({ scope: 'project', name: 'trip-log' }, 'global')).toBe(true);

    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastWarning).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Moved trip-log to Global',
        description:
          'cursor already holds a different "trip-log" skill; it was left alone. The skill moved to global, but installing it for claude failed (disk full).',
        lifetime: { kind: 'timed', ms: 30_000 },
      }),
    );
  });

  test('a move with no warnings stays a plain success', async () => {
    toastSuccess.mockClear();
    toastWarning.mockClear();
    const api = await import('@/lib/skills-api');
    vi.mocked(api.moveSkillScope).mockResolvedValueOnce({
      ok: true,
      scope: 'global',
      droppedLocations: [],
    });
    const { result } = renderHook(() => useMoveSkillScope(), { wrapper: Locale });

    await result.current({ scope: 'project', name: 'trip-log' }, 'global');

    expect(toastSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Moved trip-log to Global' }),
    );
    expect(toastWarning).not.toHaveBeenCalled();
  });
});

describe('the write flag is always released', () => {
  test('a FAILED move releases it too', async () => {
    const api = await import('@/lib/skills-api');
    vi.mocked(api.moveSkillScope).mockResolvedValueOnce({
      ok: false,
      error: 'nope',
      outcome: interpretSkillMoveFailure({}),
      droppedLocations: [],
    });
    const { result } = renderHook(() => useMoveSkillScope(), { wrapper: Locale });

    const moved = await result.current(
      { scope: 'project', name: 'improve-codebase-architecture' },
      'global',
    );

    expect(moved).toBe(false);
    expect(endSkillRelocation).toHaveBeenCalledWith('project', 'improve-codebase-architecture');
  });

  test('a throwing retarget still ends the write', async () => {
    remapTabIds.mockClear();
    endSkillRelocation.mockClear();
    remapTabIds.mockImplementationOnce(() => {
      throw new Error('retarget blew up');
    });
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    const { result } = renderHook(() => useMoveSkillScope(), { wrapper: Locale });

    const moved = await result.current(
      { scope: 'global', name: 'improve-codebase-architecture' },
      'project',
    );

    expect(remapTabIds).toHaveBeenCalledTimes(1);
    expect(moved).toBe(true);
    expect(beginSkillRelocation).toHaveBeenCalledWith('global', 'improve-codebase-architecture');
    expect(endSkillRelocation).toHaveBeenCalledWith('global', 'improve-codebase-architecture');
  });
});

describe('a failed move reports the retained copy it actually left behind', () => {
  async function failWith(state: {
    moveState?: SkillMoveStateCode;
    sourceState?: SkillSourceStateCode;
    retentionLedger?: SkillRetentionLedgerCode;
  }): Promise<Notice | undefined> {
    toastError.mockClear();
    const api = await import('@/lib/skills-api');
    const reported = {
      ...(state.moveState ? { moveState: state.moveState } : {}),
      ...(state.sourceState ? { sourceState: state.sourceState } : {}),
      ...(state.retentionLedger ? { retentionLedger: state.retentionLedger } : {}),
    };
    vi.mocked(api.moveSkillScope).mockResolvedValueOnce({
      ok: false,
      error: "A global skill named 'trip-log' already exists.",
      droppedLocations: [],
      outcome: interpretSkillMoveFailure(reported),
    });
    const { result } = renderHook(() => useMoveSkillScope(), { wrapper: Locale });

    await result.current({ scope: 'project', name: 'trip-log' }, 'global');

    return toastError.mock.calls.at(-1)?.[0];
  }

  test('a verified-intact source makes the retained copy a duplicate to remove before retrying', async () => {
    const options = await failWith({
      moveState: 'destination_retained',
      sourceState: 'intact',
    });

    expect(renderedMessageText(options?.description)).toContain('redundant duplicate');
    expect(renderedMessageText(options?.description)).toContain(
      'Remove that copy, then retry the move.',
    );
    expect(renderedMessageText(options?.description)).not.toContain("Don't delete it");
  });

  test('a source that is not verified intact keeps the do-not-delete warning', async () => {
    for (const sourceState of ['lossy', 'unknown', undefined] as const) {
      const options = await failWith({ moveState: 'destination_retained', sourceState });

      expect(renderedMessageText(options?.description)).toMatch(/Don't delete (it|anything)/);
      expect(renderedMessageText(options?.description)).toContain('comparing it with the original');
      expect(renderedMessageText(options?.description)).not.toContain('redundant duplicate');
    }
  });

  test('the intact and not-intact arms cannot collapse back into one sentence', async () => {
    const intact = await failWith({ moveState: 'destination_retained', sourceState: 'intact' });
    const lossy = await failWith({ moveState: 'destination_retained', sourceState: 'lossy' });

    expect(renderedMessageText(intact?.description)).not.toBe(
      renderedMessageText(lossy?.description),
    );
  });

  test('a blocked retry reports the blocking retained copy the same way', async () => {
    expect(
      renderedMessageText(
        (await failWith({ moveState: 'destination_retained_blocking', sourceState: 'intact' }))
          ?.description,
      ),
    ).toContain('redundant duplicate');
    expect(
      renderedMessageText(
        (await failWith({ moveState: 'destination_retained_blocking', sourceState: 'lossy' }))
          ?.description,
      ),
    ).toContain("Don't delete it");
  });

  test('the guidance names the destination scope and the skill it is talking about', async () => {
    const options = await failWith({
      moveState: 'destination_retained',
      sourceState: 'unknown',
    });

    expect(renderedMessageText(options?.description)).toContain('Global');
    expect(renderedMessageText(options?.description)).toContain('trip-log');
  });

  test('a retained copy pins the toast open under a per-skill id', async () => {
    const first = await failWith({ moveState: 'destination_retained', sourceState: 'intact' });
    const second = await failWith({
      moveState: 'destination_retained_blocking',
      sourceState: 'lossy',
    });

    expect(first?.lifetime).toEqual({ kind: 'until-closed' });
    expect(second?.lifetime).toEqual({ kind: 'until-closed' });
    expect(first?.id).toBe(toastId('skill-move-retained:global:trip-log'));
    expect(second?.id).toBe(first?.id);
  });

  test('a retention-ledger code warns about the unverifiable occupant on an otherwise-quiet moveState', async () => {
    for (const retentionLedger of ['unreadable', 'occupant_unverifiable'] as const) {
      const options = await failWith({ moveState: 'nothing_written', retentionLedger });

      expect(renderedMessageText(options?.description)).toContain("couldn't confirm what it is");
      expect(renderedMessageText(options?.description)).toContain('trip-log');
      expect(renderedMessageText(options?.description)).toContain('Global');
      expect(options?.lifetime).toEqual({ kind: 'until-closed' });
      expect(options?.id).toBe(toastId('skill-move-retained:global:trip-log'));
    }
  });

  test('an ordinary failure adds no guidance and keeps the default toast lifetime', async () => {
    for (const state of [{ moveState: 'destination_removed' as const }, {}]) {
      const options = await failWith(state);

      expect(options?.description).toBeUndefined();
      expect(options?.lifetime).toBeUndefined();
      expect(options?.id).toBeUndefined();
    }
  });
});

function Locale({ children }: PropsWithChildren) {
  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}
