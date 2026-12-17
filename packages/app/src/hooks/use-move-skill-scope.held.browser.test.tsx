import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useDocumentContext: () => ({
      getCommittedWorkspace: createEmptyEditorWorkspace,
      remapTabIds: () => {},
    }),
  };
});
vi.doMock('@/hooks/use-skills', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, useSkills: () => ({ status: 'loading' }) };
});

const { useMoveSkillScope } = await import('./use-move-skill-scope');
const { deviceSkill, serveDeviceSkills } = await import('@/lib/device-skills.test-helper');

const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
  Response.json({}, { status: 500 }),
);

function MoveTripLogToGlobal() {
  const move = useMoveSkillScope();
  return (
    <Button onClick={() => void move({ scope: 'project', name: 'trip-log' }, 'global')}>
      Move trip-log
    </Button>
  );
}

beforeEach(() => {
  fetchSpy.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  act(() => setBrainOpenState(BRAIN_OPEN));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('moving a skill to another scope after the brain failed to finish opening', () => {
  test('is refused with the reason before any move is sent, and sent once the brain opens', async () => {
    const brainId =
      parseDeviceBrainId('5c2e8a41-7d3b-4f6a-9e1c-2b8d4f6a0c3e') ?? expect.unreachable();
    const previous = getBrainScope();
    onTestFinished(() => switchBrainScope(previous));
    enterBrain({ brain: { host: 'device', brainId }, server: location.origin });
    const moves: unknown[] = [];
    serveDeviceSkills().answerLocal('device.skills.moveScope', async (request) => {
      moves.push({ path: new URL(request.url).pathname, ...(await request.json()) });
      return deviceSkill('trip-log');
    });
    act(() =>
      setBrainOpenState({
        phase: 'failed',
        failures: [{ file: 'notes.md', mismatch: 'stored-copy' }],
        failureCount: 1,
      }),
    );
    renderWithI18n(
      <>
        <MoveTripLogToGlobal />
        <BaseToaster />
      </>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Move trip-log' }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        {
          type: 'error',
          title: "Couldn't move skill: This brain couldn't finish opening, so editing is off.",
          description: null,
        },
      ]),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(moves).toEqual([]);

    act(() => setBrainOpenState(BRAIN_OPEN));
    await userEvent.click(screen.getByRole('button', { name: 'Move trip-log' }));

    await waitFor(() =>
      expect(moves).toEqual([
        {
          path: '/v1/local/device/skills/trip-log/move-scope',
          brainId,
          fromScope: 'brain',
          toScope: 'global',
        },
      ]),
    );
  });
});
