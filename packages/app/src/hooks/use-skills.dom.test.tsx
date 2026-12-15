import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Button } from '@/components/ui/button';

vi.mock('@/lib/brain-api-fetch', () => ({
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: (operation: string, init?: RequestInit) => fetch(`brain:${operation}`, init),
  callDeviceSkills: (operation: string, init?: RequestInit) => fetch(`device:${operation}`, init),
}));

const originalFetch = globalThis.fetch;

function skillsBody(names: readonly string[]) {
  return {
    skills: names.map((name) => ({
      scope: 'project',
      name,
      path: `.agents/skills/${name}/SKILL.md`,
      installed: false,
      hosts: [],
    })),
    truncated: false,
  };
}

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

async function freshModules() {
  vi.resetModules();
  const [{ useSkills, isSkillsListCurrent }, events] = await Promise.all([
    import('./use-skills'),
    import('@/lib/documents-events'),
  ]);
  return { useSkills, isSkillsListCurrent, ...events };
}

describe('useSkills', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  for (const trigger of ['local skills-changed', 'cross-client CC1 files'] as const) {
    test(`a mutation mid-flight is not served pre-write data (${trigger})`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      const { useSkills, emitSkillsChanged, emitDocumentsChanged } = await freshModules();

      const { promise: first, resolve: release } = Promise.withResolvers<unknown>();

      let live = 0;
      let maxLive = 0;
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(async () => {
          live++;
          maxLive = Math.max(maxLive, live);
          try {
            return jsonResponse(await first);
          } finally {
            live--;
          }
        })
        .mockImplementation(async () => {
          live++;
          maxLive = Math.max(maxLive, live);
          try {
            return jsonResponse(skillsBody(['kept']));
          } finally {
            live--;
          }
        });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      function Probe() {
        const state = useSkills();
        return (
          <div data-testid="names">
            {state.status === 'ready' ? state.data.map((s) => s.name).join(',') : state.status}
          </div>
        );
      }

      render(<Probe />);
      expect(screen.getByTestId('names').textContent).toBe('loading');
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      if (trigger === 'local skills-changed') emitSkillsChanged();
      else emitDocumentsChanged(['files']);
      await act(() => vi.advanceTimersByTimeAsync(400));

      expect(fetchMock).toHaveBeenCalledTimes(1);

      release(skillsBody(['kept', 'removed']));

      await waitFor(() => expect(screen.getByTestId('names').textContent).toBe('kept'));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(maxLive).toBe(1);
    });
  }

  test('a change signal that lands mid-request costs one more request, not two', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const { useSkills, emitDocumentsChanged } = await freshModules();

    const { promise: first, resolve: release } = Promise.withResolvers<unknown>();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => jsonResponse(await first))
      .mockImplementation(async () => jsonResponse(skillsBody(['kept'])));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const rendered: string[] = [];
    function Probe() {
      const state = useSkills();
      const names =
        state.status === 'ready' ? state.data.map((s) => s.name).join(',') : state.status;
      rendered.push(names);
      return <div data-testid="names">{names}</div>;
    }

    render(<Probe />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    emitDocumentsChanged(['files']);
    release(skillsBody(['kept', 'removed']));
    await waitFor(() => expect(screen.getByTestId('names').textContent).toBe('kept'));
    await act(() => vi.advanceTimersByTimeAsync(400));

    expect(screen.getByTestId('names').textContent).toBe('kept');
    expect(rendered).not.toContain('kept,removed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('the list reads as stale from a files signal until the refetch lands', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const { useSkills, isSkillsListCurrent, emitDocumentsChanged } = await freshModules();

    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse(skillsBody(['kept'])));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    function Probe() {
      const state = useSkills();
      return <div data-testid="names">{`${state.status}:${state.generation}`}</div>;
    }
    const shownGeneration = () =>
      Number(screen.getByTestId('names').textContent?.split(':')[1] ?? Number.NaN);

    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('names').textContent).toMatch(/^ready:/));
    expect(isSkillsListCurrent(shownGeneration())).toBe(true);

    emitDocumentsChanged(['files']);
    expect(isSkillsListCurrent(shownGeneration())).toBe(false);

    await act(() => vi.advanceTimersByTimeAsync(400));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(isSkillsListCurrent(shownGeneration())).toBe(true));
  });

  test('a list one consumer still shows is stale once another consumer fetched a newer one', async () => {
    const { useSkills, isSkillsListCurrent, emitDocumentsChanged } = await freshModules();

    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => jsonResponse(skillsBody(['old-name'])))
      .mockImplementation(async () => jsonResponse(skillsBody(['new-name'])));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    function Probe({ id, enabled }: { id: string; enabled: boolean }) {
      const state = useSkills({ enabled });
      const names = state.status === 'ready' ? state.data.map((s) => s.name).join(',') : '';
      return <div data-testid={id}>{`${state.status}:${state.generation}:${names}`}</div>;
    }
    const shown = (id: string) => {
      const [status, generation, names] = (screen.getByTestId(id).textContent ?? '').split(':');
      return { status, generation: Number(generation), names };
    };

    const { rerender } = render(<Probe id="held" enabled />);
    await waitFor(() =>
      expect(shown('held')).toMatchObject({ status: 'ready', names: 'old-name' }),
    );
    rerender(<Probe id="held" enabled={false} />);

    emitDocumentsChanged(['files']);
    rerender(
      <>
        <Probe id="held" enabled={false} />
        <Probe id="fresh" enabled />
      </>,
    );
    await waitFor(() => expect(shown('fresh').names).toBe('new-name'));

    expect(shown('held').names).toBe('old-name');
    expect(isSkillsListCurrent(shown('fresh').generation)).toBe(true);
    expect(isSkillsListCurrent(shown('held').generation)).toBe(false);
  });

  test('a CC1 signal on an unrelated channel does not trigger a refetch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const { useSkills, emitDocumentsChanged } = await freshModules();

    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse(skillsBody(['kept'])));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    function Probe() {
      const state = useSkills();
      return <div data-testid="names">{state.status}</div>;
    }

    render(<Probe />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    emitDocumentsChanged(['backlinks']);
    await act(() => vi.advanceTimersByTimeAsync(400));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('an installed skill stays combined while edited copies catch up', async () => {
    const { useSkills, emitDocumentsChanged } = await freshModules();
    const canonical = {
      scope: 'project',
      name: 'speak-spanish',
      path: '.agents/skills/speak-spanish/SKILL.md',
      installed: true,
      hosts: ['agents', 'claude', 'cursor', 'codex'],
    };
    const split = [
      { ...canonical, hosts: ['agents'] },
      {
        ...canonical,
        path: '.claude/skills/speak-spanish/SKILL.md',
        hosts: ['claude', 'cursor', 'codex'],
      },
    ];
    let current = [canonical];
    const fetchMock = vi.fn(async () => jsonResponse({ skills: current, truncated: false }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    function Probe() {
      const state = useSkills();
      return (
        <div data-testid="hosts">
          {state.status === 'ready'
            ? state.data.map((skill) => skill.hosts.join('+')).join('|')
            : state.status}
        </div>
      );
    }

    render(<Probe />);
    await waitFor(() =>
      expect(screen.getByTestId('hosts').textContent).toBe('agents+claude+cursor+codex'),
    );
    current = split;
    emitDocumentsChanged(['files']);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.getByTestId('hosts').textContent).toBe('agents+claude+cursor+codex');

    current = [canonical];
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3), { timeout: 3000 });
    await waitFor(() =>
      expect(screen.getByTestId('hosts').textContent).toBe('agents+claude+cursor+codex'),
    );
  });

  test('a persistently edited installed copy becomes a separate fork', async () => {
    const { useSkills, emitDocumentsChanged } = await freshModules();
    const canonical = {
      scope: 'project',
      name: 'speak-spanish',
      path: '.agents/skills/speak-spanish/SKILL.md',
      installed: true,
      hosts: ['agents', 'claude'],
    };
    let current = [canonical];
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ skills: current, truncated: false }),
    ) as unknown as typeof fetch;

    function Probe() {
      const state = useSkills();
      return (
        <div data-testid="hosts">
          {state.status === 'ready'
            ? state.data.map((skill) => skill.hosts.join('+')).join('|')
            : state.status}
        </div>
      );
    }

    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('hosts').textContent).toBe('agents+claude'));
    current = [
      { ...canonical, hosts: ['agents'] },
      { ...canonical, path: '.claude/skills/speak-spanish/SKILL.md', hosts: ['claude'] },
    ];
    emitDocumentsChanged(['files']);
    await waitFor(() => expect(screen.getByTestId('hosts').textContent).toBe('agents|claude'), {
      timeout: 4_000,
    });
  });

  test('machine skills appear when the runtime capability resolves after the first list', async () => {
    vi.resetModules();
    const runtime = await import('@/lib/runtime-profile');
    const { hideDeviceSkills, serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
    runtime.setBrainRuntime(false);
    hideDeviceSkills();
    const { useSkills } = await import('./use-skills');
    globalThis.fetch = vi.fn(async (url: string) =>
      jsonResponse(
        url === 'brain:list'
          ? skillsBody(['project-skill'])
          : {
              skills: [
                {
                  scope: 'global',
                  name: 'machine-skill',
                  path: '.claude/skills/machine-skill/SKILL.md',
                  installed: true,
                  hosts: ['claude'],
                },
              ],
              truncated: false,
            },
      ),
    ) as unknown as typeof fetch;
    function Probe() {
      const state = useSkills();
      return (
        <div data-testid="names">
          {state.status === 'ready'
            ? state.data.map((skill) => skill.name).join(',')
            : state.status}
        </div>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('names').textContent).toBe('project-skill'));
    act(() => {
      serveDeviceSkills();
      runtime.setBrainRuntime(true);
    });
    await waitFor(() =>
      expect(screen.getByTestId('names').textContent).toBe('project-skill,machine-skill'),
    );
  });

  test('a failed machine source keeps project rows and exposes a retry that reloads Global', async () => {
    vi.resetModules();
    const runtime = await import('@/lib/runtime-profile');
    const { serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
    runtime.setBrainRuntime(true);
    serveDeviceSkills();
    const { useSkills } = await import('./use-skills');
    let machineAvailable = false;
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url === 'brain:list') return jsonResponse(skillsBody(['project-skill']));
      return machineAvailable
        ? jsonResponse({
            skills: [
              {
                scope: 'global',
                name: 'machine-skill',
                path: '.claude/skills/machine-skill/SKILL.md',
                installed: true,
                hosts: ['claude'],
              },
            ],
            truncated: false,
          })
        : new Response(JSON.stringify({ title: 'Machine unavailable' }), { status: 503 });
    }) as unknown as typeof fetch;
    function Probe() {
      const state = useSkills();
      return (
        <div>
          <div data-testid="names">
            {state.status === 'ready'
              ? state.data.map((skill) => skill.name).join(',')
              : state.status}
          </div>
          {state.machineError ? (
            <Button type="button" onClick={state.refresh}>
              Retry Global
            </Button>
          ) : null}
        </div>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('names').textContent).toBe('project-skill'));
    const retry = await screen.findByRole('button', { name: 'Retry Global' });
    machineAvailable = true;
    act(() => retry.click());
    await waitFor(() =>
      expect(screen.getByTestId('names').textContent).toBe('project-skill,machine-skill'),
    );
  });
});

