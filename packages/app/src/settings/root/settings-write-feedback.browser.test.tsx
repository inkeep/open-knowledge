import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { personalSettingsClient } from '@/lib/data/clients/personal-settings-client';
import { createQueryClient, refreshReads } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import {
  deviceBrainIdentity,
  fakeSettingsPlace,
} from '@/lib/data/settings-section-harness.test-helper';
import { SettingsWriteError } from '@/lib/data/settings-write';
import type { SettingsWritePlace } from '@/lib/data/settings-write-notice';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';
import { type Notice, toast } from '@/lib/toast';
import { brainSettingsKey } from './brain-settings';
import { personalSettingsKey } from './personal-settings';
import { SettingsRoot } from './settings-root';
import { useSetting } from './use-setting';

const NOTICE = { setting: 'Preference', location: 'Settings', open: () => {} };
const FEATURE = { setting: 'Preference', completionNotice: 'feature' } as const;
const BRAIN = deviceBrainIdentity('1a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c');
const ACCOUNT = {
  server: CloudServerSchema.parse(location.origin),
  accountId: SETTINGS_API_ACCOUNT.id,
};

interface ProbeHandlers {
  readonly onFailed?: (error: SettingsWriteError) => void;
}

function usePersonalProbe(place: SettingsWritePlace) {
  const { entry, answeredEntry, unrecognized, status, canChange, set, reset } = useSetting(
    'appearance.theme',
    place,
  );
  return {
    entry,
    answeredEntry,
    served: answeredEntry ?? unrecognized,
    status,
    canChange,
    change: (intent: 'set' | 'reset', handlers?: ProbeHandlers) =>
      intent === 'reset' ? reset(handlers) : set('dark', handlers),
  };
}

function useBrainProbe(place: SettingsWritePlace) {
  const {
    answeredEntry: entry,
    unrecognized,
    status,
    canChange,
    set,
    reset,
  } = useSetting('validation.links', place);
  return {
    entry,
    answeredEntry: entry,
    served: entry ?? unrecognized,
    status,
    canChange,
    change: (intent: 'set' | 'reset', handlers?: ProbeHandlers) =>
      intent === 'reset' ? reset(handlers) : set('off', handlers),
  };
}

async function mountSettings(
  kind: 'personal' | 'brain',
  place: SettingsWritePlace = NOTICE,
  fileBacked = false,
) {
  const fake = installSettingsApi({
    settings: { 'appearance.theme': 'light' },
    brainSettings: { local: { stored: { 'validation.links': 'on' } } },
  });
  onTestFinished(() => fake.uninstall());
  const queries = createQueryClient();
  const endpoint = fileBacked && kind === 'personal' ? createLocalEndpointStandIn() : undefined;
  await endpoint?.personalSettings.set({ 'appearance.theme': 'light' });
  const connections = endpoint
    ? createDesktopClients({ cloudServer: ACCOUNT.server, ...endpoint.inputs })
    : clients();
  const client = personalSettingsClient(connections, ACCOUNT, () => {});
  if (client === null) throw new Error('The web client needs its signed-in account');
  const personal = { person: ACCOUNT, client };
  const brain = fakeSettingsPlace(BRAIN);
  const isPersonal = kind === 'personal';
  const key = isPersonal ? personalSettingsKey(personal) : brainSettingsKey(brain);
  const useProbe = isPersonal ? usePersonalProbe : useBrainProbe;
  const { result, unmount } = renderHook(() => useProbe(place), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queries}>
        <SettingsRoot place={isPersonal ? personal : brain}>{children}</SettingsRoot>
      </QueryClientProvider>
    ),
  });
  onTestFinished(() => {
    unmount();
    queries.clear();
  });
  await vi.waitFor(() => expect(result.current.entry?.source).toBe('chosen'));
  const published = vi.spyOn(toast, 'show');
  const saved = () => published.mock.calls.filter(([notice]) => notice.tone === 'success');
  onTestFinished(() => {
    published.mockRestore();
    toast.clearAll();
  });
  return {
    fake,
    queries,
    key,
    result,
    saved,
    published,
    answerRead(answer: unknown) {
      if (endpoint) endpoint.answerLocal('me.settings.get', () => Response.json(answer));
      else fake.replaceEveryAnswer(isPersonal ? 'me.settings.get' : 'brains.settings.get', answer);
    },
    loseChange() {
      if (endpoint)
        endpoint.answerLocal('me.settings.update', () => {
          throw new TypeError('Lost response');
        });
      else
        fake.failNext(isPersonal ? 'me.settings.update' : 'brains.settings.update', {
          answer: 'none',
          applied: false,
        });
    },
    updates: () =>
      endpoint
        ? endpoint.requests.filter(({ method }) => method === 'PATCH').length
        : fake.requests.filter(
            ({ operation }) =>
              operation === (isPersonal ? 'me.settings.update' : 'brains.settings.update'),
          ).length,
    get: isPersonal ? 'me.settings.get' : 'brains.settings.get',
    update: isPersonal ? 'me.settings.update' : 'brains.settings.update',
    submit: async (intent: 'set' | 'reset') => {
      act(() => {
        expect(result.current.change(intent)).toBe(true);
      });
      await vi.waitFor(() => expect(queries.isMutating()).toBe(0));
      await act(async () => {
        await queries.refetchQueries({ queryKey: key, exact: true });
      });
    },
  } as const;
}

