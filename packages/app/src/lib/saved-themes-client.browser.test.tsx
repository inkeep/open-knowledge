import { BASE16_SLOTS, base16ToTokens } from '@inkeep/openknowledge-core';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type PersonalSettingsPlace, SettingsRoot } from '@/settings/root/settings-root';
import { COLOR_THEMES } from './color-themes';
import {
  type PersonalSettingsClient,
  PersonalSettingsSignedOut,
  ThemeListIncomplete,
} from './data/clients/personal-settings-client';
import { SIGNED_IN_SESSION_KEY } from './data/query-roots';
import { SavedThemesProvider, savedThemesSnapshot, useSavedThemes } from './saved-themes-client';

const listSettingsThemes = vi.fn<PersonalSettingsClient['listThemes']>();
const createSettingsTheme = vi.fn<PersonalSettingsClient['createTheme']>();
const updateSettingsTheme = vi.fn<PersonalSettingsClient['updateTheme']>();
const deleteSettingsTheme = vi.fn<PersonalSettingsClient['deleteTheme']>();
const client: PersonalSettingsClient = {
  host: 'desktop',
  read: async () => ({ settings: {} }),
  change: async () => ({ settings: {} }),
  listThemes: listSettingsThemes,
  createTheme: createSettingsTheme,
  updateTheme: updateSettingsTheme,
  deleteTheme: deleteSettingsTheme,
};
let queries: QueryClient;
type SavedThemesState = ReturnType<typeof useSavedThemes>;

beforeEach(() => {
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  listSettingsThemes.mockResolvedValue(list([]));
});

afterEach(() => {
  cleanup();
  queries.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  listSettingsThemes.mockReset();
  createSettingsTheme.mockReset();
  updateSettingsTheme.mockReset();
  deleteSettingsTheme.mockReset();
  context = null;
});

function palette(): Record<(typeof BASE16_SLOTS)[number], string> {
  return Object.fromEntries(
    BASE16_SLOTS.map((slot, i) => {
      const byte = (i * 16).toString(16).padStart(2, '0');
      return [slot, `#${byte}${byte}${byte}`];
    }),
  ) as Record<(typeof BASE16_SLOTS)[number], string>;
}

function scheme(name: string, variant: 'dark' | 'light' = 'dark') {
  return { name, variant, palette: palette() };
}

function resource(id: string, name: string, version = 'r1', variant: 'dark' | 'light' = 'dark') {
  return {
    schemaVersion: 1 as const,
    id,
    etag: `"local.${id}.${version}"`,
    scheme: scheme(name, variant),
  };
}

function list(
  items: ReturnType<typeof resource>[],
  unusable: { id: string; reason: 'invalid' | 'unreadable' }[] = [],
) {
  return { items, unusable, nextCursor: null };
}

function listed(...items: ReturnType<typeof resource>[]) {
  return list(items);
}

function failure(reason: string, status: number | null): Promise<never> {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example',
    validation: 'full',
    fetch: async () => {
      if (status === null) throw new DOMException('No answer', 'TimeoutError');
      const code = {
        400: 'BAD_REQUEST',
        404: 'NOT_FOUND',
        409: 'CONFLICT',
        412: 'PRECONDITION_FAILED',
        503: 'SERVICE_UNAVAILABLE',
      }[status];
      return Response.json({ defined: true, code, message: reason }, { status });
    },
  })
    .me.settings.themes.list({})
    .then(() => {
      throw new Error('Expected a refusal');
    });
}

function deferred<T>() {
  return Promise.withResolvers<T>();
}

function silenceWarnings() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {});
}

function warnedEvents(warn: ReturnType<typeof silenceWarnings>): unknown[] {
  return warn.mock.calls.map((call) => JSON.parse(String(call[0])));
}

