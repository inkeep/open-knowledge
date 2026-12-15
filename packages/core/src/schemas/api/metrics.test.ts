import { describe, expect, test } from 'vitest';
import {
  AgentPresenceEntrySchema,
  InstalledAgentsSuccessSchema,
  MetricsAgentEffectsSuccessSchema,
  MetricsAgentPresenceSuccessSchema,
  MetricsReconciliationSuccessSchema,
  TestFlushGitSuccessSchema,
  TestRescanBacklinksSuccessSchema,
  TestRescanFilesSuccessSchema,
  TestResetSuccessSchema,
} from './index.ts';

describe('TestResetSuccessSchema', () => {
  test('parses an empty body', () => {
    expect(TestResetSuccessSchema.safeParse({}).success).toBe(true);
  });
  test('parses a body with extra fields (.loose())', () => {
    expect(TestResetSuccessSchema.safeParse({ extraField: 'forward-compat' }).success).toBe(true);
  });
});

describe('TestRescanBacklinksSuccessSchema', () => {
  test('parses an empty body', () => {
    expect(TestRescanBacklinksSuccessSchema.safeParse({}).success).toBe(true);
  });
});

describe('TestRescanFilesSuccessSchema', () => {
  test('parses an empty body', () => {
    expect(TestRescanFilesSuccessSchema.safeParse({}).success).toBe(true);
  });
  test('parses a body with extra fields (.loose())', () => {
    expect(TestRescanFilesSuccessSchema.safeParse({ extraField: 'forward-compat' }).success).toBe(
      true,
    );
  });
});

describe('TestFlushGitSuccessSchema', () => {
  test('parses an empty body', () => {
    expect(TestFlushGitSuccessSchema.safeParse({}).success).toBe(true);
  });
  test('parses a body with extra fields (.loose())', () => {
    expect(TestFlushGitSuccessSchema.safeParse({ extraField: 'forward-compat' }).success).toBe(
      true,
    );
  });
});

describe('MetricsReconciliationSuccessSchema', () => {
  test('parses a typical metrics snapshot (.loose() permissive)', () => {
    expect(
      MetricsReconciliationSuccessSchema.safeParse({
        reconcileCount: 5,
        conflictCount: 0,
        cc1LastSeq: { 'doc-1': 12 },
      }).success,
    ).toBe(true);
  });
  test('parses an empty object', () => {
    expect(MetricsReconciliationSuccessSchema.safeParse({}).success).toBe(true);
  });
});

describe('AgentPresenceEntrySchema', () => {
  test('parses a writing entry', () => {
    expect(
      AgentPresenceEntrySchema.safeParse({
        displayName: 'Claude',
        icon: 'claude',
        color: '#D97757',
        currentDoc: 'notes/draft',
        mode: 'writing',
        lastSeenAt: '2024-04-30T21:25:45.000Z',
      }).success,
    ).toBe(true);
  });
  test('parses an idle entry with null currentDoc', () => {
    expect(
      AgentPresenceEntrySchema.safeParse({
        displayName: 'Claude',
        icon: 'claude',
        color: '#D97757',
        currentDoc: null,
        mode: 'idle',
        lastSeenAt: '2024-04-30T21:25:45.000Z',
      }).success,
    ).toBe(true);
  });
  test('accepts a mode added after this client was built', () => {
    expect(
      AgentPresenceEntrySchema.safeParse({
        displayName: 'Claude',
        icon: 'claude',
        color: '#D97757',
        currentDoc: null,
        mode: 'editing',
        lastSeenAt: '1970-01-01T00:00:00.001Z',
      }).success,
    ).toBe(true);
  });
});

describe('MetricsAgentPresenceSuccessSchema', () => {
  test('parses an empty presence map', () => {
    expect(
      MetricsAgentPresenceSuccessSchema.safeParse({
        presence: {},
      }).success,
    ).toBe(true);
  });
  test('parses a populated presence map', () => {
    expect(
      MetricsAgentPresenceSuccessSchema.safeParse({
        presence: {
          'agent-1': {
            displayName: 'Claude',
            icon: 'claude',
            color: '#D97757',
            currentDoc: 'a',
            mode: 'writing',
            lastSeenAt: '1970-01-01T00:00:00.001Z',
          },
        },
      }).success,
    ).toBe(true);
  });
  test('rejects body missing presence field', () => {
    expect(MetricsAgentPresenceSuccessSchema.safeParse({}).success).toBe(false);
  });
});

describe('MetricsAgentEffectsSuccessSchema', () => {
  test('parses an empty effects list', () => {
    expect(MetricsAgentEffectsSuccessSchema.safeParse({ effects: [] }).success).toBe(true);
  });
  test('parses a populated per-doc block with summarized entries', () => {
    expect(
      MetricsAgentEffectsSuccessSchema.safeParse({
        effects: [
          {
            'doc.name': 'meetings/standup',
            entries: [
              {
                sessionId: 'agent-a1',
                agentType: 'claude',
                editedAt: '1970-01-01T00:00:00.001Z',
                insertedChars: 12,
                deletedChars: 0,
              },
            ],
          },
        ],
      }).success,
    ).toBe(true);
  });
  test('rejects body missing effects field', () => {
    expect(MetricsAgentEffectsSuccessSchema.safeParse({}).success).toBe(false);
  });
  test('rejects a negative character count', () => {
    expect(
      MetricsAgentEffectsSuccessSchema.safeParse({
        effects: [
          {
            'doc.name': 'a',
            entries: [
              {
                sessionId: 's',
                agentType: 't',
                editedAt: '1970-01-01T00:00:00.001Z',
                insertedChars: -1,
                deletedChars: 0,
              },
            ],
          },
        ],
      }).success,
    ).toBe(false);
  });
});

describe('InstalledAgentsSuccessSchema', () => {
  test('parses a populated boolean record', () => {
    expect(
      InstalledAgentsSuccessSchema.safeParse({
        claude: true,
        codex: false,
        cursor: true,
      }).success,
    ).toBe(true);
  });
  test('parses an empty record', () => {
    expect(InstalledAgentsSuccessSchema.safeParse({}).success).toBe(true);
  });
  test('rejects non-boolean values', () => {
    expect(
      InstalledAgentsSuccessSchema.safeParse({
        claude: 'true',
      }).success,
    ).toBe(false);
  });
});
