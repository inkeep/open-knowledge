import { publicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { noteServerContentChanged } from '@/lib/server-content-changes';
import { useSkills } from './use-skills';

vi.mock('@/lib/brain-api-fetch', () => ({
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: (operation: string) => fetch(`brain:${operation}`),
  callDeviceSkills: (operation: string) => fetch(`device:${operation}`),
}));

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

let refreshFirst: () => void = () => {};

function SkillNames({ id }: { id: string }) {
  const skills = useSkills();
  if (id === 'first') refreshFirst = skills.refresh;
  return (
    <div data-testid={id}>
      {skills.status === 'ready' ? skills.data.map((skill) => skill.name).join(',') : skills.status}
    </div>
  );
}

const skillReads = () =>
  fetchMock.mock.calls.filter(([input]) => String(input) === 'brain:list').length;

const GLOBAL_LIST = 'device:list';

const globalReads = () =>
  fetchMock.mock.calls.filter(([input]) => String(input) === GLOBAL_LIST).length;

function globalListed(name: string): Response {
  return Response.json({
    skills: [
      {
        scope: 'global',
        name,
        path: `.agents/skills/${name}/SKILL.md`,
        installed: true,
        hosts: ['agents'],
      },
    ],
    truncated: false,
  });
}

function SkillsWithGlobal({ id = 'with-global' }: { id?: string }) {
  const skills = useSkills();
  return (
    <div data-testid={id}>
      {skills.status === 'ready'
        ? `${skills.data.map((skill) => skill.name).join(',')}|${skills.machinePending ? 'global pending' : 'global answered'}`
        : skills.status}
    </div>
  );
}

function serve(name: string): void {
  fetchMock.mockImplementation(async () => listed(name));
}

async function settlePendingWork(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  });
}

beforeEach(() => {
  switchBrainScope(getBrainScope());
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  switchBrainScope(getBrainScope());
});

