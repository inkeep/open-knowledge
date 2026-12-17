import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { setCommentsAvailable } from '@/comments/provider';
import { Command, CommandList } from '@/components/ui/command';
import { __resetMentionDirectoryForTests } from '@/editor/mentions/mention-discovery';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { initializeBrainScope } from '@/lib/brain-scope';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommandPaletteMentionResults } from './CommandPaletteMentionResults';

afterEach(() => {
  cleanup();
  __resetMentionDirectoryForTests();
  queryClient.clear();
  setCommentsAvailable(false);
  setBrowserBrainId(null);
  initializeBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
});

function renderPeople() {
  renderWithI18n(
    <Command shouldFilter={false}>
      <CommandList>
        <CommandPaletteMentionResults
          query=""
          picked={null}
          onPickPerson={() => {}}
          onOpenDoc={() => {}}
        />
      </CommandList>
    </Command>,
  );
}

test.each(['success', 'failure'])(
  'the palette waits for Viewer eligibility on workspace %s',
  async (outcome) => {
    const meta = markPageAsCloudWeb();
    onTestFinished(() => meta.remove());
    setBrowserBrainId('0a0b0c0d-0000-4000-8000-000000000001');
    setCommentsAvailable(true);
    const viewer = { userId: 'usr_vera00000001', displayName: 'Vera', email: 'vera@example.test' };
    const workspace = Promise.withResolvers<Response>();
    const requested = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.searchParams.get('accessFrom') === 'workspace') {
        requested.resolve();
        return workspace.promise;
      }
      return Response.json(
        brainMemberPage([
          { userId: 'usr_olu000000001', displayName: 'Olu' },
          { ...viewer, role: 'viewer' },
          { userId: 'usr_brie00000001', displayName: 'Brie', role: 'viewer' },
        ]),
      );
    });
    renderPeople();
    await requested.promise;
    await expect.element(page.getByText('Loading people')).toBeVisible();
    if (outcome === 'failure') {
      workspace.resolve(publicApiError(403, 'FORBIDDEN', 'Access denied'));
      await expect.element(page.getByText(/Failed to load people/)).toBeVisible();
      return;
    }
    workspace.resolve(
      Response.json(
        brainMemberPage([{ ...viewer, displayName: 'Old name', email: 'old@example.test' }]),
      ),
    );
    await expect
      .element(page.getByRole('option', { name: /Vera.*vera@example.test/ }))
      .toBeVisible();
    await expect.element(page.getByRole('option', { name: /Olu/ })).toBeVisible();
    expect(page.getByRole('option', { name: /Brie/ }).elements()).toHaveLength(0);
  },
);

test.each(['alex@example.test', '  ALEX@EXAMPLE.TEST  ', 'Alex Rivera'])(
  'shows a palette email once and preserves a distinct name: %s',
  async (displayName) => {
    const person = {
      userId: 'usr_alex',
      displayName,
      email: 'alex@example.test',
      mentionToken: '<@usr_alex>',
    };
    setBrowserBrainId('0a0b0c0d-0000-4000-8000-000000000001');
    initializeBrainScope({ brainPath: '/acme/docs' });
    setCommentsAvailable(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          candidates: [person],
          people: [{ userId: person.userId, displayName, removed: false }],
        }),
      ),
    );
    renderPeople();
    const option = page.getByRole('option', { name: /alex/i });
    await expect.element(option).toBeVisible();
    expect(option.getByText(/alex@example\.test/i).elements()).toHaveLength(1);
    if (displayName === 'Alex Rivera') {
      await expect.element(option.getByText(displayName, { exact: true })).toBeVisible();
    }
  },
);