describe('savedThemesSnapshot', () => {
  test('adds a usable saved palette after the built-in palettes', () => {
    const { themes } = savedThemesSnapshot(list([resource('saved-midnight', 'Midnight')]));

    expect(themes.slice(0, COLOR_THEMES.length)).toEqual(COLOR_THEMES);
    const theme = themes.at(-1);
    expect(theme?.id).toBe('saved-midnight');
    expect(theme?.label).toBe('Midnight');
    expect(theme?.scheme).toEqual(scheme('Midnight'));
    expect(theme?.toTokens?.()).toEqual(base16ToTokens(scheme('Midnight')));
  });

  test('resolves each saved theme’s own light/dark variant so the two slots can differ', () => {
    const { themes } = savedThemesSnapshot(
      list([
        resource('saved-day', 'Day', 'r1', 'light'),
        resource('saved-night', 'Night', 'r1', 'dark'),
      ]),
    );

    expect(themes.find((t) => t.id === 'saved-day')?.kind).toBe('light');
    expect(themes.find((t) => t.id === 'saved-night')?.kind).toBe('dark');
  });

  test('carries an unusable stored theme through as a warning rather than dropping it', () => {
    const { themes, warnings } = savedThemesSnapshot(
      list(
        [resource('saved-good', 'Good')],
        [
          { id: 'saved-broken', reason: 'invalid' },
          { id: 'saved-locked', reason: 'unreadable' },
        ],
      ),
    );

    expect(themes.at(-1)?.id).toBe('saved-good');
    expect(warnings).toEqual([
      { id: 'saved-broken', reason: 'invalid' },
      { id: 'saved-locked', reason: 'unreadable' },
    ]);
  });

  test('an empty store yields exactly the built-in list', () => {
    const snapshot = savedThemesSnapshot(list([]));

    expect(snapshot.themes).toBe(COLOR_THEMES);
    expect(snapshot.warnings).toEqual([]);
  });
});

let context: SavedThemesState | null = null;

function current(): SavedThemesState {
  if (context === null) throw new Error('SavedThemesProvider has not rendered');
  return context;
}

function SavedThemesProbe({ children }: { children?: ReactNode }) {
  context = useSavedThemes();
  return (
    <div>
      <span data-testid="loaded">{String(context.loaded)}</span>
      <span data-testid="load-error">{String(context.loadError)}</span>
      <span data-testid="themes">{context.themes.map((theme) => theme.label).join(',')}</span>
      <span data-testid="warnings">
        {context.warnings.map((warning) => `${warning.id}:${warning.reason}`).join(',')}
      </span>
      <span data-testid="ocean-incarnation">
        {String(context.themeIncarnations['saved-ocean'] ?? 0)}
      </span>
      {children}
    </div>
  );
}

function renderProvider(place: PersonalSettingsPlace | null = { person: 'device', client }) {
  return render(
    <QueryClientProvider client={queries}>
      <SettingsRoot place={place}>
        <SavedThemesProvider>
          <SavedThemesProbe />
        </SavedThemesProvider>
      </SettingsRoot>
    </QueryClientProvider>,
  );
}

function savedLabels(): string[] {
  return current()
    .themes.filter((theme) => theme.id.startsWith('saved-'))
    .map((theme) => theme.label);
}

async function renderWithOcean() {
  listSettingsThemes.mockResolvedValue(listed(resource('saved-ocean', 'Ocean')));
  const view = renderProvider();
  await waitFor(() => expect(screen.getByTestId('themes').textContent).toContain('Ocean'));
  return view;
}

