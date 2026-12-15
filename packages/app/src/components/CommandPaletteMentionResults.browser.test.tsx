import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { setCommentsAvailable } from '@/comments/provider';
import { Command, CommandList } from '@/components/ui/command';
import { __resetMentionDirectoryForTests } from '@/editor/mentions/mention-discovery';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { initializeBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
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
    const option = await screen.findByRole('option', { name: /alex/i });
    expect(within(option).getAllByText(/alex@example\.test/i)).toHaveLength(1);
    if (displayName === 'Alex Rivera') {
      expect(within(option).getByText(displayName)).toBeVisible();
    }
  },
);
