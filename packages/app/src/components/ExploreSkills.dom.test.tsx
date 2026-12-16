import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';

const DISCOVERED = {
  items: [
    {
      name: 'knowledge-base',
      source: 'inkeep/openknowledge-plugins',
      description: 'Starter pack.',
      installs: 21,
    },
    {
      name: 'open-knowledge',
      source: 'inkeep/openknowledge-plugins',
      description: 'The runtime contract.',
      installs: 478,
    },
  ],
};
let answerDiscover: () => Response;
let requested: string[];
const searchSkills = vi.fn(async () => ({
  ok: true as const,
  items: [] as Array<Record<string, unknown>>,
  backend: 'skills.sh' as const,
  degraded: false,
}));
vi.doMock('@/lib/skills-api', () => ({
  searchSkills,
}));
const popularRetry = vi.fn();
let popularFailed = false;
vi.doMock('@/hooks/use-popular-skills', () => ({
  usePopularSkills: () => ({
    skills: [],
    isPending: false,
    failed: popularFailed,
    retry: popularRetry,
  }),
}));
vi.doMock('@/hooks/use-skill-directory', () => ({
  useSkillDirectory: () => ({ addedScopes: () => [], openResult: () => {} }),
}));

const { ExploreSkills } = await import('./ExploreSkills.tsx');

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  popularFailed = false;
  popularRetry.mockClear();
  answerDiscover = () => Response.json(DISCOVERED);
  requested = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      requested.push(`${url.pathname}${url.search}`);
      if (url.pathname === '/v1/skill-registry/discover') return answerDiscover();
      return Response.json({}, { status: 404 });
    }),
  );
});

function renderExplore() {
  return render(<ExploreSkills />);
}

describe('ExploreSkills — Open Knowledge toggle', () => {
  test.each(['failed'] as const)(
    'a %s popular source shows a source-specific error and a retry action',
    async () => {
      popularFailed = true;
      renderExplore();
      expect(screen.getByRole('alert').textContent).toContain('popular skills');
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(popularRetry).toHaveBeenCalledTimes(1);
    },
  );
  test('fills the grid from our repo, ranked by installs, in place', async () => {
    renderExplore();
    await userEvent.click(screen.getByRole('button', { name: 'OpenKnowledge' }));
    await waitFor(() => expect(screen.getByText('open-knowledge')).toBeTruthy());
    expect(requested).toEqual([
      '/v1/skill-registry/discover?source=inkeep%2Fopenknowledge-plugins',
    ]);
    const order = screen.getAllByRole('listitem').map((li) => li.textContent ?? '');
    expect(order[0]).toContain('open-knowledge');
    expect(order[1]).toContain('knowledge-base');
  });

  test('an unrankable list still renders, in repository order', async () => {
    answerDiscover = () =>
      Response.json({ items: DISCOVERED.items.map((skill) => ({ ...skill, installs: null })) });
    renderExplore();
    await userEvent.click(screen.getByRole('button', { name: 'OpenKnowledge' }));
    await waitFor(() => expect(screen.getByText('knowledge-base')).toBeTruthy());
    expect(screen.getByText('open-knowledge')).toBeTruthy();
  });

  test('a list that will not load says so, rather than rendering an empty grid', async () => {
    answerDiscover = () => new Response('{}', { status: 500 });
    renderExplore();
    await userEvent.click(screen.getByRole('button', { name: 'OpenKnowledge' }));
    await waitFor(() =>
      expect(screen.getByText(/Couldn't load the OpenKnowledge skills/)).toBeTruthy(),
    );
    expect(screen.queryByRole('listitem')).toBeNull();
  });

  test('search results arrive install-ranked without touching the sort control', async () => {
    searchSkills.mockResolvedValueOnce({
      ok: true,
      items: [
        {
          id: 'a',
          name: 'rarely-used',
          source: 'o/r',
          description: '',
          installs: 3,
          publisher: 'o',
        },
        {
          id: 'b',
          name: 'widely-used',
          source: 'o/r',
          description: '',
          installs: 900,
          publisher: 'o',
        },
      ],
      backend: 'skills.sh',
      degraded: false,
    } as never);
    renderExplore();
    await userEvent.type(screen.getByLabelText('Search skills'), 'design');
    await waitFor(() => expect(screen.getByText('widely-used')).toBeTruthy());
    const order = screen.getAllByRole('listitem').map((li) => li.textContent ?? '');
    expect(order[0]).toContain('widely-used');
    expect(order[1]).toContain('rarely-used');
  });

  test('a topic chip turns it back off instead of stacking into the query', async () => {
    renderExplore();
    const ok = screen.getByRole('button', { name: 'OpenKnowledge' });
    await userEvent.click(ok);
    await waitFor(() => expect(ok.getAttribute('aria-pressed')).toBe('true'));
    await userEvent.click(screen.getByRole('button', { name: 'Design' }));
    expect(ok.getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(screen.queryByText('open-knowledge')).toBeNull());
  });
});

describe('skill search offline loading', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    searchSkills.mockReset();
  });
  test('cloud offline search reloads on reconnect', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    searchSkills.mockResolvedValue({
      ok: false,
      error: 'Not available offline. This will load when you reconnect.',
    } as never);
    renderExplore();
    await userEvent.type(screen.getByLabelText('Search skills'), 'design');
    expect(
      await screen.findByText('Not available offline. This will load when you reconnect.'),
    ).toBeTruthy();
    searchSkills.mockResolvedValue({
      ok: true,
      items: [],
      degraded: false,
      backend: 'skills.sh',
    });
    const { notifyConnectionRecovered } = await import('@/lib/connectivity-retry');
    await act(async () => notifyConnectionRecovered());
    expect(await screen.findByText('No skills found.')).toBeTruthy();
  });
  test.each([false, true])(
    'local/non-network skill search retains copy (cloud: %s)',
    async (cloud) => {
      if (cloud)
        window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
      searchSkills.mockResolvedValue({
        ok: false,
        error: cloud ? 'Permission denied' : 'Failed to fetch',
      } as never);
      renderExplore();
      await userEvent.type(screen.getByLabelText('Search skills'), 'design');
      expect(await screen.findByText('Search failed. Try again.')).toBeTruthy();
    },
  );
});