describe('the skills list', () => {
  test('a read stopped because its brain is no longer shown leaves the list as it was, with no error or warning', async () => {
    serveDeviceSkills();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const scopeEnded = publicApiScopeEnded(
      new DOMException('The brain is no longer shown.', 'AbortError'),
    );
    fetchMock.mockRejectedValue(scopeEnded);

    render(<SkillNames id="first" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await settlePendingWork();

    expect(screen.getByTestId('first').textContent).toBe('loading');
    expect(warn).not.toHaveBeenCalled();
  });

  test('brain skills show while the Global skills list is still loading, and Global skills join when it answers', async () => {
    serveDeviceSkills();
    const machine = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async (input) =>
      String(input) === GLOBAL_LIST ? machine.promise : listed('brain-skill'),
    );

    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('brain-skill'));

    await act(async () => {
      machine.resolve(
        Response.json({
          skills: [
            {
              scope: 'global',
              name: 'global-skill',
              path: '.agents/skills/global-skill/SKILL.md',
              installed: true,
              hosts: ['agents'],
            },
          ],
          truncated: false,
        }),
      );
      await machine.promise;
    });
    await waitFor(() =>
      expect(screen.getByTestId('first').textContent).toBe('brain-skill,global-skill'),
    );
  });

  test('the list says its Global part is pending until Global answers for the list it belongs to, and holds one Global request at a time', async () => {
    serveDeviceSkills();
    let globalGate: PromiseWithResolvers<Response> | null = Promise.withResolvers<Response>();
    let globalName = 'global-first';
    fetchMock.mockImplementation(async (input) => {
      if (String(input) !== GLOBAL_LIST) return listed('brain-skill');
      return globalGate === null ? globalListed(globalName) : globalGate.promise;
    });
    const view = () => screen.getByTestId('with-global').textContent;

    render(<SkillsWithGlobal />);
    await waitFor(() => expect(view()).toBe('brain-skill|global pending'));

    await act(async () => {
      globalGate?.resolve(globalListed('global-first'));
      await settlePendingWork();
    });
    await waitFor(() => expect(view()).toBe('brain-skill,global-first|global answered'));
    expect(globalReads()).toBe(1);

    globalGate = Promise.withResolvers<Response>();
    act(() => noteServerContentChanged(undefined));
    await waitFor(() => expect(globalReads()).toBe(2));
    await waitFor(() => expect(view()).toBe('brain-skill,global-first|global pending'));

    const reads = skillReads();
    act(() => noteServerContentChanged(undefined));
    await waitFor(() => expect(skillReads()).toBeGreaterThan(reads));
    await settlePendingWork();
    expect(view()).toBe('brain-skill,global-first|global pending');
    expect(globalReads()).toBe(2);

    globalName = 'global-moved';
    const held = globalGate;
    globalGate = null;
    await act(async () => {
      held.resolve(globalListed('global-stale'));
      await settlePendingWork();
    });
    await waitFor(() => expect(view()).toBe('brain-skill,global-moved|global answered'));
  });

  test('a list that opens while Global is still pending says so before its own read answers', async () => {
    serveDeviceSkills();
    const globalGate = Promise.withResolvers<void>();
    const brainGate = Promise.withResolvers<void>();
    onTestFinished(() => {
      globalGate.resolve();
      brainGate.resolve();
    });
    let brainHeld = false;
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === GLOBAL_LIST) {
        await globalGate.promise;
        return globalListed('global-skill');
      }
      if (brainHeld) await brainGate.promise;
      return listed('brain-skill');
    });
    render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe('brain-skill|global pending'),
    );

    brainHeld = true;
    render(<SkillsWithGlobal id="late" />);
    await waitFor(() => expect(skillReads()).toBe(2));
    await settlePendingWork();
    expect(screen.getByTestId('late').textContent).toBe('brain-skill|global pending');
  });

  test('a Global read that ends with its brain leaves the next brain free to load its own Global skills', async () => {
    serveDeviceSkills();
    const scopeEnded = publicApiScopeEnded(
      new DOMException('The brain is no longer shown.', 'AbortError'),
    );
    const previousBrain = Promise.withResolvers<Response>();
    let shown: 'previous' | 'ended' | 'next' = 'previous';
    fetchMock.mockImplementation(async (input) => {
      const global = String(input) === GLOBAL_LIST;
      if (shown === 'ended') throw scopeEnded;
      if (shown === 'next') return global ? globalListed('next-global') : listed('next-brain');
      return global ? globalListed('previous-global') : previousBrain.promise;
    });
    const previous = render(<SkillsWithGlobal />);
    await waitFor(() => expect(skillReads()).toBe(1));
    act(() => noteServerContentChanged(undefined));
    previous.unmount();
    switchBrainScope(getBrainScope());
    shown = 'ended';

    await act(async () => {
      previousBrain.resolve(listed('previous-brain'));
      await settlePendingWork();
    });
    await waitFor(() => expect(globalReads()).toBe(2));
    await settlePendingWork();
    shown = 'next';

    render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe(
        'next-brain,next-global|global answered',
      ),
    );
  });

  test('a list that opens after a failed Global read asks for Global again', async () => {
    serveDeviceSkills();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    let globalUp = false;
    fetchMock.mockImplementation(async (input) => {
      if (String(input) !== GLOBAL_LIST) return listed('brain-skill');
      return globalUp ? globalListed('global-skill') : new Response(null, { status: 503 });
    });
    const first = render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe('brain-skill|global answered'),
    );
    first.unmount();
    globalUp = true;

    render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe(
        'brain-skill,global-skill|global answered',
      ),
    );
  });

  test('a read that fails for any other reason shows its error', async () => {
    serveDeviceSkills();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    fetchMock.mockRejectedValue(new Error('the skills server failed'));

    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('error'));
  });

  test('a list that opens after another has read the skills shows that read without asking again', async () => {
    serve('drafting');
    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('drafting'));

    render(<SkillNames id="second" />);
    await waitFor(() => expect(screen.getByTestId('second').textContent).toBe('drafting'));
    expect(skillReads()).toBe(1);
  });

  test('refreshing a list reads the skills again', async () => {
    serve('outline');
    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('outline'));
    expect(skillReads()).toBe(1);
    serve('review');

    act(() => refreshFirst());

    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('review'));
    expect(skillReads()).toBe(2);
  });

  test('a read started in one brain never fills the list of the brain opened after it', async () => {
    const previousBrain = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => previousBrain.promise);
    const previous = render(<SkillNames id="first" />);
    await waitFor(() => expect(skillReads()).toBe(1));
    previous.unmount();

    switchBrainScope(getBrainScope());
    serve('next-brain');
    await act(async () => {
      previousBrain.resolve(listed('previous-brain'));
      await previousBrain.promise;
    });

    render(<SkillNames id="second" />);
    await waitFor(() => expect(screen.getByTestId('second').textContent).toBe('next-brain'));
    render(<SkillNames id="third" />);
    await waitFor(() => expect(screen.getByTestId('third').textContent).toBe('next-brain'));
    expect(skillReads()).toBe(2);
  });
});

