import { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { MutationObserver } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { installShellClients } from '@/cloud-web/shell-data';
import { PublishSiteProvider } from '@/components/publish/PublishSite';
import { DocumentShare } from '@/components/share/DocumentShare';
import {
  BRAIN_ID,
  BRAIN_PATH,
  DOCUMENT_ID,
  fakeShareApi,
  SARAH,
} from '@/components/share/share-api.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { initializeBrainScope } from '@/lib/brain-scope';
import { shareAccountClients, shareBrain } from '@/lib/share/share-reads';
import { brainActionOptions, brainAudienceChange } from './brain-actions';
import { queryClient } from './query-client';
import { loadResource } from './resource';
import type { SettingsLayerScope } from './settings-keys';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ principal: { id: 'usr_sarah' } }),
}));
vi.mock('@/lib/document-link', () => ({
  documentLink: () => 'https://example.test/brain/launch-plan',
  useDocumentLinkAddress: () => null,
  useDocumentLinkAddressPending: () => false,
}));

const scope: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SARAH.userId,
  workspaceId: 'ws_inkeep',
  brainId: BRAIN_ID,
  brainPath: BRAIN_PATH,
};

interface Scenario {
  readonly name: string;
  readonly initial: 'team' | 'restricted';
  readonly target: 'team' | 'restricted';
  readonly fileAccess: 'restricted' | 'workspace';
  readonly expected: string;
}

const scenarios: readonly Scenario[] = [
  {
    name: 'restricting a team brain refreshes Share in the same page session',
    initial: 'team',
    target: 'restricted',
    fileAccess: 'restricted',
    expected: 'Only people with access',
  },
  {
    name: 'restricting a team brain preserves a file opened to the workspace',
    initial: 'team',
    target: 'restricted',
    fileAccess: 'workspace',
    expected: 'Everyone in Inkeep',
  },
  {
    name: 'opening a restricted brain to its workspace refreshes Share in the same page session',
    initial: 'restricted',
    target: 'team',
    fileAccess: 'restricted',
    expected: 'Everyone in Inkeep',
  },
];

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  i18n.loadAndActivate({ locale: 'en', messages: {} });
  queryClient.clear();
  initializeBrainScope({ brainPath: BRAIN_PATH });
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: SARAH.userId,
    displayName: 'Sarah',
    displayEmail: 'sarah@example.test',
    display_name: 'Sarah',
    display_email: 'sarah@example.test',
    source: 'authenticated',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
});

afterEach(async () => {
  cleanup();
  await queryClient.cancelQueries();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.pushState(null, '', '/');
  setBrowserBrainId(null);
  initializeBrainScope({ brainPath: null });
});

for (const scenario of scenarios) {
  test(scenario.name, async () => {
    const { initial, target, fileAccess, expected } = scenario;
    const replies = {
      team: fakeShareApi({
        role: 'owner',
        audience: 'team',
        generalAccess: fileAccess,
        access: [],
      }),
      restricted: fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        generalAccess: fileAccess,
        access: [],
      }),
    };
    let audience = initial;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      if (
        request.method === 'PUT' &&
        new URL(request.url).pathname === `/v1/brains/${BRAIN_ID}/audience`
      ) {
        expect(await request.json()).toEqual({
          audience: target,
          ifMatch: '"audience-1"',
          keep: [],
        });
        audience = target;
        return Response.json({ brainId: BRAIN_ID, audience: target });
      }
      return replies[audience].fetch(request);
    });
    const document = new Y.Doc();
    onTestFinished(() => document.destroy());
    document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
    const provider = new HocuspocusProvider({
      url: 'ws://example.invalid',
      name: 'launch-plan',
      document,
      awareness: null,
      autoConnect: false,
    });
    onTestFinished(() => provider.destroy());
    render(
      <I18nProvider i18n={i18n}>
        <PublishSiteProvider>
          <DocumentShare documentPath="launch-plan" provider={provider} />
        </PublishSiteProvider>
      </I18nProvider>,
    );

    const control = await screen.findByTestId('share-control');
    await userEvent.click(control);
    const first = await screen.findByTestId('share-dialog');
    await waitFor(() =>
      expect(within(first).getByTestId('share-general-access').textContent).toContain(
        initial === 'team' ? 'Everyone in Inkeep' : 'Only people with access',
      ),
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());

    const { accountApi } = await shareAccountClients();
    const mutation = new MutationObserver(
      queryClient,
      brainActionOptions({ accountApi, brainApi: () => accountApi }, brainAudienceChange, scope),
    );
    await act(async () => {
      await mutation.mutate(
        target === 'restricted'
          ? {
              audience: target,
              audienceEtag: '"audience-1"',
              keep: [],
            }
          : { audience: target, audienceEtag: '"audience-1"' },
      );
    });
    expect(audience).toBe(target);
    await userEvent.click(control);
    const dialog = await screen.findByTestId('share-dialog');
    const generalAccess = () => within(dialog).getByTestId('share-general-access');
    await waitFor(() => expect(generalAccess().textContent).toContain(expected));
    await waitFor(() =>
      expect(
        within(generalAccess()).queryByRole('button', { name: `Workspace access: ${expected}` }) !==
          null,
      ).toBe(target === 'restricted'),
    );
    expect(await loadResource(shareBrain, {})).toMatchObject({ audience: target });
  });
}
