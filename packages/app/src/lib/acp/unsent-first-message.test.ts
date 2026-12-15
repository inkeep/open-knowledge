import type { ThreadEvent, ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { OK_THREAD_SURFACE_PREAMBLE } from '@inkeep/openknowledge-core/handoff';
import { afterEach, describe, expect, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  claimFirstMessageSend,
  dropFirstMessage,
  type FirstMessage,
  firstMessageWording,
  heldFirstMessage,
  heldFirstMessageFate,
  holdFirstMessage,
  isFirstMessageHeld,
  settleFirstMessageSend,
  worthHolding,
} from './unsent-first-message';

afterEach(() => switchBrainScope({ brainPath: null }));

function status(next: ThreadStatus): ThreadEvent {
  return { kind: 'status', status: next, ts: 1 };
}

function sent(content: string): ThreadEvent {
  return { kind: 'user_message', content, ts: 2 };
}

const message: FirstMessage = { content: 'Summarize the notes', shownAs: 'Summarize' };

describe('heldFirstMessageFate', () => {
  test('after this window sent it again, its echo marks it sent, path list and all', () => {
    const receipt = {
      kind: 'path',
      path: '/drafts/a1/receipt.pdf',
      name: 'receipt.pdf',
      attachmentKind: 'file',
      sizeBytes: 10,
    } as const;
    const withReceipt: FirstMessage = { ...message, attachments: [receipt] };
    const events = [status('auth_required'), status('ready')];
    const attempt = { message: withReceipt, attemptFrom: events.length };

    expect(heldFirstMessageFate(events, attempt)).toBe('unsent');
    expect(
      heldFirstMessageFate(
        [...events, sent(`${message.content}\n\n/drafts/a1/receipt.pdf`)],
        attempt,
      ),
    ).toBe('sent');
    expect(heldFirstMessageFate([...events, sent('Something else')], attempt)).toBe('unsent');
  });

  test.each([
    [
      'wording that names the file, without the file',
      {
        content: 'Review a.md',
        attachments: [{ kind: 'project-file', path: 'a.md', name: 'a.md' }],
      },
      { content: 'Review a.md' },
    ],
    [
      'another pasted image with the same name',
      {
        content: 'Look',
        attachments: [
          { kind: 'image', name: 'image.png', data: 'AAAA', mimeType: 'image/png', sizeBytes: 3 },
        ],
      },
      {
        content: 'Look',
        attachments: [
          { kind: 'image', name: 'image.png', data: 'BBBB', mimeType: 'image/png', sizeBytes: 3 },
        ],
      },
    ],
    [
      'a longer message that starts with the same words',
      { content: 'Review' },
      { content: 'Review tomorrow' },
    ],
  ] as const)('after this window sent it again, %s is not its echo', (_case, held, later) => {
    const events = [status('auth_required'), status('ready')];
    expect(
      heldFirstMessageFate([...events, { kind: 'user_message', ts: 3, ...later }], {
        message: held,
        attemptFrom: events.length,
      }),
    ).toBe('unsent');
  });

  test('after this window sent it again, the same pasted image is its echo', () => {
    const image = {
      kind: 'image',
      name: 'image.png',
      data: 'AAAA',
      mimeType: 'image/png',
      sizeBytes: 3,
    } as const;
    const events = [status('auth_required'), status('ready')];
    expect(
      heldFirstMessageFate(
        [...events, { kind: 'user_message', ts: 3, content: 'Look', attachments: [image] }],
        { message: { content: 'Look', attachments: [image] }, attemptFrom: events.length },
      ),
    ).toBe('sent');
  });

  test('after this window sent it again, the same wording with other files is not its echo', () => {
    const chosen = { kind: 'project-file', path: 'a.md', name: 'a.md' } as const;
    const staged = {
      kind: 'path',
      path: '/drafts/d1/receipt.pdf',
      name: 'receipt.pdf',
      attachmentKind: 'file',
      sizeBytes: 10,
    } as const;
    const withFiles: FirstMessage = { content: 'Review this', attachments: [chosen, staged] };
    const events = [status('auth_required'), status('ready')];
    const attempt = { message: withFiles, attemptFrom: events.length };
    const echo = (event: Omit<Extract<ThreadEvent, { kind: 'user_message' }>, 'kind' | 'ts'>) =>
      heldFirstMessageFate([...events, { kind: 'user_message', ts: 3, ...event }], attempt);

    expect(
      echo({
        content: 'Review this',
        attachments: [{ kind: 'project-file', path: 'b.md', name: 'b.md' }, staged],
      }),
    ).toBe('unsent');
    expect(echo({ content: 'Review this', attachments: [chosen] })).toBe('unsent');
    expect(echo({ content: 'Review this', attachments: [chosen, staged] })).toBe('sent');
    expect(
      echo({
        content: 'Review this\n\n/drafts/d1/receipt.pdf',
        attachments: [{ kind: 'file', path: 'a.md', name: 'a.md' }],
      }),
    ).toBe('sent');
  });
});

describe('what a held first message keeps and shows', () => {
  const generated = `${OK_THREAD_SURFACE_PREAMBLE} Read \`notes.md\`, then stop.`;
  const file = { kind: 'project-file', path: 'notes.md', name: 'notes.md' } as const;

  test('a typed or worded message is held and shown as the person wrote it', () => {
    expect(worthHolding({ content: 'Summarize the notes' })).toBe(true);
    expect(firstMessageWording({ content: ' Summarize the notes ' })).toBe('Summarize the notes');
    expect(
      firstMessageWording({
        content: `${OK_THREAD_SURFACE_PREAMBLE} Summarize.`,
        shownAs: 'Summarize',
      }),
    ).toBe('Summarize');
  });

  test('a prompt the app wrote is held only for the files the person chose, and never shown', () => {
    expect(worthHolding({ content: generated })).toBe(false);
    expect(worthHolding({ content: generated, attachments: [file] })).toBe(true);
    expect(firstMessageWording({ content: generated, attachments: [file] })).toBe('');
  });
});

describe('a held first message', () => {
  test('goes to one send at a time, and comes back with what went wrong when that send is refused', () => {
    holdFirstMessage('chat-1', message);

    expect(claimFirstMessageSend('chat-1', 0)).toEqual(message);
    expect(claimFirstMessageSend('chat-1', 0)).toBeNull();

    settleFirstMessageSend('chat-1', { kind: 'refused', problem: { kind: 'busy' } });
    expect(heldFirstMessage('chat-1')).toMatchObject({
      sending: false,
      problem: { kind: 'busy' },
      uncertain: null,
      attemptFrom: null,
    });
    expect(claimFirstMessageSend('chat-1', 0)).toEqual(message);
  });

  test('sent again after an unanswered send, a refusal keeps the warning and the earlier send arriving later still counts', () => {
    const transcript = [status('auth_required'), status('ready')];
    holdFirstMessage('chat-1', message);
    claimFirstMessageSend('chat-1', transcript.length);
    settleFirstMessageSend('chat-1', { kind: 'unconfirmed', roster: 3, via: 'send' });
    expect(heldFirstMessage('chat-1')).toMatchObject({ unconfirmedAtRoster: 3 });

    const later = [...transcript, status('ready')];
    claimFirstMessageSend('chat-1', later.length);
    settleFirstMessageSend('chat-1', { kind: 'refused', problem: { kind: 'busy' } });

    const entry = heldFirstMessage('chat-1');
    expect(entry).toMatchObject({
      uncertain: 'send',
      problem: { kind: 'busy' },
      unconfirmedAtRoster: null,
    });
    expect(
      heldFirstMessageFate([...later, sent(message.content)], {
        message,
        attemptFrom: entry?.attemptFrom ?? null,
      }),
    ).toBe('sent');
  });

  test('is gone once a send is taken or the person discards it', () => {
    holdFirstMessage('chat-1', message);
    expect(claimFirstMessageSend('chat-1', 0)).toEqual(message);
    settleFirstMessageSend('chat-1', { kind: 'sent' });
    expect(isFirstMessageHeld('chat-1')).toBe(false);

    holdFirstMessage('chat-2', message);
    dropFirstMessage('chat-2');
    expect(isFirstMessageHeld('chat-2')).toBe(false);
  });

  test('does not outlive the brain it was written in', () => {
    holdFirstMessage('chat-1', message);

    switchBrainScope({ brainPath: '/brains/other' });

    expect(isFirstMessageHeld('chat-1')).toBe(false);
  });
});