for (const kind of ['personal', 'brain'] as const) {
  test.each([
    ['reset', 'omitted', false, undefined],
    ['reset', 'unreadable', false, 'unreadable'],
    ['reset', 'from an unfamiliar source', true, 'future-source'],
    ['reset', 'an unfamiliar value from an unfamiliar source', true, 'future-source'],
    ['set', 'omitted', false, undefined],
    ['set', 'unreadable', false, 'unreadable'],
    ['set', 'from an unfamiliar source', true, 'future-source'],
    ['set', 'an unfamiliar value from an unfamiliar source', true, 'future-source'],
  ] as const)(
    `${kind} leaves an unanswered %s unconfirmed when the named setting is %s`,
    async (intent, condition, editable, source) => {
      const { answerRead, loseChange, submit, saved, result } = await mountSettings(
        kind,
        NOTICE,
        condition === 'unreadable',
      );
      answerRead(
        condition === 'omitted'
          ? emptySettings(kind)
          : condition === 'unreadable'
            ? unchangeableAnswer(kind, 'an unreadable file')
            : servedAnswer(kind, condition !== 'from an unfamiliar source', 'future-source'),
      );
      loseChange();
      await submit(intent);
      await vi.waitFor(() =>
        expect({
          status: result.current.status,
          canChange: result.current.canChange,
          source: result.current.served?.source,
        }).toEqual({ status: 'unconfirmed', canChange: editable, source }),
      );
      expect(saved()).toEqual([]);
    },
  );

  test(`${kind} reports an unanswered reset as not saved when a later read still holds an unfamiliar chosen value`, async () => {
    const { answerRead, loseChange, submit, saved, result } = await mountSettings(kind);
    answerRead(servedAnswer(kind, true, 'chosen'));
    loseChange();
    await submit('reset');
    await vi.waitFor(() =>
      expect({
        status: result.current.status,
        canChange: result.current.canChange,
        value: result.current.served?.value,
        source: result.current.served?.source,
      }).toEqual({
        status: 'not-saved',
        canChange: true,
        value: kind === 'personal' ? 'future-dark' : 'future-off',
        source: 'chosen',
      }),
    );
    expect(saved()).toEqual([]);
  });
}

