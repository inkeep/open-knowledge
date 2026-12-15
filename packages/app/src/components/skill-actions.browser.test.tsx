import { I18nProvider } from '@lingui/react';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import type { Notice } from '@/lib/toast';

const toastWarning = vi.fn<(notice: Notice) => void>();
const toastSuccess = vi.fn<(notice: Notice) => void>();
const toastError = vi.fn<(notice: Notice) => void>();
const reimportSkillsBulk = vi.fn();

vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'error') toastError(notice);
        if (notice.tone === 'warning') toastWarning(notice);
        if (notice.tone === 'success') toastSuccess(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

vi.doMock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));

vi.doMock('@/lib/skills-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skills-api')>()),
  reimportSkillsBulk,
}));

const { useSkillActions } = await import('./skill-actions');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('updating every skill from one source', () => {
  test('shows each warning the rows carry once, after the update count', async () => {
    const unrecorded =
      'writer was updated, but its new version could not be recorded in .openknowledge/skills-lock.json.';
    const shared = 'Skill descriptions over 1024 characters are cut short by some agents.';
    reimportSkillsBulk.mockResolvedValueOnce({
      ok: true,
      updated: 2,
      upToDate: 0,
      failed: 0,
      results: [
        {
          requested: 'writer',
          status: 'updated',
          source: 'acme/tools',
          warnings: [unrecorded, shared],
          warningCodes: [],
        },
        {
          requested: 'reader',
          status: 'updated',
          source: 'acme/tools',
          warnings: [shared],
          warningCodes: [],
        },
      ],
    });
    const { result } = renderHook(() => useSkillActions(), { wrapper: Locale });

    await act(() =>
      result.current.updateAllFromSource({
        scope: 'project',
        names: ['writer', 'reader'],
        sourceLabel: 'acme/tools',
      }),
    );

    expect(toastWarning.mock.calls.map(([{ title }]) => title)).toEqual([unrecorded, shared]);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess.mock.invocationCallOrder[0]).toBeLessThan(
      toastWarning.mock.invocationCallOrder[0] ?? 0,
    );
    expect(toastError).not.toHaveBeenCalled();
  });
});

function Locale({ children }: PropsWithChildren) {
  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}