describe('SavedThemesProvider listing', () => {
  test('without a person’s place it exposes built-in themes with saving disabled', async () => {
    renderProvider(null);
    await waitFor(() => expect(current().loaded).toBe(true));
    expect(current().themes).toBe(COLOR_THEMES);
    expect(current().canSaveThemes).toBe(false);
    expect(current().loadError).toBe(false);
    expect(listSettingsThemes).not.toHaveBeenCalled();
  });
  test('lists the person’s saved themes and unusable entries', async () => {
    listSettingsThemes.mockResolvedValue(
      list([resource('saved-ocean', 'Ocean')], [{ id: 'saved-broken', reason: 'invalid' }]),
    );

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));
    expect(listSettingsThemes).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(savedLabels()).toEqual(['Ocean']);
    expect(screen.getByTestId('warnings').textContent).toBe('saved-broken:invalid');
  });

  test('logs a failed list with its reason and status', async () => {
    const warn = silenceWarnings();
    listSettingsThemes.mockImplementation(() => failure('unavailable', 503));

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('load-error').textContent).toBe('true'));
    expect(warnedEvents(warn)[0]).toEqual({
      event: 'ok-saved-theme-request-failed',
      action: 'list',
      reason: 'unavailable',
      status: 503,
    });
  });

  test('automatically retries an initial list failure', async () => {
    silenceWarnings();
    listSettingsThemes
      .mockImplementationOnce(() => failure('unavailable', 503))
      .mockResolvedValue(listed(resource('saved-ocean', 'Ocean')));

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('themes').textContent).toContain('Ocean'), {
      timeout: 1_000,
    });
    expect(listSettingsThemes).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('loaded').textContent).toBe('true');
    expect(screen.getByTestId('load-error').textContent).toBe('false');
  });

  test('stops automatically retrying after the configured attempts are exhausted', async () => {
    silenceWarnings();
    vi.useFakeTimers();
    listSettingsThemes.mockImplementation(() => failure('unavailable', 503));

    renderProvider();
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(listSettingsThemes).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
    expect(screen.getByTestId('loaded').textContent).toBe('false');
    expect(screen.getByTestId('load-error').textContent).toBe('true');
  });

  test('cancels a pending automatic retry when the provider unmounts', async () => {
    silenceWarnings();
    vi.useFakeTimers();
    listSettingsThemes.mockImplementation(() => failure('unavailable', 503));

    const view = renderProvider();
    await act(async () => {
      await Promise.resolve();
    });
    expect(listSettingsThemes).toHaveBeenCalledTimes(1);

    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(listSettingsThemes).toHaveBeenCalledTimes(1);
  });

  test('an authoritative manual refresh cancels a scheduled automatic retry', async () => {
    silenceWarnings();
    vi.useFakeTimers();
    listSettingsThemes
      .mockImplementationOnce(() => failure('unavailable', 503))
      .mockResolvedValue(listed(resource('saved-ocean', 'Ocean')));
    renderProvider();
    await act(async () => {
      await Promise.resolve();
    });
    expect(listSettingsThemes).toHaveBeenCalledTimes(1);

    await act(async () => {
      await current().refresh();
    });
    expect(listSettingsThemes).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('load-error').textContent).toBe('false');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(listSettingsThemes).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('load-error').textContent).toBe('false');
  });

  test('keeps prepaint readiness false after an initial failed list and recovers on retry', async () => {
    silenceWarnings();
    listSettingsThemes.mockImplementation(() => failure('unavailable', 503));

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('load-error').textContent).toBe('true'));
    expect(screen.getByTestId('loaded').textContent).toBe('false');
    expect(screen.getByTestId('themes').textContent).not.toContain('Ocean');

    listSettingsThemes.mockResolvedValue(listed(resource('saved-ocean', 'Ocean')));
    await act(async () => {
      await current().refresh();
    });

    expect(screen.getByTestId('loaded').textContent).toBe('true');
    expect(screen.getByTestId('load-error').textContent).toBe('false');
    expect(screen.getByTestId('themes').textContent).toContain('Ocean');
  });

  test('preserves the last authoritative registry when a later list request fails', async () => {
    silenceWarnings();
    await renderWithOcean();

    listSettingsThemes.mockImplementation(() => failure('unavailable', 503));
    await act(async () => {
      await current().refresh();
    });

    expect(screen.getByTestId('loaded').textContent).toBe('true');
    expect(screen.getByTestId('load-error').textContent).toBe('true');
    expect(screen.getByTestId('themes').textContent).toContain('Ocean');
  });

  test('shows the themes a refresh read before a later page failed, keeps the rest from the last list, and reports the failure', async () => {
    silenceWarnings();
    listSettingsThemes.mockResolvedValue(
      listed(
        resource('saved-a', 'Alder'),
        resource('saved-b', 'Birch'),
        resource('saved-c', 'Cedar'),
      ),
    );
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('themes').textContent).toContain('Cedar'));

    listSettingsThemes.mockImplementation(async () => {
      const cause = await failure('unavailable', 503).catch((error: unknown) => error);
      throw new ThemeListIncomplete(
        {
          items: [resource('saved-a', 'Alder renamed', 'r2')],
          unusable: [{ id: 'saved-b', reason: 'invalid' }],
        },
        { cause },
      );
    });
    await act(async () => {
      await current().refresh();
    });

    expect(screen.getByTestId('load-error').textContent).toBe('true');
    const shown = screen.getByTestId('themes').textContent ?? '';
    expect(shown).toContain('Alder renamed');
    expect(shown).not.toContain('Birch');
    expect(shown).toContain('Cedar');
    expect(screen.getByTestId('warnings').textContent).toBe('saved-b:invalid');
  });

  test('a refresh that failed after one page keeps every theme that page did not answer, whatever order the host lists in', async () => {
    silenceWarnings();
    listSettingsThemes.mockResolvedValue(
      listed(
        resource('saved-a', 'Alder'),
        resource('saved-b', 'Birch'),
        resource('saved-c', 'Cedar'),
      ),
    );
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('themes').textContent).toContain('Cedar'));

    listSettingsThemes.mockImplementation(async () => {
      const cause = await failure('unavailable', 503).catch((error: unknown) => error);
      throw new ThemeListIncomplete(
        { items: [resource('saved-c', 'Cedar renamed', 'r2')], unusable: [] },
        { cause },
      );
    });
    await act(async () => {
      await current().refresh();
    });

    const shown = screen.getByTestId('themes').textContent ?? '';
    expect(shown).toContain('Alder');
    expect(shown).toContain('Birch');
    expect(shown).toContain('Cedar renamed');
  });

  test('queues one trailing list while a refresh is in flight and returns a promise covering it', async () => {
    const requests: Array<
      ReturnType<typeof deferred<Awaited<ReturnType<PersonalSettingsClient['listThemes']>>>>
    > = [];
    listSettingsThemes.mockImplementation(() => {
      const request = deferred<Awaited<ReturnType<PersonalSettingsClient['listThemes']>>>();
      requests.push(request);
      return request.promise;
    });
    renderProvider();
    await waitFor(() => expect(requests).toHaveLength(1));

    let coveredRefresh: Promise<boolean> | undefined;
    act(() => {
      coveredRefresh = current().refresh();
      void current().refresh();
    });
    let settled = false;
    void coveredRefresh?.then(() => {
      settled = true;
    });

    await act(async () => {
      requests[0]?.resolve(listed());
    });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(settled).toBe(false);

    await act(async () => {
      requests[1]?.resolve(listed(resource('saved-late', 'Late')));
      await coveredRefresh;
    });

    expect(requests).toHaveLength(2);
    expect(settled).toBe(true);
    expect(screen.getByTestId('themes').textContent).toContain('Late');
  });
});

