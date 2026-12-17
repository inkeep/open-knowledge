import { parseThreadClientFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import type { CommentRichDraft } from '@/comments/comment-rich-text';
import type { SelectionSnapshot } from '@/editor/selection-context';
import { passageAttachment, passageNoteFromDraft } from './passage-attachment';
import { AgentThreadClient } from './thread-client';

function sentPrompt(snapshot: SelectionSnapshot, draft?: CommentRichDraft) {
  const note = draft === undefined ? undefined : passageNoteFromDraft(draft);
  const client = new AgentThreadClient();
  const sent: string[] = [];
  (client as unknown as { ws: unknown }).ws = {
    readyState: 1,
    send: (raw: string) => sent.push(raw),
  };
  client.prompt('chat-1', 'make these consistent', [passageAttachment(snapshot, note)]);
  return sent.map((raw) => parseThreadClientFrame(raw)).find((frame) => frame?.op === 'prompt');
}

describe('a passage card sent with a message', () => {
  test.each([
    {
      label: 'a short phrase',
      snapshot: {
        surface: 'wysiwyg',
        documentPath: 'guides/setup',
        markdown: 'Install the **CLI**',
        charLen: 19,
        lineCount: 1,
      },
      selection: { kind: 'inline', markdown: 'Install the **CLI**' },
    },
    {
      label: 'lines selected in source mode',
      snapshot: {
        surface: 'source',
        documentPath: 'guides/setup',
        markdown: '## Install\n\nRun the installer.',
        charLen: 29,
        lineCount: 3,
        sourceLineStart: 4,
        sourceLineEnd: 6,
      },
      selection: { kind: 'lines', startLine: 4, endLine: 6 },
    },
    {
      label: 'several paragraphs in the rich editor',
      snapshot: {
        surface: 'wysiwyg',
        documentPath: 'guides/setup',
        markdown: 'First paragraph.\n\nSecond paragraph.',
        charLen: 35,
        lineCount: 3,
      },
      selection: { kind: 'anchor', markdown: 'First paragraph.\n\nSecond paragraph.' },
    },
  ] satisfies { label: string; snapshot: SelectionSnapshot; selection: unknown }[])(
    '$label reaches the chat server as text addressed by its document',
    ({ snapshot, selection }) => {
      const prompt = sentPrompt(snapshot);

      expect(prompt).toMatchObject({
        op: 'prompt',
        attachments: [
          {
            kind: 'blob',
            data: snapshot.markdown,
            textPayload: true,
            source: { docName: 'guides/setup', selection },
          },
        ],
      });
    },
  );
});

describe('a note asked with a passage', () => {
  const snapshot: SelectionSnapshot = {
    surface: 'wysiwyg',
    documentPath: 'guides/setup',
    markdown: 'Install the CLI',
    charLen: 15,
    lineCount: 1,
  };
  const DANA = 'usr_7km2xp9qa4ls';

  function sentCard(draft?: CommentRichDraft) {
    const prompt = sentPrompt(snapshot, draft);
    return prompt?.op === 'prompt' ? prompt.attachments?.[0] : undefined;
  }

  test('travels on its card to the chat server, without surrounding blank space', () => {
    expect(sentCard({ body: '  Is this step still needed?\n', mentions: [] })).toEqual(
      expect.objectContaining({ data: 'Install the CLI', note: 'Is this step still needed?' }),
    );
  });

  test('is left off the card when nothing but blank space was typed', () => {
    for (const draft of [undefined, { body: '', mentions: [] }, { body: '  \n ', mentions: [] }]) {
      const card = sentCard(draft);
      expect(card).toMatchObject({ data: 'Install the CLI' });
      expect(card).not.toHaveProperty('note');
      expect(card).not.toHaveProperty('noteMentions');
    }
  });

  test('carries the people it mentions by their tag and name, once each, and files by their link', () => {
    const body = 'Ask Dana Scully, Dana Scully and Codex about Plan';
    const card = sentCard({
      body,
      mentions: [
        { userId: DANA, start: 4, end: 15 },
        { userId: DANA, start: 17, end: 28 },
        { kind: 'agent', agentId: 'codex-acp', start: 33, end: 38 },
        { kind: 'file', target: 'notes/plan.md', start: 45, end: 49 },
      ],
    });

    expect(card).toMatchObject({
      note: `Ask <@${DANA}>, <@${DANA}> and Codex about [Plan](/notes/plan.md)`,
      noteMentions: [{ userId: DANA, displayName: 'Dana Scully' }],
    });
  });

  test('longer than a card can carry, it is cut before a mention that would cross the limit, never through it', () => {
    const before = 'x'.repeat(3990);
    const crossing = sentCard({
      body: `${before} Dana Scully and more`,
      mentions: [{ userId: DANA, start: 3991, end: 4002 }],
    });
    expect(crossing).toMatchObject({ note: before });
    expect(crossing).not.toHaveProperty('noteMentions');

    expect(sentCard({ body: `${'x'.repeat(3999)}yz`, mentions: [] })).toMatchObject({
      note: `${'x'.repeat(3999)}y`,
    });
  });

  test('naming more people, or longer names, than a card carries still reaches the chat server', () => {
    const people = Array.from(
      { length: 51 },
      (_, index) => `usr_person${String(index).padStart(6, '0')}`,
    );
    const long = 'L'.repeat(250);
    const body = [long, ...people.slice(1)].join(' ');
    let start = 0;
    const mentions = [long, ...people.slice(1)].map((label, index) => {
      const mention = { userId: people[index] as string, start, end: start + label.length };
      start += label.length + 1;
      return mention;
    });

    const card = sentCard({ body, mentions });

    expect(card).toMatchObject({ data: 'Install the CLI' });
    const names = card?.kind === 'blob' ? (card.noteMentions ?? []) : [];
    expect(names).toHaveLength(50);
    expect(names[0]).toEqual({ userId: people[0], displayName: 'L'.repeat(200) });
  });
});
