import type { User, WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TimelineContent } from '@/components/TimelinePanel';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const DOCUMENT = 'notes';

function person(userId: string, name: string): User {
  return { userId, name, image: null, email: `${userId}@example.com` };
}

const ALICE = person('usr_a', 'Alice Adams');
const BOB = person('usr_b', 'Bob Builder');
const ADA = person('usr_ada', 'Ada');

function credit(createdBy: User | null, actorName: string | null = null): WriterCredit {
  return { createdBy, actor: actorName === null ? null : { name: actorName } };
}

const SHARED: TimelineEntry = {
  version: 'a'.repeat(40),
  previousVersion: 'b'.repeat(40),
  startedAt: '2026-11-04T09:58:12.000Z',
  endedAt: '2026-11-04T10:00:41.000Z',
  rename: null,
  contributors: [credit(BOB), credit(ALICE, 'Claude Code'), credit(ALICE)],
  summaries: ['Fix typo'],
};

const SOLO: TimelineEntry = {
  version: 'b'.repeat(40),
  previousVersion: null,
  startedAt: '2026-11-04T08:59:00.000Z',
  endedAt: '2026-11-04T09:00:00.000Z',
  rename: null,
  contributors: [credit(ALICE)],
  summaries: [],
};

let history: TimelineEntry[] = [];

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const metadata = documentMetadataAnswer(request);
  if (metadata !== null) return metadata;
  if (listsDocumentVersions(request)) return Response.json({ items: history, nextCursor: null });
  return new Response(null, { status: 404 });
}

function rows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="timeline-entry"]')];
}

function linesOf(row: Element): Element[] {
  return [...row.querySelectorAll('[data-testid="timeline-entry-contributor"]')];
}

function namesOf(row: Element): (string | null)[] {
  return linesOf(row).map(
    (line) =>
      line.querySelector('[data-testid="timeline-entry-contributor-name"]')?.textContent ?? null,
  );
}

function box(element: Element | null | undefined): DOMRect {
  if (!element) throw new Error('expected the element to render');
  return element.getBoundingClientRect();
}

function renderPanel() {
  renderWithI18n(
    <TooltipProvider>
      <div className="h-[32rem] w-80">
        <TimelineContent docName={DOCUMENT} onScreen />
      </div>
    </TooltipProvider>,
  );
}

function iconOf(line: Element): SVGElement | null {
  return line.querySelector('[data-testid="timeline-entry-contributor-icon"] svg');
}

function iconKindOf(line: Element): 'person' | 'agent' | 'service' | 'brand' | null {
  const icon = iconOf(line);
  if (icon === null) return null;
  if (icon.classList.contains('lucide-user')) return 'person';
  if (icon.classList.contains('lucide-sparkles')) return 'agent';
  if (icon.classList.contains('lucide-arrow-down-to-line')) return 'service';
  return 'brand';
}

beforeEach(() => {
  history = [SHARED, SOLO];
  vi.stubGlobal('fetch', answer);
  publishListedDocuments({ notes: 'notes.md' });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe('a timeline entry lists its contributors', () => {
  test('the time heads the row with the restore control beside it, and each contributor follows on its own indented line', async () => {
    renderPanel();
    await expect.poll(() => rows().length).toBe(2);
    const [shared, solo] = rows();

    expect(namesOf(shared)).toEqual(['Bob Builder', 'Alice Adams via Claude Code', 'Alice Adams']);
    expect(namesOf(solo)).toEqual(['Alice Adams']);

    expect(linesOf(shared).map(iconKindOf)).toEqual(['person', 'brand', 'person']);

    const time = box(shared.querySelector('time'));
    const restore = box(shared.querySelector('[data-testid="timeline-entry-restore"]'));
    const lines = linesOf(shared).map(box);
    expect(shared.querySelectorAll('time')).toHaveLength(1);
    expect(restore.top).toBeLessThan(time.bottom);
    expect(restore.bottom).toBeGreaterThan(time.top);
    expect(restore.left).toBeGreaterThan(time.right);
    expect(lines.map((line) => line.top >= time.bottom)).toEqual([true, true, true]);
    expect(lines.map((line, index) => index === 0 || line.top >= lines[index - 1].bottom)).toEqual([
      true,
      true,
      true,
    ]);
    expect(lines.map((line) => line.left > time.left)).toEqual([true, true, true]);
    for (const line of linesOf(shared)) {
      expect(line.querySelector('time')).toBeNull();
      expect(line.querySelector('[data-testid="timeline-entry-restore"]')).toBeNull();
    }

    expect(shared.textContent?.match(/Fix typo/g)).toHaveLength(1);
  });

  test('a row reads its time and then each contributor, without its restore control', async () => {
    history = [SHARED];
    renderPanel();
    await expect.poll(() => rows().length).toBe(1);
    const [row] = rows();
    const time = row.querySelector('time')?.textContent ?? '';
    expect(time).not.toBe('');

    const escaped = time.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const opener = within(row).getByTestId('timeline-entry-open');
    expect(opener).toHaveAccessibleName(
      new RegExp(`^${escaped} Bob Builder Alice Adams via Claude Code Alice Adams\\b`),
    );
    expect(opener).not.toHaveAccessibleName(/Restore to this point/);
  });

  test('an edit row does not name the document the panel belongs to', async () => {
    renderPanel();
    await expect.poll(() => rows().length).toBe(2);

    for (const row of rows()) {
      expect(row.textContent).not.toContain('notes.md');
    }
  });

  test('an unsummarized edit names the writer and time without a bullet', async () => {
    history = [SOLO];
    renderPanel();
    await expect.poll(() => rows().length).toBe(1);
    const [row] = rows();

    expect(namesOf(row)).toEqual(['Alice Adams']);
    expect(row.querySelector('time')?.dateTime).toBe(SOLO.endedAt);
    expect(row.querySelector('li')).toBeNull();
  });

  test("an agent whose client is known shows that client's icon, which the row does not read out", async () => {
    history = [
      {
        ...SOLO,
        contributors: [credit(ALICE, 'claude-code'), credit(ALICE, 'Claude Code')],
      },
    ];
    renderPanel();
    await expect.poll(() => rows().length).toBe(1);
    const [row] = rows();

    expect(linesOf(row).map(iconKindOf)).toEqual(['brand', 'brand']);
    expect(within(row).getByTestId('timeline-entry-open')).toHaveAccessibleName(/claude-code/);
    expect(screen.queryByRole('button', { name: /Claude icon/ })).toBeNull();
  });

  test('a person directly, a person through software, two chats in the same software and the OpenKnowledge service each get their own line', async () => {
    const errors = vi.spyOn(console, 'error');
    history = [
      {
        ...SOLO,
        contributors: [
          credit(ADA),
          credit(ADA, 'claude-code'),
          credit(ADA, 'claude-code'),
          credit(null, 'OpenKnowledge'),
        ],
      },
    ];
    renderPanel();
    await expect.poll(() => rows().length).toBe(1);
    const [row] = rows();

    expect(namesOf(row)).toEqual([
      'Ada',
      'Ada via claude-code',
      'Ada via claude-code',
      'OpenKnowledge',
    ]);
    expect(linesOf(row).map(iconKindOf)).toEqual(['person', 'brand', 'brand', 'service']);
    expect(errors.mock.calls.flat().join('\n')).not.toMatch(/same key/);
  });
});
