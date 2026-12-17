import { externalSkillLivePath } from '@inkeep/openknowledge-core/constants/cc1';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readManagedHashHistoryEntry } from '@/lib/doc-hash';
import { useOpenSkillForEdit } from './use-open-skill-for-edit';

const { openTarget, editExternalSkill } = vi.hoisted(() => ({
  openTarget: vi.fn(),
  editExternalSkill: vi.fn(),
}));
const originalUrl = window.location.href;
const originalState = window.history.state;
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTarget }),
}));

vi.mock('@/lib/skills-api', () => ({ editExternalSkill }));

afterEach(() => {
  openTarget.mockClear();
  editExternalSkill.mockReset();
  window.history.replaceState(originalState, '', originalUrl);
});

const EXTERNAL_SKILL = externalSkillLivePath('external-skill');

describe('useOpenSkillForEdit navigation disposition', () => {
  test('an active-tab replacement keeps its preview disposition in the hash metadata', async () => {
    window.history.replaceState(null, '', '/app#/old-skill');
    editExternalSkill.mockResolvedValue({ ok: true, documentPath: EXTERNAL_SKILL });
    const { result } = renderHook(() => useOpenSkillForEdit());

    await expect(
      result.current('external-skill', '/workspace', { replaceActive: true }),
    ).resolves.toEqual({ ok: true, documentPath: EXTERNAL_SKILL });

    expect(openTarget).toHaveBeenCalledWith(
      {
        kind: 'doc',
        target: EXTERNAL_SKILL,
        documentPath: EXTERNAL_SKILL,
      },
      { tabBehavior: 'replace-active', disposition: 'preview' },
    );
    expect(window.location.hash).toBe(`#/${EXTERNAL_SKILL}`);
    expect(readManagedHashHistoryEntry(window.history.state)).toEqual(
      expect.objectContaining({ disposition: 'preview' }),
    );
  });
});
