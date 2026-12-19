import { describe, expect, test } from 'vitest';
import { parseThreadClientFrame } from './thread-protocol.ts';

describe('parseThreadClientFrame', () => {
  test('rejects non-JSON, non-object, and unknown ops', () => {
    expect(parseThreadClientFrame('not json')).toBeNull();
    expect(parseThreadClientFrame('42')).toBeNull();
    expect(parseThreadClientFrame('null')).toBeNull();
    expect(parseThreadClientFrame(JSON.stringify({ op: 'reboot' }))).toBeNull();
  });

  test('create requires reqId and a well-formed agent ref', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'create', reqId: 'r1', agent: { source: 'registry', id: 'gemini' } }),
      ),
    ).toMatchObject({ op: 'create', reqId: 'r1' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'create', agent: { source: 'registry', id: 'x' } }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'create', reqId: 'r1', agent: { source: 'ftp', id: 'x' } }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'create', reqId: 'r1', agent: { source: 'custom' } }),
      ),
    ).toBeNull();
  });

  test('create keeps a UUID submission id and refuses any other value in its place', () => {
    const base = { op: 'create', reqId: 'r1', agent: { source: 'registry', id: 'gemini' } };
    const submissionId = '5f0c2a0e-6c1d-4f6e-9a57-0c9b7a1d2e3f';
    expect(parseThreadClientFrame(JSON.stringify({ ...base, submissionId }))).toMatchObject({
      op: 'create',
      submissionId,
    });
    for (const bad of ['agent-launch-1', '', 7, null, { id: submissionId }]) {
      expect(parseThreadClientFrame(JSON.stringify({ ...base, submissionId: bad }))).toBeNull();
    }
  });

  test.each([
    { op: 'create', reqId: 'r1', agent: { source: 'registry', id: 'gemini' } },
    { op: 'resume', reqId: 'r1', threadId: 't1' },
  ])('$op keeps a click lead it can read and opens the chat without one it cannot', (base) => {
    const clickLead = { msToCreateCall: 310, msToCreateFrame: 355 };
    expect(parseThreadClientFrame(JSON.stringify({ ...base, clickLead }))).toMatchObject({
      op: base.op,
      clickLead,
    });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ ...base, clickLead: { ...clickLead, note: 'text a client added' } }),
      ),
    ).toStrictEqual({ ...base, clickLead });
    for (const unreadable of [
      355,
      'soon',
      null,
      { msToCreateCall: 310 },
      { msToCreateCall: -1, msToCreateFrame: 355 },
      { msToCreateCall: 310, msToCreateFrame: 1.5 },
      { msToCreateCall: '310', msToCreateFrame: 355 },
    ]) {
      const frame = parseThreadClientFrame(JSON.stringify({ ...base, clickLead: unreadable }));
      expect(frame).toStrictEqual(base);
    }
  });

  test('prompt requires threadId, reqId, and string content (empty ok)', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'prompt', threadId: 't', reqId: 'r', content: '' }),
      ),
    ).toMatchObject({ op: 'prompt' });
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'prompt', threadId: 't', reqId: 'r' })),
    ).toBeNull();
  });

  test('a prompt may name the words it shows, as a string', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'prompt',
          threadId: 't',
          reqId: 'r',
          content: 'whole',
          shownAs: 'typed',
        }),
      ),
    ).toMatchObject({ op: 'prompt', content: 'whole', shownAs: 'typed' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'prompt', threadId: 't', reqId: 'r', content: 'whole', shownAs: 42 }),
      ),
    ).toBeNull();
  });

  test('a prompt may name the earlier message it sends again, by its event seq', () => {
    const prompt = (resendOfSeq: unknown) =>
      parseThreadClientFrame(
        JSON.stringify({ op: 'prompt', threadId: 't', reqId: 'r', content: 'again', resendOfSeq }),
      );
    expect(prompt(0)).toMatchObject({ op: 'prompt', resendOfSeq: 0 });
    expect(prompt(4)).toMatchObject({ op: 'prompt', resendOfSeq: 4 });
    for (const malformed of [-1, 1.5, '4', null]) expect(prompt(malformed)).toBeNull();
  });

  test('create refuses a title hint that is not a string', () => {
    const agent = { source: 'registry', id: 'gemini' };
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'create', reqId: 'r1', agent, titleHint: 'Fix the login redirect' }),
      ),
    ).toMatchObject({ op: 'create', titleHint: 'Fix the login redirect' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'create', reqId: 'r1', agent, titleHint: { text: 'x' } }),
      ),
    ).toBeNull();
  });

  test('steer requires threadId, reqId, and NON-empty content', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'steer', threadId: 't', reqId: 'r', content: 'do this instead' }),
      ),
    ).toMatchObject({ op: 'steer', threadId: 't', reqId: 'r', content: 'do this instead' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'steer', threadId: 't', reqId: 'r', content: '' }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'steer', threadId: 't', reqId: 'r' })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'steer', threadId: 't', content: 'x' })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'steer', reqId: 'r', content: 'x' })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'steer', threadId: 't', reqId: 'r', content: 7 }),
      ),
    ).toBeNull();
  });

  test('queue_edit requires threadId, id, and non-empty content', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_edit', threadId: 't', id: 'q1', content: 'new text' }),
      ),
    ).toMatchObject({ op: 'queue_edit', threadId: 't', id: 'q1', content: 'new text' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_edit', threadId: 't', id: 'q1', content: '' }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'queue_edit', threadId: 't', content: 'x' })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'queue_edit', id: 'q1', content: 'x' })),
    ).toBeNull();
  });

  test('queue_edit carries an optional reqId, which must be a non-empty string', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'queue_edit',
          threadId: 't',
          id: 'q1',
          content: 'new text',
          reqId: 'qe-1',
        }),
      ),
    ).toMatchObject({ op: 'queue_edit', reqId: 'qe-1' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_edit', threadId: 't', id: 'q1', content: 'new text' }),
      ),
    ).toEqual({ op: 'queue_edit', threadId: 't', id: 'q1', content: 'new text' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_edit', threadId: 't', id: 'q1', content: 'x', reqId: '' }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_edit', threadId: 't', id: 'q1', content: 'x', reqId: 7 }),
      ),
    ).toBeNull();
  });

  test('queue_hold requires threadId, id, and a boolean held', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_hold', threadId: 't', id: 'q1', held: true }),
      ),
    ).toMatchObject({ op: 'queue_hold', threadId: 't', id: 'q1', held: true });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_hold', threadId: 't', id: 'q1', held: false }),
      ),
    ).toMatchObject({ op: 'queue_hold', held: false });
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'queue_hold', threadId: 't', id: 'q1' })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_hold', threadId: 't', id: 'q1', held: 'true' }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'queue_hold', threadId: 't', held: true })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'queue_hold', id: 'q1', held: true })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_hold', threadId: 't', id: 'q1', held: false, pause: 'edit' }),
      ),
    ).toMatchObject({ op: 'queue_hold', held: false, pause: 'edit' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'queue_hold', threadId: 't', id: 'q1', held: false, pause: 'user' }),
      ),
    ).toBeNull();
  });

  test('queue_remove requires threadId and id', () => {
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'queue_remove', threadId: 't', id: 'q1' })),
    ).toMatchObject({ op: 'queue_remove', threadId: 't', id: 'q1' });
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'queue_remove', threadId: 't' })),
    ).toBeNull();
    expect(parseThreadClientFrame(JSON.stringify({ op: 'queue_remove', id: 'q1' }))).toBeNull();
  });

  test('intent requires an agent, and intent_withdraw has no fields', () => {
    const agent = { source: 'registry', id: 'claude-acp' };
    expect(parseThreadClientFrame(JSON.stringify({ op: 'intent', agent }))).toEqual({
      op: 'intent',
      agent,
    });
    expect(parseThreadClientFrame(JSON.stringify({ op: 'intent' }))).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'intent', agent, attachmentDraftId: 'no' })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'intent', agent, newChatSettings: { mode: 1 } })),
    ).toBeNull();
    expect(parseThreadClientFrame(JSON.stringify({ op: 'intent_withdraw' }))).toEqual({
      op: 'intent_withdraw',
    });
  });

  test('queue_send_now requires threadId and id', () => {
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'queue_send_now', threadId: 't', id: 'q1' })),
    ).toMatchObject({ op: 'queue_send_now', threadId: 't', id: 'q1' });
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'queue_send_now', threadId: 't' })),
    ).toBeNull();
    expect(parseThreadClientFrame(JSON.stringify({ op: 'queue_send_now', id: 'q1' }))).toBeNull();
  });

  test('chat grants and context window changes are not frames', () => {
    for (const frame of [
      { op: 'set_chat_grant', threadId: 't', grant: 'read_only_shell', enabled: true },
      { op: 'set_context_window', threadId: 't', reqId: 'cw1', tokens: 872000 },
    ]) {
      expect(parseThreadClientFrame(JSON.stringify(frame))).toBeNull();
    }
  });

  test('permission_response validates the outcome union', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'permission_response',
          threadId: 't',
          requestId: 'p',
          outcome: { kind: 'selected', optionId: 'allow' },
        }),
      ),
    ).toMatchObject({ op: 'permission_response' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'permission_response',
          threadId: 't',
          requestId: 'p',
          outcome: { kind: 'cancelled' },
        }),
      ),
    ).toMatchObject({ outcome: { kind: 'cancelled' } });
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'permission_response',
          threadId: 't',
          requestId: 'p',
          outcome: { kind: 'selected' },
        }),
      ),
    ).toBeNull();
  });

  test.each(['runtime_consent_response', 'binary_consent_response'] as const)(
    '%s validates the granted/declined outcome',
    (op) => {
      expect(
        parseThreadClientFrame(
          JSON.stringify({
            op,
            threadId: 't',
            requestId: 'c',
            outcome: { kind: 'granted', remember: true },
          }),
        ),
      ).toMatchObject({
        op,
        outcome: { kind: 'granted' },
      });
      expect(
        parseThreadClientFrame(
          JSON.stringify({
            op,
            threadId: 't',
            requestId: 'c',
            outcome: { kind: 'declined' },
          }),
        ),
      ).toMatchObject({ outcome: { kind: 'declined' } });
      expect(
        parseThreadClientFrame(
          JSON.stringify({
            op,
            threadId: 't',
            requestId: 'c',
            outcome: { kind: 'maybe' },
          }),
        ),
      ).toBeNull();
      expect(
        parseThreadClientFrame(
          JSON.stringify({
            op,
            threadId: 't',
            outcome: { kind: 'granted' },
          }),
        ),
      ).toBeNull();
    },
  );

  test('pi_bridge_consent_response validates the granted/declined outcome', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'pi_bridge_consent_response',
          threadId: 't',
          requestId: 'p1',
          outcome: { kind: 'granted' },
        }),
      ),
    ).toMatchObject({ op: 'pi_bridge_consent_response', outcome: { kind: 'granted' } });
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'pi_bridge_consent_response',
          threadId: 't',
          requestId: 'p1',
          outcome: { kind: 'declined' },
        }),
      ),
    ).toMatchObject({ outcome: { kind: 'declined' } });
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'pi_bridge_consent_response',
          threadId: 't',
          requestId: 'p1',
          outcome: { kind: 'maybe' },
        }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'pi_bridge_consent_response',
          threadId: 't',
          outcome: { kind: 'granted' },
        }),
      ),
    ).toBeNull();
  });

  test('subscribe accepts optional numeric sinceSeq only', () => {
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'subscribe', threadId: 't', sinceSeq: 4 })),
    ).toMatchObject({ sinceSeq: 4 });
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'subscribe', threadId: 't', sinceSeq: 'x' })),
    ).toBeNull();
  });

  test('resume requires threadId and reqId; prompt optional but string-typed', () => {
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'resume', threadId: 't', reqId: 'r' })),
    ).toMatchObject({ op: 'resume', threadId: 't', reqId: 'r' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'resume', threadId: 't', reqId: 'r', prompt: 'continue' }),
      ),
    ).toMatchObject({ prompt: 'continue' });
    expect(parseThreadClientFrame(JSON.stringify({ op: 'resume', threadId: 't' }))).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'resume', threadId: 't', reqId: 'r', prompt: 7 }),
      ),
    ).toBeNull();
  });

  test('retry requires threadId and reqId', () => {
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'retry', threadId: 't', reqId: 'r' })),
    ).toMatchObject({ op: 'retry', threadId: 't', reqId: 'r' });
    expect(parseThreadClientFrame(JSON.stringify({ op: 'retry', threadId: 't' }))).toBeNull();
    expect(parseThreadClientFrame(JSON.stringify({ op: 'retry', reqId: 'r' }))).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'retry', threadId: 't', reqId: '' })),
    ).toBeNull();
  });

  test('authenticate requires threadId, reqId and methodId', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'authenticate', threadId: 't', reqId: 'r', methodId: 'm' }),
      ),
    ).toMatchObject({ op: 'authenticate', threadId: 't', reqId: 'r', methodId: 'm' });
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'authenticate', threadId: 't', reqId: 'r' })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'authenticate', reqId: 'r', methodId: 'm' })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'authenticate', threadId: 't', methodId: 'm' })),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'authenticate', threadId: 't', reqId: 'r', methodId: '' }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'authenticate', threadId: 't', reqId: 'r', methodId: 7 }),
      ),
    ).toBeNull();
  });

  test('rename requires threadId and a non-empty title', () => {
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'rename', threadId: 't', title: 'New name' })),
    ).toMatchObject({ op: 'rename', threadId: 't', title: 'New name' });
    expect(parseThreadClientFrame(JSON.stringify({ op: 'rename', threadId: 't' }))).toBeNull();
    expect(
      parseThreadClientFrame(JSON.stringify({ op: 'rename', threadId: 't', title: '' })),
    ).toBeNull();
    expect(parseThreadClientFrame(JSON.stringify({ op: 'rename', title: 'x' }))).toBeNull();
  });

  test('delete requires threadId', () => {
    expect(parseThreadClientFrame(JSON.stringify({ op: 'delete', threadId: 't' }))).toMatchObject({
      op: 'delete',
      threadId: 't',
    });
    expect(parseThreadClientFrame(JSON.stringify({ op: 'delete' }))).toBeNull();
  });

  test('set_config_option carries a string valueId or a boolean toggle', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'set_config_option',
          threadId: 't',
          configId: 'model',
          value: 'opus',
        }),
      ),
    ).toMatchObject({ op: 'set_config_option', configId: 'model', value: 'opus' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'set_config_option', threadId: 't', configId: 'web', value: true }),
      ),
    ).toMatchObject({ value: true });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'set_config_option', threadId: 't', configId: 'model', value: 3 }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'set_config_option', threadId: 't', configId: 'model', value: '' }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'set_config_option', threadId: 't', value: 'opus' }),
      ),
    ).toBeNull();
  });

  test('set_config_option and set_mode may name the request their answer settles', () => {
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'set_config_option',
          threadId: 't',
          configId: 'model',
          value: 'opus',
          reqId: 'configure-1',
        }),
      ),
    ).toMatchObject({ reqId: 'configure-1' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'set_mode', threadId: 't', modeId: 'plan', reqId: 'configure-2' }),
      ),
    ).toMatchObject({ reqId: 'configure-2' });
    expect(
      parseThreadClientFrame(
        JSON.stringify({ op: 'set_mode', threadId: 't', modeId: 'plan', reqId: 7 }),
      ),
    ).toBeNull();
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'set_config_option',
          threadId: 't',
          configId: 'model',
          value: 'opus',
          reqId: '',
        }),
      ),
    ).toBeNull();
  });
});

