import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { useHasEarlierVersionContent } from '@/components/home/upgrade/use-earlier-version';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { createOnboardingCardStore } from '@/lib/onboarding-card-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ThisDeviceOnboardingCard } from './ShellOnboardingCard';

const brainIdOf = (value: string) =>
  parseDeviceBrainId(value) ?? expect.unreachable('the brain id parses');
const NOTES = brainIdOf('3f2504e0-4f89-41d3-9a0c-0305e82c3301');

beforeEach(() => page.viewport(1280, 800));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  onlineManager.setOnline(true);
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  __resetPageListCacheForTests();
});

const checklist = () => page.getByRole('region', { name: 'Get set up' });
const rows = () =>
  checklist()
    .getByRole('listitem')
    .elements()
    .map((row) => row.textContent);

function brainsHere(...ids: readonly LocalListedBrain['id'][]) {
  queryClient.setQueryData(
    thisComputerBrainsReadOptions().queryKey,
    ids.map((id) => ({
      id,
      name: 'Brain',
      description: '',
      lastOpenedAt: null,
      createdAt: null,
      folder: null,
      availability: { kind: 'available' as const },
    })),
  );
}

function publishList(confirmed: boolean, documentPaths: readonly string[]) {
  setPageListCache({
    pages: new Set(documentPaths),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    confirmed,
  });
}

function listFiles(...documentPaths: readonly string[]) {
  publishList(true, documentPaths);
}

function openNotes(...documentPaths: readonly string[]) {
  enterBrain({ brain: { host: 'device', brainId: NOTES }, server: 'http://127.0.0.1:45123' });
  listFiles(...documentPaths);
}

function onDesktop(folderState: (path: string) => Promise<string>) {
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    config: { homeDirectory: '/Users/synthetic' },
    fs: { folderState },
  });
}

function EarlierVersionFound() {
  return useHasEarlierVersionContent() ? <p>Earlier OpenKnowledge found</p> : null;
}

function renderCard() {
  const store = createOnboardingCardStore(undefined);
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ShellSidebarProvider>
          <ThisDeviceOnboardingCard store={store} />
          <EarlierVersionFound />
        </ShellSidebarProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return store;
}

test('shows on home while there are no brains', async () => {
  brainsHere();
  renderCard();
  await expect.element(checklist()).toBeVisible();
  expect(rows()).toEqual(['Create a brain', 'Create a file', 'Use with agents']);
});

test('shows in the only brain while it is empty, and checks off the first file', async () => {
  brainsHere(NOTES);
  openNotes();
  const store = renderCard();
  await expect.element(checklist()).toBeVisible();
  expect(rows()).toEqual(['Completed: Create a brain', 'Create a file', 'Use with agents']);
  store.markStepComplete('usedAgents');

  listFiles('note');
  await expect.element(page.getByRole('status')).toHaveTextContent("You're all set up!");
});

test('does not show on home when it cannot tell whether a brain has files', async () => {
  brainsHere(NOTES);
  const store = renderCard();
  await expect.poll(() => store.getSnapshot().steps.brain).toBe(true);
  expect(checklist().query()).toBeNull();
});

test('does not show in a brain that has files', async () => {
  brainsHere(NOTES);
  openNotes('note');
  const store = renderCard();
  await expect.poll(() => store.getSnapshot().steps.file).toBe(true);
  expect(store.getSnapshot().initialized).toBe(false);
  expect(checklist().query()).toBeNull();
});

test('waits for a list the server has confirmed before opening in an empty-looking brain', async () => {
  brainsHere(NOTES);
  enterBrain({ brain: { host: 'device', brainId: NOTES }, server: 'http://127.0.0.1:45123' });
  publishList(false, []);
  const store = renderCard();
  expect(store.getSnapshot().initialized).toBe(false);

  listFiles();
  await expect.element(checklist()).toBeVisible();
});

test('stays hidden for someone moving over from an earlier OpenKnowledge', async () => {
  onDesktop(async (path) => (path.endsWith('-beta') ? 'exists-nonempty' : 'free'));
  brainsHere();
  const store = renderCard();
  await expect.poll(() => store.getSnapshot().initialized).toBe(true);
  await expect.element(page.getByText('Earlier OpenKnowledge found')).toBeVisible();
  expect(checklist().query()).toBeNull();
});

test('stays hidden while it is still checking for an earlier OpenKnowledge', async () => {
  onDesktop(() => new Promise(() => {}));
  brainsHere();
  const store = renderCard();
  await expect.poll(() => store.getSnapshot().initialized).toBe(true);
  expect(checklist().query()).toBeNull();
});

test('shows on a computer with no earlier OpenKnowledge', async () => {
  onDesktop(async (path) => (path.endsWith('-beta') ? 'exists-empty' : 'free'));
  brainsHere();
  renderCard();
  await expect.element(checklist()).toBeVisible();
});

test('shows when the check for an earlier OpenKnowledge fails', async () => {
  onDesktop(() => Promise.reject(new Error('no answer from this computer')));
  brainsHere();
  renderCard();
  await expect.element(checklist()).toBeVisible();
});

test('shows on a computer with no earlier OpenKnowledge while Cloud is offline', async () => {
  onlineManager.setOnline(false);
  onDesktop(async (path) => (path.endsWith('-beta') ? 'exists-empty' : 'free'));
  brainsHere();
  renderCard();
  await expect.element(checklist()).toBeVisible();
});
