import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { deviceSkill } from '@/lib/device-skills.test-helper';

import { publishStudioPaths } from '@/lib/studio-doc-views';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentPageActions } from './DocumentPageActions';

const listing = vi.hoisted(() => ({ entries: [] as SkillsListEntry[] }));
vi.mock('@/hooks/use-skills', () => ({
  useSkills: () => ({ status: 'ready', data: listing.entries }),
}));

vi.mock('@/editor/DocumentContext', async (original) => ({
  ...(await original<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ openTabs: [] }),
}));

const { SkillOriginInline } = await import('./SkillOriginInline');
const { createQueryClient } = await import('@/lib/data/query-client');
const { reimportSkillsBulk } = await import('@/lib/skills-api');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { resetBrainApiReportsForTests } = await import('@/lib/brain-api-support');
const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
const { createDesktopClients } = await import('@/lib/data/clients/desktop-clients');
const { installClients } = await import('@/lib/data/clients/installed-clients');
const { createLocalEndpointStandIn } = await import(
  '@/lib/data/clients/local-endpoint-stand-in.test-helper'
);

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const CLOUD_ORIGIN = 'https://ok.example.com';
const SKILLS_PATH = `/v1/brains/${BRAIN_ID}/skills`;

function imported(name: string, state: { modified: boolean }): SkillsListEntry {
  return {
    scope: 'project',
    name,
    path: `.agents/skills/${name}/SKILL.md`,
    description: '',
    installed: true,
    hosts: ['agents'],
    origin: { source: 'acme/skills', importedAt: '2026-11-01T00:00:00.000Z' },
    modified: state.modified,
    revertable: true,
  };
}

function wireSkill(name: string) {
  return deviceSkill(name, {
    origin: {
      source: 'acme/skills',
      publisher: null,
      skill: null,
      marketplaceUrl: null,
      importedAt: '2026-11-01T00:00:00.000Z',
      autoUpdate: null,
    },
  });
}

interface Call {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

const rig = {
  calls: [] as Call[],
  upstreamChanged: true,
  updateFails: false,
  forbidden: false,
  held: null as Promise<void> | null,
  heldChecks: null as Promise<void> | null,
  revertClearsEdits: false,
  releases: [] as Array<() => void>,
  client: null as QueryClient | null,
};

function holdChecks(): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  rig.heldChecks = promise;
  rig.releases.push(resolve);
  return resolve;
}

function holdWrites(): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  rig.held = promise;
  rig.releases.push(resolve);
  return resolve;
}

async function serve(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  const body =
    typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  rig.calls.push({ path: url.pathname, body });
  if (rig.held !== null && /\/(reimport|revert)$/.test(url.pathname)) await rig.held;
  if (rig.heldChecks !== null && url.pathname.endsWith('/upstream')) await rig.heldChecks;
  if (rig.forbidden && /\/(reimport|revert)$/.test(url.pathname))
    return Response.json(
      {
        code: 'FORBIDDEN',
        message: 'This action needs edit access.',
        data: { reason: 'permission', permission: 'can_edit', retryable: false },
      },
      { status: 403 },
    );
  if (/\/skills\/[^/]+\/upstream$/.test(url.pathname))
    return Response.json({
      updateAvailable: rig.upstreamChanged,
      source: 'acme/skills',
      localBody: null,
      upstreamBody: null,
    });
  if (/\/skills\/[^/]+\/reimport$/.test(url.pathname)) {
    if (rig.updateFails)
      return Response.json(
        { code: 'SERVICE_UNAVAILABLE', message: 'Source unreachable.' },
        { status: 503 },
      );
    const updated = rig.upstreamChanged;
    rig.upstreamChanged = false;
    return Response.json({
      ...wireSkill(url.pathname.split('/').at(-2) ?? ''),
      updated,
      source: 'acme/skills',
    });
  }
  const revert = /\/skills\/([^/]+)\/revert$/.exec(url.pathname);
  if (revert !== null) {
    if (rig.revertClearsEdits)
      listing.entries = listing.entries.map((entry) =>
        entry.name === revert[1] ? { ...entry, modified: false } : entry,
      );
    return Response.json({ ...wireSkill(revert[1] ?? ''), restoredFiles: ['SKILL.md'] });
  }
  return Response.json({}, { status: 404 });
}

const sent = (name: string, action: 'reimport' | 'revert' | 'upstream') =>
  rig.calls.filter((call) => call.path === `${SKILLS_PATH}/${name}/${action}`);
const updates = (name: string) => sent(name, 'reimport');
const checks = (name: string) => sent(name, 'upstream');

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function desktopCloudWindow(value: unknown): void {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value });
}