describe('a server newer than the renderer', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function Probe({
    useSkills,
  }: {
    useSkills: () => ReturnType<typeof import('./use-skills').useSkills>;
  }) {
    const state = useSkills();
    return (
      <div data-testid="s">
        {state.status === 'ready'
          ? state.data.map((s) => `${s.name}:${s.unservableReason ?? 'servable'}`).join(',')
          : state.status}
      </div>
    );
  }

  test('renders the list when entries and the payload carry keys it does not know', async () => {
    const { useSkills } = await freshModules();
    const body = skillsBody(['pdf', 'notes']);
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        ...body,
        skills: body.skills.map((entry, i) =>
          i === 0 ? { ...entry, unservableReason: 'name_mismatch', addedLater: 1 } : entry,
        ),
        addedLater: true,
      }),
    ) as unknown as typeof fetch;

    render(<Probe useSkills={useSkills} />);
    await waitFor(() =>
      expect(screen.getByTestId('s').textContent).toBe('pdf:name_mismatch,notes:servable'),
    );
  });

  test('still reports an error when an entry is missing a required field', async () => {
    const { useSkills } = await freshModules();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ skills: [{ scope: 'project', name: 'pdf' }], truncated: false }),
    ) as unknown as typeof fetch;

    render(<Probe useSkills={useSkills} />);
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('error'));
    errors.mockRestore();
  });
});