for (const kind of ['personal', 'brain'] as const) {
  test(`${kind} keeps the held setting when a read lacks the settings map`, async () => {
    const { fake, queries, key, get, result } = await mountSettings(kind);
    const heard = vi.fn();
    onTestFinished(subscribeUnreadablePublicApiAnswers(heard));
    const before = result.current.entry;
    fake.replaceEveryAnswer(get, {});
    await act(async () => {
      await queries.refetchQueries({ queryKey: key, exact: true });
    });
    expect(result.current.entry).toEqual(before);
    expect(heard).toHaveBeenCalled();
    fake.replaceEveryAnswer(get, emptySettings(kind));
    await act(async () => {
      await queries.refetchQueries({ queryKey: key, exact: true });
    });
    await vi.waitFor(() => expect(result.current.entry).toBeUndefined());
  });

  test(`${kind} reconciles a change whose success reply lacks the settings map`, async () => {
    const { fake, get, update, submit, saved, result } = await mountSettings(kind);
    const heard = vi.fn();
    onTestFinished(subscribeUnreadablePublicApiAnswers(heard));
    fake.replaceEveryAnswer(update, {});
    fake.replaceEveryAnswer(get, {});
    await submit('set');
    expect(result.current.status).toBe('unconfirmed');
    expect(result.current.entry?.source).toBe('chosen');
    expect(saved()).toEqual([]);
    expect(heard).toHaveBeenCalled();
  });
}