function showDesktopCloudBrain(): void {
  const server = issued(parseCloudServer(CLOUD_ORIGIN));
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...createLocalEndpointStandIn().inputs,
      fetch: (url, init) => fetch(url, init),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  desktopCloudWindow({ windowKind: 'main', config: {} });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'ada' },
      workspaceId: 'w-1',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud brain',
  });
}

function skillPath(name: string) {
  return `.agents/skills/${name}/SKILL.md`;
}

function skillPage(name: string) {
  return (
    <div key={name} data-testid={`skill-page-${name}`}>
      <div style={{ position: 'relative', width: 900 }}>
        <DocumentPageActions
          activePath={skillPath(name)}
          isSourceMode={false}
          sourceDisabled={false}
          onModeChange={() => {}}
          onAddProperty={() => {}}
          showAddPropertyButton={false}
        />
      </div>
      <div data-testid={`origin-${name}`}>
        <SkillOriginInline scope="project" name={name} />
      </div>
    </div>
  );
}

function toolbar(name = 'trip-log') {
  return within(screen.getByTestId(`skill-page-${name}`)).getByTestId('editor-toolbar');
}

function actions(name = 'trip-log') {
  return within(toolbar(name));
}

function expectFocusKeptIn(container: HTMLElement) {
  const focused = document.activeElement;
  expect(focused).not.toBe(document.body);
  expect(container.contains(focused)).toBe(true);
  expect(focused).toBeVisible();
}

function renderSkills(...names: string[]) {
  publishStudioPaths(new Set(names.map(skillPath)));
  const client = createQueryClient();
  rig.client = client;
  const view = (mount: string) => (
    <QueryClientProvider client={client}>
      <div key={mount}>{names.map(skillPage)}</div>
      <BaseToaster />
    </QueryClientProvider>
  );
  const { rerender } = renderWithI18n(view('first'));
  return { client, remount: () => rerender(view('second')) };
}