test.each(['create', 'update', 'delete'] as const)(
  'a signed-out %s is superseded and rereads the session',
  async (operation) => {
    await renderWithOcean();
    const session = vi.fn().mockResolvedValueOnce('signed-in').mockResolvedValue('signed-out');
    await queries.query({ queryKey: SIGNED_IN_SESSION_KEY, queryFn: session });
    const signedOut = new PersonalSettingsSignedOut();
    createSettingsTheme.mockRejectedValue(signedOut);
    updateSettingsTheme.mockRejectedValue(signedOut);
    deleteSettingsTheme.mockRejectedValue(signedOut);
    const warn = silenceWarnings();
    let result: unknown;
    await act(async () => {
      result =
        operation === 'create'
          ? await current().createTheme({ name: 'Dusk', scheme: scheme('Dusk') })
          : operation === 'update'
            ? await current().updateTheme({ id: 'saved-ocean', scheme: scheme('Changed') })
            : await current().deleteTheme('saved-ocean');
    });
    expect(result).toEqual({ ok: false, reason: 'superseded' });
    expect(queries.getQueryData(SIGNED_IN_SESSION_KEY)).toBe('signed-out');
    expect(savedLabels()).toEqual(['Ocean']);
    expect(warn).not.toHaveBeenCalled();
  },
);

