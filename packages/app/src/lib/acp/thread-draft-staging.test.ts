import { afterEach, describe, expect, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  flushStagedThreadDraft,
  flushStagedThreadDraftContent,
  isEmptyThreadDraft,
  readThreadDraft,
  registerThreadDraftReader,
  requestThreadDraftSend,
  resetStagedThreadDrafts,
  stageThreadDraft,
  stageThreadDraftContent,
  subscribeStagedThreadDraft,
  subscribeStagedThreadDraftContent,
  subscribeThreadDraftSend,
} from './thread-draft-staging';

afterEach(() => {
  resetStagedThreadDrafts();
});

describe('thread draft staging', () => {
  test('delivers to a subscriber that arrives AFTER the stage', () => {
    stageThreadDraft('thread-1', 'fix this lint error');
    const seen: string[] = [];
    subscribeStagedThreadDraft('thread-1', (text) => {
      seen.push(text);
      return true;
    });
    expect(seen).toEqual(['fix this lint error']);
  });

  test('delivers to a subscriber that arrives BEFORE the stage', () => {
    const seen: string[] = [];
    subscribeStagedThreadDraft('thread-1', (text) => {
      seen.push(text);
      return true;
    });
    stageThreadDraft('thread-1', 'fix this lint error');
    expect(seen).toEqual(['fix this lint error']);
  });

  test('consumes exactly once', () => {
    stageThreadDraft('thread-1', 'first');
    const first: string[] = [];
    const stop = subscribeStagedThreadDraft('thread-1', (text) => {
      first.push(text);
      return true;
    });
    stop();
    const second: string[] = [];
    subscribeStagedThreadDraft('thread-1', (text) => {
      second.push(text);
      return true;
    });
    expect(first).toEqual(['first']);
    expect(second).toEqual([]);
  });

  test('routes each thread its own draft', () => {
    stageThreadDraft('thread-1', 'for one');
    stageThreadDraft('thread-2', 'for two');
    const one: string[] = [];
    const two: string[] = [];
    subscribeStagedThreadDraft('thread-1', (text) => {
      one.push(text);
      return true;
    });
    subscribeStagedThreadDraft('thread-2', (text) => {
      two.push(text);
      return true;
    });
    expect(one).toEqual(['for one']);
    expect(two).toEqual(['for two']);
  });

  test.each([' ', '', '\n\t '])('ignores whitespace-only text (%j)', (text) => {
    const seen: string[] = [];
    subscribeStagedThreadDraft('thread-1', (t) => {
      seen.push(t);
      return true;
    });
    stageThreadDraft('thread-1', text);
    expect(seen).toEqual([]);
  });

  test('unsubscribe stops delivery', () => {
    const seen: string[] = [];
    const stop = subscribeStagedThreadDraft('thread-1', (text) => {
      seen.push(text);
      return true;
    });
    stop();
    stageThreadDraft('thread-1', 'too late');
    expect(seen).toEqual([]);
  });

  test('a stale unsubscribe does not evict a newer listener', () => {
    const older = vi.fn(() => true);
    const newer = vi.fn(() => true);
    const stopOlder = subscribeStagedThreadDraft('thread-1', older);
    subscribeStagedThreadDraft('thread-1', newer);
    stopOlder();
    stageThreadDraft('thread-1', 'after remount');
    expect(newer).toHaveBeenCalledWith('after remount');
    expect(older).not.toHaveBeenCalled();
  });
});

describe('thread draft readers', () => {
  const snapshot = (text: string) => ({
    text,
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    attachments: [],
    uploadsPending: false,
  });

  test('reads the live draft through the registered reader and nothing once it unregisters', () => {
    expect(readThreadDraft('t1')).toBeNull();
    const stop = registerThreadDraftReader('t1', () => snapshot('typed so far'));
    expect(readThreadDraft('t1')?.text).toBe('typed so far');
    stop();
    expect(readThreadDraft('t1')).toBeNull();
  });

  test('a stale unregister does not remove a newer reader', () => {
    const stopFirst = registerThreadDraftReader('t2', () => snapshot('first'));
    registerThreadDraftReader('t2', () => snapshot('second'));
    stopFirst();
    expect(readThreadDraft('t2')?.text).toBe('second');
  });

  test('a draft with no text and no attachments is empty', () => {
    expect(
      isEmptyThreadDraft({ text: '', doc: null, attachments: [], uploadsPending: false }),
    ).toBe(true);
    expect(isEmptyThreadDraft(snapshot('x'))).toBe(false);
    expect(
      isEmptyThreadDraft({
        text: '',
        doc: null,
        attachments: [{ kind: 'image', mimeType: 'image/png', data: 'aGk=', name: 'a.png' }],
        uploadsPending: false,
      }),
    ).toBe(false);
  });
});

