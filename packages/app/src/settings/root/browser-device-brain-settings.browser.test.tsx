import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import {
  type BrainRef,
  CloudBrainIdSchema,
  DeviceBrainIdSchema,
  storageName,
} from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { endAccountSession } from '@/lib/data/resource';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { DeviceBrainSettingsHost } from '@/settings/root/DeviceBrainSettingsHost';
import { deviceBrainSettingsKey } from '@/settings/root/settings-root';
import { useSetting } from '@/settings/root/use-setting';

const first = CloudBrainIdSchema.parse('brn_01jcx3r7m8e9fq2v5w6yz0abcd');
const second = CloudBrainIdSchema.parse('brn_01jcx3r7m8e9fq2v5w6yz0abce');
const account = { server: pageCloudServer(), accountId: SETTINGS_API_ACCOUNT.userId };
const subject = (brainId: typeof first): BrainRef => ({
  host: 'cloud',
  account,
  workspaceId: 'wsp_9z8y',
  brainId,
});
const notice = {
  setting: 'Sort by',
  location: 'Files',
  open: () => {},
  completionNotice: 'failure-only',
} as const;

function setup() {
  resetPageAccountForTests();
  bindPageAccount(account.accountId);
  installClients(createWebClients({ cloudServer: account.server, onSignedIn: () => {} }));
  onTestFinished(() => {
    queryClient.clear();
    localStorage.clear();
    resetPageAccountForTests();
  });
}

function mount(brain: BrainRef) {
  const view = renderHook(() => useSetting('files.sortOrder', notice), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <DeviceBrainSettingsHost brain={brain}>{children}</DeviceBrainSettingsHost>
      </QueryClientProvider>
    ),
  });
  onTestFinished(() => view.unmount());
  return view;
}

test('a sort chosen in a browser survives reopening that brain and sign-out clears the choice', async () => {
  setup();
  const brain = subject(first);
  const view = mount(brain);
  await vi.waitFor(() => expect(view.result.current.canChange).toBe(true));
  act(() => {
    view.result.current.set('modified');
  });
  await vi.waitFor(() => expect(view.result.current.answeredEntry?.value).toBe('modified'));
  view.unmount();
  queryClient.removeQueries({ queryKey: deviceBrainSettingsKey(brain) });
  const reopened = mount(brain);
  await vi.waitFor(() => expect(reopened.result.current.answeredEntry?.value).toBe('modified'));
  reopened.unmount();
  await endAccountSession();
  const signedInAgain = mount(brain);
  await vi.waitFor(() =>
    expect(signedInAgain.result.current.answeredEntry).toMatchObject({
      source: 'default',
      value: 'default',
    }),
  );
});

test('ending an account drops its cached brain choices and keeps the local brain answer', async () => {
  setup();
  const cloud = subject(first);
  const local = { host: 'device', brainId: DeviceBrainIdSchema.parse(first) } as const;
  const view = mount(cloud);
  await vi.waitFor(() => expect(view.result.current.canChange).toBe(true));
  view.unmount();
  const held = queryClient.getQueryData(deviceBrainSettingsKey(cloud));
  assert(held);
  queryClient.setQueryData(deviceBrainSettingsKey(local), held);
  await endAccountSession();
  expect(queryClient.getQueryData(deviceBrainSettingsKey(local))).toBe(held);
  expect(queryClient.getQueryData(deviceBrainSettingsKey(cloud))).toBeUndefined();
});

test('a storage event from a second document changes the mounted brain and leaves another brain at its own order', async () => {
  setup();
  const brain = subject(first);
  const one = mount(brain);
  const two = mount(subject(second));
  await vi.waitFor(() =>
    expect([one.result.current.canChange, two.result.current.canChange]).toEqual([true, true]),
  );
  const key = storageName(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.deviceBrainSettings, {
    per: 'brain',
    brain,
  });
  assert(key);
  const peer = document.createElement('iframe');
  document.body.append(peer);
  onTestFinished(() => peer.remove());
  assert(peer.contentWindow);
  peer.contentWindow.localStorage.setItem(key, JSON.stringify({ 'files.sortOrder': 'type' }));
  await vi.waitFor(() => expect(one.result.current.value).toBe('type'));
  expect(two.result.current.value).toBe('default');
});

test('reopening a brain reads the choice another tab saved while it was closed', async () => {
  setup();
  const brain = subject(first);
  const firstVisit = mount(brain);
  await vi.waitFor(() => expect(firstVisit.result.current.canChange).toBe(true));
  firstVisit.unmount();
  const key = storageName(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.deviceBrainSettings, {
    per: 'brain',
    brain,
  });
  assert(key);
  const delivered = new Promise<void>((resolve) => {
    const receive = (event: StorageEvent) => {
      if (event.key === key) resolve();
    };
    window.addEventListener('storage', receive);
    onTestFinished(() => window.removeEventListener('storage', receive));
  });
  const peer = document.createElement('iframe');
  document.body.append(peer);
  onTestFinished(() => peer.remove());
  assert(peer.contentWindow);
  peer.contentWindow.localStorage.setItem(key, JSON.stringify({ 'files.sortOrder': 'type' }));
  await delivered;
  expect(queryClient.getQueryData(deviceBrainSettingsKey(brain))).toBeDefined();
  const nextVisit = mount(brain);
  await vi.waitFor(() => expect(nextVisit.result.current.value).toBe('type'));
});

test('an unusable browser value leaves other values effective and a pick preserves unknown entries', async () => {
  setup();
  const brain = subject(first);
  const key = storageName(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.deviceBrainSettings, {
    per: 'brain',
    brain,
  });
  assert(key);
  localStorage.setItem(
    key,
    JSON.stringify({
      'files.sortOrder': { bad: true },
      'files.sortReverse': true,
      'other.option': 7,
    }),
  );
  const one = mount(brain);
  await vi.waitFor(() =>
    expect(one.result.current.answeredEntry).toMatchObject({
      value: 'default',
      source: 'unusable',
    }),
  );
  act(() => {
    one.result.current.set('default');
  });
  await vi.waitFor(() => expect(one.result.current.answeredEntry?.source).toBe('chosen'));
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({
    'files.sortOrder': 'default',
    'files.sortReverse': true,
    'other.option': 7,
  });
});

test('a choice the browser cannot store stays in effect for the open brain and reports a failed save', async () => {
  setup();
  const one = mount(subject(first));
  await vi.waitFor(() => expect(one.result.current.canChange).toBe(true));
  const refusal = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage is full', 'QuotaExceededError');
  });
  onTestFinished(() => refusal.mockRestore());
  act(() => {
    one.result.current.set('type');
  });
  await vi.waitFor(() =>
    expect(one.result.current).toMatchObject({
      value: 'type',
      status: 'not-saved',
      writing: false,
    }),
  );
});

test('a sort order an earlier release saved as filesFirst reads as files_first and is saved in the current spelling at the next pick', async () => {
  setup();
  const brain = subject(first);
  const key = storageName(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.deviceBrainSettings, {
    per: 'brain',
    brain,
  });
  assert(key);
  localStorage.setItem(key, JSON.stringify({ 'files.sortOrder': 'filesFirst' }));
  const one = mount(brain);
  await vi.waitFor(() =>
    expect(one.result.current.answeredEntry).toMatchObject({
      value: 'files_first',
      source: 'chosen',
    }),
  );
  act(() => {
    one.result.current.set('files_first');
  });
  await vi.waitFor(() =>
    expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({
      'files.sortOrder': 'files_first',
    }),
  );
});