describe('parseThreadClientFrame create comment thread', () => {
  const base = { op: 'create', reqId: 'r', agent: { source: 'registry', id: 'codex-acp' } };

  test('accepts a create that names the comment thread it was started from', () => {
    expect(
      parseThreadClientFrame(JSON.stringify({ ...base, commentThreadId: 'thread-1' })),
    ).toMatchObject({ op: 'create', commentThreadId: 'thread-1' });
  });

  test('rejects an empty or non-string comment thread id', () => {
    expect(parseThreadClientFrame(JSON.stringify({ ...base, commentThreadId: '' }))).toBeNull();
    expect(parseThreadClientFrame(JSON.stringify({ ...base, commentThreadId: 7 }))).toBeNull();
    expect(parseThreadClientFrame(JSON.stringify({ ...base, commentThreadId: null }))).toBeNull();
  });
});

describe('parseThreadClientFrame create with new chat settings', () => {
  const base = { op: 'create', reqId: 'r', agent: { source: 'registry', id: 'codex-acp' } };
  const newChatSettings = {
    configOptions: { model: 'gpt-5.5', fast: true },
    mode: 'read-only',
    contextWindow: 'largest',
  };

  test('accepts a create that carries what the new chat should start with', () => {
    expect(parseThreadClientFrame(JSON.stringify({ ...base, newChatSettings }))).toMatchObject({
      op: 'create',
      newChatSettings,
    });
  });

  test('rejects new chat settings that are not ACP config values, a session mode or the largest window', () => {
    for (const bad of [
      { configOptions: { model: 3 } },
      { configOptions: {}, contextWindow: 872000 },
      { configOptions: {}, mode: '' },
      { configOptions: 'opus' },
      'opus',
    ]) {
      expect(parseThreadClientFrame(JSON.stringify({ ...base, newChatSettings: bad }))).toBeNull();
    }
  });
});

