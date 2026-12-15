import { I18nProvider } from '@lingui/react';
import {
  onlineManager,
  type QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { type ReactNode, useEffect, useEffectEvent } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { shellQueries } from '@/cloud-web/shell-data';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { i18n } from '@/lib/i18n';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { toast } from '@/lib/toast';
import { createQueryClient, queryClient } from './query-client';
import { endAccountSession } from './resource';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from './settings-api.test-helper';
import type { SettingsLayerScope } from './settings-keys';
import { brainDetailsWrite, workspaceDetailsWrite } from './settings-write';
import { createSameOriginSettingsWriteHost } from './settings-write-host.test-helper';
import type { SettingsWritePlace } from './settings-write-notice';
import { useSettingsWrite } from './use-settings-write';

const ACCOUNT_ID = SETTINGS_API_ACCOUNT.userId;
const OTHER_ACCOUNT = {
  ...SETTINGS_API_ACCOUNT,
  userId: 'user_someone_else',
  email: 'someone.else@example.com',
};
const WORKSPACE_ID = 'ws_acme';
const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';

const WORKSPACE_SCOPE: SettingsLayerScope<'workspace'> = {
  layer: 'workspace',
  accountId: ACCOUNT_ID,
  workspaceId: WORKSPACE_ID,
};
const BRAIN_SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: ACCOUNT_ID,
  workspaceId: WORKSPACE_ID,
  brainId: BRAIN_ID,
  brainPath: '/acme/docs',
};

const host = createSameOriginSettingsWriteHost();

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

afterEach(() => {
  cleanup();
  toast.clearAll();
  const fake = installed;
  installed = undefined;
  client?.clear();
  client = undefined;
  vi.unstubAllGlobals();
  fake?.uninstall();
});

async function setUp(queries: QueryClient = createQueryClient()) {
  installed = installSettingsApi({
    workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [
      {
        brainId: BRAIN_ID,
        workspaceId: WORKSPACE_ID,
        name: 'Docs',
        alias: 'docs',
        role: 'editor',
      },
    ],
  });
  client = queries;
  await queries.query(shellQueries(ACCOUNT_ID).brain(BRAIN_ID));
  await queries.query(shellQueries(ACCOUNT_ID).workspaces());
  render(
    <I18nProvider i18n={i18n}>
      <BaseToaster />
    </I18nProvider>,
  );
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queries}>{children}</QueryClientProvider>
  );
  return { fake: installed, queries, wrapper };
}

function place(setting: string, location: string) {
  return { setting, location, open: vi.fn() } satisfies SettingsWritePlace;
}

async function settled(queries: QueryClient): Promise<void> {
  await vi.waitFor(() =>
    expect(queries.getMutationCache().findAll({ status: 'pending' })).toHaveLength(0),
  );
}

function sent(fake: SettingsApiFake, operation: string, since: number): string[] {
  return fake.requests
    .slice(since)
    .map((request) => request.operation)
    .filter((sentOperation) => sentOperation === operation);
}

function failedWrites(queries: QueryClient): unknown[] {
  return queries
    .getMutationCache()
    .findAll({ status: 'error' })
    .map((mutation) => mutation.state.error);
}

async function failWorkspaceRenameOffScreen(
  fake: SettingsApiFake,
  queries: QueryClient,
  wrapper: ({ children }: { children: ReactNode }) => ReactNode,
): Promise<void> {
  const workspaceRow = renderHook(
    () =>
      useSettingsWrite(
        host,
        workspaceDetailsWrite,
        WORKSPACE_SCOPE,
        place('Workspace name', 'Acme settings'),
      ),
    { wrapper },
  );
  const held = fake.hold('workspaces.update', { phase: 'request' });
  fake.failNext('workspaces.update', { status: 503 });
  act(() => {
    workspaceRow.result.current.commit({ name: 'Acme Docs' });
  });
  await held.reached;
  workspaceRow.unmount();
  await act(async () => {
    held.release();
    await settled(queries);
  });
  expect(await screen.findByText('Workspace name in Acme settings')).toBeTruthy();
}