describe('SavedThemesProvider createTheme', () => {
  test('stores a new theme through the person’s client and shows it without another list', async () => {
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));
    createSettingsTheme.mockResolvedValue(resource('saved-midnight', 'Midnight'));

    let result: unknown;
    await act(async () => {
      result = await current().createTheme({ name: 'Midnight', scheme: scheme('Midnight') });
    });

    expect(result).toEqual({ ok: true, id: 'saved-midnight' });
    expect(createSettingsTheme).toHaveBeenCalledWith({
      schemaVersion: 1,
      name: 'Midnight',
      scheme: scheme('Midnight'),
    });
    expect(savedLabels()).toEqual(['Midnight']);
    expect(listSettingsThemes).toHaveBeenCalledTimes(1);
  });

  test.each([
    [409, 'request-failed', 'name-taken'],
    [400, 'request-failed', 'name-invalid'],
    [503, 'unavailable', 'unexpected'],
    [null, 'unconfirmed', 'unexpected'],
  ])('maps a create answered %s (%s) to %s', async (status, reason, expected) => {
    const warn = silenceWarnings();
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));
    createSettingsTheme.mockImplementation(() => failure(reason, status));

    let result: unknown;
    await act(async () => {
      result = await current().createTheme({ name: 'Midnight', scheme: scheme('Midnight') });
    });

    expect(result).toEqual({ ok: false, reason: expected });
    expect(savedLabels()).toEqual([]);
    expect(warnedEvents(warn)).toContainEqual({
      event: 'ok-saved-theme-request-failed',
      action: 'create',
      reason,
      ...(status === null ? {} : { status }),
    });
  });
});