describe('parseThreadClientFrame passages quoted from a document', () => {
  const passage = (source: unknown, textPayload = true) =>
    JSON.stringify({
      op: 'prompt',
      threadId: 't',
      reqId: 'r',
      content: 'make these consistent',
      attachments: [
        {
          kind: 'blob',
          data: 'Refunds are issued within 30 days.',
          textPayload,
          mimeType: 'text/markdown',
          name: 'trip',
          source,
        },
      ],
    });

  test('accepts a text blob naming the document and passage it was quoted from', () => {
    for (const selection of [
      { kind: 'inline', markdown: 'Refunds' },
      { kind: 'anchor', markdown: 'Refunds are issued within 30 days.' },
      { kind: 'lines', startLine: 3, endLine: 3 },
      { kind: 'lines', startLine: 3, endLine: 8 },
    ]) {
      const source = { docName: 'notes/trip', selection };
      expect(parseThreadClientFrame(passage(source))).toMatchObject({
        attachments: [{ kind: 'blob', source }],
      });
    }
  });

  test('rejects a passage source that does not name a document and a passage', () => {
    const malformed: unknown[] = [
      null,
      'notes/trip',
      { selection: { kind: 'inline', markdown: 'x' } },
      { docName: '', selection: { kind: 'inline', markdown: 'x' } },
      { docName: 7, selection: { kind: 'inline', markdown: 'x' } },
      { docName: 'notes/trip' },
      { docName: 'notes/trip', selection: { kind: 'paragraph', markdown: 'x' } },
      { docName: 'notes/trip', selection: { kind: 'inline' } },
      { docName: 'notes/trip', selection: { kind: 'anchor', markdown: 7 } },
      { docName: 'notes/trip', selection: { kind: 'lines', startLine: 1.5, endLine: 2 } },
      { docName: 'notes/trip', selection: { kind: 'lines', startLine: 0, endLine: 2 } },
      { docName: 'notes/trip', selection: { kind: 'lines', startLine: 5, endLine: 2 } },
      { docName: 'notes/trip', selection: { kind: 'lines', startLine: 1, endLine: '3' } },
    ];
    for (const source of malformed) {
      expect(parseThreadClientFrame(passage(source)), JSON.stringify(source)).toBeNull();
    }
  });

  test('rejects a passage source on a blob that carries binary data', () => {
    const source = { docName: 'notes/trip', selection: { kind: 'inline', markdown: 'x' } };
    expect(parseThreadClientFrame(passage(source, false))).toBeNull();
  });
});

