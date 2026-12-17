import { describe, expect, test, vi } from 'vitest';
import { DocumentClosingError } from './agent-sessions.ts';
import {
  agentAppendFailure,
  agentWriteProblem,
  historyRefusalProblem,
  undoAppendFailure,
} from './brain-responses.ts';
import { BrainBusyError } from './brain-work-budget.ts';
import { DocumentInConflictError } from './conflict-errors.ts';
import {
  QuarantinedPageOpenError,
  ResidentLimitError,
  ResidentPageSizeLimitError,
} from './resident-limit.ts';
import { BrainStorageFullError } from './storage/brain-capacity.ts';
import { parseDocId } from './storage/doc-id.ts';
import {
  AgentWriteRefusedError,
  CommittedWriteBookkeepingError,
  CommittedWriteReplayError,
  SEGMENT_REFUSED_ERROR_NAME,
} from './storage/providers.ts';

const exhausted = {
  bytes: 9_600_000_000,
  limitBytes: 10_000_000_000,
  ratio: 0.96,
  state: 'exhausted',
  sampledAt: 0,
} as const;

describe('agentWriteProblem', () => {
  test('a write refused at intake says why and offers no resolution options', () => {
    const problem = agentWriteProblem(
      new DocumentInConflictError({ file: 'notes/plan.md', intakeRefusal: 'invalid-utf8' }),
      'test',
    );

    expect(problem).toMatchObject({
      status: 409,
      type: 'urn:openknowledge:error:document-in-conflict',
      options: {
        detail: expect.stringMatching(/^The file on disk is not valid UTF-8 text/),
        extensions: { file: 'notes/plan.md' },
      },
    });
    expect(problem?.options?.detail).not.toContain('resolve it in the OpenKnowledge app');
  });

  test('a write refused at intake carries the fixed title and no merge stages', () => {
    const problem = agentWriteProblem(
      new DocumentInConflictError({ file: 'docs/notes.md', intakeRefusal: 'invalid-utf8' }),
      'handleAgentWriteMd',
    );

    expect(problem?.title).toBe("The document's file on disk cannot be taken in.");
    for (const stage of ['base', 'ours', 'theirs']) {
      expect(problem?.options?.extensions).not.toHaveProperty(stage);
    }
  });

  test('a write refused at intake logs one document-in-conflict-write-refused event naming the handler and page', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      agentWriteProblem(
        new DocumentInConflictError({ file: 'docs/notes.md', intakeRefusal: 'invalid-utf8' }),
        'handleAgentWriteMd',
      );

      const events = warn.mock.calls
        .flat()
        .filter((arg): arg is string => typeof arg === 'string')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((event) => event.event === 'document-in-conflict-write-refused');
      expect(events).toEqual([
        {
          event: 'document-in-conflict-write-refused',
          handler: 'handleAgentWriteMd',
          'doc.name': 'docs/notes.md',
          intakeRefusal: 'invalid-utf8',
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test('a write refused because the brain is out of storage is a 507 storage-full problem', () => {
    const problem = agentWriteProblem(new BrainStorageFullError('agent-write', exhausted), 'test');

    expect(problem).toMatchObject({
      status: 507,
      type: 'urn:openknowledge:error:storage-full',
    });
  });

  test('a write to a document durable storage has not registered is a 404 document-not-found problem', () => {
    const problem = agentWriteProblem(
      new AgentWriteRefusedError('document-not-registered', 'Document lineage removed'),
      'test',
    );

    expect(problem).toMatchObject({
      status: 404,
      type: 'urn:openknowledge:error:document-not-found',
    });
  });

  test('a write refused at admission states that nothing was written', () => {
    expect(agentWriteProblem(new BrainBusyError('queue-full', 5), 'test')).toMatchObject({
      status: 503,
      type: 'urn:openknowledge:error:brain-busy',
      options: { extensions: { committed: false, reason: 'queue-full', retryAfterSeconds: 5 } },
    });
  });

  test('a write refused for want of a session slot says the brain has too many open documents', () => {
    expect(agentWriteProblem(new BrainBusyError('session-limit', 5), 'test')).toMatchObject({
      status: 503,
      type: 'urn:openknowledge:error:brain-busy',
      title:
        'This brain has too many open documents to start another one right now. Nothing was written.',
      options: { extensions: { committed: false, reason: 'session-limit', retryAfterSeconds: 5 } },
    });
  });

  test('a resident limit reached where the request may already have changed something is busy without claiming nothing was written', () => {
    const problem = agentWriteProblem(new ResidentLimitError(), 'test');

    expect(problem).toMatchObject({
      status: 503,
      type: 'urn:openknowledge:error:brain-busy',
      options: {
        extensions: { reason: 'resident-limit', retryAfterSeconds: 5 },
        extraHeaders: { 'Retry-After': '5' },
      },
    });
    expect(problem?.options?.extensions).not.toHaveProperty('committed');
    expect(`${problem?.title} ${problem?.options?.detail}`).not.toMatch(/nothing was written/i);
  });

  test('a session refused because its document is being renamed or deleted is busy without claiming nothing was written', () => {
    const problem = agentWriteProblem(new DocumentClosingError('notes/plan'), 'test');

    expect(problem).toMatchObject({
      status: 503,
      type: 'urn:openknowledge:error:brain-busy',
      options: {
        extensions: { reason: 'document-closing', retryAfterSeconds: 1 },
        extraHeaders: { 'Retry-After': '1' },
      },
    });
    expect(problem?.options?.extensions).not.toHaveProperty('committed');
    expect(`${problem?.title} ${problem?.options?.detail}`).not.toMatch(/nothing was written/i);
  });
});

test('a document-closing refusal from a durable append is busy without a commit claim', () => {
  for (const staged of [false, true]) {
    const problem = agentAppendFailure(new DocumentClosingError('notes/plan'), staged);

    expect(problem, `staged: ${staged}`).toMatchObject({
      status: 503,
      type: 'urn:openknowledge:error:brain-busy',
      options: {
        extensions: { reason: 'document-closing', retryAfterSeconds: 1 },
        extraHeaders: { 'Retry-After': '1' },
      },
    });
    expect(problem.options?.extensions, `staged: ${staged}`).not.toHaveProperty('committed');
  }
});

test('an undo refused because the brain is out of storage is a 507 storage-full problem', () => {
  expect(undoAppendFailure(new BrainStorageFullError('undo-write', exhausted))).toMatchObject({
    status: 507,
    type: 'urn:openknowledge:error:storage-full',
  });
});

test('a write turned away by a parked segment names the refusal without claiming the document is unchanged', () => {
  const problem = agentAppendFailure(
    Object.assign(new Error('segment refused'), { name: SEGMENT_REFUSED_ERROR_NAME }),
  );

  expect(problem).toMatchObject({
    status: 500,
    type: 'urn:openknowledge:error:durable-storage-error',
  });
  expect(problem.title).toMatch(/durable segment is not accepting writes/);
  expect(problem.title).not.toMatch(
    /unchanged|nothing was written|before any change was made|not modified|never touched|untouched/i,
  );
});

test('staged segment refusal requires recovery before retry without promising it clears itself', () => {
  const problem = agentAppendFailure(
    Object.assign(new Error('segment refused'), { name: SEGMENT_REFUSED_ERROR_NAME }),
    true,
  );
  expect(problem.title).toContain('durable segment is not accepting writes');
  expect(problem.title).toContain('Do not retry until storage recovers');
  expect(problem.title).not.toMatch(/clears on its own|then retry/);
});

test('committed replay errors retain their original cause and take precedence over not-saved guidance', () => {
  const cause = new Error('live observer failed');
  const error = new CommittedWriteReplayError(
    cause,
    parseDocId('12345678-1234-4234-8234-123456789012'),
    'epoch',
    { rows: 1, bytes: 1 },
  );
  expect(error.cause).toBe(cause);
  expect(agentAppendFailure(error, true)).toMatchObject({
    options: { extensions: { committed: true } },
  });
});

test('known staged failures declare uncommitted while unbound failures leave commit state unstated', () => {
  for (const cause of [
    new Error('storage failed'),
    Object.assign(new Error('segment refused'), { name: SEGMENT_REFUSED_ERROR_NAME }),
  ]) {
    expect(agentAppendFailure(cause, true).options?.extensions).toEqual({ committed: false });
    expect(agentAppendFailure(cause).options?.extensions).toBeUndefined();
  }
});

test('a live write whose segment cannot save it says so, and one whose save can still land says the save may land', () => {
  const failure = new Error('append failed');
  for (const refusal of ['fence', 'unusable', 'deterministic', 'capacity'] as const) {
    const { title } = agentAppendFailure(failure, false, refusal);
    expect(title, refusal).toContain('this server cannot save it to durable storage');
    expect(title, refusal).toContain('Do not repeat the write now');
    expect(title, refusal).toContain('Contact the brain administrator');
    expect(title, refusal).not.toContain('may still land');
  }
  for (const refusal of ['transient', undefined] as const) {
    const { title } = agentAppendFailure(failure, false, refusal);
    expect(title, String(refusal)).toContain('The save may still land');
    expect(title, String(refusal)).not.toContain('cannot save it');
  }
});

test('a permanent cold page size refusal never advertises a capacity retry', () => {
  const problem = agentWriteProblem(new ResidentPageSizeLimitError('large', 600 * 1024), 'test');
  expect(problem).toMatchObject({
    status: 413,
    options: { extensions: { reason: 'document-open-too-large', limit: 512 * 1024 } },
  });
  expect(problem?.options.extraHeaders?.['Retry-After']).toBeUndefined();
  expect(problem?.options.detail).toBe(
    'This page exceeds the 512 KiB open limit. Ask an agent to split it into linked pages without losing content, or preserve the current content before restoring a smaller version.',
  );
});

const QUARANTINE_DETAIL =
  "Loading this page crashed the brain's server twice, so the brain refuses it from now on; retrying, waiting or restoring a version does not clear it. Search keeps showing its last indexed text.";

test('an open refused after rebuild crashes keeps its problem type but explains the quarantine, not a size', () => {
  const problem = agentWriteProblem(new QuarantinedPageOpenError('heavy'), 'test');

  expect(problem).toMatchObject({
    status: 413,
    type: 'urn:openknowledge:error:payload-too-large',
    title: 'Document can no longer be opened.',
    options: { extensions: { reason: 'document-open-too-large' }, detail: QUARANTINE_DETAIL },
  });
  expect(problem?.options.extensions).not.toHaveProperty('limit');
  expect(problem?.options.extraHeaders?.['Retry-After']).toBeUndefined();
});

test('a version refused after rebuild crashes explains the quarantine, not damaged history', () => {
  expect(
    historyRefusalProblem({ ok: false, reason: 'version-unreadable', cause: 'quarantined' }),
  ).toMatchObject({
    status: 410,
    type: 'urn:openknowledge:error:version-unreadable',
    options: { detail: QUARANTINE_DETAIL },
  });
  for (const cause of ['gap', 'digest'] as const)
    expect(
      historyRefusalProblem({ ok: false, reason: 'version-unreadable', cause }).options?.detail,
    ).toBe('Its stored history is incomplete or damaged, so retrying does not help.');
});

test('page-size refusals preserve the measured limit and recovery guidance', () => {
  const detail = 'encoded document state exceeds 25165824 bytes; create a new page';
  const error = new AgentWriteRefusedError('document-too-large', detail);
  expect(agentAppendFailure(error, true)).toMatchObject({
    status: 413,
    type: 'urn:openknowledge:error:payload-too-large',
    options: { detail },
  });
});

test('committed bookkeeping failure never tells the caller its saved write was unapplied', () => {
  const cause = new Error('contributor callback failed');
  const error = new CommittedWriteBookkeepingError(
    cause,
    parseDocId('12345678-1234-4234-8234-123456789012'),
    'epoch',
    { rows: 1, bytes: 1 },
  );
  expect(error.cause).toBe(cause);
  expect(agentAppendFailure(error, true)).toMatchObject({
    options: { extensions: { committed: true } },
    title: expect.stringContaining('Do not repeat the write'),
  });
  expect(agentAppendFailure(error, true).title).not.toContain('not applied or saved');
});