describe('SavedThemesProvider updateTheme', () => {
  test('sends the listed etag and shows the updated scheme', async () => {
    await renderWithOcean();
    updateSettingsTheme.mockResolvedValue({
      ...resource('saved-ocean', 'Ocean revised', 'r2'),
      scheme: scheme('Ocean revised', 'light'),
    });

    let result: unknown;
    await act(async () => {
      result = await current().updateTheme({
        id: 'saved-ocean',
        scheme: scheme('Ocean revised', 'light'),
      });
    });

    expect(result).toEqual({ ok: true, id: 'saved-ocean' });
    expect(updateSettingsTheme).toHaveBeenCalledWith({
      schemaVersion: 1,
      themeId: 'saved-ocean',
      ifMatch: '"local.saved-ocean.r1"',
      scheme: scheme('Ocean revised', 'light'),
    });
    expect(savedLabels()).toEqual(['Ocean revised']);
    expect(current().themes.find((theme) => theme.id === 'saved-ocean')?.kind).toBe('light');
  });

  test('retries once after a conflict with the etag a fresh list reports', async () => {
    await renderWithOcean();
    listSettingsThemes.mockResolvedValue(listed(resource('saved-ocean', 'Ocean elsewhere', 'r2')));
    updateSettingsTheme
      .mockImplementationOnce(() => failure('conflict', 412))
      .mockResolvedValueOnce(resource('saved-ocean', 'Ocean mine', 'r3'));

    let result: unknown;
    await act(async () => {
      result = await current().updateTheme({ id: 'saved-ocean', scheme: scheme('Ocean mine') });
    });

    expect(result).toEqual({ ok: true, id: 'saved-ocean' });
    expect(updateSettingsTheme.mock.calls.map((call) => call[0].ifMatch)).toEqual([
      '"local.saved-ocean.r1"',
      '"local.saved-ocean.r2"',
    ]);
    expect(listSettingsThemes).toHaveBeenCalledTimes(2);
    expect(savedLabels()).toEqual(['Ocean mine']);
  });

  test('gives up as unexpected when the retry after a conflict conflicts again', async () => {
    await renderWithOcean();
    listSettingsThemes.mockResolvedValue(listed(resource('saved-ocean', 'Ocean elsewhere', 'r2')));
    updateSettingsTheme.mockImplementation(() => failure('conflict', 412));

    let result: unknown;
    await act(async () => {
      result = await current().updateTheme({ id: 'saved-ocean', scheme: scheme('Ocean mine') });
    });

    expect(result).toEqual({ ok: false, reason: 'unexpected' });
    expect(updateSettingsTheme).toHaveBeenCalledTimes(2);
    expect(savedLabels()).toEqual(['Ocean elsewhere']);
  });

  test('reports a theme the person’s client no longer holds as not found', async () => {
    await renderWithOcean();
    updateSettingsTheme.mockImplementation(() => failure('request-failed', 404));

    let result: unknown;
    await act(async () => {
      result = await current().updateTheme({ id: 'saved-ocean', scheme: scheme('Ocean') });
    });

    expect(result).toEqual({ ok: false, reason: 'not-found' });
  });

  test('reports an id no list knows as not found without sending an update', async () => {
    await renderWithOcean();

    let result: unknown;
    await act(async () => {
      result = await current().updateTheme({ id: 'saved-absent', scheme: scheme('Absent') });
    });

    expect(result).toEqual({ ok: false, reason: 'not-found' });
    expect(listSettingsThemes).toHaveBeenCalledTimes(2);
    expect(updateSettingsTheme).not.toHaveBeenCalled();
  });

  test('keeps an optimistic update when its follow-up list request fails', async () => {
    silenceWarnings();
    await renderWithOcean();
    updateSettingsTheme.mockResolvedValue({
      ...resource('saved-ocean', 'Ocean revised', 'r2'),
      scheme: scheme('Ocean revised', 'light'),
    });
    listSettingsThemes.mockImplementation(() => failure('unavailable', 503));

    await act(async () => {
      await current().updateTheme({ id: 'saved-ocean', scheme: scheme('Ocean revised', 'light') });
      await current().refresh();
    });

    expect(screen.getByTestId('load-error').textContent).toBe('true');
    expect(savedLabels()).toEqual(['Ocean revised']);
  });

  test('an update clears the warning a list carried for that theme', async () => {
    listSettingsThemes.mockResolvedValue(
      list([resource('saved-ocean', 'Ocean')], [{ id: 'saved-ocean', reason: 'invalid' }]),
    );
    renderProvider();
    await waitFor(() =>
      expect(screen.getByTestId('warnings').textContent).toBe('saved-ocean:invalid'),
    );
    updateSettingsTheme.mockResolvedValue(resource('saved-ocean', 'Ocean', 'r2'));

    await act(async () => {
      await current().updateTheme({ id: 'saved-ocean', scheme: scheme('Ocean') });
    });

    expect(screen.getByTestId('warnings').textContent).toBe('');
  });
});