describe('imported skill updates in a Cloud brain', () => {
  beforeEach(() => {
    rig.calls = [];
    rig.upstreamChanged = true;
    rig.updateFails = false;
    rig.forbidden = false;
    rig.held = null;
    rig.heldChecks = null;
    rig.revertClearsEdits = false;
    resetBrainApiReportsForTests();
    showDesktopCloudBrain();
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
    vi.stubGlobal('fetch', vi.fn(serve));
  });

  afterEach(async () => {
    for (const release of rig.releases) release();
    const client = rig.client;
    if (client !== null)
      await vi.waitFor(() => {
        expect(client.isMutating() + client.isFetching()).toBe(0);
      });
    rig.releases = [];
    rig.client = null;
    cleanup();
    setBrowserBrainId(null);
    publishStudioPaths(new Set());
    toast.clearAll();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    setBrainRuntime(false);
    switchBrainScope({ brainPath: null });
    desktopCloudWindow(undefined);
  });

  test('an unedited skill whose source changed shows Update, and Update applies it with no dialog', async () => {
    listing.entries = [imported('trip-log', { modified: false })];
    renderSkills('trip-log');

    const update = await actions().findByRole('button', { name: 'Update' });
    const releaseCheck = holdChecks();
    await userEvent.click(update);

    await waitFor(() => expect(updates('trip-log')).toHaveLength(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const notice = page.getByRole('dialog', { name: 'Updated trip-log from acme/skills' });
    await expect.element(notice).toBeVisible();
    expect(notice.element()).toHaveAttribute('data-type', 'success');
    await waitFor(() => expect(checks('trip-log')).toHaveLength(2));
    expect(document.activeElement).toBe(update);
    releaseCheck();
    await waitFor(() => expect(actions().queryByRole('button', { name: 'Update' })).toBeNull());
    expect(actions().queryByRole('button', { name: 'Revert' })).toBeNull();
    await waitFor(() => expectFocusKeptIn(toolbar()));
  });

  test('shows no Update for a skill whose source is unchanged, and checks no skill without a recorded source', async () => {
    rig.upstreamChanged = false;
    listing.entries = [
      imported('trip-log', { modified: false }),
      { ...imported('handmade', { modified: false }), origin: undefined },
    ];
    const { client } = renderSkills('trip-log', 'handmade');

    expect(await screen.findByText('acme/skills')).toBeVisible();
    await waitFor(() => expect(checks('trip-log')).toHaveLength(1));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(actions().queryByRole('button', { name: 'Update' })).toBeNull();
    expect(actions('handmade').queryByRole('button', { name: 'Update' })).toBeNull();
    expect(sent('handmade', 'reimport')).toEqual([]);
    expect(screen.getByTestId('origin-handmade')).toBeEmptyDOMElement();
  });

  test('an edited skill asks first: Keep mine writes nothing and Take upstream applies the update', async () => {
    listing.entries = [imported('trip-log', { modified: true })];
    renderSkills('trip-log');

    await userEvent.click(await actions().findByRole('button', { name: 'Update' }));
    const asked = await screen.findByRole('alertdialog', {
      name: 'Update trip-log over your edits?',
    });
    await userEvent.click(within(asked).getByRole('button', { name: 'Keep mine' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(updates('trip-log')).toEqual([]);

    const update = actions().getByRole('button', { name: 'Update' });
    const releaseCheck = holdChecks();
    await userEvent.click(update);
    const again = await screen.findByRole('alertdialog');
    await userEvent.click(within(again).getByRole('button', { name: 'Take upstream' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(updates('trip-log')).toHaveLength(1);
    const notice = page.getByRole('dialog', { name: 'Updated trip-log from acme/skills' });
    await expect.element(notice).toBeVisible();
    expect(notice.element()).toHaveAttribute('data-type', 'success');
    await waitFor(() => expect(checks('trip-log')).toHaveLength(2));
    await waitFor(() => expect(document.activeElement).toBe(update));
    releaseCheck();
    await waitFor(() => expect(actions().queryByRole('button', { name: 'Update' })).toBeNull());
    await waitFor(() => expectFocusKeptIn(toolbar()));
  });

  test('a failed Take upstream keeps the dialog open and says the update did not happen', async () => {
    rig.updateFails = true;
    listing.entries = [imported('trip-log', { modified: true })];
    renderSkills('trip-log');

    await userEvent.click(await actions().findByRole('button', { name: 'Update' }));
    const asked = await screen.findByRole('alertdialog');
    await userEvent.click(within(asked).getByRole('button', { name: 'Take upstream' }));

    const alert = await within(asked).findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't update trip-log. Try again.");
    expect(within(alert).getByText('trip-log', { exact: true })).toBeVisible();
    expect(updates('trip-log')).toHaveLength(1);
    expect(screen.getByRole('alertdialog')).toBe(asked);

    await userEvent.click(within(asked).getByRole('button', { name: 'Keep mine' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(
      page.getByRole('dialog', { name: "Couldn't update trip-log. Try again." }).elements(),
    ).toEqual([]);
  });

  test('a failed Update of an unedited skill says so once, in the viewer-specific words when refused', async () => {
    rig.forbidden = true;
    listing.entries = [imported('trip-log', { modified: false })];
    renderSkills('trip-log');
    const refused =
      'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.';

    await userEvent.click(await actions().findByRole('button', { name: 'Update' }));

    const notice = page.getByRole('dialog', { name: refused });
    await expect.element(notice).toBeVisible();
    expect(notice.element()).toHaveAttribute('data-type', 'error');
    await expect.element(page.getByRole('button', { name: 'Update' })).toBeVisible();
    expect(notice.elements()).toHaveLength(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test('a failed Update of an unedited skill still says so after its page actions remount', async () => {
    rig.updateFails = true;
    listing.entries = [imported('trip-log', { modified: false })];
    const release = holdWrites();
    const { remount } = renderSkills('trip-log');

    await userEvent.click(await actions().findByRole('button', { name: 'Update' }));
    await waitFor(() => expect(updates('trip-log')).toHaveLength(1));
    remount();
    expect(await actions().findByRole('button', { name: 'Updating' })).toBeVisible();
    release();

    const notice = page.getByRole('dialog', { name: "Couldn't update trip-log. Try again." });
    await expect.element(notice).toBeVisible();
    expect(notice.element()).toHaveAttribute('data-type', 'error');
    expect(updates('trip-log')).toHaveLength(1);
  });

  test('an edited skill with a recorded installed version offers Revert, which restores it', async () => {
    rig.upstreamChanged = false;
    listing.entries = [imported('trip-log', { modified: true })];
    renderSkills('trip-log');

    rig.revertClearsEdits = true;
    const revert = await actions().findByRole('button', { name: 'Revert' });
    const release = holdWrites();
    await userEvent.click(revert);

    await waitFor(() => expect(sent('trip-log', 'revert')).toHaveLength(1));
    expect(document.activeElement).toBe(revert);
    release();
    const notice = page.getByRole('dialog', { name: 'Reverted trip-log to the installed version' });
    await expect.element(notice).toBeVisible();
    expect(notice.element()).toHaveAttribute('data-type', 'success');
    await waitFor(() => expect(actions().queryByRole('button', { name: 'Revert' })).toBeNull());
    await waitFor(() => expectFocusKeptIn(toolbar()));
  });

  test('a second copy of an imported skill offers no Update or Revert and shows no source, while the copy the brain writes keeps them', async () => {
    const written = imported('trip-log', { modified: true });
    listing.entries = [
      written,
      {
        scope: 'project',
        name: 'trip-log',
        path: '.claude/skills/trip-log/SKILL.md',
        description: '',
        installed: true,
        hosts: ['claude'],
      },
    ];
    const writtenDoc = '.agents/skills/trip-log/SKILL.md';
    const otherDoc = '.claude/skills/trip-log/SKILL.md';
    publishStudioPaths(new Set([writtenDoc, otherDoc]));
    const client = createQueryClient();
    rig.client = client;
    renderWithI18n(
      <QueryClientProvider client={client}>
        {[writtenDoc, otherDoc].map((documentPath) => (
          <div key={documentPath} data-testid={`copy-${documentPath}`}>
            <div style={{ position: 'relative', width: 900 }}>
              <DocumentPageActions
                activePath={documentPath}
                isSourceMode={false}
                sourceDisabled={false}
                onModeChange={() => {}}
                onAddProperty={() => {}}
                showAddPropertyButton={false}
              />
            </div>
            <div data-testid={`copy-origin-${documentPath}`}>
              <SkillOriginInline scope="project" name="trip-log" path={documentPath} />
            </div>
          </div>
        ))}
        <BaseToaster />
      </QueryClientProvider>,
    );
    const copy = (documentPath: string) =>
      within(within(screen.getByTestId(`copy-${documentPath}`)).getByTestId('editor-toolbar'));

    expect(await copy(writtenDoc).findByRole('button', { name: 'Revert' })).toBeVisible();
    expect(await copy(writtenDoc).findByRole('button', { name: 'Update' })).toBeVisible();
    expect(
      within(screen.getByTestId(`copy-origin-${writtenDoc}`)).getByText('acme/skills'),
    ).toBeVisible();
    await waitFor(() => expect(client.isFetching()).toBe(0));

    expect(copy(otherDoc).queryByRole('button', { name: 'Revert' })).toBeNull();
    expect(copy(otherDoc).queryByRole('button', { name: 'Update' })).toBeNull();
    expect(screen.getByTestId(`copy-origin-${otherDoc}`)).toBeEmptyDOMElement();
  });

  test('a Revert or Update the viewer may not make says why instead of offering a retry', async () => {
    rig.forbidden = true;
    listing.entries = [imported('trip-log', { modified: true })];
    renderSkills('trip-log');
    const refused =
      'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.';

    await userEvent.click(await actions().findByRole('button', { name: 'Revert' }));
    const notice = page.getByRole('dialog', { name: refused });
    await expect.element(notice).toBeVisible();
    expect(notice.element()).toHaveAttribute('data-type', 'error');

    await userEvent.click(actions().getByRole('button', { name: 'Update' }));
    const asked = await screen.findByRole('alertdialog');
    await userEvent.click(within(asked).getByRole('button', { name: 'Take upstream' }));
    expect(await within(asked).findByRole('alert')).toHaveTextContent(refused);
  });

  test('Update and Revert stay disabled after a remount while a Revert of that skill is pending', async () => {
    listing.entries = [imported('trip-log', { modified: true })];
    const release = holdWrites();
    const { remount } = renderSkills('trip-log');

    await userEvent.click(await actions().findByRole('button', { name: 'Revert' }));
    await waitFor(() => expect(sent('trip-log', 'revert')).toHaveLength(1));
    remount();

    expect(await actions().findByRole('button', { name: 'Update' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(actions().getByRole('button', { name: 'Update' })).toHaveAccessibleDescription(
      'Reverting',
    );
    expect(actions().getByRole('button', { name: 'Reverting' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    release();
    await waitFor(() =>
      expect(actions().getByRole('button', { name: 'Revert' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
    expect(actions().getByRole('button', { name: 'Update' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(sent('trip-log', 'revert')).toHaveLength(1);
    expect(updates('trip-log')).toEqual([]);
  });

  test('Update stays disabled after a remount while an Update of that skill is pending', async () => {
    listing.entries = [imported('trip-log', { modified: false })];
    const release = holdWrites();
    const { remount } = renderSkills('trip-log');

    await userEvent.click(await actions().findByRole('button', { name: 'Update' }));
    await waitFor(() => expect(updates('trip-log')).toHaveLength(1));
    remount();

    expect(await actions().findByRole('button', { name: /^Updat/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(actions().getByRole('button', { name: 'Updating' })).toBeVisible();

    release();
    const notice = page.getByRole('dialog', { name: 'Updated trip-log from acme/skills' });
    await expect.element(notice).toBeVisible();
    expect(updates('trip-log')).toHaveLength(1);
  });

  test('Update all from a source reaches the brain update route instead of answering locally', async () => {
    setBrainRuntime(true);

    const result = await reimportSkillsBulk({ names: ['trip-log'], scope: 'project' });

    expect(updates('trip-log')).toHaveLength(1);
    expect(result).toMatchObject({
      ok: true,
      updated: 1,
      failed: 0,
      results: [{ requested: 'trip-log', status: 'updated', source: 'acme/skills' }],
    });
  });
});
