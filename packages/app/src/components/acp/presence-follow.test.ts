import { threadAgentSessionId } from '@inkeep/openknowledge-core/types/awareness';
import { describe, expect, onTestFinished, test } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { appendPresenceWrite, latestThreadWrite } from './presence-follow';

const THREAD = '5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';
const OTHER_THREAD = 'b2e4d6f8-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
const FOLLOWER = 'principal-follower';
const MEMBER = 'principal-member';

function followAs(principalId: string): void {
  setBrowserBrainId('brain-presence-follow');
  onTestFinished(() => setBrowserBrainId(null));
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', principalId));
}

function awarenessWith(
  entries: Record<
    string,
    {
      currentDoc: string | null;
      ts: number;
      docTs?: number;
      principalId?: string;
      threadId?: string;
    }
  >,
) {
  return {
    getStates: () =>
      new Map([
        [
          1,
          {
            agentPresence: Object.fromEntries(
              Object.entries(entries).map(([id, e]) => [
                id,
                { displayName: id, icon: 'claude', color: '#000', mode: 'writing', ...e },
              ]),
            ),
          },
        ],
      ]),
  };
}

describe('latestThreadWrite', () => {
  const NOW = 1_000_000;

  test.each([
    ['a file write', `agent-${threadAgentSessionId(THREAD)}`, {}],
    ['the project OK MCP door', 'agent-mcp-caller-digest', { threadId: THREAD }],
  ])('a write the chat agent made through %s is its target', (_route, key, published) => {
    followAs(FOLLOWER);
    const awareness = awarenessWith({
      [key]: {
        ...published,
        currentDoc: 'articles/wine/tannins',
        ts: NOW - 100,
        docTs: NOW - 100,
        principalId: FOLLOWER,
      },
    });
    expect(latestThreadWrite(awareness, THREAD, NOW)).toEqual({
      doc: 'articles/wine/tannins',
      ts: NOW - 100,
    });
  });

  test("another member's fresher write under the chat's connection is never its target", () => {
    followAs(FOLLOWER);
    const awareness = awarenessWith({
      [`agent-${threadAgentSessionId(THREAD)}`]: {
        currentDoc: 'articles/wine/tannins',
        ts: NOW - 100,
        docTs: NOW - 100,
      },
      [`agent-mcp-${THREAD}`]: {
        threadId: THREAD,
        currentDoc: 'articles/wine/terroir',
        ts: NOW - 50,
        docTs: NOW - 50,
        principalId: MEMBER,
      },
    });
    expect(latestThreadWrite(awareness, THREAD, NOW)).toEqual({
      doc: 'articles/wine/tannins',
      ts: NOW - 100,
    });
  });

  test("another chat's write never becomes this chat's target, even when it is fresher", () => {
    const own = { currentDoc: 'articles/wine/tannins', ts: NOW - 100, docTs: NOW - 100 };
    const other = { currentDoc: 'articles/wine/terroir', ts: NOW - 50, docTs: NOW - 50 };
    expect(
      latestThreadWrite(
        awarenessWith({
          [`agent-${threadAgentSessionId(THREAD)}`]: own,
          [`agent-${threadAgentSessionId(OTHER_THREAD)}`]: other,
        }),
        THREAD,
        NOW,
      ),
    ).toEqual({ doc: 'articles/wine/tannins', ts: NOW - 100 });
    expect(
      latestThreadWrite(
        awarenessWith({ [`agent-${threadAgentSessionId(OTHER_THREAD)}`]: other }),
        THREAD,
        NOW,
      ),
    ).toBeNull();
  });

  test('a write by an agent outside any chat is never a target', () => {
    const awareness = awarenessWith({
      'agent-mcp-7c1e0b52-9d4a-4f1e-8b3c-6a2d5e9f0c17': {
        currentDoc: 'articles/wine/terroir',
        ts: NOW - 50,
        docTs: NOW - 50,
      },
    });
    expect(latestThreadWrite(awareness, THREAD, NOW)).toBeNull();
  });

  test('the freshest of the chat agent writes wins; stale and doc-less entries are skipped', () => {
    followAs(FOLLOWER);
    const awareness = awarenessWith({
      [`agent-${threadAgentSessionId(THREAD)}`]: {
        currentDoc: 'articles/wine/tannins',
        ts: NOW - 100,
        docTs: NOW - 100,
      },
      [`agent-mcp-${THREAD}`]: {
        threadId: THREAD,
        currentDoc: 'articles/wine/terroir',
        ts: NOW - 50,
        docTs: NOW - 50,
        principalId: FOLLOWER,
      },
      [`agent-mcp-${threadAgentSessionId(THREAD)}`]: {
        threadId: THREAD,
        currentDoc: null,
        ts: NOW,
        docTs: NOW,
        principalId: FOLLOWER,
      },
    });
    expect(latestThreadWrite(awareness, THREAD, NOW)).toEqual({
      doc: 'articles/wine/terroir',
      ts: NOW - 50,
    });
    expect(
      latestThreadWrite(
        awarenessWith({
          [`agent-${threadAgentSessionId(THREAD)}`]: {
            currentDoc: 'old/doc',
            ts: NOW - 60_000,
            docTs: NOW - 60_000,
          },
        }),
        THREAD,
        NOW,
      ),
    ).toBeNull();
  });

  test('dot-segment plumbing targets never become follow targets', () => {
    const awareness = awarenessWith({
      [`agent-${threadAgentSessionId(THREAD)}`]: {
        currentDoc: '.openknowledge/skills/foo/SKILL',
        ts: NOW - 10,
        docTs: NOW - 10,
      },
    });
    expect(latestThreadWrite(awareness, THREAD, NOW)).toBeNull();
  });

  test('presence sentinels never become follow targets', () => {
    for (const sentinel of ['(agent thread)', '(connected)']) {
      expect(
        latestThreadWrite(
          awarenessWith({
            [`agent-${threadAgentSessionId(THREAD)}`]: {
              currentDoc: sentinel,
              ts: NOW,
              docTs: NOW,
            },
          }),
          THREAD,
          NOW,
        ),
      ).toBeNull();
    }
  });

  test('a real write still wins over a fresher sentinel from the same chat', () => {
    followAs(FOLLOWER);
    const awareness = awarenessWith({
      [`agent-${threadAgentSessionId(THREAD)}`]: {
        currentDoc: 'articles/tea/terroir',
        ts: NOW - 100,
        docTs: NOW - 100,
      },
      [`agent-mcp-${THREAD}`]: {
        threadId: THREAD,
        currentDoc: '(agent thread)',
        ts: NOW,
        docTs: NOW,
        principalId: FOLLOWER,
      },
    });
    expect(latestThreadWrite(awareness, THREAD, NOW)).toEqual({
      doc: 'articles/tea/terroir',
      ts: NOW - 100,
    });
  });

  test("an incomplete entry from another participant does not stop the chat's write from being found", () => {
    followAs(FOLLOWER);
    const awareness = {
      getStates: () =>
        new Map<number, unknown>([
          [
            1,
            {
              agentPresence: {
                'agent-mcp-7c1e0b52-9d4a-4f1e-8b3c-6a2d5e9f0c17': null,
                [`agent-${threadAgentSessionId(THREAD)}`]: {
                  displayName: 'Claude',
                  icon: 'claude',
                  color: '#000',
                  mode: 'writing',
                  currentDoc: 'articles/wine/tannins',
                  ts: NOW - 100,
                  docTs: NOW - 100,
                },
              },
            },
          ],
        ]),
    };
    expect(latestThreadWrite(awareness, THREAD, NOW)).toEqual({
      doc: 'articles/wine/tannins',
      ts: NOW - 100,
    });
  });

  test.each([
    ['a document name that is not text', { currentDoc: 42, docTs: NOW - 50 }],
    ['a document name that is an object', { currentDoc: { path: 'x' }, docTs: NOW - 50 }],
    ['a write time that is not a number', { currentDoc: 'articles/wine/oak', docTs: 'later' }],
  ])(
    "a matching entry with %s is ignored and the chat's write is still found",
    (_shape, fields) => {
      followAs(FOLLOWER);
      const chatKey = `agent-${threadAgentSessionId(THREAD)}`;
      const entry = (overrides: object) => ({
        displayName: 'Claude',
        icon: 'claude',
        color: '#000',
        mode: 'writing',
        currentDoc: 'articles/wine/tannins',
        ts: NOW - 100,
        docTs: NOW - 100,
        principalId: FOLLOWER,
        ...overrides,
      });
      const awareness = {
        getStates: () =>
          new Map<number, unknown>([
            [1, { agentPresence: { [chatKey]: entry({}) } }],
            [2, { agentPresence: { [chatKey]: entry(fields) } }],
          ]),
      };
      expect(latestThreadWrite(awareness, THREAD, NOW)).toEqual({
        doc: 'articles/wine/tannins',
        ts: NOW - 100,
      });
    },
  );

  test('non-awareness values return null', () => {
    expect(latestThreadWrite(null, THREAD, NOW)).toBeNull();
    expect(latestThreadWrite({}, THREAD, NOW)).toBeNull();
  });

  test('a keepalive-bumped `ts` cannot defeat the staleness guard when `docTs` is stale', () => {
    followAs(FOLLOWER);
    const awareness = awarenessWith({
      [`agent-mcp-${THREAD}`]: {
        threadId: THREAD,
        currentDoc: 'stale/doc',
        ts: NOW - 100,
        docTs: NOW - 60_000,
        principalId: FOLLOWER,
      },
    });
    expect(latestThreadWrite(awareness, THREAD, NOW)).toBeNull();
  });

  test('the entry with the freshest `docTs` wins even when another has a fresher `ts`', () => {
    followAs(FOLLOWER);
    const awareness = awarenessWith({
      [`agent-mcp-${THREAD}`]: {
        threadId: THREAD,
        currentDoc: 'stale/doc',
        ts: NOW - 10,
        docTs: NOW - 4_000,
        principalId: FOLLOWER,
      },
      [`agent-${threadAgentSessionId(THREAD)}`]: {
        currentDoc: 'fresh/doc',
        ts: NOW - 1_000,
        docTs: NOW - 200,
      },
    });
    expect(latestThreadWrite(awareness, THREAD, NOW)).toEqual({ doc: 'fresh/doc', ts: NOW - 200 });
  });

  test('a publisher that forgets docTs is silently skipped rather than silently regressed', () => {
    const awareness = awarenessWith({
      [`agent-${threadAgentSessionId(THREAD)}`]: { currentDoc: 'articles/wine/oak', ts: NOW - 10 },
    });
    expect(latestThreadWrite(awareness, THREAD, NOW)).toBeNull();
  });
});

describe('appendPresenceWrite', () => {
  test('re-observations of the same (doc, ts) do not extend the stream', () => {
    const first = appendPresenceWrite([], { doc: 'a', ts: 1 });
    expect(appendPresenceWrite(first, { doc: 'a', ts: 1 })).toBe(first);
    expect(appendPresenceWrite(first, { doc: 'a', ts: 2 })).toHaveLength(2);
    expect(appendPresenceWrite(first, { doc: 'b', ts: 1 })).toHaveLength(2);
  });
});