describe('thread draft content staging', () => {
  const content = {
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] },
    attachments: [{ kind: 'image', mimeType: 'image/png', data: 'aGk=', name: 'a.png' }],
  } as const;

  test('holds content until a subscriber arrives, then delivers it once', () => {
    stageThreadDraftContent('t3', content);
    const seen: unknown[] = [];
    const stop = subscribeStagedThreadDraftContent('t3', (c) => {
      seen.push(c);
      return true;
    });
    expect(seen).toEqual([content]);
    stop();
    const later: unknown[] = [];
    const stopLater = subscribeStagedThreadDraftContent('t3', (c) => {
      later.push(c);
      return true;
    });
    expect(later).toEqual([]);
    stopLater();
  });

  test('delivers straight to a live subscriber', () => {
    const seen: unknown[] = [];
    const stop = subscribeStagedThreadDraftContent('t4', (c) => {
      seen.push(c);
      return true;
    });
    stageThreadDraftContent('t4', content);
    expect(seen).toEqual([content]);
    stop();
  });

  test('cards staged before the chat view mounts all arrive, keeping the staged text', () => {
    const firstCard = {
      kind: 'blob',
      data: 'Install the CLI.',
      textPayload: true,
      mimeType: 'text/markdown',
      name: 'setup (selection)',
      source: {
        docName: 'setup',
        selection: { kind: 'inline', markdown: 'Install the CLI.' },
      },
    } as const;
    const secondCard = {
      ...firstCard,
      data: 'Run the build.',
      source: { docName: 'build', selection: { kind: 'lines', startLine: 3, endLine: 4 } },
    } as const;
    stageThreadDraftContent('t7', content);
    stageThreadDraftContent('t7', { attachments: [firstCard] });
    stageThreadDraftContent('t7', { attachments: [secondCard] });
    const seen: unknown[] = [];
    const stop = subscribeStagedThreadDraftContent('t7', (c) => {
      seen.push(c);
      return true;
    });
    expect(seen).toEqual([
      { doc: content.doc, attachments: [...content.attachments, firstCard, secondCard] },
    ]);
    stop();
  });

  test('keeps held content a subscriber rejects for the next subscriber, then delivers it once', () => {
    stageThreadDraftContent('t5', content);
    const rejected: unknown[] = [];
    subscribeStagedThreadDraftContent('t5', (c) => {
      rejected.push(c);
      return false;
    });
    const accepted: unknown[] = [];
    subscribeStagedThreadDraftContent('t5', (c) => {
      accepted.push(c);
      return true;
    });
    flushStagedThreadDraftContent('t5');
    expect(rejected).toEqual([content]);
    expect(accepted).toEqual([content]);
  });

  test('keeps content a live subscriber rejects until a later flush lands it', () => {
    let ready = false;
    const seen: unknown[] = [];
    subscribeStagedThreadDraftContent('t6', (c) => {
      seen.push(c);
      return ready;
    });
    stageThreadDraftContent('t6', content);
    expect(seen).toEqual([content]);
    ready = true;
    flushStagedThreadDraftContent('t6');
    flushStagedThreadDraftContent('t6');
    expect(seen).toEqual([content, content]);
  });
});

describe('asking a thread to send its draft', () => {
  test('a send asked for before the thread listens waits until the staged content has landed, then fires once', () => {
    const order: string[] = [];
    stageThreadDraftContent('thread-1', { attachments: [] });
    requestThreadDraftSend('thread-1');
    subscribeThreadDraftSend('thread-1', () => order.push('send'));
    expect(order).toEqual([]);

    subscribeStagedThreadDraftContent('thread-1', () => {
      order.push('content');
      return true;
    });
    requestThreadDraftSend('thread-2');

    expect(order).toEqual(['content', 'send']);
  });

  test('a send waits behind staged text the composer has not taken yet', () => {
    const sends: string[] = [];
    let accept = false;
    subscribeThreadDraftSend('thread-1', () => sends.push('send'));
    subscribeStagedThreadDraft('thread-1', () => accept);
    stageThreadDraft('thread-1', 'look at this');
    requestThreadDraftSend('thread-1');
    expect(sends).toEqual([]);

    accept = true;
    flushStagedThreadDraft('thread-1');

    expect(sends).toEqual(['send']);
  });

  test('with nothing staged, a send fires as soon as the thread listens, and only once', () => {
    const sends: string[] = [];
    requestThreadDraftSend('thread-1');
    const stop = subscribeThreadDraftSend('thread-1', () => sends.push('send'));
    stop();
    subscribeThreadDraftSend('thread-1', () => sends.push('again'));

    expect(sends).toEqual(['send']);
  });

  test('a send still waiting when the brain switches does not fire in the next brain', () => {
    const sends: string[] = [];
    requestThreadDraftSend('thread-1');

    switchBrainScope(getBrainScope());
    subscribeThreadDraftSend('thread-1', () => sends.push('send'));

    expect(sends).toEqual([]);
  });
});