describe('a hung request cannot wedge the shared list', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('carries an abort signal, so a stalled fetch cannot hang forever', async () => {
    const { useSkills } = await freshModules();
    const seen: (RequestInit | undefined)[] = [];
    globalThis.fetch = vi.fn((_url: string, init?: RequestInit) => {
      seen.push(init);
      return Promise.resolve(jsonResponse(skillsBody(['a'])));
    }) as unknown as typeof fetch;

    function Probe() {
      const state = useSkills();
      return <div data-testid="s">{state.status}</div>;
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('ready'));
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  test('a failed refresh keeps the last good list instead of blanking it', async () => {
    const { useSkills, emitSkillsChanged } = await freshModules();
    let calls = 0;
    globalThis.fetch = vi.fn(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve(jsonResponse(skillsBody(['kept'])))
        : Promise.reject(new Error('TimeoutError'));
    }) as unknown as typeof fetch;

    function Probe() {
      const state = useSkills();
      return (
        <div data-testid="s">
          {state.status === 'ready' ? String(state.data.length) : state.status}
        </div>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('1'));

    emitSkillsChanged();
    await waitFor(() => expect(calls).toBeGreaterThan(1));
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('1'));
  });

  test('a failed request frees the slot — the next signal refetches for real', async () => {
    const { useSkills, emitSkillsChanged } = await freshModules();
    let calls = 0;
    globalThis.fetch = vi.fn(() => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new Error('TimeoutError'))
        : Promise.resolve(jsonResponse(skillsBody(['recovered'])));
    }) as unknown as typeof fetch;

    function Probe() {
      const state = useSkills();
      return (
        <div data-testid="s">
          {state.status === 'ready' ? String(state.data.length) : state.status}
        </div>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('error'));

    emitSkillsChanged();
    await waitFor(() => expect(calls).toBeGreaterThan(1));
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('1'));
  });
});