function servedAnswer(kind: 'personal' | 'brain', unfamiliarValue: boolean, source: string) {
  const personal = kind === 'personal';
  const value = personal ? 'dark' : 'off';
  return {
    settings: {
      [personal ? 'appearance.theme' : 'validation.links']: {
        value: unfamiliarValue ? `future-${value}` : value,
        source,
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
    ...(personal ? { savedThemesInUse: [] } : {}),
  };
}

type Unchangeable = 'a group that blocks changes' | 'an unreadable file';

function emptySettings(kind: 'personal' | 'brain') {
  return kind === 'personal' ? { settings: {}, savedThemesInUse: [] } : { settings: {} };
}

function unchangeableAnswer(kind: 'personal' | 'brain', cause: Unchangeable) {
  const personal = kind === 'personal';
  const name = personal ? 'appearance.theme' : 'validation.links';
  const file = 'settings.yml';
  const wholeFile = cause === 'an unreadable file';
  const problem = wholeFile
    ? { file, message: 'Cannot read settings', line: null, column: null }
    : { message: 'The settings group is an alias', file, line: 2, column: 1 };
  return {
    settings: {
      [name]: {
        value: personal ? (wholeFile ? 'system' : 'light') : 'on',
        source: wholeFile ? 'unreadable' : 'chosen',
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        ...(wholeFile ? {} : { problem }),
      },
    },
    ...(wholeFile ? { unreadable: problem } : {}),
    ...(personal ? { savedThemesInUse: [] } : {}),
  };
}

function errorNotices(calls: readonly [Notice][]) {
  return calls.flatMap(([{ tone, title, description }]) =>
    tone === 'error' ? [[title, description]] : [],
  );
}

for (const kind of ['personal', 'brain'] as const) {
  test(`${kind} treats a setting under a group that blocks changes as not changeable, sends nothing and says each change was not saved`, async () => {
    const { answerRead, updates, queries, key, result, published } = await mountSettings(
      kind,
      NOTICE,
      true,
    );
    expect(result.current.canChange).toBe(true);
    answerRead(unchangeableAnswer(kind, 'a group that blocks changes'));
    await act(async () => {
      await queries.refetchQueries({ queryKey: key, exact: true });
    });
    await vi.waitFor(() =>
      expect(result.current.answeredEntry?.problem).toMatchObject({ file: 'settings.yml' }),
    );
    expect(result.current.answeredEntry?.capabilities).toEqual({
      change: { allowed: false, reasons: ['settings_unreadable'] },
    });
    const before = updates();
    let taken: boolean[] = [];
    act(() => {
      taken = [result.current.change('set'), result.current.change('reset')];
    });
    await vi.waitFor(() => expect(errorNotices(published.mock.calls)).toHaveLength(2));
    await vi.waitFor(() => expect(queries.isMutating()).toBe(0));
    expect({
      canChange: result.current.canChange,
      taken,
      status: result.current.status,
      notices: errorNotices(published.mock.calls),
      updates: updates() - before,
    }).toEqual({
      canChange: false,
      taken: [true, true],
      status: 'idle',
      notices: [
        ['Not saved', 'Preference'],
        ['Not saved', 'Preference'],
      ],
      updates: 0,
    });
  });

  test.each([
    ['a group that blocks changes', 'its notice'],
    ['a group that blocks changes', 'the feature that owns its feedback'],
    ['an unreadable file', 'its notice'],
    ['an unreadable file', 'the feature that owns its feedback'],
  ] as const)(
    `${kind} reports a change it can't make under %s through %s as not saved, and sends nothing`,
    async (cause, reporter) => {
      const place = reporter === 'its notice' ? NOTICE : FEATURE;
      const { answerRead, updates, queries, key, result, published } = await mountSettings(
        kind,
        place,
        true,
      );
      answerRead(unchangeableAnswer(kind, cause));
      await act(async () => {
        await queries.refetchQueries({ queryKey: key, exact: true });
      });
      await vi.waitFor(() => expect(result.current.canChange).toBe(false));
      const before = updates();
      const onFailed = vi.fn<(error: SettingsWriteError) => void>();
      let taken = false;
      act(() => {
        taken = result.current.change('set', { onFailed });
      });
      await vi.waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
      const [error] = onFailed.mock.calls[0];
      expect({
        taken,
        failure:
          error instanceof SettingsWriteError &&
          error.failure.kind !== 'superseded' &&
          error.failure.kind !== 'unanswered',
        status: result.current.status,
        notices: errorNotices(published.mock.calls),
        updates: updates() - before,
      }).toEqual({
        taken: true,
        failure: true,
        status: 'idle',
        notices: reporter === 'its notice' ? [['Not saved', 'Preference']] : [],
        updates: 0,
      });
    },
  );
}

test('a late settings reply keeps the newer account answer when the settling read goes offline', async () => {
  const { fake, queries, key, result, saved } = await mountSettings('personal');
  const reply = fake.hold('me.settings.update');
  onTestFinished(reply.release);
  act(() => expect(result.current.change('set')).toBe(true));
  await reply.reached;
  await vi.waitFor(async () =>
    expect((await fake.accountSettings()).settings['appearance.theme']?.value).toBe('dark'),
  );
  await fake.changeAccountSettings({ 'appearance.theme': 'system' });
  refreshReads(queries, [key]);
  await vi.waitFor(() => expect(result.current.answeredEntry?.value).toBe('system'));
  expect(result.current.entry?.value).toBe('dark');

  const settle = fake.hold('me.settings.get');
  onTestFinished(settle.release);
  fake.failNext('me.settings.get', { answer: 'none', applied: false });
  const beforeReply = fake.requests.length;
  reply.release();
  await vi.waitFor(() =>
    expect(fake.requests.slice(beforeReply).map(({ operation }) => operation)).toContain(
      'me.settings.get',
    ),
  );
  expect(queries.isMutating()).toBe(1);
  expect(result.current.entry?.value).toBe('dark');
  expect(result.current.answeredEntry?.value).toBe('system');
  const beforeSignal = queries.getQueryState(key)?.dataUpdateCount;
  fake.failNext('me.settings.get', { answer: 'none', applied: false });
  refreshReads(queries, [key]);
  await vi.waitFor(() =>
    expect(queries.getQueryState(key)?.dataUpdateCount).not.toBe(beforeSignal),
  );
  expect(queries.isMutating()).toBe(1);
  expect(result.current.entry?.value).toBe('dark');

  settle.release();
  await vi.waitFor(() => expect(queries.isMutating()).toBe(0));
  await vi.waitFor(() =>
    expect(result.current.entry).toMatchObject({
      value: 'system',
      capabilities: { change: { allowed: false, reasons: ['cloud_unreachable'] } },
    }),
  );
  expect(saved()).toHaveLength(1);
});