describe('the skills list after an editor edit to a skill file', () => {
  const identicalCopies: SkillsListEntry = {
    scope: 'project',
    name: 'twin',
    path: '.agents/skills/twin/SKILL.md',
    installed: true,
    hosts: ['agents', 'claude'],
  };
  const editedApart: SkillsListEntry[] = [
    { ...identicalCopies, hosts: ['agents'], conflictHosts: ['claude'] },
    {
      ...identicalCopies,
      path: '.claude/skills/twin/SKILL.md',
      hosts: ['claude'],
      conflictHosts: ['agents'],
    },
  ];

  function serveSkills(skills: readonly SkillsListEntry[]): void {
    fetchMock.mockImplementation(async () => Response.json({ skills, truncated: false }));
  }

  function SkillCopies() {
    const skills = useSkills();
    return (
      <div data-testid="copies">
        {skills.status === 'ready'
          ? skills.data.map((skill) => `${skill.path}:${skill.hosts.join('+')}`).join(' | ')
          : skills.status}
      </div>
    );
  }

  test.each([
    { signal: 'names the edited SKILL.md', docs: ['.agents/skills/twin/SKILL'] },
    {
      signal: 'names an edited reference file of the skill',
      docs: ['.claude/skills/twin/references/guide'],
    },
    { signal: 'names no documents because too many changed at once', docs: undefined },
  ])(
    'two identical copies split by an edit show as two skills without a reload when the content signal $signal',
    async ({ docs }) => {
      serveSkills([identicalCopies]);
      render(<SkillCopies />);
      await waitFor(() =>
        expect(screen.getByTestId('copies').textContent).toBe(
          '.agents/skills/twin/SKILL.md:agents+claude',
        ),
      );
      serveSkills(editedApart);

      act(() => noteServerContentChanged(docs));

      await waitFor(
        () =>
          expect(screen.getByTestId('copies').textContent).toBe(
            '.agents/skills/twin/SKILL.md:agents | .claude/skills/twin/SKILL.md:claude',
          ),
        { timeout: 10_000 },
      );
    },
  );

  test('a content signal naming only pages outside skill folders reads no skills again', async () => {
    serveSkills([identicalCopies]);
    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('twin'));
    expect(skillReads()).toBe(1);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    act(() => {
      noteServerContentChanged(['notes/plan', 'guides/agents/SKILL']);
      vi.advanceTimersByTime(5_000);
    });
    await settlePendingWork();
    expect(skillReads()).toBe(1);

    act(() => refreshFirst());
    await settlePendingWork();
    expect(skillReads()).toBe(2);
  });
});