function useBrainNameFlushedOnUnmount(name: string) {
  const write = useSettingsWrite(
    host,
    brainDetailsWrite,
    BRAIN_SCOPE,
    place('Project name', 'Docs settings'),
  );
  const flush = useEffectEvent(() => write.commit({ name }));
  useEffect(
    () => () => {
      flush();
    },
    [],
  );
  return write;
}

function successToasts(): string[] {
  return shownNotices()
    .filter(({ type }) => type === 'success')
    .map(({ title }) => title ?? '');
}

const OTHER_BRAIN_SCOPE: SettingsLayerScope<'project'> = {
  ...BRAIN_SCOPE,
  brainId: '7c1e9a0b-2d3f-4e5a-8b6c-9d0e1f2a3b4c',
  brainPath: '/acme/other',
};

describe('a settings write that ends saved', () => {
  test('shows one success toast naming the change, also once its row is gone, and quick saves of one setting share that toast', async () => {
    const { fake, queries, wrapper } = await setUp();
    const row = renderHook(
      () =>
        useSettingsWrite(
          host,
          brainDetailsWrite,
          BRAIN_SCOPE,
          place('Project name', 'Docs settings'),
        ),
      { wrapper },
    );

    act(() => {
      row.result.current.commit({ name: 'Guides' }, { confirmation: 'Project renamed to Guides' });
    });
    await settled(queries);
    await vi.waitFor(() => expect(successToasts()).toEqual(['Project renamed to Guides']));

    act(() => {
      row.result.current.commit({ name: 'Atlas' }, { confirmation: 'Project renamed to Atlas' });
      row.result.current.commit({ name: 'Beacon' }, { confirmation: 'Project renamed to Beacon' });
    });
    await settled(queries);
    await vi.waitFor(() => expect(successToasts()).toEqual(['Project renamed to Beacon']));

    const held = fake.hold('brains.update', { phase: 'request' });
    act(() => {
      row.result.current.commit({ name: 'Cove' }, { confirmation: 'Project renamed to Cove' });
    });
    await held.reached;
    row.unmount();
    await act(async () => {
      held.release();
      await settled(queries);
    });
    await vi.waitFor(() => expect(successToasts()).toEqual(['Project renamed to Cove']));

    const workspaceRow = renderHook(
      () =>
        useSettingsWrite(
          host,
          workspaceDetailsWrite,
          WORKSPACE_SCOPE,
          place('Workspace name', 'Acme settings'),
        ),
      { wrapper },
    );
    act(() => {
      workspaceRow.result.current.commit({ name: 'Acme Docs' });
    });
    await settled(queries);
    await vi.waitFor(() => expect(successToasts()).toContain('Workspace name saved'));
  });

  test('a write that fails or ends superseded shows no success toast', async () => {
    const { fake, queries, wrapper } = await setUp();
    const row = renderHook(
      () =>
        useSettingsWrite(
          host,
          brainDetailsWrite,
          BRAIN_SCOPE,
          place('Project name', 'Docs settings'),
        ),
      { wrapper },
    );
    const gone = renderHook(
      () =>
        useSettingsWrite(
          host,
          brainDetailsWrite,
          OTHER_BRAIN_SCOPE,
          place('Project name', 'Other settings'),
        ),
      { wrapper },
    );

    fake.failNext('brains.update', { status: 503 });
    act(() => {
      row.result.current.commit({ name: 'Guides' }, { confirmation: 'Project renamed to Guides' });
      gone.result.current.commit({ name: 'Atlas' }, { confirmation: 'Project renamed to Atlas' });
    });
    await settled(queries);
    expect(row.result.current.status).toBe('not-saved');
    expect(failedWrites(queries)).toMatchObject([
      { failure: { kind: 'busy' } },
      { failure: { kind: 'superseded' } },
    ]);
    expect(successToasts()).toEqual([]);

    act(() => {
      row.result.current.commit({ name: 'Cove' }, { confirmation: 'Project renamed to Cove' });
    });
    await settled(queries);
    await vi.waitFor(() => expect(successToasts()).toEqual(['Project renamed to Cove']));
  });
});

function errorToasts(): { title: string; description: string }[] {
  return shownNotices()
    .filter(({ type }) => type === 'error')
    .map(({ title, description }) => ({
      title: title ?? '',
      description: description ?? '',
    }));
}