describe('SavedThemesProvider deleteTheme', () => {
  test('a delete whose answer arrives after the page unmounts ends superseded', async () => {
    const view = await renderWithOcean();
    const sent = deferred<void>();
    const answer = deferred<{ deleted: true }>();
    deleteSettingsTheme.mockImplementation(() => {
      sent.resolve();
      return answer.promise;
    });

    const deleted = current().deleteTheme('saved-ocean');
    await sent.promise;
    view.unmount();
    answer.resolve({ deleted: true });

    await expect(deleted).resolves.toEqual({ ok: false, reason: 'superseded' });
  });

  test('deletes at the listed etag and returns the removed scheme', async () => {
    await renderWithOcean();
    deleteSettingsTheme.mockResolvedValue({ deleted: true });

    let result: unknown;
    await act(async () => {
      result = await current().deleteTheme('saved-ocean');
    });

    expect(result).toEqual({
      ok: true,
      existed: true,
      scheme: scheme('Ocean'),
      restore: expect.any(Function),
    });
    expect(deleteSettingsTheme).toHaveBeenCalledWith({
      params: { themeId: 'saved-ocean' },
      query: { ifMatch: '"local.saved-ocean.r1"' },
    });
    expect(savedLabels()).toEqual([]);
  });

  test('a delete the person’s client answers 404 reports the theme did not exist and drops it', async () => {
    await renderWithOcean();
    deleteSettingsTheme.mockImplementation(() => failure('request-failed', 404));

    let result: unknown;
    await act(async () => {
      result = await current().deleteTheme('saved-ocean');
    });

    expect(result).toEqual({ ok: true, existed: false });
    expect(savedLabels()).toEqual([]);
  });

  test('a delete of an id no list knows reports it did not exist without a request', async () => {
    await renderWithOcean();

    let result: unknown;
    await act(async () => {
      result = await current().deleteTheme('saved-absent');
    });

    expect(result).toEqual({ ok: true, existed: false });
    expect(deleteSettingsTheme).not.toHaveBeenCalled();
    expect(savedLabels()).toEqual(['Ocean']);
  });

  test('a failed delete reports unexpected and keeps the theme', async () => {
    const warn = silenceWarnings();
    await renderWithOcean();
    deleteSettingsTheme.mockImplementation(() => failure('unavailable', 503));

    let result: unknown;
    await act(async () => {
      result = await current().deleteTheme('saved-ocean');
    });

    expect(result).toEqual({ ok: false, reason: 'unexpected' });
    expect(savedLabels()).toEqual(['Ocean']);
    expect(warnedEvents(warn)).toContainEqual({
      event: 'ok-saved-theme-request-failed',
      action: 'delete',
      reason: 'unavailable',
      status: 503,
    });
  });

  test('keeps an optimistic delete when its follow-up list request fails', async () => {
    silenceWarnings();
    await renderWithOcean();
    deleteSettingsTheme.mockResolvedValue({ deleted: true });
    listSettingsThemes.mockImplementation(() => failure('unavailable', 503));

    await act(async () => {
      await current().deleteTheme('saved-ocean');
      await current().refresh();
    });

    expect(screen.getByTestId('load-error').textContent).toBe('true');
    expect(screen.getByTestId('themes').textContent).not.toContain('Ocean');
  });

  test('removes an already-deleted theme when its follow-up list request fails', async () => {
    silenceWarnings();
    await renderWithOcean();
    deleteSettingsTheme.mockImplementation(() => failure('request-failed', 404));
    listSettingsThemes.mockImplementation(() => failure('unavailable', 503));

    await act(async () => {
      await current().deleteTheme('saved-ocean');
      await current().refresh();
    });

    expect(screen.getByTestId('load-error').textContent).toBe('true');
    expect(screen.getByTestId('themes').textContent).not.toContain('Ocean');
  });

  test('serializes delete behind a pending update for the same saved theme', async () => {
    await renderWithOcean();
    const update = deferred<Awaited<ReturnType<PersonalSettingsClient['updateTheme']>>>();
    const calls: string[] = [];
    updateSettingsTheme.mockImplementation(() => {
      calls.push('update');
      return update.promise;
    });
    deleteSettingsTheme.mockImplementation((input: { query: { ifMatch: string } }) => {
      calls.push(`delete@${input.query.ifMatch}`);
      return Promise.resolve({ deleted: true });
    });

    let updatePromise: Promise<unknown> | undefined;
    let deletePromise: Promise<unknown> | undefined;
    act(() => {
      updatePromise = current().updateTheme({ id: 'saved-ocean', scheme: scheme('Latest') });
      deletePromise = current().deleteTheme('saved-ocean');
    });
    await waitFor(() => expect(calls).toEqual(['update']));

    await act(async () => {
      update.resolve(resource('saved-ocean', 'Latest', 'r2'));
      await updatePromise;
      await deletePromise;
    });

    expect(calls).toEqual(['update', 'delete@"local.saved-ocean.r2"']);
  });

  test('increments an id incarnation when a saved theme is deleted', async () => {
    await renderWithOcean();
    deleteSettingsTheme.mockResolvedValue({ deleted: true });
    expect(screen.getByTestId('ocean-incarnation').textContent).toBe('0');

    await act(async () => {
      await current().deleteTheme('saved-ocean');
    });

    expect(current().themeIncarnations['saved-ocean']).toBe(1);
    expect(screen.getByTestId('ocean-incarnation').textContent).toBe('1');
  });
});
