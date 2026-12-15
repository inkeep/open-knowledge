import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TimelineContent } from '@/components/TimelinePanel';
import { queryClient } from '@/lib/data/query-client';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

function person(name: string): WriterCredit {
  return {
    createdBy: {
      userId: 'local-1073b044-14aa-4bfc-a703-823ad7871b46',
      name,
      image: null,
      email: '',
    },
    actor: null,
  };
}

const OWNER = {
  userId: 'local-48bdd83f-3a85-4aca-b4a1-1429ca336681',
  name: 'person',
  image: null,
  email: '',
};

function agent(client: string): WriterCredit {
  return { createdBy: OWNER, actor: { name: client } };
}

async function renderContributors(contributors: TimelineEntry['contributors']) {
  const entry: TimelineEntry = {
    version: '0c8ac401-fa26-4ce0-a51e-1f2aae63be38.41',
    previousVersion: null,
    startedAt: '2026-11-16T22:45:02.314Z',
    endedAt: '2026-11-16T22:46:02.314Z',
    rename: null,
    contributors,
    summaries: [],
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return metadata;
    if (listsDocumentVersions(input)) {
      return Response.json({ items: [entry], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  });
  renderWithI18n(<TimelineContent docName="timeline" onScreen />);
  return screen.findByTestId('timeline-entry');
}

beforeEach(() => {
  queryClient.clear();
  publishListedDocuments({ timeline: 'timeline.md' });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe('Timeline contributor icons', () => {
  test.each(['codex', 'cursor', 'person'])(
    'renders the person icon for %s in a single-contributor entry',
    async (name) => {
      const row = await renderContributors([person(name)]);
      expect(within(row).getByTestId('timeline-entry-contributor-name')).toHaveTextContent(name);
      const icon = within(row).getByTestId('timeline-entry-contributor-icon').querySelector('svg');
      expect(icon).toHaveClass('lucide-user');
    },
  );

  test.each(['codex', 'cursor'])(
    'renders the person icon for %s beside an agent in a shared entry',
    async (name) => {
      const row = await renderContributors([agent('Codex'), person(name)]);
      const lines = within(row).getAllByTestId('timeline-entry-contributor');
      expect(
        lines.map(
          (line) => within(line).getByTestId('timeline-entry-contributor-name').textContent,
        ),
      ).toEqual(["person's Codex", name]);
      const [agentLine, personLine] = lines;
      expect(within(agentLine).getByTitle('Codex icon')).toBeInTheDocument();
      const icon = within(personLine)
        .getByTestId('timeline-entry-contributor-icon')
        .querySelector('svg');
      expect(icon).toHaveClass('lucide-user');
    },
  );

  test.each([
    { client: 'Codex', title: 'Codex icon' },
    { client: 'Cursor', title: 'Cursor icon' },
    { client: 'Gemini', title: 'Gemini icon' },
    { client: 'OpenCode', title: 'OpenCode icon' },
    { client: 'OpenClaw', title: 'OpenClaw icon' },
    { client: 'Pi', title: 'Pi icon' },
    { client: 'Hermes', title: 'Hermes icon' },
    { client: 'LM Studio', title: 'LM Studio icon' },
  ])('keeps the $client brand icon for an attributed agent', async ({ client, title }) => {
    const row = await renderContributors([agent(client)]);
    expect(within(row).getByTestId('timeline-entry-contributor-name')).toHaveTextContent(
      `person's ${client}`,
    );
    const icon = within(row).getByTestId('timeline-entry-contributor-icon');
    expect(within(icon).getByTitle(title)).toBeInTheDocument();
  });

  test('keeps the generic agent icon when no client was recorded', async () => {
    const row = await renderContributors([{ createdBy: OWNER, actor: { name: 'Agent' } }]);
    expect(within(row).getByTestId('timeline-entry-contributor-name')).toHaveTextContent(
      "person's agent",
    );
    const icon = within(row).getByTestId('timeline-entry-contributor-icon').querySelector('svg');
    expect(icon).toHaveClass('lucide-sparkles');
  });
});