describe('a settings write that fails with its row on screen', () => {
  test.for([
    { failure: { status: 503 }, status: 'not-saved', title: 'Not saved' },
    {
      failure: { answer: 'none', applied: false },
      status: 'unconfirmed',
      title: 'There was a problem',
    },
  ] as const)(
    'shows one toast naming the setting, titled $title, as a save shows one',
    async ({ failure, status, title }) => {
      const { fake, queries, wrapper } = await setUp();
      const row = renderHook(
        () =>
          useSettingsWrite(
            host,
            brainDetailsWrite,
            BRAIN_SCOPE,
            place('Project name', 'Docs settings'),
          ),
        { wrapper },
      );
      fake.failNext('brains.update', failure);

      act(() => {
        row.result.current.commit({ name: 'Guides' });
      });
      await act(() => settled(queries));

      expect(row.result.current.status).toBe(status);
      await vi.waitFor(() =>
        expect(errorToasts()).toEqual([{ title, description: 'Project name' }]),
      );
    },
  );
});

describe('a settings write that ends after its row is gone', () => {
  test('a failure shows one notice that names the setting and where it lives, and leads back to it', async () => {
    const { fake, queries, wrapper } = await setUp();
    const brainName = place('Project name', 'Docs settings');
    const row = renderHook(
      () => useSettingsWrite(host, brainDetailsWrite, BRAIN_SCOPE, brainName),
      {
        wrapper,
      },
    );
    const held = fake.hold('brains.update', { phase: 'request' });
    fake.failNext('brains.update', { status: 503 });

    act(() => {
      row.result.current.commit({ name: 'Guides' });
    });
    await held.reached;
    row.unmount();
    await act(async () => {
      held.release();
      await settled(queries);
    });

    expect(await screen.findByText('Not saved')).toBeTruthy();
    expect(screen.getByText('Project name in Docs settings')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(brainName.open).toHaveBeenCalledOnce();
  });

  test('an outcome its re-read cannot confirm shows one notice titled There was a problem that names the setting', async () => {
    const { fake, queries, wrapper } = await setUp();
    const row = renderHook(
      () =>
        useSettingsWrite(
          host,
          brainDetailsWrite,
          BRAIN_SCOPE,
          place('Project name', 'Docs settings'),
        ),
      { wrapper },
    );
    const held = fake.hold('brains.update', { phase: 'request' });
    fake.failNext('brains.update', { answer: 'none', applied: false });

    act(() => {
      row.result.current.commit({ name: 'Guides' });
    });
    await held.reached;
    row.unmount();
    await act(async () => {
      held.release();
      await settled(queries);
    });

    expect(await screen.findByText('There was a problem')).toBeTruthy();
    expect(screen.getByText('Project name in Docs settings')).toBeTruthy();
  });

  test.for([
    { change: 'the account session ends', signedIn: null },
    { change: 'another account signs in', signedIn: OTHER_ACCOUNT },
  ])(
    'a write whose answer is lost when $change re-reads for the page’s account, ends superseded and stays silent',
    async ({ signedIn }) => {
      const { fake, queries, wrapper } = await setUp();
      installClientFetchWrapper();
      bindPageAccount(ACCOUNT_ID);
      onTestFinished(resetPageAccountForTests);
      const brainRow = renderHook(
        () =>
          useSettingsWrite(
            host,
            brainDetailsWrite,
            BRAIN_SCOPE,
            place('Project name', 'Docs settings'),
          ),
        { wrapper },
      );
      const heldRename = fake.hold('brains.update', { phase: 'request' });
      fake.failNext('brains.update', { answer: 'none', applied: false });

      act(() => {
        brainRow.result.current.commit({ name: 'Guides' });
      });
      await heldRename.reached;
      brainRow.unmount();
      fake.account = signedIn;
      const signedInAt = fake.requests.length;
      await act(async () => {
        heldRename.release();
        await settled(queries);
      });
      const rereads = fake.requests
        .slice(signedInAt)
        .filter((request) => request.operation === 'brains.get');
      expect({
        rereadFor: rereads.map((request) =>
          new Headers(request.init.headers).get('openknowledge-expected-principal-id'),
        ),
        ended: failedWrites(queries),
      }).toMatchObject({
        rereadFor: [ACCOUNT_ID],
        ended: [{ failure: { kind: 'superseded' } }],
      });

      fake.account = SETTINGS_API_ACCOUNT;
      await failWorkspaceRenameOffScreen(fake, queries, wrapper);
      expect(screen.queryByText('Project name in Docs settings')).toBeNull();
      expect(screen.getAllByText('Not saved')).toHaveLength(1);
    },
  );
});

describe('a settings write the account session ended', () => {
  test('a name flushed as its row unmounts, after the session end removed the brain read, sends nothing and shows no notice', async () => {
    const { fake, queries, wrapper } = await setUp(queryClient);
    const row = renderHook(() => useBrainNameFlushedOnUnmount('Guides'), { wrapper });

    endAccountSession();
    expect(queries.getQueryData(brainDetailsWrite.resource(BRAIN_SCOPE))).toBeUndefined();
    const endedAt = fake.requests.length;
    row.unmount();
    await act(() => settled(queries));

    expect({
      sent: fake.requests.slice(endedAt).map((request) => request.operation),
      ended: failedWrites(queries),
    }).toMatchObject({ sent: [], ended: [{ failure: { kind: 'superseded' } }] });
    await queries.query(shellQueries(ACCOUNT_ID).workspaces());
    await failWorkspaceRenameOffScreen(fake, queries, wrapper);
    expect(screen.queryByText('Project name in Docs settings')).toBeNull();
    expect(screen.getAllByText('Not saved')).toHaveLength(1);
  });

  test('a write answered 401 shows no status on its row, and with its row gone shows no notice', async () => {
    const { fake, queries, wrapper } = await setUp();
    const row = renderHook(
      () =>
        useSettingsWrite(
          host,
          brainDetailsWrite,
          BRAIN_SCOPE,
          place('Project name', 'Docs settings'),
        ),
      { wrapper },
    );

    fake.account = null;
    const endedAt = fake.requests.length;
    act(() => {
      row.result.current.commit({ name: 'Guides' });
    });
    await act(() => settled(queries));
    expect({
      sent: fake.requests.slice(endedAt).map((request) => request.operation),
      status: row.result.current.status,
      failure: row.result.current.failure,
    }).toEqual({ sent: ['brains.update'], status: 'idle', failure: { kind: 'superseded' } });

    const held = fake.hold('brains.update', { phase: 'request' });
    act(() => {
      row.result.current.commit({ name: 'Handbook' });
    });
    await held.reached;
    row.unmount();
    await act(async () => {
      held.release();
      await settled(queries);
    });
    expect(failedWrites(queries).at(-1)).toMatchObject({ failure: { kind: 'superseded' } });

    fake.account = SETTINGS_API_ACCOUNT;
    await failWorkspaceRenameOffScreen(fake, queries, wrapper);
    expect(screen.queryByText('Project name in Docs settings')).toBeNull();
    expect(screen.getAllByText('Not saved')).toHaveLength(1);
  });
});

describe('a settings write whose outcome is unknown', () => {
  test('a later read replaces an unanswered setting notice with its saved confirmation once', async () => {
    const published = vi.spyOn(toast, 'show');
    onTestFinished(() => {
      published.mockRestore();
    });
    const { fake, queries, wrapper } = await setUp();
    const read = shellQueries(ACCOUNT_ID).brain(BRAIN_ID);
    const row = renderHook(
      () => {
        useQuery(read);
        return useSettingsWrite(
          host,
          brainDetailsWrite,
          BRAIN_SCOPE,
          place('Project name', 'Docs settings'),
        );
      },
      { wrapper },
    );
    fake.failNext('brains.update', { answer: 'none', applied: true });
    const confirming = fake.hold('brains.get', { phase: 'request' });
    const later = fake.hold('brains.get', { phase: 'request' });
    fake.failNext('brains.get', { answer: 'none', applied: false });
    act(() => {
      row.result.current.commit({ name: 'Guides' }, { confirmation: 'Project renamed to Guides' });
    });
    await confirming.reached;
    confirming.release();
    await later.reached;
    await vi.waitFor(() => expect(row.result.current.status).toBe('unconfirmed'));
    await vi.waitFor(() =>
      expect(errorToasts()).toEqual([
        { title: 'There was a problem', description: 'Project name' },
      ]),
    );
    const notice = screen.getByRole('dialog', { name: 'There was a problem' });
    expect(published).toHaveBeenCalledTimes(1);
    later.release();
    await vi.waitFor(() => expect(row.result.current.status).toBe('idle'));
    expect(queries.getQueryData(read.queryKey)?.name).toBe('Guides');
    await vi.waitFor(() => expect(successToasts()).toEqual(['Project renamed to Guides']));
    expect(errorToasts()).toEqual([]);
    expect(screen.queryByText('Project name')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Project renamed to Guides' })).toBe(notice);
    expect(published).toHaveBeenCalledTimes(2);
    await act(() => queries.refetchQueries({ queryKey: read.queryKey, exact: true }));
    row.rerender();
    expect(published).toHaveBeenCalledTimes(2);
  });

  test.for([
    { applied: true, settles: 'idle', theirs: 'Handbook' },
    { applied: false, settles: 'not-saved', theirs: 'Guides' },
  ] as const)(
    'a rename whose answer and re-read are lost offline says There was a problem until a read after reconnecting settles it ($settles), a later read of another writer’s name ($theirs) keeps that ending, and the next rename whose answer is lost says There was a problem again until its own read, whose ending a later read keeps too',
    async ({ applied, settles, theirs }) => {
      const { fake, queries, wrapper } = await setUp();
      const read = shellQueries(ACCOUNT_ID).brain(BRAIN_ID);
      const row = renderHook(
        () => {
          useQuery(read);
          return useSettingsWrite(
            host,
            brainDetailsWrite,
            BRAIN_SCOPE,
            place('Project name', 'Docs settings'),
          );
        },
        { wrapper },
      );
      onTestFinished(() => onlineManager.setOnline(true));
      onlineManager.setOnline(false);
      fake.failNext('brains.update', { answer: 'none', applied });
      fake.failNext('brains.get', { answer: 'none', applied: false });
      fake.failNext('brains.get', { answer: 'none', applied: false });
      const committedAt = fake.requests.length;

      act(() => {
        row.result.current.commit({ name: 'Guides' });
      });
      await act(() => settled(queries));
      await vi.waitFor(() => {
        expect(sent(fake, 'brains.get', committedAt)).toHaveLength(2);
        expect(queries.getQueryState(read.queryKey)?.fetchStatus).toBe('idle');
      });
      expect({
        status: row.result.current.status,
        failure: row.result.current.failure,
      }).toEqual({ status: 'unconfirmed', failure: { kind: 'unanswered' } });

      act(() => onlineManager.setOnline(true));
      await vi.waitFor(() => expect(row.result.current.status).toBe(settles));
      expect(queries.getQueryData(read.queryKey)?.name).toBe(applied ? 'Guides' : 'Docs');

      const state = fake.brains.get(BRAIN_ID);
      if (state === undefined) throw new Error(`no project ${BRAIN_ID} in the fake`);
      state.brain = { ...state.brain, name: theirs };
      await act(() => queries.refetchQueries({ queryKey: read.queryKey, exact: true }));
      expect(queries.getQueryData(read.queryKey)?.name).toBe(theirs);
      expect(row.result.current.status).toBe(settles);

      onlineManager.setOnline(false);
      fake.failNext('brains.update', { answer: 'none', applied: false });
      fake.failNext('brains.get', { answer: 'none', applied: false });
      fake.failNext('brains.get', { answer: 'none', applied: false });
      const secondAt = fake.requests.length;
      act(() => {
        row.result.current.commit({ name: 'Notes' });
      });
      await act(() => settled(queries));
      await vi.waitFor(() => {
        expect(sent(fake, 'brains.get', secondAt)).toHaveLength(2);
        expect(queries.getQueryState(read.queryKey)?.fetchStatus).toBe('idle');
      });
      expect(row.result.current.status).toBe('unconfirmed');

      act(() => onlineManager.setOnline(true));
      await vi.waitFor(() => expect(row.result.current.status).toBe('not-saved'));
      expect(queries.getQueryData(read.queryKey)?.name).toBe(theirs);

      state.brain = { ...state.brain, name: 'Notes' };
      await act(() => queries.refetchQueries({ queryKey: read.queryKey, exact: true }));
      expect(queries.getQueryData(read.queryKey)?.name).toBe('Notes');
      expect(row.result.current.status).toBe('not-saved');
    },
  );
});
