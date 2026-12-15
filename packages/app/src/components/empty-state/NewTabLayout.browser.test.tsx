import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { useQuery } from '@tanstack/react-query';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { shellQueries } from '@/cloud-web/shell-data';
import { localBrain } from '@/cloud-web/this-mac-home.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { BRAIN_ID as CLOUD_BRAIN_ID, cloudBrain } from '@/lib/cloud-brain-window.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { NewTabLayout } from './NewTabLayout';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const BRAIN_ID = issued(parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69'));
const LOCAL_BRAIN = {
  brain: { host: 'device', brainId: BRAIN_ID },
  server: 'http://127.0.0.1:47001',
} as const;
const LISTED = localBrain(BRAIN_ID, 'Field notes');
const NAMED = 'What would you like to build in Field notes?';
const UNNAMED = 'What would you like to build?';
const LIST_KEY = thisComputerBrainsReadOptions().queryKey;

let endpoint: LocalEndpointStandIn;

beforeEach(() => {
  endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      ...endpoint.inputs,
    }),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
});

function holdNextList() {
  const answer = Promise.withResolvers<readonly LocalListedBrain[]>();
  endpoint.answerLocal('brains.list', async () => ({
    items: [...(await answer.promise)],
    nextCursor: null,
  }));
  return answer;
}

function ListReadStatus() {
  const { isFetching } = useQuery(
    { ...thisComputerBrainsReadOptions(), enabled: false },
    queryClient,
  );
  return <output>{isFetching ? 'reading' : 'idle'}</output>;
}

function renderNewTab() {
  renderWithI18n(
    <div className="h-[40rem] w-[48rem] pt-24">
      <NewTabLayout>
        <div data-testid="composer" className="h-28 rounded-2xl border bg-card" />
      </NewTabLayout>
      <ListReadStatus />
    </div>,
  );
}

function headingText() {
  return screen.queryByRole('heading')?.textContent ?? null;
}

describe('the heading of a new tab in a Cloud brain', () => {
  test('names the brain, and follows a rename without reopening it', async () => {
    const brain = cloudBrain(CLOUD_BRAIN_ID);
    enterBrain({ brain, name: 'Docs' });
    renderNewTab();
    expect(headingText()).toBe('What would you like to build in Docs?');

    const { queryKey } = shellQueries(brain.account.accountId).brains(brain.workspaceId);
    act(() => {
      queryClient.setQueryData<unknown>(queryKey, {
        items: [{ id: CLOUD_BRAIN_ID, name: 'Handbook' }],
      });
    });

    await expect.poll(headingText).toBe('What would you like to build in Handbook?');
  });
});

describe('the heading of a new tab in a brain on this computer', () => {
  test('names a brain that is already listed without reading the list again', () => {
    queryClient.setQueryData(LIST_KEY, [LISTED]);
    enterBrain(LOCAL_BRAIN);
    renderNewTab();
    expect(headingText()).toBe(NAMED);
    expect(queryClient.isFetching({ queryKey: LIST_KEY })).toBe(0);
  });

  test.each([
    { list: 'has not loaded', known: undefined },
    { list: 'loaded before the brain was added', known: [] },
  ])('waits for the name, holding its place, when the list $list', async ({ known }) => {
    if (known !== undefined) queryClient.setQueryData(LIST_KEY, known);
    const list = holdNextList();
    enterBrain(LOCAL_BRAIN);
    renderNewTab();
    expect(headingText()).toBeNull();
    const heldTop = screen.getByTestId('composer').getBoundingClientRect().top;

    list.resolve([LISTED]);

    await expect.poll(headingText).toBe(NAMED);
    expect(screen.getByTestId('composer').getBoundingClientRect().top).toBe(heldTop);
  });

  test.each([
    {
      read: 'does not have the brain yet',
      settle: (list: PromiseWithResolvers<readonly LocalListedBrain[]>) => list.resolve([]),
    },
    {
      read: 'fails',
      settle: (list: PromiseWithResolvers<readonly LocalListedBrain[]>) =>
        list.reject(new Error('the list did not load')),
    },
  ])('leaves the name out once a list $read, until one has it', async ({ settle }) => {
    const first = holdNextList();
    enterBrain(LOCAL_BRAIN);
    renderNewTab();
    settle(first);
    await expect.poll(headingText).toBe(UNNAMED);

    const second = holdNextList();
    act(() => void queryClient.invalidateQueries({ queryKey: LIST_KEY }));
    await expect.poll(() => screen.getByRole('status').textContent).toBe('reading');
    expect(headingText()).toBe(UNNAMED);

    second.resolve([LISTED]);
    await expect.poll(headingText).toBe(NAMED);
  });
});

test('the heading of a new tab leaves the name out when the page has no brain', () => {
  renderNewTab();
  expect(headingText()).toBe(UNNAMED);
});
