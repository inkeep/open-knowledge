import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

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
const searchSkills = vi.fn<typeof import('@/lib/skills-api').searchSkills>(async () => ({
  ok: true as const,
  items: [],
  backend: 'skills.sh' as const,
  degraded: false,
}));
vi.doMock('@/lib/skills-api', () => ({
  searchSkills,
}));
let popularFailed = false;
vi.doMock('@/hooks/use-skill-directory', () => ({
  useSkillDirectory: () => ({ addedScopes: () => [], openResult: () => {} }),
}));

const { ExploreSkills } = await import('./ExploreSkills.tsx');

afterEach(async () => {
  cleanup();
  queryClient.clear();
  await commands.stopServingPathBytes();

  vi.unstubAllGlobals();
});
beforeEach(async () => {
  await commands.servePathBytes({
    origin: 'https://github.com',
    pathname: '/inkeep.png',
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
  });
  popularFailed = false;

  answerDiscover = () => Response.json(DISCOVERED);
  requested = [];
  const beneath = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const read =
        (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET';
      if (read && url.pathname === '/v1/skill-registry') {
        return popularFailed ? Response.json({}, { status: 500 }) : Response.json({ items: [] });
      }
      requested.push(`${url.pathname}${url.search}`);
      if (read && url.pathname === '/v1/skill-registry/discover') return answerDiscover();
      return beneath(input, init);
    }),
  );
});

async function loadedGrid() {
  await screen.findByText('open-knowledge');
  const rows = screen.getAllByRole('listitem');
  const avatars = rows.flatMap((row) => [...row.querySelectorAll('img')]);
  expect(avatars).toHaveLength(2);
  await Promise.all(avatars.map((avatar) => avatar.decode()));
  return rows.map((row) => row.textContent);
}

function renderExplore() {
  return renderWithI18n(<ExploreSkills />);
}

describe('ExploreSkills — Open Knowledge toggle', () => {
  test.each(['failed'] as const)(
    'a %s popular source shows a source-specific error and a retry action',
    async () => {
      popularFailed = true;
      renderExplore();
      expect((await screen.findByRole('alert')).textContent).toContain('popular skills');
      popularFailed = false;
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('No skills found.')).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(
        vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/v1/skill-registry?')),
      ).toHaveLength(2);
    },
  );
  test('fills the grid from our repo, ranked by installs, in place', async () => {
    renderExplore();
    await userEvent.click(screen.getByRole('button', { name: 'OpenKnowledge' }));
    const order = await loadedGrid();
    expect(requested).toEqual([
      '/v1/skill-registry/discover?source=inkeep%2Fopenknowledge-plugins',
    ]);
    expect(order[0]).toContain('open-knowledge');
    expect(order[1]).toContain('knowledge-base');
  });

  test('an unrankable list still renders, in repository order', async () => {
    answerDiscover = () =>
      Response.json({ items: DISCOVERED.items.map((skill) => ({ ...skill, installs: null })) });
    renderExplore();
    await userEvent.click(screen.getByRole('button', { name: 'OpenKnowledge' }));
    const order = await loadedGrid();
    expect(order[0]).toContain('knowledge-base');
    expect(order[1]).toContain('open-knowledge');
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
    onTestFinished(() => {
      searchSkills.mockReset();
    });
    const ranked: Awaited<ReturnType<typeof searchSkills>> = {
      ok: true,
      items: [
        {
          id: 'a',
          name: 'rarely-used',
          source: 'o/r',
          description: '',
          installs: 3,
          publisher: null,
        },
        {
          id: 'b',
          name: 'widely-used',
          source: 'o/r',
          description: '',
          installs: 900,
          publisher: null,
        },
      ],
      backend: 'skills.sh',
      degraded: false,
    };
    searchSkills.mockImplementation(async (query) =>
      query === 'design' ? ranked : { ok: true, items: [], backend: 'skills.sh', degraded: false },
    );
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
    await loadedGrid();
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
    });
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
      });
      renderExplore();
      await userEvent.type(screen.getByLabelText('Search skills'), 'design');
      expect(await screen.findByText('Search failed. Try again.')).toBeTruthy();
    },
  );
});