describe('parseThreadClientFrame notes on quoted passages', () => {
  const source = { docName: 'notes/trip', selection: { kind: 'inline', markdown: 'Refunds' } };
  const withAttachment = (attachment: Record<string, unknown>) =>
    JSON.stringify({
      op: 'prompt',
      threadId: 't',
      reqId: 'r',
      content: '',
      attachments: [
        {
          kind: 'blob',
          data: 'Refunds',
          textPayload: true,
          mimeType: 'text/markdown',
          name: 'trip',
          ...attachment,
        },
      ],
    });

  test('accepts a note on a passage, up to 4000 characters', () => {
    for (const note of ['Is this still true?', 'x'.repeat(4000), '   ']) {
      expect(parseThreadClientFrame(withAttachment({ source, note }))).toMatchObject({
        attachments: [{ source, note }],
      });
    }
  });

  test('rejects a note on an attachment that is not a passage', () => {
    expect(parseThreadClientFrame(withAttachment({ note: 'Is this still true?' }))).toBeNull();
  });

  test('rejects a note that is not text or runs past 4000 characters', () => {
    for (const note of [7, null, { text: 'x' }, 'x'.repeat(4001)]) {
      expect(
        parseThreadClientFrame(withAttachment({ source, note })),
        JSON.stringify(note)?.slice(0, 20),
      ).toBeNull();
    }
  });

  const dana = { userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' };
  const note = 'Ask <@usr_7km2xp9qa4ls>';

  test('accepts the names of the people a note mentions, up to 50 people', () => {
    const fifty = Array.from({ length: 50 }, (_, index) => ({
      userId: `usr_person${String(index).padStart(6, '0')}`,
      displayName: 'n'.repeat(200),
    }));
    for (const noteMentions of [[dana], [], fifty]) {
      expect(parseThreadClientFrame(withAttachment({ source, note, noteMentions }))).toMatchObject({
        attachments: [{ source, note, noteMentions }],
      });
    }
  });

  test('rejects mentioned names without a note', () => {
    expect(parseThreadClientFrame(withAttachment({ source, noteMentions: [dana] }))).toBeNull();
  });

  test('rejects mentioned names that do not name a person by a valid id and a short name', () => {
    const fiftyOne = Array.from({ length: 51 }, (_, index) => ({
      userId: `usr_person${String(index).padStart(6, '0')}`,
      displayName: 'Someone',
    }));
    for (const noteMentions of [
      dana,
      [{ userId: 'not valid!', displayName: 'Dana' }],
      [{ userId: dana.userId, displayName: '' }],
      [{ userId: dana.userId, displayName: 'n'.repeat(201) }],
      [{ userId: dana.userId }],
      [null],
      fiftyOne,
    ]) {
      expect(
        parseThreadClientFrame(withAttachment({ source, note, noteMentions })),
        JSON.stringify(noteMentions)?.slice(0, 40),
      ).toBeNull();
    }
  });
});

describe('path-only attachment frames', () => {
  test.each(['create', 'prompt', 'steer', 'resume'])('%s preserves a path-only file', (op) => {
    const attachment = {
      kind: 'path',
      path: '/Downloads/report #1.pdf',
      name: 'report #1.pdf',
      attachmentKind: 'file',
      sizeBytes: 0,
    };
    const frame = {
      op,
      reqId: 'send-1',
      threadId: 'thread-1',
      agent: { source: 'custom', id: 'fixture' },
      content: '',
      attachments: [attachment],
    };
    expect(parseThreadClientFrame(JSON.stringify(frame))).toEqual(frame);
  });
});

describe('project file attachment frames', () => {
  test.each(['create', 'prompt', 'steer', 'resume'])('%s preserves project files', (op) => {
    const frame = {
      op,
      reqId: 'send-1',
      threadId: 'thread-1',
      agent: { source: 'custom', id: 'fixture' },
      content: '',
      attachments: [
        { kind: 'project-file', path: 'notes/index.md', name: 'index', open: true },
        { kind: 'project-file', path: 'assets/diagram.png', name: 'diagram.png' },
      ],
    };
    expect(parseThreadClientFrame(JSON.stringify(frame))).toEqual(frame);
  });

  test.each([{ path: '' }, { path: 4 }, { name: undefined }, { open: false }, { open: 'yes' }])(
    'rejects a malformed project file %j',
    (invalid) => {
      expect(
        parseThreadClientFrame(
          JSON.stringify({
            op: 'prompt',
            reqId: 'r',
            threadId: 't',
            content: '',
            attachments: [{ kind: 'project-file', path: 'index.md', name: 'index', ...invalid }],
          }),
        ),
      ).toBeNull();
    },
  );
});

describe('path-only attachment validation', () => {
  test.each([
    { path: '' },
    { path: 4 },
    { name: null },
    { attachmentKind: 'binary' },
    { sizeBytes: -1 },
    { sizeBytes: 0.5 },
    { sizeBytes: null },
    { sizeBytes: '1' },
  ])('rejects malformed path metadata %j', (invalid) => {
    const attachment = {
      kind: 'path',
      path: 'C:\\Downloads\\report.pdf',
      name: 'report.pdf',
      attachmentKind: 'file',
      sizeBytes: 1,
      ...invalid,
    };
    expect(
      parseThreadClientFrame(
        JSON.stringify({
          op: 'prompt',
          reqId: 'r',
          threadId: 't',
          content: '',
          attachments: [attachment],
        }),
      ),
    ).toBeNull();
  });
  test.each(['file', 'folder', 'image'])(
    'preserves Windows paths and %s metadata',
    (attachmentKind) => {
      const attachment = {
        kind: 'path',
        path: 'C:\\Downloads\\report.pdf',
        name: 'report.pdf',
        attachmentKind,
        sizeBytes: 1,
      };
      expect(
        parseThreadClientFrame(
          JSON.stringify({
            op: 'prompt',
            reqId: 'r',
            threadId: 't',
            content: '',
            attachments: [attachment],
          }),
        ),
      ).toMatchObject({ attachments: [attachment] });
    },
  );
  test('rejects malformed optional paths on inline content', () => {
    for (const part of [
      { kind: 'image', data: 'AAAA', mimeType: 'image/png', name: 'image.png' },
      { kind: 'blob', data: 'text', mimeType: 'text/plain', textPayload: true, name: 'text.txt' },
    ]) {
      expect(
        parseThreadClientFrame(
          JSON.stringify({
            op: 'prompt',
            reqId: 'r',
            threadId: 't',
            content: '',
            attachments: [{ ...part, path: 42 }],
          }),
        ),
      ).toBeNull();
    }
  });
});

describe('attachment staging identity', () => {
  test('create preserves a draft UUID and rejects filesystem paths as draft identities', () => {
    const frame = { op: 'create', reqId: 'draft', agent: { source: 'custom', id: 'agent' } };
    const draftId = '32ec4805-ea49-4a4a-8e8e-8fdd37a5b772';
    expect(
      parseThreadClientFrame(JSON.stringify({ ...frame, attachmentDraftId: draftId })),
    ).toMatchObject({ attachmentDraftId: draftId });
    for (const invalid of [
      '../other',
      '/tmp/other',
      '',
      null,
      7,
      '32ec4805-ea49-4a4a-8e8e-8fdd37a5b772/../other',
    ]) {
      expect(
        parseThreadClientFrame(JSON.stringify({ ...frame, attachmentDraftId: invalid })),
      ).toBeNull();
    }
    expect(parseThreadClientFrame(JSON.stringify(frame))).toMatchObject(frame);
  });
});
