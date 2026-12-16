import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { emitSkillsChanged } from '@/lib/documents-events';
import { fetchBrainFixture } from '@/test-utils/brain-api-fetch.test-helper';
import { useSkills } from './use-skills';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-api-fetch')>();
  return {
    ...actual,
    callBrainSkills: (
      operation: string,
      { signal, scope }: Parameters<typeof actual.callBrainSkills>[1] = {},
    ) => fetchBrainFixture(`/brain/${operation}`, { signal, scope }),
  };
});

const fetchMock = vi.fn<typeof fetch>();

function listed(name: string): Response {
  return Response.json({
    skills: [
      {
        scope: 'project',
        name,
        path: `.agents/skills/${name}/SKILL.md`,
        installed: false,
        hosts: [],
      },
    ],
    truncated: false,
  });
}

function SkillNames() {
  const skills = useSkills();
  return (
    <div data-testid="skills">
      {skills.status === 'ready' ? skills.data.map((skill) => skill.name).join(',') : skills.status}
    </div>
  );
}

const skillReads = () =>
  fetchMock.mock.calls.filter(([input]) => String(input) === '/brain/list').length;

async function settlePendingWork(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  });
}

beforeEach(() => {
  switchBrainScope({ brainPath: '/projects/atlas' });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

test('a skills read started in one brain asks nothing more once the window shows another', async () => {
  const firstRead = Promise.withResolvers<Response>();
  fetchMock.mockImplementationOnce(() => firstRead.promise);
  fetchMock.mockImplementation(async () => listed('binder-skill'));
  const view = render(<SkillNames />);
  await waitFor(() => expect(skillReads()).toBe(1));

  act(() => {
    view.unmount();
    switchBrainScope({ brainPath: '/projects/binder' });
    emitSkillsChanged();
  });
  firstRead.resolve(listed('atlas-skill'));
  await settlePendingWork();

  expect(skillReads()).toBe(1);
});

test('a skills read whose skills change in the same brain asks again', async () => {
  const firstRead = Promise.withResolvers<Response>();
  fetchMock.mockImplementationOnce(() => firstRead.promise);
  fetchMock.mockImplementation(async () => listed('atlas-skill'));
  const view = render(<SkillNames />);
  await waitFor(() => expect(skillReads()).toBe(1));

  act(() => {
    view.unmount();
    emitSkillsChanged();
  });
  firstRead.resolve(listed('atlas-skill'));

  await waitFor(() => expect(skillReads()).toBe(2));
});

test('a skills list opened in the next brain does not start from the earlier brain’s skills', async () => {
  fetchMock.mockImplementation(async () => listed('atlas-skill'));
  const first = render(<SkillNames />);
  await waitFor(() => expect(screen.getByTestId('skills').textContent).toBe('atlas-skill'));
  first.unmount();

  switchBrainScope({ brainPath: '/projects/binder' });
  fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
  render(<SkillNames />);

  expect(screen.getByTestId('skills').textContent).not.toBe('atlas-skill');
});
